import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Film, Search, WifiOff, X } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { SubscriptionVideo, VideoHistoryEntry } from '@/shared/api/types'
import { continueWatching, watchedRatio } from '@/features/video/history'
import { OpenVideoButton } from '@/features/video/OpenVideoButton'
import { ForYouCard, neighbourLink, UndismissButton, useNotInterested, VideoMenu, type VideoMenuRequest } from '@/features/video/NotInterested'
import { VideoRowSkeletons } from '@/features/video/Related'
import { SavedVideoList } from '@/features/video/SavedVideoList'
import { checkSavedVideos, useSavedVideos } from '@/features/video/savedVideos'
import { VideoRow, VideoShelfCard } from '@/features/video/VideoItems'
import { RECOMMENDED_KEY, useClearVideoHistory, useForgetVideo, useVideoHistory } from '@/features/video/watchHistory'
import { savesNatively } from '@/shared/lib/fileSaver'
import { useOnlineStatus } from '@/shared/lib/useOnlineStatus'
import { InviteCard, useInviteHidden } from '@/features/youtube/InviteCard'
import { uploadAge, type AgeUnit } from '@/features/youtube/logic'
import { SUBSCRIPTIONS_KEY, useYoutubeLink } from '@/features/youtube/useYoutube'
import { fmtRelative, useT, type MsgKey, type TFn } from '@/shared/i18n'
import { Button, ButtonLink, IconButton } from '@/shared/ui/Button'
import { ConfirmButton } from '@/shared/ui/ConfirmButton'
import { RetryButton } from '@/shared/ui/LoadError'
import { PullToRefresh } from '@/shared/ui/PullToRefresh'
import { Notice, Section, Shelf, Skeleton } from '@/shared/ui/Section'
import { useToast } from '@/shared/ui/ToastProvider'

const SEARCH = { pathname: '/search', search: '?type=videos' }

/** Vídeos: what you were watching, the new uploads of your channels, what
 *  YouTube suggests from both, what this device saved and the history. */
