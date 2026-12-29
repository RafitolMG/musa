import { useMemo } from 'react'
import { Play } from 'lucide-react'
import { playlistRowToLibrary } from '@/shared/lib/libraryItem'
import { Selectable } from '@/features/select/Selectable'
import { usePlayFrom } from '@/features/tracks/play'
import { VirtualTrackList } from '@/features/tracks/VirtualTrackList'
import { useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { Section } from '@/shared/ui/Section'
import { useOffline } from './OfflineProvider'

/**
 * What the user can actually play right now, shown when an online view's fetch
 * fails. Sourced from the on-disk manifest rather than a cached copy of the
 * server's response: a cached catalog would list hundreds of tracks that need
 * the network to stream, which is the same "looks fine, does nothing" trap the
 * rest of this app has been getting wrong. Renders nothing when there is
 * nothing downloaded, so the caller's error message stands alone.
 */
export function OfflineFallback() {
  const t = useT()
  const off = useOffline()
  const playFrom = usePlayFrom()
  const items = useMemo(() => (off.ready ? off.downloadedTracks().map(playlistRowToLibrary) : []), [off])

  if (items.length === 0) return null
  const ctx = { label: t('library.offline'), to: '/library?tab=offline' }

  return (
    <Section
      className="mt-6"
      title={t('library.offline')}
      note={t('common.tracks', { n: items.length })}
      action={
        <Button size="sm" variant="primary" icon={<Play className="size-4 fill-current" />} onClick={() => playFrom(items, 0, ctx)}>
          {t('common.playAll')}
        </Button>
      }
    >
      <Selectable items={items}>
        <VirtualTrackList items={items} onPlay={(i) => playFrom(items, i, ctx)} />
      </Selectable>
    </Section>
  )
}
