import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useNavigate } from 'react-router-dom'
import { Capacitor, CapacitorCookies } from '@capacitor/core'
import { useQueryClient } from '@tanstack/react-query'
import {
  API_BASE,
  ApiError,
  api,
  clearMediaToken,
  ensureMediaToken,
  setUnauthorizedHandler,
} from '@/shared/api/client'
import type { Whoami } from '@/shared/api/schemas'
import { reportClient } from '@/features/appUpdate/clientReport'
import { NativeMedia } from '@/features/player/mediaSession'
import { lastAccountOf, sessionChange, type LastAccount } from './session'

export type AuthedUser = Whoami

type AuthState = {
  user: AuthedUser | null
  /** Whose downloads this device plays: the account signed in, or, with its
   *  session gone (expired, refused), the one signed in last. */
  local: LastAccount | null
  loading: boolean
  login: (usernameOrEmail: string, password: string, mfaCode?: string) => Promise<AuthedUser>
  logout: () => Promise<void>
  /** Asks the server whose session this is now. True: still this account's;
   *  false: gone (signed out) or another account's (switched to it); null:
   *  no answer. */
  confirm: () => Promise<boolean | null>
}

const AuthContext = createContext<AuthState | null>(null)

// Persist the last signed-in user so a cold start with no network (airplane
// mode, offline playback) keeps the session instead of bouncing to /login.
const AUTH_USER_KEY = 'ytdl.auth.user'
// Outlives the session, not a sign-out by hand: see `local`.
const LAST_ACCOUNT_KEY = 'ytdl.auth.last'
// A sign-out the server never heard (no connection). Its cookie is still good
// there, and the next start would sign back in with it.
const LOGOUT_PENDING_KEY = 'ytdl.auth.logoutPending'
const LOGOUT_WAIT_MS = 5_000
// The backend's SESSION_COOKIE_NAME.
const SESSION_COOKIE = 'ytdl_session'
// Back in front: ask the server again, at most this often.
const RECHECK_MS = 60_000

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

function writeJson(key: string, v: unknown): void {
  try {
    if (v) localStorage.setItem(key, JSON.stringify(v))
    else localStorage.removeItem(key)
  } catch {
    // storage unavailable — non-fatal
  }
}

const readCachedUser = () => readJson<AuthedUser>(AUTH_USER_KEY)
const readLastAccount = () => readJson<LastAccount>(LAST_ACCOUNT_KEY)

/** What Android Auto keeps of the tree belongs to the account that built it. */
function forgetCarLists(): void {
  if (Capacitor.getPlatform() === 'android') void NativeMedia.clearBrowse().catch(() => undefined)
}

function setLogoutPending(on: boolean): void {
  try {
    if (on) localStorage.setItem(LOGOUT_PENDING_KEY, '1')
    else localStorage.removeItem(LOGOUT_PENDING_KEY)
  } catch {
    // storage unavailable — non-fatal
  }
}

function logoutPending(): boolean {
  try {
    return localStorage.getItem(LOGOUT_PENDING_KEY) !== null
  } catch {
    return false
  }
}

/** True once the server has answered. */
async function sendLogout(): Promise<boolean> {
  let timer = 0
  try {
    const res = await Promise.race([
      api.logout(),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('timeout')), LOGOUT_WAIT_MS)
      }),
    ])
    // A 401: the session was gone already.
    return res.ok || res.status === 401
  } catch {
    return false
  } finally {
    window.clearTimeout(timer)
  }
}

let flushing: Promise<boolean> | null = null

/** Sends the sign-out still owed, if any. True once nothing is owed. */
function flushLogout(): Promise<boolean> {
  if (!logoutPending()) return Promise.resolve(true)
  flushing ??= sendLogout()
    .then((sent) => {
      if (sent) setLogoutPending(false)
      return sent
    })
    .finally(() => {
      flushing = null
    })
  return flushing
}

/** The app keeps its own cookie jar: the session cookie goes from there even
 *  when the server can't be told. */
