import { useEffect, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Cookie, Database, HardDrive, Inbox, MonitorSmartphone, Sparkles, Tags, UserRound, Wand2 } from 'lucide-react'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { AdminDevice, AdminDevicesResponse, AdminSystem, AdminTrack, AdminTrackSort, AdminUser } from '@/shared/api/types'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { forgetKept } from '@/features/player/previewKeep'
import { JobItem } from '@/features/queue/JobItem'
import { Avatar } from '@/app/shell/ProfileMenu'
import { fmtBytes, fmtDuration } from '@/shared/lib/format'
import { fmtNumber, fmtRelative, useT, type MsgKey, type TFn } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { ConfirmButton } from '@/shared/ui/ConfirmButton'
import { Chips, Notice, RowSkeletons } from '@/shared/ui/Section'
import { useToast } from '@/shared/ui/ToastProvider'

type Tab = 'overview' | 'users' | 'devices' | 'jobs' | 'storage' | 'system'

export default function AdminPage() {
  const t = useT()
  const [tab, setTab] = useState<Tab>('overview')

  return (
    <div className="max-w-5xl">
      <h1 className="page-title mb-5 text-3xl sm:text-4xl">{t('nav.admin')}</h1>
      <Chips<Tab>
        label={t('nav.admin')}
        value={tab}
        onChange={setTab}
        className="mb-6"
        options={[
          { value: 'overview', label: t('admin.tab.overview') },
          { value: 'users', label: t('admin.tab.users') },
          { value: 'devices', label: t('admin.tab.devices') },
          { value: 'jobs', label: t('admin.tab.jobs') },
          { value: 'storage', label: t('admin.tab.storage') },
          { value: 'system', label: t('admin.tab.system') },
        ]}
      />
      {tab === 'overview' && <OverviewView />}
      {tab === 'users' && <UsersView />}
      {tab === 'devices' && <DevicesView />}
      {tab === 'jobs' && <JobsView />}
      {tab === 'storage' && <StorageView />}
      {tab === 'system' && <SystemView />}
    </div>
  )
}

function LoadError({ error }: { error: unknown }) {
  const t = useT()
  return <Notice tone="error" title={t('common.loadError')} hint={error ? errorText(error) : undefined} />
}

function useErrorToast() {
  const toast = useToast()
  return (e: unknown) => toast({ message: errorText(e), variant: 'err' })
}

// ── Overview ─────────────────────────────────────────────────────────────────

function OverviewView() {
  const t = useT()
  const q = useQuery({ queryKey: ['admin', 'overview'], queryFn: () => api.adminOverview(), staleTime: 10_000 })
  if (q.isLoading) return <RowSkeletons count={4} />
  if (q.isError || !q.data) return <LoadError error={q.error} />
  const o = q.data
  // One readout panel, like a deck display; amber only when jobs are running.
  const stats: { key: MsgKey; value: string; alert?: boolean }[] = [
    { key: 'admin.stat.users', value: fmtNumber(o.users) },
    { key: 'admin.stat.tracks', value: fmtNumber(o.tracks) },
    { key: 'admin.stat.storage', value: fmtBytes(o.storage_bytes) },
    { key: 'admin.stat.plays', value: fmtNumber(o.plays) },
    { key: 'admin.stat.playlists', value: fmtNumber(o.playlists) },
    { key: 'admin.stat.activeJobs', value: fmtNumber(o.active_jobs), alert: o.active_jobs > 0 },
  ]
  return (
    <>
      <dl className="settings-card mb-6 grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-3">
        {stats.map((s) => (
          <div key={s.key} className="flex flex-col-reverse">
            <dt className="mt-1 text-sm text-ink-mid">{t(s.key)}</dt>
            <dd className={`font-pixel text-5xl leading-none tabular-nums ${s.alert ? 'text-sun' : 'text-cool'} [text-shadow:0_0_14px_currentColor]`}>
              {s.value}
            </dd>
          </div>
        ))}
      </dl>
      <div className="settings-card">
        <InfoRow label={t('admin.schema')} value={String(o.schema_version)} />
        <InfoRow label="yt-dlp" value={o.yt_dlp_version} />
      </div>
    </>
  )
}

// ── Users ────────────────────────────────────────────────────────────────────

