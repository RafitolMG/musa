import { useMemo, useState } from 'react'
import { Ellipsis, Heart, ListChecks, Search } from 'lucide-react'
import { OfflineDownloadButton } from '@/features/offline/OfflineDownloadButton'
import { OfflineFallback } from '@/features/offline/OfflineFallback'
import { useOffline } from '@/features/offline/OfflineProvider'
import { SelectList } from '@/features/select/Selectable'
import { useSelectable } from '@/features/select/selection'
import { CollectionActions } from '@/features/tracks/CollectionBody'
import { useLibrary } from '@/features/tracks/likes'
import { useCollectionPlayback, useDurationText, usePlayFrom } from '@/features/tracks/play'
import { VirtualTrackList } from '@/features/tracks/VirtualTrackList'
import { libraryToPlaylistRow, playlistRowToLibrary } from '@/shared/lib/libraryItem'
import { useDebounced } from '@/shared/lib/useDebounced'
import { useT } from '@/shared/i18n'
import { FilterField } from '@/shared/ui/FilterField'
import { ButtonLink, IconButton } from '@/shared/ui/Button'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { withGlyphs } from '@/shared/ui/InlineGlyphs'
import { Menu, MenuItem, type Anchor } from '@/shared/ui/Overlay'
import { Chips, Notice, RowSkeletons } from '@/shared/ui/Section'

type Sort = 'recent' | 'title' | 'artist'
const fold = (s: string | null | undefined) =>
  (s ?? '')
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')

export default function LikedSongsPage() {
  const t = useT()
  const lib = useLibrary()
  const off = useOffline()
  const playFrom = usePlayFrom()
  const duration = useDurationText()
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<Sort>(() => (localStorage.getItem('ytdl.liked.sort') as Sort) || 'recent')
  const f = fold(useDebounced(filter.trim(), 150))

  // No list from the server (no connection, or none since the app opened
  // without one): the copy saved on the phone stands in for it. Not while the
  // first answer is on its way with a connection, to not show one list and
  // then the other.
  const asking = lib.isFetching && !lib.isError && navigator.onLine !== false
  const saved = useMemo(
    () => (lib.data || asking ? null : off.offlineTracksFor('liked').map(playlistRowToLibrary)),
    [lib.data, asking, off],
  )
  const onDevice = !!saved?.length
  const items = useMemo(() => lib.data?.items ?? saved ?? [], [lib.data, saved])
  const sorted = useMemo(() => {
    const out = [...items]
    if (sort === 'title') out.sort((a, b) => (a.title ?? '').localeCompare(b.title ?? '', undefined, { sensitivity: 'base' }))
    else if (sort === 'artist') out.sort((a, b) => (a.artist ?? '').localeCompare(b.artist ?? '', undefined, { sensitivity: 'base' }))
    else out.sort((a, b) => (b.added_at ?? '').localeCompare(a.added_at ?? ''))
    return out
  }, [items, sort])
  const shown = useMemo(() => (f ? sorted.filter((x) => fold(`${x.title} ${x.artist} ${x.album ?? ''}`).includes(f)) : sorted), [sorted, f])
  const select = useSelectable({ items: sorted, shown })
  const [menu, setMenu] = useState<Anchor | null>(null)
  const pb = useCollectionPlayback(shown)
  const ctx = { label: t('playlist.liked'), kind: 'liked' }
  const offlineRows = useMemo(() => items.map((x, i) => libraryToPlaylistRow(x, i)), [items])

  const pickSort = (s: Sort) => {
    setSort(s)
    localStorage.setItem('ytdl.liked.sort', s)
  }

  return (
    <div>
      <EntityHeader
        accent="voice"
        art={
          <div className="liked-tile aspect-square rounded-md flex items-center justify-center">
            <Heart className="size-20 fill-current drop-shadow-[0_0_18px_rgba(255,255,255,0.35)]" />
          </div>
        }
        kicker={t('entity.playlist')}
        title={t('playlist.liked')}
        meta={[t('common.tracks', { n: items.length }), duration(items.map((x) => x.duration_sec))]}
        actions={
          items.length > 0 ? (
            <>
              <CollectionActions local={shown} external={[]} ctx={ctx} extra={<OfflineDownloadButton id="liked" name={t('playlist.liked')} tracks={offlineRows} />} />
              <IconButton label={t('common.more')} size="lg" onClick={(e) => setMenu(e.currentTarget.getBoundingClientRect())}>
                <Ellipsis className="size-6" />
              </IconButton>
            </>
          ) : undefined
        }
      />

      {menu && (
        <Menu anchor={menu} title={t('playlist.liked')} onClose={() => setMenu(null)}>
          <MenuItem icon={<ListChecks />} onClick={() => (setMenu(null), select.start())}>
            {t('select.songs')}
          </MenuItem>
        </Menu>
      )}

      {items.length > 0 && (
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
          <FilterField value={filter} onChange={setFilter} placeholder={t('playlist.filter')} label={t('playlist.filter')} />
          <Chips<Sort>
            label={t('library.sort')}
            value={sort}
            onChange={pickSort}
            options={[
              { value: 'recent', label: t('library.sort.recent') },
              { value: 'title', label: t('library.sort.title') },
              { value: 'artist', label: t('library.sort.artist') },
            ]}
          />
        </div>
      )}

      {lib.isLoading && !onDevice ? (
        <RowSkeletons count={12} />
      ) : !lib.data && !onDevice ? (
        <>
          <Notice tone="error" title={t('common.loadError')} />
          <OfflineFallback />
        </>
      ) : items.length === 0 ? (
        <Notice icon={<Heart className="size-6" />} title={t('playlist.likedEmpty')} hint={withGlyphs(t('playlist.emptyHint'))}>
          <ButtonLink to="/search" variant="primary" icon={<Search className="size-4" />}>
            {t('nav.search')}
          </ButtonLink>
        </Notice>
      ) : shown.length === 0 ? (
        <Notice title={t('search.noResults', { q: filter })} />
      ) : (
        <SelectList scope={select}>
          <VirtualTrackList items={shown} onPlay={(i) => playFrom(shown, i, { ...ctx, to: pb.here })} rowProps={() => ({ owned: true })} />
        </SelectList>
      )}
    </div>
  )
}
