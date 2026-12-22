import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleCheck, Download, FileUp, ListMusic, RefreshCw, TriangleAlert } from 'lucide-react'
import { useAuth } from '@/features/auth/AuthProvider'
import { likedListName, listIdOf } from '@/features/capture/likedLists'
import { slimTrackListCsv } from '@/features/capture/trackListCsv'
import { ApiError, api, wsUrl } from '@/shared/api/client'
import { errorText, jobErrorText } from '@/shared/api/errorText'
import type { YtmPlaylist } from '@/shared/api/types'
import { useT } from '@/shared/i18n'
import { Button, ButtonLink } from '@/shared/ui/Button'
import { Notice, Section } from '@/shared/ui/Section'
import { Thumb } from '@/shared/ui/Thumb'

type Phase = 'idle' | 'running' | 'done' | 'error'

type Skipped = { title: string; message: string }

const YTM_PLAYLISTS_KEY = ['ytm-playlists']

/**
 * Bulk-import into the library. A YouTube / YouTube Music playlist link is
 * downloaded as is. A public Spotify playlist link (read via the embed,
 * ~100-track cap) or a list — Exportify CSV / "Artist - Title" lines — is
 * re-found track by track on YouTube Music; tracks with no confident match are
 * reported, not guessed. Admins also get the playlists of the YouTube Music
 * account the server signs in with, one tap each.
 */
