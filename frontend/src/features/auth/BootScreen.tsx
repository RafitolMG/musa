import { useT } from '@/shared/i18n'
import { LyreBoot } from '@/shared/ui/Lyre'

/** While the session is checked with nothing cached. The logo's lyre lights
 *  up as its cyan and magenta copies meet, then the wordmark comes. On the
 *  web nothing shows if the check takes under 300 ms; in the app it starts
 *  from the native splash, already lit (index.html; .boot in index.css). */
export function BootScreen() {
  const t = useT()
  return (
    <div className="boot" role="status">
      <span className="sr-only">{t('auth.checking')}</span>
      <LyreBoot className="boot-lyre" />
      <span className="boot-word" aria-hidden>
        MUSA
      </span>
    </div>
  )
}
