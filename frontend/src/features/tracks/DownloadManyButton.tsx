import { useQueryClient } from '@tanstack/react-query'
import { Check, CloudDownload } from 'lucide-react'
import type { ExternalCatalogItem } from '@/shared/api/types'
import { useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { useToast } from '@/shared/ui/ToastProvider'
import { startDownloads, useDownloadSummary } from './downloads'

/** "Download the N missing" for an album, mix, radio or genre. Progress is
 *  per-track in the shared store, so the rows below fill in as they land. */
export function DownloadManyButton({ items, own, label }: { items: ExternalCatalogItem[]; own?: boolean; label?: string }) {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const ids = items.map((i) => i.video_id)
  const sum = useDownloadSummary(ids)
  if (items.length === 0) return null

  const started = sum.running + sum.done + sum.failed
  if (started >= items.length && sum.running === 0 && sum.failed === 0) {
    return (
      <Button variant="cool" icon={<Check className="size-4" />} disabled>
        {t('entity.allDownloaded')}
      </Button>
    )
  }
  if (sum.running > 0) {
    return (
      <Button variant="cool" busy disabled>
        {t('entity.downloadingCount', { done: sum.done, n: items.length })}
      </Button>
    )
  }
  return (
    <Button
      variant="cool"
      icon={<CloudDownload className="size-4" />}
      onClick={() => {
        const n = startDownloads(items, qc, { own })
        toast({ message: t('entity.queuedCount', { n }), variant: 'success', durationMs: 2500 })
      }}
    >
      {label ?? t('entity.downloadAll', { n: items.length - sum.done })}
    </Button>
  )
}
