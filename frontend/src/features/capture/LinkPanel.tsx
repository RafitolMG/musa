import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Check, CloudDownload, FileDown, Heart, ListMusic, Play, RotateCcw, X } from 'lucide-react'
import type { FormatInfo } from '@/shared/api/types'
import { usePlayFrom } from '@/features/tracks/play'
import { libraryQuery } from '@/features/tracks/likes'
import { fmtDuration } from '@/shared/lib/format'
import { fmtPercent, useT } from '@/shared/i18n'
import { Button, ButtonLink } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { Skeleton } from '@/shared/ui/Section'
import { useCapture } from './useCapture'

const FILE_AUDIO = [
  { value: 'mp3-320', label: 'MP3 · 320' },
  { value: 'mp3-192', label: 'MP3 · 192' },
  { value: 'm4a', label: 'M4A' },
  { value: 'flac', label: 'FLAC' },
]
const ZIP_QUALITY = FILE_AUDIO

export function isLink(s: string) {
  const v = s.trim()
  return /^https?:\/\/\S+$/i.test(v) || /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\/\S+$/i.test(v)
}

function normalizeLink(s: string) {
  const v = s.trim()
  return /^https?:\/\//i.test(v) ? v : `https://${v}`
}

function videoIdOf(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.hostname.endsWith('youtu.be')) return u.pathname.slice(1) || null
    return u.searchParams.get('v')
  } catch {
    return null
  }
}

type Target = 'library' | 'file'

/** Paste a link in Search and it lands here: read it, choose library or file,
 *  download, then play it — without leaving the page. */
