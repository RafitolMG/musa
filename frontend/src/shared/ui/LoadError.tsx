import { RotateCcw } from 'lucide-react'
import { useT } from '@/shared/i18n'
import { Button } from './Button'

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