function UsersView() {
  const t = useT()
  const q = useQuery({ queryKey: ['admin', 'users'], queryFn: () => api.adminUsers(), staleTime: 10_000 })
  if (q.isLoading) return <RowSkeletons count={5} />
  if (q.isError) return <LoadError error={q.error} />
  const users = q.data?.users ?? []
  if (users.length === 0) return <Notice icon={<UserRound className="size-6" />} title={t('admin.noUsers')} />

  return (
    <ul className="track-list">
      {users.map((u: AdminUser) => (
        <li key={u.user_id} className="track-row !cursor-default">
          <Avatar name={u.username || u.user_id} src={u.avatar_url} className="size-10 shrink-0" />
          <div className="min-w-0 flex-1 py-1.5">
            <div className="flex items-center gap-2">
              <span className="track-title">{u.username || u.user_id}</span>
              {u.role === 'ADMIN' && <span className="font-pixel text-base uppercase leading-tight tracking-widest text-hot-ink">{t('admin.role.admin')}</span>}
            </div>
            <div className="truncate text-[13px] text-ink-lo">
              {[t('admin.userLibrary', { n: u.library_count }), t('common.plays', { n: u.play_count }), u.last_seen_at ? t('admin.lastSeen', { when: fmtRelative(u.last_seen_at) }) : null]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
        </li>
      ))}
    </ul>
  )
}

// ── Devices ──────────────────────────────────────────────────────────────────

const DESKTOP_VARIANTS: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  'linux-appimage': 'Linux (AppImage)',
  linux: 'Linux',
}

function deviceLabel(d: AdminDevice, t: TFn): string {
  switch (d.platform) {
    case 'android':
      return 'Android'
    case 'ios':
      return 'iPhone'
    case 'desktop':
      return (d.variant && DESKTOP_VARIANTS[d.variant]) || t('admin.device.desktop')
    case 'web':
      return t('admin.device.browser')
    default:
      return t('admin.device.unknown')
  }
}

function olderThan(version: string, latest: string): boolean {
  const a = version.split('.').map(Number)
  const b = latest.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i]
  return false
}

/** Behind the newest release of its own app. The web build has none. */
function isOutdated(d: AdminDevice, latest: AdminDevicesResponse['latest']): boolean {
  const newest = d.platform === 'desktop' ? latest.desktop : d.platform === 'android' || d.platform === 'ios' ? latest.mobile : null
  return !!newest && !!d.version && d.version !== 'dev' && olderThan(d.version, newest)
}

