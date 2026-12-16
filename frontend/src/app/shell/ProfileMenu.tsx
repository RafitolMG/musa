import { useMemo, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Capacitor } from '@capacitor/core'
import { ChartColumn, Download, FileUp, Keyboard, LogOut, MonitorDown, Settings, Shield } from 'lucide-react'
import { useAuth } from '@/features/auth/AuthProvider'
import { useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { identicon } from '@/shared/ui/identicon'
import { Popover, Sheet, useIsDesktop } from '@/shared/ui/Overlay'
import { countActive, useJobs } from '@/shared/api/useJobs'
import { openShortcuts } from './Shortcuts'

/** The HomeAuth profile picture: the photo uploaded there, or, without one (or
 *  offline), the same pixel pattern HomeAuth draws from the username. Round,
 *  inside the app's cool-violet-hot ring. */
export function Avatar({ name, src, className = '' }: { name: string; src?: string | null; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null)
  const photo = src && src !== broken ? src : null
  return (
    <span aria-hidden className={`avatar inline-flex shrink-0 select-none rounded-full p-[1.5px] ${className}`}>
      {photo ? (
        <img
          src={photo}
          alt=""
          draggable={false}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setBroken(photo)}
          className="size-full rounded-full bg-page object-cover"
        />
      ) : (
        <IdenticonFace seed={name} />
      )}
    </span>
  )
}

function IdenticonFace({ seed }: { seed: string }) {
  const { hot, cells } = useMemo(() => identicon(seed), [seed])
  // One path, cells a hair wider than the step so no seam shows between them.
  const d = cells
    .flatMap((row, y) => row.map((on, x) => (on ? `M${1.5 + x * 1.4} ${1.5 + y * 1.4}h1.42v1.42h-1.42z` : '')))
    .join('')
  return (
    <svg viewBox="0 0 10 10" className="size-full rounded-full bg-page">
      <path d={d} fill={hot ? 'var(--color-hot)' : 'var(--color-cool)'} />
    </svg>
  )
}

/** "Name Surname" when HomeAuth has one, else the username. */
export function displayName(u: { username: string; name?: string | null; surname?: string | null }): string {
  return [u.name, u.surname].filter(Boolean).join(' ') || u.username
}

/** Who is signed in: the name as a cyan pixel readout, the username and role
 *  under it. */
export function Identity({ large = false }: { large?: boolean }) {
  const { user } = useAuth()
  const t = useT()
  if (!user) return null
  const shown = displayName(user)
  const admin = user.role === 'ADMIN'
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Avatar name={user.username} src={user.avatar_url} className={large ? 'size-14' : 'size-11'} />
      <div className="min-w-0">
        <div className={`identity-name truncate ${large ? 'text-3xl' : 'text-2xl'}`}>{shown}</div>
        {(shown !== user.username || admin) && (
          <div className="flex min-w-0 items-baseline gap-2 font-pixel text-base leading-tight">
            {shown !== user.username && <span className="truncate text-ink-lo">@{user.username}</span>}
            {admin && <span className="shrink-0 uppercase tracking-widest text-hot-ink">{t('account.role.admin')}</span>}
          </div>
        )}
      </div>
    </div>
  )
}

/** Account button: secondary destinations (downloads, stats, import, settings,
 *  admin) and sign-out. A popover on desktop, a bottom sheet on phones. */
export function ProfileButton({ compact = false }: { compact?: boolean }) {
  const { user } = useAuth()
  const t = useT()
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const active = countActive(useJobs().data)
  if (!user) return null
  return (
    <>
      <button
        type="button"
        onClick={(e) => setAnchor(e.currentTarget.getBoundingClientRect())}
        aria-label={t('nav.profile')}
        aria-haspopup="menu"
        className={`focus-vis relative flex items-center gap-2.5 rounded-full transition hover:bg-violet/10 ${compact ? 'p-0.5' : 'w-full p-1.5 pr-3'}`}
      >
        <Avatar name={user.username} src={user.avatar_url} className="size-8" />
        {!compact && <span className="min-w-0 flex-1 truncate text-left font-sans text-sm font-semibold text-ink-hi">{displayName(user)}</span>}
        {active > 0 && (
          <span className="absolute -top-0.5 left-6 size-2.5 rounded-full bg-cool shadow-[var(--shadow-glow-cool)] animate-pulse" />
        )}
      </button>
      {anchor && <ProfileMenu anchor={anchor} onClose={() => setAnchor(null)} />}
    </>
  )
}

