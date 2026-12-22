import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useState, type ReactNode } from 'react'
import { Capacitor } from '@capacitor/core'
import { ArrowUpRight, Car, Keyboard, Link2, LogOut, RefreshCw, Trash2, Unlink } from 'lucide-react'
import { updatesSupported } from '@/features/appUpdate/appUpdate'
import { UpdateSection, useAppVersion } from '@/features/appUpdate/UpdateSection'
import { useAuth } from '@/features/auth/AuthProvider'
import { openHomeAuthPage } from '@/features/auth/homeAuthPage'
import { forUser } from '@/features/auth/homeAuthUrl'
import { useOffline } from '@/features/offline/OfflineProvider'
import { NativeMedia } from '@/features/player/mediaSession'
import { API_BASE, api } from '@/shared/api/client'
import type { YtmSync } from '@/shared/api/types'
import { fmtNumber, fmtRelative, setLangPref, useLang, useLangPref, useT, type LangPref, type MsgKey } from '@/shared/i18n'
import { setBackgroundNet, useBackgroundNet } from '@/shared/lib/backgroundData'
import type { BackgroundNet } from '@/shared/lib/metered'
import { setVoice, useVoice, VOICES, type Voice } from '@/shared/lib/voice'
import { openShortcuts } from '@/app/shell/Shortcuts'
import { Avatar, Identity } from '@/app/shell/ProfileMenu'
import { Button, buttonClass } from '@/shared/ui/Button'
import { useToast } from '@/shared/ui/ToastProvider'
import { useIsDesktop } from '@/shared/ui/Overlay'
import { LoadError } from '@/shared/ui/LoadError'
import { ConfirmButton } from '@/shared/ui/ConfirmButton'
import { PixelLyre } from '@/shared/ui/Lyre'
import { syncedJustNow, SYNC_EVERY_MS } from '@/features/youtube/logic'
import { useConnectYoutube, useYoutubeActions, useYoutubeLink } from '@/features/youtube/useYoutube'

export default function SettingsPage() {
  const t = useT()
  const { user, logout } = useAuth()
  const off = useOffline()
  const desktop = useIsDesktop()
  const pref = useLangPref()
  const version = useAppVersion()
  const langs: { value: LangPref; label: string }[] = [
    { value: 'auto', label: t('settings.languageAuto') },
    { value: 'es', label: 'Español' },
    { value: 'en', label: 'English' },
  ]

  return (
    <div className="max-w-2xl">
      <h1 className="page-title mb-6 text-3xl sm:text-4xl">{t('settings.title')}</h1>

      <section className="settings-card">
        <h2 className="settings-heading">{t('settings.account')}</h2>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <Identity large />
          <Button variant="danger" icon={<LogOut className="size-4" />} onClick={() => void logout()}>
            {t('nav.logout')}
          </Button>
        </div>
        <AccountDetails />
      </section>

      <YoutubeSection />

      <section className="settings-card">
        <h2 className="settings-heading">{t('settings.language')}</h2>
        <div role="radiogroup" aria-label={t('settings.language')} className="flex flex-wrap gap-2">
          {langs.map((l) => (
            <label key={l.value} className="chip relative cursor-pointer">
              <input
                type="radio"
                name="lang"
                checked={pref === l.value}
                onChange={() => setLangPref(l.value)}
                className="absolute inset-0 cursor-pointer appearance-none"
              />
              <span>{l.label}</span>
            </label>
          ))}
        </div>
      </section>

      <VoiceSection />

      {desktop && (
        <section className="settings-card">
          <h2 className="settings-heading">{t('settings.playback')}</h2>
          <Button icon={<Keyboard className="size-4" />} onClick={openShortcuts}>
            {t('settings.shortcuts')}
          </Button>
        </section>
      )}

      {Capacitor.getPlatform() === 'android' && <CarSection />}

      {user?.role === 'ADMIN' && <YtmSyncSection />}

      {off.supported && <StorageSection />}

      <section className="settings-card">
        <h2 className="settings-heading">{t('settings.app')}</h2>
        <Row label={t('settings.backend')} value={API_BASE || t('settings.sameOrigin')} />
        <Row label={t('settings.version')} value={version} />
        {updatesSupported && <UpdateSection />}
      </section>
    </div>
  )
}

