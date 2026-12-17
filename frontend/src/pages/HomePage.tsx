import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FileUp, RefreshCw, Search } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { DailyMix } from '@/shared/api/types'
import { useAuth } from '@/features/auth/AuthProvider'
import { activityQuery, dailyMixesQuery, exploreQuery, recentQuery, statsQuery } from '@/features/catalog/queries'
import { YourGenres } from '@/features/explore/ExploreSections'
import { mixQueue, mixText, toPreviewItem } from '@/features/catalog/lib'
import { ArtistCard, MixCard, QuickTile, RemoteTrackCard, TrackCard } from '@/features/tracks/cards'
import { TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { playlistPath } from '@/features/tracks/links'
import { usePlayFrom } from '@/features/tracks/play'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { fmtNumber, fmtRelative, useT } from '@/shared/i18n'
import { ButtonLink, IconButton } from '@/shared/ui/Button'
import { CardSkeletons, Notice, Section, Shelf } from '@/shared/ui/Section'
import { PullToRefresh } from '@/shared/ui/PullToRefresh'

function greetingKey() {
  const h = new Date().getHours()
  return h >= 6 && h < 13 ? 'home.morning' : h >= 13 && h < 21 ? 'home.afternoon' : 'home.evening'
}

export default function HomePage() {
  const t = useT()
  const { user } = useAuth()
  const playFrom = usePlayFrom()
  const [mixRoll, setMixRoll] = useState(0)
  const [suggestRoll, setSuggestRoll] = useState(0)

  const recent = useQuery(recentQuery)
  const mixes = useQuery(dailyMixesQuery(mixRoll))
  const stats = useQuery(statsQuery)
  const explore = useQuery(exploreQuery)
  const activity = useQuery(activityQuery)
  const playlists = useQuery({
    queryKey: ['playlists', 'mine'],
    queryFn: () => api.playlists({ owner: 'me' }),
    staleTime: 60_000,
  })
  const suggestions = useQuery({
    queryKey: ['catalog-suggestions', suggestRoll],
    queryFn: () => api.suggestions({ limit: 18, refresh: suggestRoll }),
    staleTime: 5 * 60_000,
    placeholderData: (prev) => prev,
  })

  const recentItems = useMemo(() => (recent.data?.items ?? []).map(catalogToLibrary), [recent.data])
  const topItems = useMemo(() => (stats.data?.top_tracks ?? []).map(catalogToLibrary), [stats.data])
  const suggestedItems = useMemo(() => (suggestions.data?.external ?? []).map(toPreviewItem), [suggestions.data])
  const activityItems = activity.data?.items ?? []
  const mine = (playlists.data?.items ?? [])
    .filter((p) => p.is_owner)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))

  const playMix = (mix: DailyMix) => {
    playFrom(mixQueue(mix), 0, { label: mixText(mix, t).title, to: `/mixes/${encodeURIComponent(mix.id)}`, kind: 'mix' })
  }

  const isNew =
    recent.isSuccess && recentItems.length === 0 && (stats.data?.totals.listens ?? 0) === 0 && mine.length === 0
  const someFailed = recent.isError || mixes.isError
  const showMixes = mixes.isLoading || (mixes.data?.mixes.length ?? 0) > 0
  const rerollMixes = () => setMixRoll((r) => r + 1)

  return (
    // Pulling the page down does what the mixes' button does.
    <PullToRefresh onRefresh={rerollMixes} busy={mixes.isFetching} disabled={!showMixes}>
      <h1 className="page-title mb-5 mt-1 text-3xl sm:text-4xl md:mt-0">
        {t(greetingKey())}
        {user ? <span className="text-ink-mid">, {user.name || user.username}</span> : null}
      </h1>

      {someFailed && <p className="mb-4 text-sm text-crit">{t('home.someFailed')}</p>}

      <div className="mb-9 grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-3 xl:grid-cols-4">
        <QuickTile label={t('playlist.liked')} liked to="/playlists/liked" />
        {mine.slice(0, 5).map((p) => (
          <QuickTile key={p.id} label={p.name} art={p.cover_url} covers={p.cover_urls} to={playlistPath(p.id)} />
        ))}
        {(mixes.data?.mixes ?? []).slice(0, Math.max(0, 7 - Math.min(5, mine.length))).map((m) => (
          <QuickTile
            key={m.id}
            label={mixText(m, t).title}
            art={m.cover_urls[0] ?? m.tracks[0]?.thumbnail_url}
            to={`/mixes/${encodeURIComponent(m.id)}`}
            onPlay={() => playMix(m)}
          />
        ))}
      </div>

      {isNew && (
        <Notice title={t('home.emptyTitle')} hint={t('home.emptyHint')}>
          <ButtonLink to="/search" variant="primary" icon={<Search className="size-4" />}>
            {t('home.emptySearch')}
          </ButtonLink>
          <ButtonLink to="/import" variant="cool" icon={<FileUp className="size-4" />}>
            {t('home.emptyImport')}
          </ButtonLink>
        </Notice>
      )}

      {recentItems.length > 0 && (
        <Section title={t('home.recent')}>
          <Shelf>
            {recentItems.map((it, i) => (
              <TrackCard
                key={`${it.video_id}/${it.codec}/${it.bitrate}`}
                track={it}
                onPlay={() => playFrom(recentItems, i, { label: t('home.recent'), to: '/' })}
              />
            ))}
          </Shelf>
        </Section>
      )}

      {showMixes && (
        <Section
          title={mixes.data?.personalized === false ? t('home.mixesGeneric') : t('home.mixes')}
          action={
            <IconButton label={t('home.reroll')} onClick={rerollMixes} disabled={mixes.isFetching}>
              <RefreshCw className={`size-[18px] ${mixes.isFetching ? 'animate-spin' : ''}`} />
            </IconButton>
          }
        >
          <Shelf>
            {mixes.isLoading ? <CardSkeletons /> : mixes.data!.mixes.map((m) => <MixCard key={m.id} mix={m} onPlay={() => playMix(m)} />)}
          </Shelf>
        </Section>
      )}

      {(stats.data?.top_artists.length ?? 0) > 0 && (
        <Section title={t('home.topArtists')}>
          <Shelf>
            {stats.data!.top_artists.map((a) => (
              <ArtistCard
                key={a.artist}
                name={a.artist}
                subtitle={t('stats.min', { n: fmtNumber(a.minutes) })}
              />
            ))}
          </Shelf>
        </Section>
      )}

      {topItems.length > 0 && (
        <Section title={t('home.top')} to="/stats">
          <Shelf>
            {topItems.map((it, i) => (
              <TrackCard
                key={`${it.video_id}/${it.codec}/${it.bitrate}`}
                track={it}
                onPlay={() => playFrom(topItems, i, { label: t('home.top'), to: '/stats' })}
              />
            ))}
          </Shelf>
        </Section>
      )}

      {(suggestions.isLoading || (suggestions.data?.external.length ?? 0) > 0) && (
        <Section
          title={t('home.suggestions')}
          note={t('home.suggestionsNote')}
          action={
            <IconButton label={t('home.reroll')} onClick={() => setSuggestRoll((r) => r + 1)} disabled={suggestions.isFetching}>
              <RefreshCw className={`size-[18px] ${suggestions.isFetching ? 'animate-spin' : ''}`} />
            </IconButton>
          }
        >
          <Shelf>
            {suggestions.isLoading ? (
              <CardSkeletons />
            ) : (
              suggestions.data!.external.map((e, i) => (
                <RemoteTrackCard
                  key={e.video_id}
                  item={e}
                  onPlay={() => playFrom(suggestedItems, i, { label: t('home.suggestions'), to: '/' })}
                />
              ))
            )}
          </Shelf>
        </Section>
      )}

      <YourGenres data={explore.data} to="/search" />

      {activityItems.length > 0 && (
        <Section title={t('home.activity')}>
          <TrackList>
            {activityItems.map((a, i) => {
              const item = {
                ...a,
                added_at: a.added_at,
                source_playlist_title: null,
              }
              const all = activityItems.map((x) => ({ ...x, source_playlist_title: null }))
              return (
                <TrackRow
                  key={`${a.video_id}/${a.added_at}/${i}`}
                  track={item}
                  onPlay={() => playFrom(all, i, { label: t('home.activity'), to: '/' })}
                  subtitle={
                    <>
                      {a.artist ?? t('common.unknownArtist')}
                      <span className="text-ink-lo/80">
                        {' · '}
                        {a.username ? t('home.activityBy', { user: a.username }) : ''} {fmtRelative(a.added_at)}
                      </span>
                    </>
                  }
                />
              )
            })}
          </TrackList>
        </Section>
      )}
    </PullToRefresh>
  )
}
