import { Navigate, useLocation } from 'react-router-dom'
import type { ReactNode } from 'react'
import { useOffline } from '@/features/offline/OfflineProvider'
import { useAuth } from './AuthProvider'
import { BootScreen } from './BootScreen'
import { opensWithoutSession } from './session'

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, local, loading } = useAuth()
  const off = useOffline()
  const location = useLocation()

  if (loading) return <BootScreen />

  if (!user) {
    // The session is gone, not what the last account saved on the phone.
    const saved = (id: string) => off.offlineTracksFor(id).length > 0
    if (local && off.supported && opensWithoutSession(location.pathname, location.search, saved)) return <>{children}</>
    return <Navigate to="/login" state={{ from: location.pathname + location.search, uid: local?.user_id }} replace />
  }

  return <>{children}</>
}