const VOICE_LABEL: Record<Voice, MsgKey> = {
  magenta: 'settings.voiceMagenta',
  cian: 'settings.voiceCian',
  violeta: 'settings.voiceViolet',
}
// The dot shows each voice's own colour, not the one in use.
const VOICE_DOT: Record<Voice, string> = {
  magenta: 'bg-magenta',
  cian: 'bg-cool',
  violeta: 'bg-violet',
}

function VoiceSection() {
  const t = useT()
  const voice = useVoice()
  return (
    <section className="settings-card">
      <h2 className="settings-heading">{t('settings.voice')}</h2>
      <div role="radiogroup" aria-label={t('settings.voice')} className="flex flex-wrap gap-2">
        {VOICES.map((v) => (
          <label key={v} className="chip relative cursor-pointer">
            <input
              type="radio"
              name="voice"
              checked={voice === v}
              onChange={() => setVoice(v)}
              className="absolute inset-0 cursor-pointer appearance-none"
            />
            <span aria-hidden className={`size-2.5 rounded-full ${VOICE_DOT[v]}`} />
            <span>{t(VOICE_LABEL[v])}</span>
          </label>
        ))}
      </div>
    </section>
  )
}

/** What HomeAuth says about the account. It's edited there, not here: the
 *  link opens HomeAuth's own account page. */
function AccountDetails() {
  const t = useT()
  const lang = useLang()
  const { user } = useAuth()
  const cfg = useQuery({ queryKey: ['auth-config'], queryFn: api.authConfig, staleTime: Infinity })
  if (!user) return null
  const since = user.member_since ? Date.parse(user.member_since) : NaN
  const url = cfg.data?.account_url && forUser(cfg.data.account_url, user.user_id)
  return (
    <div className="mt-4">
      {user.email && <Row label={t('settings.email')} value={user.email} />}
      {user.mfa_enabled != null && (
        <Row label={t('settings.twoStep')} value={user.mfa_enabled ? t('settings.twoStepOn') : t('settings.twoStepOff')} />
      )}
      {Number.isFinite(since) && (
        <Row
          label={t('settings.memberSince')}
          value={new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long', year: 'numeric' }).format(since)}
        />
      )}
      {url && (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => openHomeAuthPage(e, url)}
            className={buttonClass('secondary')}
          >
            {t('settings.manageAccount')} <ArrowUpRight className="size-4" aria-hidden />
          </a>
        </div>
      )}
    </div>
  )
}

/** The user's own YouTube account, linked read-only: what MUSA learns
 *  "Para ti" and the subscriptions from. Hidden while HomeAuth doesn't let
 *  MUSA read YouTube. */
function YoutubeSection() {
  const t = useT()
  const headingId = useId()
  const q = useYoutubeLink()
  const { connect, busy: connecting } = useConnectYoutube()
  const { sync, unlink } = useYoutubeActions()
  const link = q.data
  const syncedAt = link?.synced_at ?? null
  const fresh = syncedJustNow(syncedAt)
  // The sync button comes back on its own once the minute is up.
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!fresh || !syncedAt) return
    const id = window.setTimeout(() => setTick((n) => n + 1), Math.max(0, Date.parse(syncedAt) + SYNC_EVERY_MS - Date.now()) + 50)
    return () => window.clearTimeout(id)
  }, [fresh, syncedAt])

  if (!link?.available) return null
  const revoked = link.linked && link.state === 'revoked'
  const syncing = link.linked && link.state === 'syncing'

  const connectButton = (
    <Button variant={revoked ? 'cool' : 'secondary'} icon={<Link2 className="size-4" />} busy={connecting} onClick={() => void connect()}>
      {t(revoked ? 'youtube.reconnect' : 'youtube.connect')}
    </Button>
  )
  const disconnect = (
    <ConfirmButton
      icon={<Unlink className="size-4" />}
      label={t('youtube.disconnect')}
      confirmLabel={t('youtube.disconnect')}
      busy={unlink.isPending}
      onConfirm={() => unlink.mutate()}
    />
  )

  return (
    <section className="settings-card" aria-labelledby={headingId}>
      <h2 id={headingId} className="settings-heading">
        {t('youtube.title')}
      </h2>
      {!link.linked ? (
        connectButton
      ) : (
        <>
          {link.channel && (
            <div className={`flex min-w-0 items-center gap-3 ${revoked ? 'opacity-60' : ''}`}>
              <Avatar name={link.channel.title} src={link.channel.thumbnail} className="size-11" />
              <span className="min-w-0 truncate font-sans text-base font-semibold text-ink-hi">{link.channel.title}</span>
            </div>
          )}
          {revoked && <p className={`text-sm leading-relaxed text-ink-mid ${link.channel ? 'mt-3' : ''}`}>{t('youtube.revoked')}</p>}
          {/* What was read stays, revoked or not. */}
          <div className={link.channel || revoked ? 'mt-3' : ''}>
            {/* Nothing known before the first sync: a dash, not a zero. */}
            <Row label={t('youtube.subscriptions')} value={syncedAt ? fmtNumber(link.subscriptions ?? 0) : '—'} />
            <Row label={t('youtube.likes')} value={syncedAt ? fmtNumber(link.likes ?? 0) : '—'} />
            <Row
              label={t('youtube.lastSync')}
              value={
                syncing ? (
                  <span className="inline-flex items-center gap-2">
                    <PixelLyre className="pp-wait size-4" />
                    {t('youtube.syncing')}
                  </span>
                ) : syncedAt ? (
                  fmtRelative(syncedAt)
                ) : (
                  '—'
                )
              }
            />
          </div>
          {link.state === 'error' && <p className="mt-2 text-sm text-crit">{t('youtube.syncFailed')}</p>}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {revoked && connectButton}
            <Button
              icon={<RefreshCw className="size-4" />}
              busy={sync.isPending}
              disabled={syncing || fresh || unlink.isPending}
              onClick={() => sync.mutate()}
            >
              {t('youtube.sync')}
            </Button>
            {disconnect}
          </div>
        </>
      )}
    </section>
  )
}