export default function VideosPage() {
  const t = useT()
  const toast = useToast()
  const online = useOnlineStatus()
  const native = savesNatively()
  const saved = useSavedVideos()
  const history = useVideoHistory()
  const items = history.items
  const link = useYoutubeLink()
  // Revoked too: what was read keeps shaping the zone.
  const linked = !!link.data?.linked
  const syncing = linked && link.data?.state === 'syncing'
  const [inviteHidden, hideInvite] = useInviteHidden()
  const subscriptions = useQuery({
    queryKey: SUBSCRIPTIONS_KEY,
    queryFn: () => api.videoSubscriptions(30),
    enabled: linked,
    refetchOnMount: 'always',
    networkMode: 'always',
  })
  // Built from the history and, once linked, from the account.
  const personal = items.length > 0 || linked
  const recommended = useQuery({
    queryKey: RECOMMENDED_KEY,
    queryFn: () => api.videoRecommended(24),
    enabled: personal,
    // Asked again each time the tab opens: the server fills it in over a few
    // calls, so a first answer may be short.
    refetchOnMount: 'always',
    refetchInterval: (q) =>
      q.state.status === 'success' && q.state.dataUpdateCount < 3 && q.state.data!.items.length < 12 ? 4000 : false,
    networkMode: 'always',
  })
  const { gone, dismiss, forget } = useNotInterested()
  const [menu, setMenu] = useState<VideoMenuRequest | null>(null)

  const byId = useMemo(() => new Map(items.map((e) => [e.video_id, e])), [items])
  const watched = (id: string) => {
    const e = byId.get(id)
    return e ? watchedRatio(e) || undefined : undefined
  }
  const going = useMemo(() => continueWatching(items), [items])
  const forYou = useMemo(() => (recommended.data?.items ?? []).filter((v) => !gone.has(v.video_id)), [recommended.data, gone])
  const dismissed = recommended.data?.dismissed ?? 0
  const uploads = subscriptions.data?.items ?? []

  const refresh = () => {
    void history.refetch()
    void link.refetch()
    if (linked) void subscriptions.refetch()
    if (personal) void recommended.refetch()
    if (native) void checkSavedVideos()
  }

  const failed = history.isError && !history.data
  // Linked, synced, and still nothing anywhere.
  const linkedEmpty = linked && !syncing && subscriptions.isSuccess && recommended.isSuccess && uploads.length === 0 && forYou.length === 0 && dismissed === 0
  const empty = history.isSuccess && items.length === 0 && saved.length === 0 && (!linked || linkedEmpty)
  const showUploads = linked && (subscriptions.isPending || uploads.length > 0 || syncing)
  const showInvite = !!link.data?.available && !linked && !inviteHidden && online

  const notInterested = (req: VideoMenuRequest) => {
    const next = neighbourLink(req.card)
    setMenu(null)
    dismiss(req.v)
    // The menu hands the focus back to a card that's no longer there: it goes
    // on to the next one rather than to the top of the page.
    requestAnimationFrame(() => {
      const now = document.activeElement
      if (!now || now === document.body) next?.focus({ preventScroll: true })
    })
  }

  return (
    <PullToRefresh onRefresh={refresh} busy={history.isFetching || recommended.isFetching || subscriptions.isFetching}>
      <div className="mb-5 mt-1 flex items-center gap-3 md:mt-0">
        <h1 className="page-title flex-1 text-3xl sm:text-4xl">{t('nav.videos')}</h1>
        <Link
          to={SEARCH}
          state={{ focus: true }}
          aria-label={t('videos.search')}
          title={t('videos.search')}
          className="focus-vis inline-flex size-10 shrink-0 items-center justify-center rounded-sm border border-border text-ink-mid transition hover:border-cool/70 hover:text-cool"
        >
          <Search className="size-5" />
        </Link>
      </div>

      {empty ? (
        <div className={showInvite ? 'mb-9' : ''}>
          <Notice icon={<Film className="size-6" />} title={t('videos.empty')} hint={t('videos.emptyHint')}>
            <ButtonLink to={SEARCH} state={{ focus: true }} variant="primary" icon={<Search className="size-4" />}>
              {t('videos.search')}
            </ButtonLink>
            {!native && <OpenVideoButton />}
          </Notice>
        </div>
      ) : failed ? (
        <div className="mb-9">
          {online ? (
            <Notice tone="error" title={t('common.loadError')}>
              <RetryButton onRetry={() => void history.refetch()} />
            </Notice>
          ) : saved.length === 0 ? (
            <Notice icon={<WifiOff className="size-6" />} title={t('shell.offline')} />
          ) : null}
        </div>
      ) : null}

      {history.isPending && (
        <Section title={t('videos.continue')}>
          <Shelf>
            <WideSkeletons />
          </Shelf>
        </Section>
      )}

      {going.length > 0 && (
        <Section title={t('videos.continue')}>
          <Shelf>
            {going.map((v) => (
              <VideoShelfCard key={v.video_id} v={v} watched={watchedRatio(v)} />
            ))}
          </Shelf>
        </Section>
      )}

      {showUploads ? (
        <Section title={t('videos.subscriptions')}>
          <Shelf>
            {uploads.length === 0 ? (
              <WideSkeletons />
            ) : (
              uploads.map((v) => <VideoShelfCard key={v.video_id} v={v} watched={watched(v.video_id)} meta={<UploadMeta v={v} t={t} />} />)
            )}
          </Shelf>
        </Section>
      ) : showInvite ? (
        <Section title={t('videos.subscriptions')}>
          <Shelf>
            <InviteCard
              onHide={() => {
                hideInvite()
                toast({ message: t('videos.inviteHidden') })
              }}
            />
          </Shelf>
        </Section>
      ) : null}

      {/* With every card turned down it stays, for the way back. */}
      {personal && (recommended.isPending || forYou.length > 0 || dismissed > 0) && (
        <Section
          title={t('videos.forYou')}
          note={!recommended.isPending && forYou.length === 0 ? t('videos.allDismissed') : undefined}
          action={<UndismissButton count={dismissed} onCleared={forget} />}
        >
          {recommended.isPending ? (
            <Shelf>
              <WideSkeletons />
            </Shelf>
          ) : (
            forYou.length > 0 && (
              <Shelf>
                {forYou.map((v) => (
                  <ForYouCard key={v.video_id} v={v} watched={watched(v.video_id)} open={menu?.v.video_id === v.video_id} onMenu={setMenu} />
                ))}
              </Shelf>
            )
          )}
        </Section>
      )}
      {menu && <VideoMenu req={menu} onClose={() => setMenu(null)} onDismiss={() => notInterested(menu)} />}

      {native
        ? saved.length > 0 && (
            <Section title={t('videos.saved')}>
              <SavedVideoList list={saved} watched={watched} />
            </Section>
          )
        : !empty && (
            <Section title={t('videos.saved')} note={t('video.webFolder')} action={<OpenVideoButton />}>
              {null}
            </Section>
          )}

      {history.isPending ? (
        <Section title={t('videos.history')}>
          <VideoRowSkeletons count={4} />
        </Section>
      ) : (
        items.length > 0 && (
          <HistorySection
            items={items}
            more={history.hasNextPage}
            loadingMore={history.isFetchingNextPage}
            onMore={() => void history.fetchNextPage()}
          />
        )
      )}
    </PullToRefresh>
  )
}

