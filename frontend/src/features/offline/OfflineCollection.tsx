import { useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import type { PlaylistTrackRow } from '@/shared/api/types'
import { PlaylistArt, collageCovers } from '@/features/playlists/PlaylistArt'
import { Selectable } from '@/features/select/Selectable'
import { CollectionActions } from '@/features/tracks/CollectionBody'
import { pageNow, usePlayFrom } from '@/features/tracks/play'
import { VirtualTrackList } from '@/features/tracks/VirtualTrackList'
import { playlistRowToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { OfflineDownloadButton } from './OfflineDownloadButton'
import { offlineIndex } from './offlineIndex'
import { useOffline } from './OfflineProvider'

const localCover = (t: PlaylistTrackRow) => offlineIndex.getCover(t.video_id) ?? t.thumbnail_url

/** A playlist or album as saved on the device, for when its page can't be
 *  had from the server. An album shows its first song's cover, as in the
 *  Offline tab. */
export function OfflineCollection({ id, name, tracks, album = false }: { id: string; name: string; tracks: PlaylistTrackRow[]; album?: boolean }) {
  const t = useT()
  const off = useOffline()
  const navigate = useNavigate()
  const playFrom = usePlayFrom()
  const items = useMemo(() => tracks.map(playlistRowToLibrary), [tracks])
  const ctx = { label: name, kind: album ? 'album' : 'playlist' }
  const covers = collageCovers(tracks, localCover)
  return (
    <div>
      <EntityHeader
        accent="cool"
        art={
          album ? (
            <Cover src={covers[0] ?? null} size="lg" eager />
          ) : (
            <PlaylistArt cover={off.savedCover(id)} covers={covers} size="lg" eager fallback={<Cover src={null} size="lg" />} />
          )
        }
        kicker={t('library.offline')}
        title={name}
        meta={[t('common.tracks', { n: tracks.length })]}
        actions={
          <CollectionActions
            local={items}
            external={[]}
            ctx={ctx}
            extra={<OfflineDownloadButton id={id} name={name} tracks={tracks} onRemoved={() => navigate('/library?tab=offline', { replace: true })} />}
          />
        }
      />
      <Selectable items={items}>
        <VirtualTrackList items={items} onPlay={(i) => playFrom(items, i, { ...ctx, to: pageNow() })} />
      </Selectable>
    </div>
  )
}