/** A destination in the menu, drawn and lit like the sidebar's links. */
function MenuLink({ icon, label, to, onGo, badge, keys }: {
  icon: ReactNode
  label: string
  to?: string
  onGo: () => void
  badge?: number
  keys?: string
}) {
  const { pathname } = useLocation()
  const here = !!to && (pathname === to || pathname.startsWith(`${to}/`))
  return (
    <button
      type="button"
      role="menuitem"
      aria-current={here ? 'page' : undefined}
      onClick={onGo}
      className={`focus-vis side-link menu-link ${here ? 'is-active' : ''}`}
    >
      <span className="side-icon relative shrink-0">
        {icon}
        {badge ? <span className="side-badge">{badge}</span> : null}
      </span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {keys && <kbd className="kbd !min-w-0">{keys}</kbd>}
    </button>
  )
}

function ProfileMenu({ anchor, onClose }: { anchor: DOMRect; onClose: () => void }) {
  const { user, logout } = useAuth()
  const t = useT()
  const navigate = useNavigate()
  const desktop = useIsDesktop()
  const active = countActive(useJobs().data)
  const go = (to: string) => () => {
    onClose()
    navigate(to)
  }
  const icon = 'size-[22px]'
  const body = (
    <>
      <div className="flex flex-col gap-0.5 p-2">
        {/* The sidebar already lists Downloads on desktop. */}
        {!desktop && (
          <MenuLink icon={<Download className={icon} />} label={t('nav.downloads')} to="/downloads" onGo={go('/downloads')} badge={active} />
        )}
        <MenuLink icon={<ChartColumn className={icon} />} label={t('nav.stats')} to="/stats" onGo={go('/stats')} />
        <MenuLink icon={<FileUp className={icon} />} label={t('nav.import')} to="/import" onGo={go('/import')} />
        {/* Not inside the Android app: it's already installed. */}
        {!Capacitor.isNativePlatform() && (
          <MenuLink icon={<MonitorDown className={icon} />} label={t('nav.desktopApp')} to="/app" onGo={go('/app')} />
        )}
        <MenuLink icon={<Settings className={icon} />} label={t('nav.settings')} to="/settings" onGo={go('/settings')} />
        {user?.role === 'ADMIN' && <MenuLink icon={<Shield className={icon} />} label={t('nav.admin')} to="/admin" onGo={go('/admin')} />}
        {desktop && (
          <MenuLink icon={<Keyboard className={icon} />} label={t('keys.title')} keys="?" onGo={() => { onClose(); openShortcuts() }} />
        )}
      </div>
      <div className="border-t border-border/60 p-3">
        <Button
          variant="danger"
          role="menuitem"
          className="w-full"
          icon={<LogOut className="size-4" />}
          onClick={() => { onClose(); void logout() }}
        >
          {t('nav.logout')}
        </Button>
      </div>
    </>
  )
  if (desktop) {
    return (
      <Popover anchor={anchor} onClose={onClose} label={t('nav.profile')} width={260} bare>
        <div className="border-b border-border/60 px-4 pb-3 pt-4"><Identity /></div>
        {body}
      </Popover>
    )
  }
  return (
    <Sheet title={<Identity />} label={t('nav.profile')} onClose={onClose}>
      {/* The sheet is a dialog: its items need a menu around them. */}
      <div role="menu" aria-label={t('nav.profile')}>
        {body}
      </div>
    </Sheet>
  )
}