function HistorySection({
  items,
  more,
  loadingMore,
  onMore,
}: {
  items: VideoHistoryEntry[]
  more: boolean
  loadingMore: boolean
  onMore: () => void
}) {
  const t = useT()
  const toast = useToast()
  const forget = useForgetVideo()
  const clear = useClearVideoHistory()
  return (
    <Section
      title={t('videos.history')}
      action={
        <ConfirmButton
          text
          label={t('videos.clearHistory')}
          confirmLabel={t('videos.clearHistory')}
          onConfirm={() => clear().catch(() => toast({ message: t('videos.clearFailed'), variant: 'err' }))}
        />
      }
    >
      <ul className="-mx-2 flex flex-col gap-1">
        {items.map((e) => (
          <VideoRow
            key={e.video_id}
            v={e}
            watched={watchedRatio(e) || undefined}
            meta={
              <>
                {e.channel}
                <span className="text-ink-lo/80">
                  {e.channel ? ' · ' : ''}
                  {fmtRelative(e.watched_at)}
                </span>
              </>
            }
            actions={
              <IconButton
                label={`${t('videos.forget')}: ${e.title}`}
                onClick={() => forget(e.video_id).catch(() => toast({ message: t('videos.forgetFailed'), variant: 'err' }))}
              >
                <X className="size-[18px]" />
              </IconButton>
            }
          />
        ))}
      </ul>
      {more && (
        <div className="mt-4 flex justify-center">
          <Button size="sm" onClick={onMore} busy={loadingMore}>
            {t('common.showMore')}
          </Button>
        </div>
      )}
    </Section>
  )
}

const AGE: Record<AgeUnit, MsgKey> = {
  now: 'age.now',
  min: 'age.min',
  h: 'age.h',
  d: 'age.d',
  wk: 'age.wk',
  mo: 'age.mo',
  yr: 'age.yr',
}

/** The channel and how long ago it went up; the channel gives way first. */
function UploadMeta({ v, t }: { v: SubscriptionVideo; t: TFn }) {
  const age = uploadAge(v.published_at)
  return (
    <span className="flex min-w-0">
      {v.channel && <span className="truncate">{v.channel}</span>}
      {age && (
        <span className="shrink-0 whitespace-pre text-ink-lo/80">
          {v.channel ? ' · ' : ''}
          {t(AGE[age.unit], { n: age.n })}
        </span>
      )}
    </span>
  )
}

function WideSkeletons() {
  return (
    <>
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="media-card-w is-wide" aria-hidden>
          <Skeleton className="aspect-video w-full" />
          <Skeleton className="mt-2 h-3.5 w-3/4" />
          <Skeleton className="mt-1.5 h-3 w-1/2" />
        </div>
      ))}
    </>
  )
}
