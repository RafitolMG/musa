import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CloudDownload, Search, Trash2 } from 'lucide-react'
import { api } from '@/shared/api/client'
import { type JobStatus } from '@/shared/api/types'
import { JobItem, isActive } from '@/features/queue/JobItem'
import { useJobs } from '@/shared/api/useJobs'
import { useT } from '@/shared/i18n'
import { Button, ButtonLink } from '@/shared/ui/Button'
import { Chips, Notice, RowSkeletons } from '@/shared/ui/Section'
import { useToast } from '@/shared/ui/ToastProvider'

type Filter = 'all' | 'active' | 'done' | 'failed'

const isFailed = (s: JobStatus) => s === 'error' || s === 'interrupted'

export default function DownloadsPage() {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const [filter, setFilter] = useState<Filter>('all')
  const jobs = useJobs({ refetchInterval: 5_000 })
  const list = jobs.data ?? []

  const counts = useMemo(
    () => ({
      active: list.filter((j) => isActive(j.status)).length,
      done: list.filter((j) => j.status === 'done').length,
      failed: list.filter((j) => isFailed(j.status)).length,
    }),
    [list],
  )
  const shown = list.filter((j) =>
    filter === 'all' ? true : filter === 'active' ? isActive(j.status) : filter === 'done' ? j.status === 'done' : isFailed(j.status),
  )

  const clear = useMutation({
    mutationFn: async () => {
      for (const j of list.filter((x) => x.status === 'done' || x.status === 'cancelled')) await api.delete(j.id)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['jobs'] }),
    onError: () => toast({ message: t('common.error'), variant: 'err' }),
  })

  return (
    <div>
      <div className="mb-4 flex items-center gap-3">
        <h1 className="page-title flex-1 text-3xl sm:text-4xl">{t('downloads.title')}</h1>
        {counts.done > 0 && (
          <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} busy={clear.isPending} onClick={() => clear.mutate()}>
            {t('downloads.clearFinished')}
          </Button>
        )}
      </div>
      <Chips<Filter>
        className="mb-5"
        label={t('downloads.title')}
        value={filter}
        onChange={setFilter}
        options={[
          { value: 'all', label: t('downloads.all') },
          { value: 'active', label: t('downloads.active'), count: counts.active || undefined },
          { value: 'done', label: t('downloads.done') },
          { value: 'failed', label: t('downloads.failed'), count: counts.failed || undefined },
        ]}
      />

      {jobs.isLoading ? (
        <RowSkeletons count={6} />
      ) : jobs.isError && list.length === 0 ? (
        <Notice tone="error" title={t('common.loadError')} />
      ) : shown.length === 0 && list.length > 0 && filter !== 'all' ? (
        <Notice
          icon={<CloudDownload className="size-6" />}
          title={t(filter === 'active' ? 'downloads.noneActive' : filter === 'done' ? 'downloads.noneDone' : 'downloads.noneFailed')}
        />
      ) : shown.length === 0 ? (
        <Notice icon={<CloudDownload className="size-6" />} title={t('downloads.empty')}>
          <ButtonLink to="/search" variant="primary" icon={<Search className="size-4" />}>
            {t('nav.search')}
          </ButtonLink>
        </Notice>
      ) : (
        <ul className="flex flex-col gap-2">
          {shown.map((j) => (
            <JobItem key={j.id} job={j} />
          ))}
        </ul>
      )}
    </div>
  )
}
