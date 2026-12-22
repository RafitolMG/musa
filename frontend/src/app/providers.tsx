import { Capacitor } from '@capacitor/core'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router-dom'
import { useEffect, useRef, type ReactNode } from 'react'
import { UpdateNotice } from '@/features/appUpdate/UpdateNotice'
import { updatesSupported } from '@/features/appUpdate/appUpdate'
import { AuthProvider, useAuth } from '@/features/auth/AuthProvider'
import { resetVideoDownloads } from '@/features/capture/videoDownloads'
import { AudioPlayerProvider } from '@/features/player/AudioPlayerProvider'
import { AndroidAuto } from '@/features/player/AndroidAuto'
import { OfflineProvider } from '@/features/offline/OfflineProvider'
import { holdDownloads, resetDownloads, scheduleRefresh } from '@/features/tracks/downloads'
import { FreshLibrary } from '@/features/tracks/likes'
import { setSavedVideosAccount } from '@/features/video/savedVideos'
import { setJobsChangedHandler } from '@/shared/api/client'
import { finishedJobs } from '@/shared/api/jobWatch'
import type { JobRow } from '@/shared/api/types'
import { SendKept } from './SendKept'
import { ToastProvider } from '@/shared/ui/ToastProvider'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // TanStack holds a retry until the app is in front again, and every fetch
      // of that key waits on it. Hidden (the car, a locked screen) that can be
      // the whole drive: fail at once instead.
      retry: (failures) => failures < 1 && focusManager.isFocused(),
      refetchOnWindowFocus: false,
      staleTime: 30_000,
      // Drop cached data 5 min after the last observer unmounts so navigating
      // away from heavy lists (catalog/library) frees memory instead of pinning it.
      gcTime: 5 * 60_000,
    },
  },
})

// What failed while hidden is fetched again once the app is back, as the held
// retry would have been.
let hiddenAt = 0
focusManager.subscribe((focused) => {
  if (!focused) {
    hiddenAt = Date.now()
    return
  }
  void queryClient.refetchQueries({
    type: 'active',
    predicate: (q) => q.state.status === 'error' && q.state.errorUpdatedAt >= hiddenAt,
  })
})

setJobsChangedHandler(() => void queryClient.invalidateQueries({ queryKey: ['jobs'] }))

// The page that started an import or a download may be long gone when it ends,
// and the library never goes stale on its own. The job list, which the shell
// always watches and polls while anything runs, tells when one has finished.
let seenJobs: JobRow[] | undefined
queryClient.getQueryCache().subscribe((e) => {
  if (e.query.queryKey.length !== 1 || e.query.queryKey[0] !== 'jobs') return
  if (e.type === 'removed') {
    seenJobs = undefined
    return
  }
  if (e.type !== 'updated' || e.action.type !== 'success') return
  const jobs = e.query.state.data as JobRow[] | undefined
  if (!jobs) return
  if (finishedJobs(seenJobs, jobs).length > 0) scheduleRefresh(queryClient)
  seenJobs = jobs
})

/** Downloads are tracked outside the query cache, which the sign-in and
 *  sign-out already clear: drop them when another account signs in. Signed
 *  out (an expired session too), they wait for the same one, as the player's
 *  queue does. */
function ForgetOnAccountChange() {
  const auth = useAuth()
  const id = auth.user?.user_id ?? null
  // The saved videos follow the account whose downloads still play, which
  // outlives an expired session.
  const local = auth.local?.user_id ?? null
  const last = useRef(id)
  useEffect(() => {
    if (local) setSavedVideosAccount(local)
  }, [local])
  useEffect(() => {
    if (!id) {
      holdDownloads(true)
      return
    }
    if (last.current && last.current !== id) {
      resetDownloads()
      resetVideoDownloads()
    }
    last.current = id
    holdDownloads(false)
  }, [id])
  return null
}

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <ForgetOnAccountChange />
          <SendKept />
          <FreshLibrary />
          <OfflineProvider>
            {/* ToastProvider wraps the player so the player can surface toasts
                (e.g. a track that fails to load). Children get both contexts. */}
            <ToastProvider>
              {updatesSupported && <UpdateNotice />}
              <AudioPlayerProvider>
                {Capacitor.getPlatform() === 'android' && <AndroidAuto />}
                {children}
              </AudioPlayerProvider>
            </ToastProvider>
          </OfflineProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  )
}
