import { Navigate, useLocation } from 'react-router-dom'
import type { ReactNode } from 'react'
import { useT } from '@/shared/i18n'
import { useAuth } from './AuthProvider'

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  const location = useLocation()
  const t = useT()

  if (loading) {
    return (
      <div className="min-h-full flex items-center justify-center">
        <span className="font-pixel text-xl text-ink-mid animate-pulse">{t('auth.checking')}</span>
      </div>
    )
  }

  if (!user) {
    return <Navigate to="/login" state={{ from: location.pathname }} replace />
  }

  return <>{children}</>
}
