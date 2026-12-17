import { Navigate, useLocation } from 'react-router-dom'
import type { ReactNode } from 'react'
import { useAuth } from './AuthProvider'
import { BootScreen } from './BootScreen'

export function RequireAdmin({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  const location = useLocation()

  if (loading) return <BootScreen />

  if (!user) {
    return <Navigate to="/login" state={{ from: location.pathname }} replace />
  }

  // Authenticated but not an admin — bounce to the catalog home.
  if (user.role !== 'ADMIN') {
    return <Navigate to="/" replace />
  }

  return <>{children}</>
}
