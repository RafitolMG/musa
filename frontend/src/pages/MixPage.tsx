import { useMemo } from 'react'
import { useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Sparkles } from 'lucide-react'
import { mixText } from '@/features/catalog/lib'
import { dailyMixesQuery, findCachedMix } from '@/features/catalog/queries'
import { CollectionActions, CollectionBody } from '@/features/tracks/CollectionBody'
import { useDurationText } from '@/features/tracks/play'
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
  const cached = findCachedMix(qc, id)
  const fresh = useQuery({ ...dailyMixesQuery(0), enabled: !cached })
  const mix = cached ?? fresh.data?.mixes.find((m) => m.id === id)
  const local = useMemo(() => (mix?.tracks ?? []).map(catalogToLibrary), [mix])

  if (!mix && fresh.isLoading) return <RowSkeletons count={10} />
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
        actions={<CollectionActions local={local} external={mix.external} ctx={ctx} own={false} />}
      />
      <CollectionBody local={local} external={mix.external} ctx={ctx} own={false} externalTitle={t('radio.toDownload')} />
    </div>
  )
}