const YTM_KEY = ['ytm-sync']

function YtmSyncSection() {
  const t = useT()
  const toast = useToast()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: YTM_KEY, queryFn: () => api.ytmSync() })
  const failed = () => toast({ message: t('common.error'), variant: 'err' })
  const report = (s: YtmSync) => {
    qc.setQueryData(YTM_KEY, s)
    if (s.last_error) toast({ message: t('settings.ytmFailed', { error: s.last_error }), variant: 'err' })
    else if (s.last_added) toast({ message: t('settings.ytmQueued', { n: s.last_added }), variant: 'success' })
    else toast({ message: t('settings.ytmNothingNew') })
  }
  // Held until the server answers: a controlled radio whose value only changes
  // once the mutation reports pending snaps back for a frame after the click.
  const [wanted, setWanted] = useState<boolean | null>(null)
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.setYtmSync(on),
    onSuccess: (s, on) => (on ? report(s) : qc.setQueryData(YTM_KEY, s)),
    onError: failed,
    onSettled: () => setWanted(null),
  })
  const run = useMutation({ mutationFn: () => api.runYtmSync(), onSuccess: report, onError: failed })

  const s = q.data
  if (s && !s.available) return null
  if (!s) {
    if (!q.isError) return null
    return (
      <section className="settings-card">
        <h2 className="settings-heading">{t('settings.ytm')}</h2>
        <LoadError onRetry={() => void q.refetch()} />
      </section>
    )
  }
  const enabled = wanted ?? s.enabled
  const busy = wanted !== null || toggle.isPending || run.isPending

  return (
    <section className="settings-card">
      <h2 className="settings-heading">{t('settings.ytm')}</h2>
      <div role="radiogroup" aria-label={t('settings.ytmSync')} className="flex flex-wrap gap-2">
        {[false, true].map((on) => (
          <label key={String(on)} className="chip relative cursor-pointer">
            <input
              type="radio"
              name="ytm-sync"
              checked={enabled === on}
              disabled={busy}
              onChange={() => {
                setWanted(on)
                toggle.mutate(on)
              }}
              className="absolute inset-0 cursor-pointer appearance-none disabled:cursor-not-allowed"
            />
            <span>{on ? t('settings.on') : t('settings.off')}</span>
          </label>
        ))}
      </div>
      {enabled && (
        <>
          <div className="mt-4">
            <Row label={t('settings.ytmLastRun')} value={s.last_run_at ? fmtRelative(s.last_run_at) : '—'} />
            <Row label={t('settings.ytmAdded')} value={fmtNumber(s.total_added)} />
          </div>
          {s.last_error && (
            <p className="mt-2 break-words text-sm text-crit">{t('settings.ytmFailed', { error: s.last_error })}</p>
          )}
          <Button
            className="mt-4"
            icon={<RefreshCw className="size-4" />}
            busy={run.isPending}
            disabled={busy}
            onClick={() => run.mutate()}
          >
            {t('settings.ytmRunNow')}
          </Button>
        </>
      )}
    </section>
  )
}

