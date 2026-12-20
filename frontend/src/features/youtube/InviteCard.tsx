import { useCallback, useState } from 'react'
import { Link2, X } from 'lucide-react'
import { useAuth } from '@/features/auth/AuthProvider'
import { useT } from '@/shared/i18n'
import { Button, IconButton } from '@/shared/ui/Button'
import { useConnectYoutube } from './useYoutube'

const HIDDEN_KEY = 'ytdl.youtube.invite.hidden'

/** Whether the user hid the invitation on this device. */
export function useInviteHidden(): [boolean, () => void] {
  const userId = useAuth().user?.user_id ?? ''
  const key = `${HIDDEN_KEY}.${userId}`
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(key) === '1'
    } catch {
      return false
    }
  })
  const hide = useCallback(() => {
    setHidden(true)
    try {
      localStorage.setItem(key, '1')
    } catch {
      /* hidden until the next visit only */
    }
  }, [key])
  return [hidden, hide]
}

/** One card in the shelf where the subscriptions would be, until the account
 *  is linked or the card hidden. */
export function InviteCard({ onHide }: { onHide: () => void }) {
  const t = useT()
  const { connect, busy } = useConnectYoutube()
  return (
    <div className="media-card-w is-wide relative">
      <div className="flex aspect-video items-center justify-center rounded-sm border border-dashed border-border bg-page-mid/60">
        <Button size="sm" icon={<Link2 className="size-4" />} busy={busy} onClick={() => void connect()}>
          {t('youtube.connect')}
        </Button>
      </div>
      <div className="mt-2 min-w-0">
        <div className="truncate font-sans text-sm font-semibold text-ink-hi">{t('videos.inviteTitle')}</div>
        <div className="mt-0.5 truncate text-[13px] text-ink-lo">{t('videos.inviteNote')}</div>
      </div>
      <IconButton size="sm" label={t('videos.inviteHide')} onClick={onHide} className="absolute right-1 top-1">
        <X className="size-4" />
      </IconButton>
    </div>
  )
}