export default function ImportPage() {
  const t = useT()
  const { user } = useAuth()

  const [source, setSource] = useState('')
  const [name, setName] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [playlistName, setPlaylistName] = useState<string | null>(null)
  const [capped, setCapped] = useState(false)
  const [total, setTotal] = useState(0)
  const [pct, setPct] = useState(0)
  const [currentTitle, setCurrentTitle] = useState<string | null>(null)
  const [counts, setCounts] = useState({ imported: 0, reused: 0, no_match: 0, skipped: 0 })
  const [skips, setSkips] = useState<Skipped[]>([])

  const wsRef = useRef<WebSocket | null>(null)
  const progressRef = useRef<HTMLDivElement | null>(null)
  const qc = useQueryClient()

  // The imported songs are now in the library; Liked Songs caches it forever.
  useEffect(() => {
    if (phase !== 'done') return
    for (const key of ['library', 'catalog', 'jobs', 'activity', 'playlists', YTM_PLAYLISTS_KEY[0]]) {
      void qc.invalidateQueries({ queryKey: [key] })
    }
  }, [phase, qc])

  useEffect(
    () => () => {
      const ws = wsRef.current
      wsRef.current = null
      ws?.close()
    },
    [],
  )

  const reset = () => {
    setPlaylistName(null)
    setCapped(false)
    setTotal(0)
    setPct(0)
    setCurrentTitle(null)
    setCounts({ imported: 0, reused: 0, no_match: 0, skipped: 0 })
    setSkips([])
    setErrorMsg(null)
  }

  const subscribe = useCallback((jobId: string, attempt = 0) => {
    const old = wsRef.current
    wsRef.current = null
    old?.close()
    const ws = new WebSocket(wsUrl(`/ws/progress/${jobId}`))
    wsRef.current = ws
    // Distinguishes "the server finished and closed" from "the connection
    // dropped mid-import", which otherwise leaves the page stuck on progress
    // that will never advance (same guard as useCapture).
    let terminated = false
    let heard = false
    let snapshotStatus: string | null = null
    ws.onmessage = (ev) => {
      heard = true
      const d = JSON.parse(ev.data) as Record<string, unknown>
      switch (d.type) {
        case 'snapshot': {
          const job = d.job as Record<string, unknown>
          snapshotStatus = (job.status as string) ?? null
          if (job.playlist_title) setPlaylistName(job.playlist_title as string)
          if (job.playlist_count) setTotal(job.playlist_count as number)
          break
        }
        case 'metadata':
          setPlaylistName((d.title as string) ?? null)
          setTotal((d.count as number) ?? 0)
          setCapped(Boolean(d.capped))
          break
        case 'track':
          setCurrentTitle((d.title as string) ?? null)
          break
        case 'progress':
          setPct((d.value as number) ?? 0)
          break
        case 'track_skipped': {
          // A server from before `reason` only said so in English.
          const noMatch = d.reason === 'no_match' || String(d.message ?? '').includes('no match')
          const message = noMatch ? t('import.noMatchOne') : ((d.message as string) ?? '')
          setCounts((c) => ({
            ...c,
            no_match: c.no_match + (noMatch ? 1 : 0),
            skipped: c.skipped + (noMatch ? 0 : 1),
          }))
          setSkips((s) => [...s, { title: (d.title as string) ?? '?', message }])
          break
        }
        case 'done':
          setCounts({
            imported: (d.imported as number) ?? 0,
            reused: (d.reused as number) ?? 0,
            no_match: (d.no_match as number) ?? 0,
            skipped: (d.skipped as number) ?? 0,
          })
          setPct(100)
          setCurrentTitle(null)
          setPhase('done')
          terminated = true
          ws.close()
          break
        case 'error':
          setErrorMsg(jobErrorText({
            message: (d.message as string) ?? t('import.failed'),
            reason: d.reason as string | undefined,
          }))
          setPhase('error')
          terminated = true
          ws.close()
          break
        case 'cancelled':
          setPhase('idle')
          terminated = true
          ws.close()
          break
      }
    }
    ws.onerror = () => {
      // Always followed by onclose, which decides the phase.
      setErrorMsg(t('import.lostConnection'))
    }
    ws.onclose = () => {
      // Closed on purpose: a new import, or the page went away.
      if (wsRef.current !== ws || terminated) return
      // Finished before we subscribed and its outcome has expired server-side:
      // the row still says how it ended.
      if (snapshotStatus === 'done') {
        setPct(100)
        setPhase('done')
        return
      }
      if (snapshotStatus === 'cancelled') {
        setPhase('idle')
        return
      }
      if (snapshotStatus === 'error' || snapshotStatus === 'interrupted') {
        setPhase('error')
        return
      }
      // Dropped mid-import: it goes on server-side, so follow it again. The
      // server replays how it ended if it already has.
      const next = heard ? 0 : attempt + 1
      if (next <= 5) {
        window.setTimeout(() => {
          if (wsRef.current === ws) subscribe(jobId, next)
        }, 2000)
        return
      }
      setErrorMsg((m) => m ?? t('import.maybeRunning'))
      setPhase((p) => (p === 'running' ? 'error' : p))
    }
  }, [t])

  const start = useCallback(async () => {
    if (!source.trim() || phase === 'running') return
    reset()
    setPhase('running')
    try {
      const ytUrl = youtubePlaylistUrl(source)
      // A pasted list has no name of its own, and the server's stand-in is English.
      const unnamed = /^https?:\/\/\S+$/.test(source.trim()) ? '' : t('import.defaultName')
      const { job_id } = ytUrl
        ? await api.downloadPlaylist(ytUrl, { name: name.trim() || likedListName(listIdOf(ytUrl)) || '' })
        : await api.importTracklist(slimTrackListCsv(source.trim()), name.trim() || unnamed)
      subscribe(job_id)
    } catch (e) {
      setErrorMsg(errorText(e))
      setPhase('error')
    }
  }, [source, name, phase, subscribe, t])

  const importYtm = useCallback(
    async (p: YtmPlaylist) => {
      if (phase === 'running') return
      const title = likedListName(p.id) ?? p.title
      reset()
      setPlaylistName(title)
      setPhase('running')
      requestAnimationFrame(() => progressRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }))
      try {
        const { job_id } = await api.downloadPlaylist(p.url, { name: title })
        subscribe(job_id)
      } catch (e) {
        setErrorMsg(errorText(e))
        setPhase('error')
      }
    },
    [phase, subscribe, t],
  )

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // let the same file be picked again later
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => setSource(String(reader.result ?? ''))
    reader.readAsText(file)
    setName(nameFromFile(file.name))
  }

  const running = phase === 'running'

  return (
    <div className="max-w-3xl">
      <h1 className="page-title mb-2 text-3xl sm:text-4xl">{t('nav.import')}</h1>
      <p className="mb-6 text-ink-mid">{t('import.intro')}</p>

      {user?.role === 'ADMIN' && <YtmAccountPlaylists busy={running} onImport={importYtm} />}

      <div className="settings-card mb-6">
        <label htmlFor="import-source" className="field-label">
          {t('import.sourceLabel')}
        </label>
        <textarea
          id="import-source"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          disabled={running}
          rows={7}
          spellCheck={false}
          placeholder={t('import.placeholder')}
          className="input !h-auto min-h-[9rem] w-full resize-y !rounded-md py-3 font-pixel text-lg leading-snug disabled:opacity-60"
        />
        <p className="mt-2 text-sm text-ink-lo">{t('import.limits')}</p>
        <label htmlFor="import-name" className="field-label mt-4 block">
          {t('import.nameLabel')}
        </label>
        <input
          id="import-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={running}
          maxLength={200}
          placeholder={t('import.namePlaceholder')}
          className="input w-full disabled:opacity-60"
        />
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <label className={`${running ? 'pointer-events-none opacity-40' : ''}`}>
            <span className="sr-only">{t('import.uploadCsv')}</span>
            <input type="file" accept=".csv,text/csv,text/plain" disabled={running} onChange={onFile} className="peer sr-only" />
            <span
              aria-hidden
              className="focus-vis inline-flex h-10 cursor-pointer items-center gap-2 rounded-sm border border-border px-3.5 font-pixel text-base uppercase tracking-widest text-ink-mid transition hover:border-cool/70 hover:text-ink-hi peer-focus-visible:outline-2 peer-focus-visible:outline-cool"
            >
              <FileUp className="size-4" />
              {t('import.uploadCsv')}
            </span>
          </label>
          <Button variant="primary" icon={<Download className="size-4" />} busy={running} disabled={!source.trim()} onClick={start}>
            {running ? t('import.importing') : t('import.start')}
          </Button>
        </div>
      </div>

      {phase === 'error' && <Notice tone="error" icon={<TriangleAlert className="size-6" />} title={t('import.failed')} hint={errorMsg ?? undefined} />}

      {(running || phase === 'done') && (
        <div ref={progressRef} className="settings-card mb-6 scroll-mt-4" aria-live="polite">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <div className="min-w-0 truncate font-semibold text-ink-hi">
              {playlistName ?? t('import.importing')}
              {capped && <span className="ml-2 text-sm font-normal text-sun">{t('import.capped', { n: total })}</span>}
            </div>
            {total > 0 && <div className="shrink-0 text-sm text-ink-lo tabular-nums">{t('common.tracks', { n: total })}</div>}
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-ink-lo/20"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
          >
            <div className="h-full rounded-full bg-gradient-to-r from-violet via-hot to-sun transition-[width]" style={{ width: `${pct}%` }} />
          </div>
          {running && currentTitle && <div className="mt-2 truncate text-sm text-ink-mid">{currentTitle}</div>}
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="text-cool">{t('import.new', { n: counts.imported })}</span>
            {counts.reused > 0 && <span className="text-violet">{t('import.reused', { n: counts.reused })}</span>}
            {counts.no_match > 0 && <span className="text-sun">{t('import.noMatch', { n: counts.no_match })}</span>}
            {counts.skipped > 0 && <span className="text-crit">{t('import.skipped', { n: counts.skipped })}</span>}
          </div>
          {phase === 'done' && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 text-cool">
                <CircleCheck className="size-4" />
                {t('import.complete')}
              </span>
              <ButtonLink to="/playlists/liked" size="sm" icon={<ListMusic className="size-4" />} className="ml-auto">
                {t('import.openLiked')}
              </ButtonLink>
            </div>
          )}
        </div>
      )}

      {skips.length > 0 && (
        <Section title={t('import.problems', { n: skips.length })}>
          <ul className="divide-y divide-border/60">
            {skips.map((s, i) => (
              <li key={i} className="py-2">
                <div className="truncate text-ink-hi">{s.title}</div>
                <div className="truncate text-sm text-ink-lo">{s.message}</div>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  )
}

/** The YouTube Music account's playlists, liked songs first, as its library
 *  lists them. Hidden when the server has no cookies. */
function YtmAccountPlaylists({ busy, onImport }: { busy: boolean; onImport: (p: YtmPlaylist) => void }) {
  const t = useT()
  const q = useQuery({ queryKey: YTM_PLAYLISTS_KEY, queryFn: api.ytmPlaylists, retry: false, staleTime: 5 * 60_000 })
  if (q.error) {
    // 409: the server has no cookies. 404: a server from before this list.
    if (q.error instanceof ApiError && (q.error.status === 409 || q.error.status === 404)) return null
    return <Notice tone="error" icon={<TriangleAlert className="size-6" />} title={t('import.ytmFailed')} hint={errorText(q.error)} />
  }
  if (!q.data?.length) return null
  return (
    <Section title={t('import.ytmTitle')} note={t('import.ytmHint')}>
      <ul className="settings-card divide-y divide-border/60 !py-1">
        {q.data.map((p) => {
          const title = likedListName(p.id) ?? p.title
          const action = p.playlist_id ? t('import.ytmUpdate') : t('import.start')
          return (
            <li key={p.id} className="flex items-center gap-3 py-2">
              <Thumb src={p.thumbnail} ratio="square" className="size-12 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-ink-hi">{title}</div>
                {p.count != null && <div className="text-sm text-ink-lo">{t('common.tracks', { n: p.count })}</div>}
              </div>
              {p.playlist_id && (
                <ButtonLink
                  to={`/playlists/${p.playlist_id}`}
                  size="sm"
                  variant="ghost"
                  aria-label={`${t('import.ytmOpen')} ${title}`}
                >
                  {t('import.ytmOpen')}
                </ButtonLink>
              )}
              <Button
                size="sm"
                variant={p.playlist_id ? 'secondary' : 'cool'}
                icon={p.playlist_id ? <RefreshCw className="size-4" /> : <Download className="size-4" />}
                disabled={busy}
                aria-label={`${action} ${title}`}
                onClick={() => onImport(p)}
              >
                {action}
              </Button>
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

/** A YouTube or YouTube Music playlist link, which is downloaded as is rather
 *  than searched for track by track. */
function youtubePlaylistUrl(text: string): string | null {
  const s = text.trim()
  if (!s || /\s/.test(s)) return null
  try {
    const u = new URL(s)
    const host = u.hostname.toLowerCase()
    const youtube = host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')
    return youtube && u.searchParams.get('list') ? s : null
  } catch {
    return null
  }
}

/** Exportify names its files after the playlist, lowercased and with `_` for
 *  spaces: "late_night_drive.csv" → "Late night drive". */
function nameFromFile(file: string): string {
  const base = file.replace(/\.[^.]+$/, '').replace(/_+/g, ' ').trim()
  return base.charAt(0).toUpperCase() + base.slice(1)
}
