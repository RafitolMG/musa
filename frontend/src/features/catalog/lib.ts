import type { CatalogAccent, DailyMix, ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import type { TFn } from '@/shared/i18n'
import { catalogToLibrary } from '@/shared/lib/libraryItem'

/** Map an external (undownloaded) candidate to a player item that streams via
 * the preview proxy. The sentinel codec 'preview' tells the player to use
 * /api/preview/{id} instead of the library stream. */
export function toPreviewItem(e: ExternalCatalogItem): LibraryItem {
  return {
    video_id: e.video_id,
    codec: 'preview',
    bitrate: '0',
    title: e.title,
    artist: e.artist,
    duration_sec: e.duration_sec,
    thumbnail_url: e.thumbnail_url,
    source_url: e.source_url,
    file_size: null,
    added_at: '',
    source_playlist_title: null,
  }
}

/** A plain YouTube video played as a preview. It isn't a song, so hearing it
 *  doesn't keep it in the catalog. */
export function toVideoPreviewItem(e: ExternalCatalogItem): LibraryItem {
  return { ...toPreviewItem(e), no_keep: true }
}

/** What playing a mix plays: its downloaded songs, then the ones still on
 *  YouTube Music as previews, in the order the mix's page lists them. */
export function mixQueue(mix: DailyMix): LibraryItem[] {
  return [...mix.tracks.map(catalogToLibrary), ...mix.external.map(toPreviewItem)]
}

// Accent → literal Tailwind classes (kept whole so the JIT sees them). These
// are the item's own colours, so 'hot' is the fixed magenta, not the voice.
export const ACCENT: Record<
  CatalogAccent,
  { border: string; text: string; grad: string; glow: string }
> = {
  hot: {
    border: 'border-magenta/50',
    text: 'text-magenta',
    grad: 'from-magenta/40 via-violet/20 to-cool/20',
    glow: 'hover:shadow-[var(--shadow-glow-magenta)]',
  },
  cool: {
    border: 'border-cool/50',
    text: 'text-cool',
    grad: 'from-cool/40 via-violet/20 to-magenta/20',
    glow: 'hover:shadow-[var(--shadow-glow-cool)]',
  },
  violet: {
    border: 'border-violet/50',
    text: 'text-violet',
    grad: 'from-violet/40 via-magenta/20 to-cool/20',
    glow: 'hover:shadow-[var(--shadow-glow-cool)]',
  },
}

/** The server names its mixes in English; the fixed kinds get the UI's words.
 *  A taste-group mix keeps its artists as the subtitle. */
export function mixText(mix: DailyMix, t: TFn): { title: string; subtitle: string } {
  switch (mix.kind) {
    case 'on_repeat':
      return { title: t('mix.onRepeat'), subtitle: t('mix.onRepeatSub') }
    case 'deep_cuts':
      return { title: t('mix.deepCuts'), subtitle: t('mix.deepCutsSub') }
    case 'rediscover':
      return { title: t('mix.rediscover'), subtitle: t('mix.rediscoverSub') }
    case 'discovery':
      return { title: t('mix.discovery'), subtitle: t('mix.discoverySub') }
    case 'cluster': {
      const n = /(\d+)$/.exec(mix.title)?.[1]
      return { title: n ? t('mix.daily', { n }) : mix.title, subtitle: mix.subtitle }
    }
    default:
      return { title: mix.title, subtitle: mix.subtitle }
  }
}
