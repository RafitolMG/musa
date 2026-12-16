import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { useNavigate } from 'react-router-dom'
import { Capacitor } from '@capacitor/core'
import { useQueryClient } from '@tanstack/react-query'
import {
  ApiError,
  api,
  clearMediaToken,
  ensureMediaToken,
  setUnauthorizedHandler,
} from '@/shared/api/client'
import type { Whoami } from '@/shared/api/schemas'
import { reportClient } from '@/features/appUpdate/clientReport'
import { NativeMedia } from '@/features/player/mediaSession'
import { setPlayContext } from '@/features/player/playContext'

export type AuthedUser = Whoami

type AuthState = {
  user: AuthedUser | null
  loading: boolean
  login: (usernameOrEmail: string, password: string, mfaCode?: string) => Promise<void>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

// Persist the last signed-in user so a cold start with no network (airplane
// mode, offline playback) keeps the session instead of bouncing to /login.
const AUTH_USER_KEY = 'ytdl.auth.user'

function readCachedUser(): AuthedUser | null {
  try {
    const raw = localStorage.getItem(AUTH_USER_KEY)
    return raw ? (JSON.parse(raw) as AuthedUser) : null
  } catch {
    return null
  }
}

/** What Android Auto keeps of the tree belongs to the account that built it. */
function forgetCarLists(): void {
  if (Capacitor.getPlatform() === 'android') void NativeMedia.clearBrowse().catch(() => undefined)
}

function writeCachedUser(u: AuthedUser | null): void {
  try {
    if (u) localStorage.setItem(AUTH_USER_KEY, JSON.stringify(u))
    else localStorage.removeItem(AUTH_USER_KEY)
  } catch {
    // storage unavailable — non-fatal
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // Seed from cache so we render signed-in immediately, even offline. whoami
  // below reconciles against the server once (if) the network answers.
  const [user, setUserState] = useState<AuthedUser | null>(readCachedUser)
  // With a cached user the app renders at once and whoami only reconciles
  // (a rejected session still lands on /login via the 401 handler). Blocking
  // on it cost a full round-trip before the first paint on every cold start.
  const [loading, setLoading] = useState(() => readCachedUser() === null)
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  // Keep the persisted copy in lockstep with in-memory user.
  const setUser = useCallback((u: AuthedUser | null) => {
    writeCachedUser(u)
    setUserState(u)
  }, [])

  // Hydrate on mount — backend tells us if the session cookie is valid.
  useEffect(() => {
    if (readCachedUser()) void ensureMediaToken()
    api
      .whoami()
      .then((u) => {
        setUser(u as AuthedUser)
        // Native build only: prefetch the media token so <audio>/download can
        // authenticate cross-origin. No-op on the web.
        void ensureMediaToken()
        reportClient()
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) {
          // Session genuinely rejected by the server — drop it.
          setUser(null)
        } else {
          // Network unreachable (offline): keep the cached session so downloaded
          // playlists stay playable. Don't log out on a failed fetch.
          console.warn('whoami failed (offline?), keeping cached session:', e)
        }
      })
      .finally(() => setLoading(false))
  }, [setUser])

  // Media tokens are short-lived; refresh while signed in so the synchronous
  // <audio> URL builder always has a live one (ensureMediaToken only re-fetches
  // when near expiry, so this poll is cheap). Native build only.
  useEffect(() => {
    if (!user) return
    const id = setInterval(() => void ensureMediaToken(), 10 * 60_000)
    return () => clearInterval(id)
  }, [user])

  const login = useCallback(
    async (usernameOrEmail: string, password: string, mfaCode?: string) => {
      const u = await api.login(usernameOrEmail, password, mfaCode)
      // Drop any cached queries from a previous account before showing this one —
      // React Query keys aren't user-scoped, so without this a second user on a
      // shared device would briefly see the first user's library/playlists/etc.
      queryClient.clear()
      forgetCarLists()
      setUser(u as AuthedUser)
      reportClient(true)
      await ensureMediaToken(true)
    },
    [setUser, queryClient],
  )

  const logout = useCallback(async () => {
    try {
      await api.logout()
    } catch {
      // ignore — we drop local state regardless
    }
    clearMediaToken()
    forgetCarLists()
    // Signing out ends the queue; where it came from (maybe a private
    // playlist) mustn't greet the next account.
    setPlayContext(null)
    navigate('/login', { replace: true })
    // The router moves in a transition. Dropping the user outside it would
    // draw the old page signed out first, and RequireAuth would hand that
    // page to the login as where to go back: the next account landed there.
    startTransition(() => {
      setUser(null)
      queryClient.clear()
    })
  }, [navigate, setUser, queryClient])

  // Wire the global 401 handler — when any API call gets a 401, redirect to
  // /login, remembering where the user was (the startup session check 401s
  // too, and would otherwise drop a deep link that RequireAuth preserved).
  useEffect(() => {
    setUnauthorizedHandler(() => {
      // Only when it signs us out: every list the car reloads then 401s again.
      if (readCachedUser()) forgetCarLists()
      setUser(null)
      queryClient.clear()
      const here = window.location.pathname + window.location.search
      if (!here.startsWith('/login')) {
        navigate('/login', { replace: true, state: { from: here } })
      }
    })
    return () => setUnauthorizedHandler(null)
  }, [navigate, setUser, queryClient])

  const value = useMemo<AuthState>(
    () => ({ user, loading, login, logout }),
    [user, loading, login, logout],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}
