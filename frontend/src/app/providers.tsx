import { Capacitor } from '@capacitor/core'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router-dom'
import type { ReactNode } from 'react'
import { UpdateNotice } from '@/features/appUpdate/UpdateNotice'
import { updatesSupported } from '@/features/appUpdate/appUpdate'
import { AuthProvider } from '@/features/auth/AuthProvider'
import { AudioPlayerProvider } from '@/features/player/AudioPlayerProvider'
import { AndroidAuto } from '@/features/player/AndroidAuto'
import { OfflineProvider } from '@/features/offline/OfflineProvider'
import { setJobsChangedHandler } from '@/shared/api/client'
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

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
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