/** Android Auto can only start the app to play with "display over other apps". */
function CarSection() {
  const t = useT()
  const [allowed, setAllowed] = useState<boolean | null>(null)

  useEffect(() => {
    const check = () => {
      NativeMedia.carCanLaunch().then(
        (r) => setAllowed(r.allowed),
        () => setAllowed(null),
      )
    }
    check()
    // Back from the system screen.
    const onShow = () => {
      if (document.visibilityState === 'visible') check()
    }
    document.addEventListener('visibilitychange', onShow)
    return () => document.removeEventListener('visibilitychange', onShow)
  }, [])

  // Once allowed there's nothing left to do here.
  if (allowed !== false) return null
  return (
    <section className="settings-card">
      <h2 className="settings-heading">{t('settings.car')}</h2>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-ink-hi">{t('settings.carLaunch')}</span>
        <Button icon={<Car className="size-4" />} onClick={() => void NativeMedia.openCarLaunchSettings()}>
          {t('settings.carAllow')}
        </Button>
      </div>
    </section>
  )
}

/** Offline copies: what they take, and a way to drop them all. */
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(0)} MB`

function StorageSection() {
  const t = useT()
  const toast = useToast()
  const off = useOffline()
  const confirm = (message: string, run: () => Promise<void>) => () =>
    toast({
      message,
      variant: 'info',
      durationMs: 6000,
      action: {
        label: t('common.delete'),
        onClick: () => void run().catch(() => toast({ message: t('common.error'), variant: 'err' })),
      },
    })
  const mine = off.ready && off.downloadedCollections().length > 0
  const others = off.otherBytes > 0
  const unused = off.unusedBytes > 0
  return (
    <section className="settings-card">
      <h2 className="settings-heading">{t('settings.storage')}</h2>
      <Row label={t('offline.mine')} value={mb(off.totalBytes)} />
      {others && <Row label={t('offline.others')} value={mb(off.otherBytes)} />}
      {unused && <Row label={t('offline.unused')} value={mb(off.unusedBytes)} />}
      <BackgroundNetRow />
      {(mine || others || unused) && (
        <div className="mt-4 flex flex-wrap gap-2">
          {mine && (
            <Button icon={<Trash2 className="size-4" />} onClick={confirm(t('offline.removeAllConfirm'), off.removeAll)}>
              {t('offline.removeAll')}
            </Button>
          )}
          {others && (
            <Button icon={<Trash2 className="size-4" />} onClick={confirm(t('offline.removeOthersConfirm'), off.removeOthers)}>
              {t('offline.removeOthers')}
            </Button>
          )}
          {unused && (
            <Button icon={<Trash2 className="size-4" />} onClick={confirm(t('offline.removeUnusedConfirm'), off.removeUnused)}>
              {t('offline.removeUnused')}
            </Button>
          )}
        </div>
      )}
    </section>
  )
}

const BACKGROUND_NETS: { value: BackgroundNet; label: MsgKey }[] = [
  { value: 'wifi', label: 'offline.backgroundWifi' },
  { value: 'any', label: 'offline.backgroundAny' },
]

/** Which connections the downloads the app makes on its own may use. */
function BackgroundNetRow() {
  const t = useT()
  const pref = useBackgroundNet()
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/40 py-2 last:border-0">
      <span className="text-sm text-ink-lo">{t('offline.background')}</span>
      <div role="radiogroup" aria-label={t('offline.background')} className="flex flex-wrap gap-2">
        {BACKGROUND_NETS.map((o) => (
          <label key={o.value} className="chip relative cursor-pointer">
            <input
              type="radio"
              name="background-net"
              checked={pref === o.value}
              onChange={() => setBackgroundNet(o.value)}
              className="absolute inset-0 cursor-pointer appearance-none"
            />
            <span>{t(o.label)}</span>
          </label>
        ))}
      </div>
    </div>
  )
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/40 py-2 last:border-0">
      <span className="text-sm text-ink-lo">{label}</span>
      <span className="truncate font-pixel text-lg text-ink-hi">{value}</span>
    </div>
  )
}