export function LinkPanel({ link, onClose }: { link: string; onClose: () => void }) {
  const t = useT()
  const c = useCapture()
  const playFrom = usePlayFrom()
  const url = normalizeLink(link)
  const [showAll, setShowAll] = useState(false)

  useEffect(() => {
    c.reset()
    c.setUrl(url)
    void c.analyze(url)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- analyze changes identity with its own url state
  }, [url])

  // Music defaults to "add to library"; anything else to a file.
  useEffect(() => {
    if (c.phase !== 'ready' || c.meta.is_playlist) return
    if (c.isMusic) c.selectAudio('mp3-320', 'library')
    else if (c.formats[0]) c.selectFormat(c.formats[0])
    else c.selectAudio('mp3-320', 'file')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.phase, c.committedUrl])

  const target: Target = c.meta.is_playlist
    ? c.playlistMode === 'import'
      ? 'library'
      : 'file'
    : c.selectedAudio && c.audioMode === 'library'
      ? 'library'
      : 'file'

  const setTarget = (v: Target) => {
    if (c.meta.is_playlist) c.setPlaylistMode(v === 'library' ? 'import' : 'zip')
    else c.selectAudio('mp3-320', v)
  }

  const library = useQuery({ ...libraryQuery, enabled: c.phase === 'done' && c.completedAsImport })
  const landed = useMemo(() => {
    const id = videoIdOf(url)
    return id ? library.data?.items.find((x) => x.video_id === id) : undefined
  }, [library.data, url])

  const title = c.meta.is_playlist ? c.meta.playlist_title : c.meta.title
  const thumb = c.thumbnailUrl ?? c.meta.thumbnail_url

  return (
    <section className="link-panel animate-fade-in" aria-live="polite" aria-label={t('capture.title')}>
      <div className="flex items-start gap-4">
        {c.phase === 'analyzing' ? (
          <Skeleton className="aspect-video w-32 sm:w-44 shrink-0 rounded-sm" />
        ) : (
          <Cover src={thumb} shape="video" size="md" className="w-32 sm:w-44 shrink-0 rounded-sm" />
        )}
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="page-kicker !text-sm mb-0.5">{c.meta.is_playlist ? t('capture.playlist') : t('search.link')}</div>
          {c.phase === 'analyzing' ? (
            <>
              <Skeleton className="h-5 w-3/4 rounded-sm mb-2" />
              <p className="text-sm text-ink-lo">{t('capture.analyzing')}</p>
            </>
          ) : (
            <>
              {title ? (
                <h2 className="line-clamp-2 text-base sm:text-lg font-bold text-ink-hi break-words">{title}</h2>
              ) : (
                <h2 className="truncate font-pixel text-lg text-ink-mid">{url.replace(/^https?:\/\/(www\.)?/, '')}</h2>
              )}
              <p className="truncate text-sm text-ink-mid">
                {c.meta.is_playlist
                  ? t('capture.playlistTracks', { n: c.meta.playlist_count ?? c.playlistTracks.length })
                  : [c.meta.uploader, c.meta.duration_sec ? fmtDuration(c.meta.duration_sec) : null].filter(Boolean).join(' · ')}
              </p>
            </>
          )}
        </div>
        {c.phase !== 'downloading' && (
          <button type="button" onClick={onClose} aria-label={t('capture.close')} title={t('capture.close')} className="focus-vis transport-btn -mr-2 -mt-1">
            <X className="size-5" />
          </button>
        )}
      </div>

      {c.phase === 'error' && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-sm border border-crit/40 bg-crit/10 px-3 py-2.5">
          <AlertTriangle className="size-5 text-crit shrink-0" />
          <p className="min-w-0 flex-1 text-sm text-ink-hi break-words">{c.errorMsg ?? t('common.error')}</p>
          <Button size="sm" icon={<RotateCcw className="size-4" />} onClick={() => void c.analyze(url)}>
            {t('common.retry')}
          </Button>
        </div>
      )}

      {c.phase === 'ready' && (
        <div className="mt-5 space-y-4">
          <div role="radiogroup" aria-label={t('capture.mode')} className="grid gap-2 sm:grid-cols-2">
            <TargetOption
              on={target === 'library'}
              disabled={!c.meta.is_playlist && !c.isMusic}
              onClick={() => setTarget('library')}
              icon={<Heart className="size-5" />}
              title={c.meta.is_playlist ? t('capture.importPlaylist') : t('capture.toLibrary')}
              hint={c.meta.is_playlist ? t('capture.importPlaylistHint') : c.isMusic ? t('capture.toLibraryHint') : t('capture.notMusic')}
            />
            <TargetOption
              on={target === 'file'}
              onClick={() => setTarget('file')}
              icon={<FileDown className="size-5" />}
              title={c.meta.is_playlist ? t('capture.zip') : t('capture.toDevice')}
              hint={c.meta.is_playlist ? t('capture.zipHint') : t('capture.toDeviceHint')}
            />
          </div>

          {target === 'file' && !c.meta.is_playlist && (
            <FileFormats
              isMusic={c.isMusic}
              formats={c.formats}
              selectedAudio={c.audioMode === 'file' ? c.selectedAudio : null}
              selectedFormat={c.selectedFormat}
              onAudio={(q) => c.selectAudio(q, 'file')}
              onVideo={c.selectFormat}
            />
          )}
          {target === 'file' && c.meta.is_playlist && (
            <div>
              <div className="field-label mb-2">{t('capture.quality')}</div>
              <div className="flex flex-wrap gap-2">
                {ZIP_QUALITY.map((q) => (
                  <button key={q.value} type="button" onClick={() => c.setPlaylistQuality(q.value)} aria-pressed={c.playlistQuality === q.value} className={`chip ${c.playlistQuality === q.value ? 'chip-on' : ''}`}>
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {c.meta.is_playlist && c.playlistTracks.length > 0 && (
            <div>
              <ol className="playlist-peek">
                {(showAll ? c.playlistTracks : c.playlistTracks.slice(0, 5)).map((tr, i) => (
                  <li key={tr.id} className="flex items-center gap-3 py-1.5">
                    <span className="w-6 text-right font-pixel text-base text-ink-lo tabular-nums">{i + 1}</span>
                    <span className="min-w-0 flex-1 truncate text-sm text-ink-hi">{tr.title}</span>
                    {tr.duration_sec ? <span className="font-pixel text-base text-ink-lo tabular-nums">{fmtDuration(tr.duration_sec)}</span> : null}
                  </li>
                ))}
              </ol>
              {c.playlistTracks.length > 5 && (
                <button type="button" onClick={() => setShowAll((v) => !v)} className="mt-1 text-sm font-semibold text-cool hover:underline">
                  {showAll ? t('common.showLess') : `${t('common.seeAll')} (${c.playlistTracks.length})`}
                </button>
              )}
            </div>
          )}

          <Button
            variant="primary"
            size="lg"
            className="w-full sm:w-auto"
            icon={<CloudDownload className="size-5" />}
            onClick={() => void c.startDownload()}
            disabled={!c.meta.is_playlist && !c.selectedAudio && !c.selectedFormat}
          >
            {t('capture.start')}
          </Button>
        </div>
      )}

      {c.phase === 'downloading' && (
        <div className="mt-5">
          <div className="mb-2 flex items-baseline justify-between gap-3 text-sm">
            <span className="text-ink-hi font-semibold">
              {t(`capture.status.${c.status === 'queued' ? 'queued' : c.progress >= 99 ? 'processing' : 'downloading'}`)}
              {c.trackInfo && <span className="ml-2 font-normal text-ink-mid">{t('capture.track', { i: c.trackInfo.index, n: c.trackInfo.total })}</span>}
            </span>
            <span className="font-pixel text-lg tabular-nums text-cool">{fmtPercent(c.progress)}</span>
          </div>
          <div className="scrubber-rail !h-1.5">
            <div className="scrubber-fill transition-transform duration-300" style={{ transform: `scaleX(${Math.min(1, c.progress / 100)})` }} />
          </div>
          {c.trackInfo?.title && <p className="mt-2 truncate text-sm text-ink-lo">{c.trackInfo.title}</p>}
          <Button size="sm" variant="ghost" className="mt-3" icon={<X className="size-4" />} onClick={() => void c.abort()}>
            {t('capture.abort')}
          </Button>
        </div>
      )}

      {c.phase === 'done' && (
        <div className="mt-5 flex flex-wrap items-center gap-3">
          <Check className="size-6 shrink-0 text-cool" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-ink-hi">
              {c.completedAsImport ? (c.meta.is_playlist ? t('capture.doneLibraryPlaylist') : t('capture.doneLibrary')) : t('capture.done')}
            </p>
            {c.importSummary && c.meta.is_playlist && (
              <p className="text-sm text-ink-mid">
                {[
                  t('capture.new', { n: c.importSummary.imported }),
                  c.importSummary.reused ? t('capture.reused', { n: c.importSummary.reused }) : null,
                  c.importSummary.skipped ? t('capture.skipped', { n: c.importSummary.skipped }) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {landed && (
              <Button variant="primary" icon={<Play className="size-4 fill-current" />} onClick={() => playFrom([landed], 0, null)}>
                {t('capture.playNow')}
              </Button>
            )}
            {c.completedAsImport && (
              <ButtonLink to="/playlists/liked" icon={<ListMusic className="size-4" />}>
                {t('capture.openLiked')}
              </ButtonLink>
            )}
            <Button variant="ghost" onClick={onClose}>
              {t('common.done')}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}

function TargetOption({
  on,
  disabled,
  onClick,
  icon,
  title,
  hint,
}: {
  on: boolean
  disabled?: boolean
  onClick: () => void
  icon: React.ReactNode
  title: string
  hint: string
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      disabled={disabled}
      onClick={onClick}
      className={`target-option focus-vis ${on ? 'is-on' : ''}`}
    >
      <span className="target-option-icon">{icon}</span>
      <span className="min-w-0">
        <span className="block font-semibold text-ink-hi">{title}</span>
        <span className="block text-[13px] leading-snug text-ink-lo">{hint}</span>
      </span>
    </button>
  )
}

function FileFormats({
  isMusic,
  formats,
  selectedAudio,
  selectedFormat,
  onAudio,
  onVideo,
}: {
  isMusic: boolean
  formats: FormatInfo[]
  selectedAudio: string | null
  selectedFormat: FormatInfo | null
  onAudio: (q: string) => void
  onVideo: (f: FormatInfo) => void
}) {
  const t = useT()
  return (
    <div className="space-y-3">
      <div>
        <div className="field-label mb-2">{t('capture.audio')}</div>
        <div className="flex flex-wrap gap-2">
          {FILE_AUDIO.map((q) => (
            <button key={q.value} type="button" onClick={() => onAudio(q.value)} aria-pressed={selectedAudio === q.value} className={`chip ${selectedAudio === q.value ? 'chip-on' : ''}`}>
              {q.label}
            </button>
          ))}
        </div>
      </div>
      {!isMusic && formats.length > 0 && (
        <div>
          <div className="field-label mb-2">{t('capture.video')}</div>
          <div className="flex flex-wrap gap-2">
            {formats.map((f) => (
              <button
                key={f.format_code}
                type="button"
                onClick={() => onVideo(f)}
                aria-pressed={!selectedAudio && selectedFormat?.format_code === f.format_code}
                className={`chip ${!selectedAudio && selectedFormat?.format_code === f.format_code ? 'chip-on' : ''}`}
              >
                {f.resolution}
                {f.size_display && <span className="opacity-70">· {f.size_display}</span>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
