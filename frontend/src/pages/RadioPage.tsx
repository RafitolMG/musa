import { useMemo, useState } from 'react'
import { useLocation, useParams, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw, RotateCcw } from 'lucide-react'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { PickReason } from '@/shared/api/types'
import { CollectionActions, CollectionBody } from '@/features/tracks/CollectionBody'
import { useLibrary } from '@/features/tracks/likes'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { Button, IconButton } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { Notice, RowSkeletons } from '@/shared/ui/Section'
import { useToast } from '@/shared/ui/ToastProvider'

type Seed = { title: string | null; artist: string | null; thumbnail_url: string | null }

const radioQuery = (videoId: string, roll: number) => ({
  queryKey: ['radio', videoId, roll],
  queryFn: () => api.radio(videoId, { external_limit: 20, refresh: roll }),
  staleTime: 10 * 60_000,
})

export default function RadioPage() {
  const t = useT()
  const { videoId = '' } = useParams()
  const location = useLocation()
  const lib = useLibrary()
  const qc = useQueryClient()
  const toast = useToast()
  // The batch is in the address, so "Playing from" opens the one that plays.
  const [params, setParams] = useSearchParams()
  const asked = Number(params.get('roll'))
  const roll = Number.isInteger(asked) && asked > 0 ? asked : 0
  const [rolling, setRolling] = useState(false)
  const feed = useQuery({ ...radioQuery(videoId, roll), placeholderData: (p) => p })
  // The new batch replaces the list only once it's here: a failed one leaves
  // the list as it was.
  const reroll = async () => {
    setRolling(true)
    try {
      await qc.fetchQuery(radioQuery(videoId, roll + 1))
      setParams({ roll: String(roll + 1) }, { replace: true, state: location.state })
    } catch (e) {
      toast({ message: errorText(e), variant: 'err' })
    } finally {
      setRolling(false)
    }
  }
  const busy = rolling || feed.isFetching

  const stateSeed = (location.state as { seed?: Seed } | null)?.seed
  const libSeed = lib.data?.items.find((x) => x.video_id === videoId)
  const seed: Seed | undefined = stateSeed ?? libSeed ?? feed.data?.db.find((d) => d.video_id === videoId)

  const local = useMemo(() => (feed.data?.db ?? []).map(catalogToLibrary), [feed.data])
  const reasons = useMemo(() => new Map((feed.data?.db ?? []).map((d) => [d.video_id, d.reason])), [feed.data])
  const external = feed.data?.external ?? []
  const title = seed?.title ?? t('entity.radio')

  if (feed.isLoading) return <RowSkeletons count={10} />
  if (!feed.data)
    return (
      <Notice tone="error" title={t('common.loadError')} hint={feed.error ? errorText(feed.error) : undefined}>
        <Button icon={<RotateCcw className="size-4" />} busy={feed.isFetching} onClick={() => void feed.refetch()}>
          {t('common.retry')}
        </Button>
      </Notice>
    )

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
              <IconButton label={t('home.reroll')} size="lg" onClick={() => void reroll()} disabled={busy}>
                <RefreshCw className={`size-5 ${busy ? 'animate-spin' : ''}`} />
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
