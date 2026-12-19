import { useState } from 'react'
import { AppWindow, Monitor, MonitorSpeaker, Smartphone } from 'lucide-react'
import { useAudioPlayer } from '@/features/player/AudioPlayerProvider'
import { useT } from '@/shared/i18n'
import { EqTick, NowPlayingTick } from '@/shared/ui/NowPlayingTick'
import { MenuItem, Popover, Sheet, useIsDesktop, type Anchor } from '@/shared/ui/Overlay'
import { useToast } from '@/shared/ui/ToastProvider'
import { connect, useConnect, type ConnectDevice } from './client'
import type { DeviceKind } from './device'

const KIND_ICON: Record<DeviceKind, typeof Monitor> = {
  web: AppWindow,
  android: Smartphone,
  ios: Smartphone,
  desktop: Monitor,
}

export function DeviceIcon({ kind, className }: { kind: DeviceKind; className?: string }) {
  const Icon = KIND_ICON[kind]
  return <Icon className={className} aria-hidden />
}

/** Opens the list of the account's devices, to choose where the music plays.
 *  Only there while another device is connected. */
export function DeviceButton() {
  const t = useT()
  const cx = useConnect()
  const p = useAudioPlayer()
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const others = cx.devices.some((d) => d.id !== cx.device)
  if (!cx.live || (!others && !p.remote)) return null
  return (
    <>
      <button
        type="button"
        onClick={(e) => setAnchor(e.currentTarget.getBoundingClientRect())}
        aria-label={t('connect.devices')}
        title={t('connect.devices')}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        className={`focus-vis transport-btn ${p.remote ? 'is-on' : ''}`}
      >
        <MonitorSpeaker className="size-5" />
      </button>
      {anchor && <DevicePicker anchor={anchor} onClose={() => setAnchor(null)} />}
    </>
  )
}

function DevicePicker({ anchor, onClose }: { anchor: Anchor; onClose: () => void }) {
  const t = useT()
  const desktop = useIsDesktop()
  const toast = useToast()
  const cx = useConnect()
  const p = useAudioPlayer()
  const self = cx.devices.find((d) => d.id === cx.device)
  const here: ConnectDevice = {
    id: cx.device,
    name: '',
    kind: self?.kind ?? 'web',
    caps: self?.caps ?? { volume: true, transfer: true },
  }
  const hereName = here.kind === 'web' ? t('connect.thisBrowser') : t('connect.thisDevice')
  const list = [here, ...cx.devices.filter((d) => d.id !== cx.device)]
  // Nothing playing anywhere and nothing loaded here: there's nothing to move.
  const movable = !!cx.active.device || !!p.current

  const choose = (d: ConnectDevice) => {
    onClose()
    if (d.id === cx.active.device) return
    // Paused here and nobody playing: this queue is the one that goes.
    if (!cx.active.device) connect.claim()
    const name = d.id === cx.device ? hereName : d.name
    void connect.transfer(d.id).then((a) => {
      if (!a.ok) toast({ message: t('connect.transferFailed', { device: name }), variant: 'err' })
    })
  }

  const items = list.map((d) => {
    const active = d.id === cx.active.device
    const name = d.id === cx.device ? hereName : d.name
    return (
      <MenuItem
        key={d.id}
        icon={<DeviceIcon kind={d.kind} className={active ? 'text-cool' : undefined} />}
        onClick={() => choose(d)}
        disabled={!active && (!movable || !d.caps.transfer)}
        hint={active ? <NowPlayingTick playing={p.isPlaying} /> : undefined}
      >
        <span className={active ? 'text-cool' : undefined}>{name}</span>
      </MenuItem>
    )
  })

  return desktop ? (
    <Popover anchor={anchor} onClose={onClose} label={t('connect.devices')} width={260}>
      {items}
    </Popover>
  ) : (
    <Sheet title={t('connect.devices')} onClose={onClose}>
      <div className="py-1" role="menu" aria-label={t('connect.devices')}>
        {items}
      </div>
    </Sheet>
  )
}

/** Under the song in the player bar and the mini player, while another
 *  device plays: the label and bars of the now-playing header, with the
 *  device lit as the picker lights it. */
export function PlayingOn() {
  const t = useT()
  const p = useAudioPlayer()
  if (!p.remote) return null
  return (
    <span data-testid="playing-on" className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-ink-lo">
      <EqTick playing={p.isPlaying} inline />
      <span className="truncate">
        {t('connect.playingOn')} <span className="text-cool">{p.remote.name}</span>
      </span>
    </span>
  )
}