function DevicesView() {
  const t = useT()
  const q = useQuery({ queryKey: ['admin', 'devices'], queryFn: () => api.adminDevices(), staleTime: 10_000 })
  if (q.isLoading) return <RowSkeletons count={5} />
  if (q.isError || !q.data) return <LoadError error={q.error} />
  const { devices, latest } = q.data
  if (devices.length === 0) return <Notice icon={<MonitorSmartphone className="size-6" />} title={t('admin.noDevices')} />

  const th = 'pb-2 pr-3 text-left text-[13px] font-normal text-ink-lo last:pr-0'
  return (
    <div className="settings-card overflow-x-auto max-sm:!px-3">
      <table className="w-full text-sm">
        <thead>
          <tr>
            <th scope="col" className={th}>{t('admin.device.user')}</th>
            <th scope="col" className={th}>{t('admin.device.device')}</th>
            <th scope="col" className={th}>{t('admin.device.version')}</th>
            <th scope="col" className={th}>{t('admin.device.lastSeen')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {devices.map((d, i) => {
            const outdated = isOutdated(d, latest)
            return (
              <tr key={`${d.username}/${d.created_at}/${i}`}>
                <td className="py-2.5 pr-3 font-semibold text-ink-hi">{d.username}</td>
                <td className={`py-2.5 pr-3 ${d.platform ? 'text-ink-mid' : 'text-ink-lo'}`}>{deviceLabel(d, t)}</td>
                <td className="py-2.5 pr-3">
                  <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={`font-pixel text-lg leading-none tabular-nums ${d.version ? (outdated ? 'text-sun' : 'text-ink-hi') : 'text-ink-lo'}`}>
                      {d.version ?? '—'}
                    </span>
                    {outdated && <span className="job-status is-outdated">{t('admin.device.outdated')}</span>}
                  </span>
                </td>
                <td className="py-2.5 text-ink-lo">{fmtRelative(d.last_seen_at)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

function JobsView() {
  const t = useT()
  const q = useQuery({ queryKey: ['admin', 'jobs'], queryFn: () => api.adminJobs({ limit: 200 }), refetchInterval: 5_000 })
  if (q.isLoading) return <RowSkeletons count={6} />
  if (q.isError) return <LoadError error={q.error} />
  const jobs = q.data?.jobs ?? []
  if (jobs.length === 0) return <Notice icon={<Inbox className="size-6" />} title={t('admin.noJobs')} />
  return (
    <ul className="flex flex-col gap-2">
      {jobs.map((j) => (
        <JobItem key={j.id} job={j} showOwner />
      ))}
    </ul>
  )
}

// ── Storage ──────────────────────────────────────────────────────────────────

function StorageView() {
  const t = useT()
  const qc = useQueryClient()
  const onError = useErrorToast()
  const { dropTrack } = usePlayerActions()
  const [sort, setSort] = useState<AdminTrackSort>('largest')
  const q = useQuery({
    queryKey: ['admin', 'tracks', { sort }],
    queryFn: () => api.adminTracks({ sort, limit: 200 }),
    staleTime: 10_000,
    placeholderData: (p) => p,
  })
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['admin', 'tracks'] })
    void qc.invalidateQueries({ queryKey: ['admin', 'overview'] })
  }
  const delTrack = useMutation({
    mutationFn: (a: { videoId: string; codec: string; bitrate: string; force: boolean }) =>
      api.adminDeleteTrack(a.videoId, a.codec, a.bitrate, { force: a.force }),
    onSuccess: (_d, a) => {
      dropTrack({ video_id: a.videoId, codec: a.codec, bitrate: a.bitrate })
      forgetKept(a.videoId)
      // A hard delete cascades out of every library, playlist, mix and play
      // history, so no cached list anywhere can be trusted to still be right.
      void qc.invalidateQueries()
    },
    onError,
  })
  const tracks = q.data?.tracks ?? []

  return (
    <>
      <div className="settings-card mb-6">
        <h2 className="settings-heading">{t('admin.maintenance')}</h2>
        <div className="flex flex-col gap-3">
          <MaintenanceAction
            icon={<Tags className="size-5" />}
            title={t('admin.backfill')}
            hint={t('admin.backfillHint')}
            run={() => api.adminBackfillMetadata({ onlyMissing: true, overwriteArtist: false })}
            onDone={refresh}
          />
          <MaintenanceAction
            icon={<Wand2 className="size-5" />}
            title={t('admin.tidyArtists')}
            hint={t('admin.tidyArtistsHint')}
            run={() => api.adminNormalizeArtists()}
            onDone={refresh}
          />
          <MaintenanceAction
            icon={<Sparkles className="size-5" />}
            title={t('admin.refetchArtists')}
            hint={t('admin.refetchArtistsHint')}
            run={() => api.adminRefetchArtists()}
            onDone={refresh}
          />
        </div>
      </div>

      <Chips<AdminTrackSort>
        label={t('library.sort')}
        value={sort}
        onChange={setSort}
        className="mb-4"
        options={[
          { value: 'largest', label: t('admin.sort.largest') },
          { value: 'smallest', label: t('admin.sort.smallest') },
          { value: 'newest', label: t('admin.sort.newest') },
          { value: 'oldest', label: t('admin.sort.oldest') },
          { value: 'popular', label: t('admin.sort.popular') },
        ]}
      />

      {q.isLoading ? (
        <RowSkeletons count={8} />
      ) : q.isError ? (
        <LoadError error={q.error} />
      ) : tracks.length === 0 ? (
        <Notice icon={<HardDrive className="size-6" />} title={t('admin.noTracks')} />
      ) : (
        <ul className="track-list">
          {tracks.map((x) => (
            <StorageRow
              key={`${x.video_id}/${x.codec}/${x.bitrate}`}
              track={x}
              busy={delTrack.isPending}
              onDelete={(force) => delTrack.mutate({ videoId: x.video_id, codec: x.codec, bitrate: x.bitrate, force })}
            />
          ))}
        </ul>
      )}
    </>
  )
}

function MaintenanceAction({
  icon,
  title,
  hint,
  run,
  onDone,
}: {
  icon: ReactNode
  title: string
  hint: string
  run: () => Promise<{ updated: number; scanned: number }>
  onDone: () => void
}) {
  const t = useT()
  const onError = useErrorToast()
  const m = useMutation({ mutationFn: run, onSuccess: onDone, onError })
  // They rewrite the whole catalog: the first tap asks, the second runs.
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const id = setTimeout(() => setArmed(false), 4000)
    return () => clearTimeout(id)
  }, [armed])
  const action = armed ? t('admin.confirmRun') : t('admin.run')
  return (
    <div className="flex items-start gap-3">
      <span className="mt-0.5 text-violet">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-ink-hi">{title}</div>
        <p className="text-sm text-ink-lo">{hint}</p>
        {m.data && (
          <p className="mt-1 inline-flex items-center gap-1.5 text-sm text-cool" role="status">
            <CheckCircle2 className="size-4" />
            {t('admin.updatedOf', { n: m.data.updated, total: m.data.scanned })}
          </p>
        )}
      </div>
      <Button
        size="sm"
        variant={armed ? 'danger' : 'secondary'}
        busy={m.isPending}
        onClick={() => {
          if (!armed) return setArmed(true)
          setArmed(false)
          m.mutate()
        }}
        aria-label={`${action}: ${title}`}
      >
        {action}
      </Button>
    </div>
  )
}

function StorageRow({ track, onDelete, busy }: { track: AdminTrack; onDelete: (force: boolean) => void; busy: boolean }) {
  const t = useT()
  // Deleting a master cascades playlist_tracks, so a track someone owns or has
  // in a playlist needs force=true.
  const inUse = track.owner_count > 0 || track.playlist_count > 0
  const meta = [
    track.artist,
    track.duration_sec != null ? fmtDuration(track.duration_sec) : null,
    `${track.codec} · ${track.bitrate}`,
    t('admin.owners', { n: track.owner_count }),
  ].filter(Boolean)
  return (
    <li className="track-row !cursor-default">
      <div className="min-w-0 flex-1 py-1.5">
        <div className="track-title">{track.title ?? track.video_id}</div>
        <div className="truncate text-[13px] text-ink-lo">{meta.join(' · ')}</div>
        {(track.playlist_count > 0 || !track.file_exists) && (
          <div className="mt-0.5 flex flex-wrap gap-x-3 text-[13px]">
            {track.playlist_count > 0 && <span className="text-sun">{t('admin.inPlaylists', { n: track.playlist_count })}</span>}
            {!track.file_exists && (
              <span className="inline-flex items-center gap-1 text-crit">
                <AlertTriangle className="size-3.5" />
                {t('admin.fileMissing')}
              </span>
            )}
          </div>
        )}
      </div>
      <span className="shrink-0 font-pixel text-base tabular-nums text-cool">{fmtBytes(track.file_size)}</span>
      <ConfirmButton
        label={inUse ? t('admin.forceDelete') : t('common.delete')}
        confirmLabel={inUse ? t('admin.forceDeleteConfirm') : undefined}
        disabled={busy}
        onConfirm={() => onDelete(inUse)}
      />
    </li>
  )
}

// ── System ───────────────────────────────────────────────────────────────────

function SystemView() {
  const t = useT()
  const q = useQuery({ queryKey: ['admin', 'system'], queryFn: () => api.adminSystem(), staleTime: 10_000 })
  if (q.isLoading) return <RowSkeletons count={4} />
  if (q.isError || !q.data) return <LoadError error={q.error} />
  const s = q.data
  const usedPct = s.library.total_bytes > 0 ? Math.min(100, (s.library.used_bytes / s.library.total_bytes) * 100) : 0
  const ok = (v: boolean | null, yes: string, no: string, unknown?: string) =>
    v === null ? <span className="text-ink-lo">{unknown ?? '—'}</span> : v ? <span className="text-cool">{yes}</span> : <span className="text-crit">{no}</span>

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <div className="settings-card">
        <h2 className="settings-heading">{t('admin.extraction')}</h2>
        <InfoRow label="yt-dlp" value={s.yt_dlp_version} />
        <InfoRow label={t('admin.probe')} value={ok(s.extraction.ok, t('admin.ok'), t('admin.failing'), t('admin.notChecked'))} />
        <InfoRow label={t('admin.checked')} value={fmtRelative(new Date(s.extraction.checked_at * 1000).toISOString())} />
        {s.extraction.error && <p className="mt-2 break-words text-sm text-crit">{s.extraction.error}</p>}
      </div>

      <div className="settings-card">
        <h2 className="settings-heading inline-flex items-center gap-2">
          <Cookie className="size-4" />
          {t('admin.cookies')}
        </h2>
        <InfoRow label={t('admin.configured')} value={ok(s.cookies.configured, t('admin.yes'), t('admin.no'))} />
        <InfoRow
          label={t('admin.source')}
          value={s.cookies.source === 'none' ? <span className="text-ink-lo">—</span> : (COOKIE_SOURCES[s.cookies.source] ?? s.cookies.source)}
        />
        {s.cookies.expiry && <InfoRow label={t('admin.expiry')} value={<CookieExpiry expiry={s.cookies.expiry} />} />}
        {s.cookies.listing_fallbacks && (
          <InfoRow
            label={t('admin.listingFallbacks')}
            value={
              s.cookies.listing_fallbacks.last_at
                ? `${fmtNumber(s.cookies.listing_fallbacks.count)} · ${fmtRelative(new Date(s.cookies.listing_fallbacks.last_at * 1000).toISOString())}`
                : fmtNumber(s.cookies.listing_fallbacks.count)
            }
          />
        )}
        {s.cookies.error && <p className="mt-2 break-words text-sm text-crit">{s.cookies.error}</p>}
      </div>

      <div className="settings-card">
        <h2 className="settings-heading inline-flex items-center gap-2">
          <Database className="size-4" />
          {t('admin.database')}
        </h2>
        <InfoRow label={t('admin.size')} value={fmtBytes(s.db.size_bytes)} />
        <p className="mt-2 break-all text-sm text-ink-lo">{s.db.path}</p>
      </div>

      <div className="settings-card">
        <h2 className="settings-heading inline-flex items-center gap-2">
          <HardDrive className="size-4" />
          {t('admin.disk')}
        </h2>
        <InfoRow label={t('admin.used')} value={fmtBytes(s.library.used_bytes)} />
        <InfoRow label={t('admin.free')} value={fmtBytes(s.library.free_bytes)} />
        <InfoRow label={t('admin.total')} value={fmtBytes(s.library.total_bytes)} />
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-ink-lo/20" role="progressbar" aria-valuenow={Math.round(usedPct)} aria-valuemin={0} aria-valuemax={100}>
          <div className={`h-full rounded-full ${usedPct > 90 ? 'bg-crit' : 'bg-gradient-to-r from-cool via-violet to-hot'}`} style={{ width: `${usedPct}%` }} />
        </div>
        <p className="mt-2 break-all text-sm text-ink-lo">{s.library.path}</p>
      </div>
    </div>
  )
}

// Where the server read its cookies from, by the setting's own name: the API
// sends a bare English word.
const COOKIE_SOURCES: Record<Exclude<AdminSystem['cookies']['source'], 'none'>, string> = {
  data: 'YT_COOKIES_DATA',
  file: 'YT_COOKIES_FILE',
  repo: 'cookies.txt',
}

/** Lapsed YouTube cookies are the quietest way prod breaks (extraction starts
 *  failing), so warn two weeks ahead. */
function CookieExpiry({ expiry }: { expiry: NonNullable<AdminSystem['cookies']['expiry']> }) {
  const t = useT()
  const days = expiry.days_remaining
  if (expiry.expired_count > 0 || (days != null && days < 0)) {
    return <span className="text-crit">{expiry.expired_count > 0 ? t('admin.expiredCount', { n: expiry.expired_count }) : t('admin.expired')}</span>
  }
  if (days == null) return <span className="text-ink-lo">{t('admin.sessionOnly')}</span>
  return <span className={days < 14 ? 'text-sun' : 'text-cool'}>{t('admin.daysLeft', { n: days })}</span>
}

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1">
      <span className="text-sm text-ink-lo">{label}</span>
      <span className="truncate font-pixel text-lg text-ink-hi">{value}</span>
    </div>
  )
}