async function dropNativeCookie(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  // Android keeps a copy under the app's own origin too.
  const urls = new Set([API_BASE, window.location.origin].filter(Boolean))
  await Promise.all(
    [...urls].map((url) => CapacitorCookies.deleteCookie({ url, key: SESSION_COOKIE }).catch(() => undefined)),
  )
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // Seed from cache so we render signed-in immediately, even offline. whoami
  // below reconciles against the server once (if) the network answers.
  const [user, setUserState] = useState<AuthedUser | null>(readCachedUser)
  const [local, setLocalState] = useState<LastAccount | null>(() => readCachedUser() ?? readLastAccount())
  // With a cached user the app renders at once and whoami only reconciles
  // (a rejected session still lands on /login via the 401 handler). Blocking
  // on it cost a full round-trip before the first paint on every cold start.
  const [loading, setLoading] = useState(() => readCachedUser() === null)
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const userRef = useRef(user)
  const localRef = useRef(local)
  // Bumped whenever the session ends here: a whoami that left before that
  // answers for a session that's gone.
  const epochRef = useRef(0)

  const setLocal = useCallback((a: LastAccount | null) => {
    writeJson(LAST_ACCOUNT_KEY, a)
    localRef.current = a
    setLocalState(a)
  }, [])

  // Keep the persisted copy in lockstep with in-memory user.
  const setUser = useCallback(
    (u: AuthedUser | null) => {
      writeJson(AUTH_USER_KEY, u)
      userRef.current = u
      setUserState(u)
      if (u) setLocal(lastAccountOf(u))
    },
    [setLocal],
  )

  /** The session ended (refused by the server, or signed out in another tab):
   *  back to the login, which brings this account back where it was. `keep`:
   *  its downloads still play here; another tab decides that for itself. */
  const endSession = useCallback(
    (was: AuthedUser, keep = true) => {
      epochRef.current += 1
      forgetCarLists()
      clearMediaToken()
      const here = window.location.pathname + window.location.search
      if (!here.startsWith('/login')) {
        navigate('/login', { replace: true, state: { from: here, uid: was.user_id } })
      }
      // In the router's transition, as on a sign-out: RequireAuth would
      // otherwise send the page signed out to the login, with no account.
      startTransition(() => {
        setUser(null)
        // Written now if it never was (signed in before it existed).
        if (keep) setLocal(lastAccountOf(was))
        queryClient.clear()
      })
    },
    [navigate, setUser, setLocal, queryClient],
  )

  /** Who the server (or another tab) says is signed in now. */
  const adopt = useCallback(
    (next: AuthedUser) => {
      const cur = userRef.current
      const before = cur ?? localRef.current
      if (!before || before.user_id === next.user_id) {
        setUser(next)
        return
      }
      // Another account on this device: none of the last one's data, token or
      // car lists, and not its page either.
      clearMediaToken()
      forgetCarLists()
      if (cur) {
        navigate('/', { replace: true })
        startTransition(() => {
          setUser(next)
          queryClient.clear()
        })
      } else {
        queryClient.clear()
        setUser(next)
      }
      void ensureMediaToken(true)
    },
    [navigate, setUser, queryClient],
  )

  const confirm = useCallback(async (): Promise<boolean | null> => {
    const was = userRef.current
    const epoch = epochRef.current
    if (!(await flushLogout())) return null
    try {
      const u = (await api.whoami()) as AuthedUser
      if (epoch !== epochRef.current) return null
      adopt(u)
      return !!was && was.user_id === u.user_id
    } catch (e) {
      return e instanceof ApiError && e.status === 401 ? false : null
    }
  }, [adopt])

  // Hydrate on mount — backend tells us if the session cookie is valid.
  useEffect(() => {
    if (readCachedUser()) void ensureMediaToken()
    const epoch = epochRef.current
    void (async () => {
      try {
        // Before anything: the cookie of a sign-out still owed would sign
        // this device back in.
        if (!(await flushLogout())) {
          setUser(null)
          return
        }
        const u = (await api.whoami()) as AuthedUser
        if (epoch !== epochRef.current) return
        adopt(u)
        // Native build only: prefetch the media token so <audio>/download can
        // authenticate cross-origin. No-op on the web.
        void ensureMediaToken()
        reportClient()
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          // Session genuinely rejected by the server — drop it. The account
          // stays as `local`: its downloads still play.
          setUser(null)
        } else {
          // Network unreachable (offline): keep the cached session so downloaded
          // playlists stay playable. Don't log out on a failed fetch.
          console.warn('whoami failed (offline?), keeping cached session:', e)
        }
      } finally {
        setLoading(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Media tokens are short-lived; refresh while signed in so the synchronous
  // <audio> URL builder always has a live one (ensureMediaToken only re-fetches
  // when near expiry, so this poll is cheap). Native build only.
  useEffect(() => {
    if (!user) return
    const id = setInterval(() => void ensureMediaToken(), 10 * 60_000)
    return () => clearInterval(id)
  }, [user])

  // The sign-out owed goes as soon as there's a connection again.
  useEffect(() => {
    const retry = () => void flushLogout()
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [])

  // Another tab signed in, out or as someone else: this one follows.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea !== localStorage) return
      if (e.key !== null && e.key !== AUTH_USER_KEY && e.key !== LAST_ACCOUNT_KEY) return
      const next = readCachedUser()
      const cur = userRef.current
      switch (sessionChange(cur, next)) {
        case 'out':
          endSession(cur!, false)
          break
        case 'in':
        case 'other':
          adopt(next!)
          break
        case 'same':
          if (next && JSON.stringify(next) !== JSON.stringify(cur)) setUser(next)
      }
      // Signed out by hand there: the account is forgotten here too.
      const last = readLastAccount()
      if (!userRef.current && JSON.stringify(last) !== JSON.stringify(localRef.current)) {
        localRef.current = last
        setLocalState(last)
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [adopt, endSession, setUser])

  // Back in front after a while: the session may have ended, or be another
  // account's, while this tab or app was hidden.
  const checkedAtRef = useRef(0)
  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState !== 'visible' || !userRef.current || navigator.onLine === false) return
      if (Date.now() - checkedAtRef.current < RECHECK_MS) return
      checkedAtRef.current = Date.now()
      void confirm()
    }
    document.addEventListener('visibilitychange', onShow)
    return () => document.removeEventListener('visibilitychange', onShow)
  }, [confirm])

  const login = useCallback(
    async (usernameOrEmail: string, password: string, mfaCode?: string) => {
      epochRef.current += 1
      // The sign-out owed first: sent after, it would end this new session.
      await flushLogout()
      const u = (await api.login(usernameOrEmail, password, mfaCode)) as AuthedUser
      // The cookie it was for is gone now.
      setLogoutPending(false)
      // Drop any cached queries from a previous account before showing this one —
      // React Query keys aren't user-scoped, so without this a second user on a
      // shared device would briefly see the first user's library/playlists/etc.
      queryClient.clear()
      forgetCarLists()
      clearMediaToken()
      setUser(u)
      reportClient(true)
      await ensureMediaToken(true)
      return u
    },
    [setUser, queryClient],
  )

  const logout = useCallback(async () => {
    epochRef.current += 1
    // With no connection the server keeps the session: it's told later.
    if (!(await sendLogout())) setLogoutPending(true)
    await dropNativeCookie()
    clearMediaToken()
    forgetCarLists()
    navigate('/login', { replace: true })
    // The router moves in a transition. Dropping the user outside it would
    // draw the old page signed out first, and RequireAuth would hand that
    // page to the login as where to go back: the next account landed there.
    startTransition(() => {
      setUser(null)
      // Signed out by hand, the downloads go quiet too.
      setLocal(null)
      queryClient.clear()
    })
  }, [navigate, setUser, setLocal, queryClient])

  // Wire the global 401 handler — when any API call gets a 401, redirect to
  // /login, remembering where the user was. Only when it signs us out: with
  // no session every request the car or the downloads make 401s too, and
  // clearing the cache each time would fetch it all again.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      const was = userRef.current
      if (was) endSession(was)
    })
    return () => setUnauthorizedHandler(null)
  }, [endSession])

  const value = useMemo<AuthState>(
    () => ({ user, local, loading, login, logout, confirm }),
    [user, local, loading, login, logout, confirm],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}
