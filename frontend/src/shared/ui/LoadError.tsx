import type { ReactNode } from 'react'
import { RotateCcw } from 'lucide-react'
import { ApiError } from '@/shared/api/client'
import { useT, type MsgKey } from '@/shared/i18n'
import { failureOf } from '@/shared/lib/failure'
import { Button } from './Button'
import { Notice } from './Section'

/** In place of a part of the page that couldn't load: says so, and asks again. */
export function LoadError({ onRetry, className = '' }: { onRetry: () => void; className?: string }) {
  const t = useT()
  return (
    <div className={`flex flex-wrap items-center gap-3 text-sm text-ink-lo ${className}`}>
      <span>{t('common.loadError')}</span>
      <Button size="sm" icon={<RotateCcw className="size-4" aria-hidden />} onClick={onRetry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}

/** The retry button alone, for a Notice that already says what failed. */
export function RetryButton({ onRetry }: { onRetry: () => void }) {
  const t = useT()
  return (
    <Button size="sm" icon={<RotateCcw className="size-4" aria-hidden />} onClick={onRetry}>
      {t('common.retry')}
    </Button>
  )
}

/** What a failed YouTube Music request means, in words for the screen. */
export function ytmFailureText(t: ReturnType<typeof useT>, error: unknown, fallback: MsgKey): string {
  const f = failureOf(error instanceof ApiError ? error.status : undefined)
  return t(f === 'tooMany' ? 'common.tooMany' : f === 'unavailable' ? 'common.ytmDown' : fallback)
}

/** A whole page fed by YouTube Music that couldn't load: not found (a bad or
 *  gone id) or a failure worth retrying, said in the user's language. */
export function LoadFailed({ error, icon, onRetry }: { error: unknown; icon: ReactNode; onRetry: () => void }) {
  const t = useT()
  const f = failureOf(error instanceof ApiError ? error.status : undefined)
  if (f === 'notFound') return <Notice tone="error" icon={icon} title={t('common.notFound')} />
  const hint = f === 'other' ? undefined : ytmFailureText(t, error, 'common.loadError')
  return (
    <Notice tone="error" icon={icon} title={t('common.loadError')} hint={hint}>
      <RetryButton onRetry={onRetry} />
    </Notice>
  )
}
