import { useMemo, useState } from 'react'
import { useLocation, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { PickReason } from '@/shared/api/types'
import { CollectionActions, CollectionBody } from '@/features/tracks/CollectionBody'
import { useLibrary } from '@/features/tracks/likes'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { IconButton } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { Notice, RowSkeletons } from '@/shared/ui/Section'

type Seed = { title: string | null; artist: string | null; thumbnail_url: string | null }

export default function RadioPage() {
  const t = useT()
  const { videoId = '' } = useParams()
  const location = useLocation()
  const lib = useLibrary()
  const [roll, setRoll] = useState(0)
  const feed = useQuery({
    queryKey: ['radio', videoId, roll],
    queryFn: () => api.radio(videoId, { external_limit: 20, refresh: roll }),
    staleTime: 10 * 60_000,
    placeholderData: (p) => p,
  })

  const stateSeed = (location.state as { seed?: Seed } | null)?.seed
  const libSeed = lib.data?.items.find((x) => x.video_id === videoId)
  const seed: Seed | undefined = stateSeed ?? libSeed ?? feed.data?.db.find((d) => d.video_id === videoId)

  const local = useMemo(() => (feed.data?.db ?? []).map(catalogToLibrary), [feed.data])
  const reasons = useMemo(() => new Map((feed.data?.db ?? []).map((d) => [d.video_id, d.reason])), [feed.data])
  const external = feed.data?.external ?? []
  const title = seed?.title ?? t('entity.radio')

  if (feed.isLoading) return <RowSkeletons count={10} />
  if (feed.isError) return <Notice tone="error" title={t('common.loadError')} hint={errorText(feed.error)} />

  const ctx = { label: t('radio.title', { title }), kind: 'radio' }
  return (
    <div>
      <EntityHeader
        accent="cool"
        art={
          <div className="relative">
            <Cover src={seed?.thumbnail_url ?? local[0]?.thumbnail_url} size="lg" eager />
            <span className="radio-badge">{t('entity.radio')}</span>
          </div>
        }
        title={title}
        description={seed?.artist ? t('radio.basedOn', { artist: seed.artist }) : undefined}
        meta={[t('common.tracks', { n: local.length }), external.length ? <span className="text-cool">{t('mix.toDiscover', { n: external.length })}</span> : null]}
        actions={
          <CollectionActions
            local={local}
            external={external}
            ctx={ctx}
            own={false}
            extra={
              <IconButton label={t('home.reroll')} size="lg" onClick={() => setRoll((r) => r + 1)} disabled={feed.isFetching}>
                <RefreshCw className={`size-5 ${feed.isFetching ? 'animate-spin' : ''}`} />
              </IconButton>
            }
          />
        }
      />
      <CollectionBody
        local={local}
        external={external}
        ctx={ctx}
        own={false}
        externalTitle={t('radio.toDownload')}
        subtitle={(it) => {
          const r = reasons.get(it.video_id) as PickReason | undefined
          return (
            <>
              {it.artist ?? t('common.unknownArtist')}
              {/* Every song here is radio: only the other reasons are news. */}
              {r && r !== 'radio' && <span className={`reason-tag is-${r}`}>{t(`radio.reason.${r}`)}</span>}
            </>
          )
        }}
      />
    </div>
  )
}
