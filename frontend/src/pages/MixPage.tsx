import { useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Sparkles } from 'lucide-react'
import { mixQueue, mixText } from '@/features/catalog/lib'
import { dailyMixesQuery } from '@/features/catalog/queries'
import { CollectionActions, CollectionBody } from '@/features/tracks/CollectionBody'
import { useDurationText } from '@/features/tracks/play'
import type { DailyMixesResponse } from '@/shared/api/types'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { ButtonLink } from '@/shared/ui/Button'
import { CoverCollage } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { Notice, RowSkeletons } from '@/shared/ui/Section'

export default function MixPage() {
  const t = useT()
  const { id = '' } = useParams()
  const qc = useQueryClient()
  const duration = useDurationText()
  // Watch the lineup this mix came from (home may have rerolled since), so a
  // download refreshes it and the cache keeps it while the page is open. A
  // cold deep link loads today's.
  const [roll] = useState(() => rollOf(qc, id))
  const lineup = useQuery(dailyMixesQuery(roll))
  const found = lineup.data?.mixes.find((m) => m.id === id)
  const last = useRef(found)
  if (found) last.current = found
  const mix = found ?? last.current
  const local = useMemo(() => (mix?.tracks ?? []).map(catalogToLibrary), [mix])
  const queue = useMemo(() => (mix ? mixQueue(mix) : []), [mix])

  if (!mix && lineup.isLoading) return <RowSkeletons count={10} />
  if (!mix)
    return (
      <Notice icon={<Sparkles className="size-6" />} title={t('mix.notFound')} hint={t('mix.notFoundHint')}>
        <ButtonLink to="/" variant="primary">
          {t('common.backHome')}
        </ButtonLink>
      </Notice>
    )

  const { title, subtitle } = mixText(mix, t)
  const ctx = { label: title, kind: 'mix' }
  return (
    <div>
      <EntityHeader
        accent={mix.accent}
        art={<CoverCollage urls={mix.cover_urls.length ? mix.cover_urls : local.map((x) => x.thumbnail_url)} size="lg" />}
        // "Mix diario N" already says it
        kicker={mix.kind === 'cluster' ? undefined : t('entity.mix')}
        title={title}
        description={subtitle}
        meta={[
          local.length ? t('common.tracks', { n: local.length }) : null,
          duration(local.map((x) => x.duration_sec)),
          mix.external.length ? <span className="text-cool">{t('mix.toDiscover', { n: mix.external.length })}</span> : null,
        ]}
        actions={<CollectionActions local={local} external={mix.external} ctx={ctx} own={false} queue={queue} />}
      />
      <CollectionBody local={local} external={mix.external} ctx={ctx} own={false} externalTitle={t('radio.toDownload')} />
    </div>
  )
}

/** The cached daily-mixes lineup that holds this mix, by its reroll number. */
function rollOf(qc: QueryClient, id: string): number {
  for (const [key, data] of qc.getQueriesData<DailyMixesResponse>({ queryKey: ['daily-mixes'] })) {
    if (data?.mixes.some((m) => m.id === id) && typeof key[1] === 'number') return key[1]
  }
  return 0
}
