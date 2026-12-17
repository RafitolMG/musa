import { useT } from '@/shared/i18n'
import { useKeptAt } from './previewKeep'

/** The tag of a song that isn't downloaded: YT while it plays as a preview.
 *  Once the server has kept it (20 s heard) it turns to the voice, lit up
 *  as it turns. Nothing for other songs. */
export function PreviewTag({ videoId, preview, className = '' }: { videoId: string; preview: boolean; className?: string }) {
  const t = useT()
  const keptAt = useKeptAt(videoId)
  if (keptAt) {
    // Lit only as it turns, not wherever it shows up later.
    const turning = Date.now() - keptAt < 1000
    return (
      <span className={`remote-tag is-kept ${turning ? 'kept-in' : ''} ${className}`} title={t('search.inLibrary')}>
        {t('track.kept')}
      </span>
    )
  }
  return preview ? <span className={`remote-tag ${className}`}>YT</span> : null
}
