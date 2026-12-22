import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useAuth } from '@/features/auth/AuthProvider'
import { sendKeptStats } from '@/features/player/statsOutbox'
import { sendKeptProgress } from '@/features/video/watchHistory'

// The Android WebView may never say it's online again: ask now and then.
const EVERY_MS = 60_000

/** What didn't reach the server goes out once it can: at sign-in, back online
 *  or in front, and every minute meanwhile. */
export function SendKept() {
  const user = useAuth().user?.user_id ?? null
  const qc = useQueryClient()
  useEffect(() => {
    if (!user) return
    const send = () => {
      void sendKeptStats(user).then((plays) => {
        if (plays > 0) void qc.invalidateQueries({ queryKey: ['recent'] })
      })
      void sendKeptProgress(user).then((n) => {
        if (n > 0) void qc.invalidateQueries({ queryKey: ['video-history'] })
      })
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') send()
    }
    send()
    window.addEventListener('online', send)
    document.addEventListener('visibilitychange', onVisible)
    const id = window.setInterval(send, EVERY_MS)
    return () => {
      window.removeEventListener('online', send)
      document.removeEventListener('visibilitychange', onVisible)
      window.clearInterval(id)
    }
  }, [user, qc])
  return null
}
