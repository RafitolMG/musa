import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { BarChart3, ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { StatsPeriod, StatsResponse } from '@/shared/api/types'
import { ArtistCard } from '@/features/tracks/cards'
import { albumPath } from '@/features/tracks/links'
import { usePlayFrom } from '@/features/tracks/play'
import { TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { Bars, type Bar } from '@/features/stats/Bars'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { fmtNumber, fmtPercent, useLang, useT, type TFn } from '@/shared/i18n'
import { ButtonLink, IconButton } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { MediaCard } from '@/shared/ui/MediaCard'
import { Chips, Notice, RowSkeletons, Section, Shelf } from '@/shared/ui/Section'
import { Link } from 'react-router-dom'

type Period = Exclude<StatsPeriod, 'days'>

const day = (iso: string) => new Date(`${iso}T12:00:00`)

/** Minutes listened over a calendar period, against the one before it. */
export default function StatsPage() {
  const t = useT()
  const [period, setPeriod] = useState<Period>('month')
  const [offset, setOffset] = useState(0)
  const q = useQuery({
    queryKey: ['my-stats', period, offset],
    queryFn: () => api.myStats(period, offset),
    staleTime: 60_000,
    placeholderData: (p) => p,
  })
  const pick = (p: Period) => {
    setPeriod(p)
    setOffset(0)
  }
  const s = q.data

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="page-title flex-1 text-3xl sm:text-4xl">{t('nav.stats')}</h1>
        <Chips<Period>
          label={t('stats.window')}
          value={period}
          onChange={pick}
          options={[
            { value: 'week', label: t('stats.week') },
            { value: 'month', label: t('stats.month') },
            { value: 'year', label: t('stats.year') },
            { value: 'all', label: t('stats.all') },
          ]}
        />
      </div>

      {q.isLoading ? (
        <RowSkeletons count={8} />
      ) : q.isError || !s ? (
        <Notice tone="error" title={t('common.loadError')} />
      ) : !s.has_listens ? (
        <Notice icon={<BarChart3 className="size-6" />} title={t('stats.empty')} hint={t('stats.emptyHint')}>
          <ButtonLink to="/search" variant="primary" icon={<Search className="size-4" />}>
            {t('nav.search')}
          </ButtonLink>
        </Notice>
      ) : (
        <>
          <PeriodNav s={s} onStep={(d) => setOffset((o) => Math.max(0, o + d))} />
          <Readout s={s} />
          {s.totals.minutes === 0 ? (
            <Notice icon={<BarChart3 className="size-6" />} title={t('stats.emptyPeriod')} />
          ) : (
            // A fresh mount per period: the shelves snap, and a card kept across
            // periods (same key) would re-snap the new list part-way along.
            <Body key={`${s.period}:${s.offset}`} s={s} />
          )}
        </>
      )}
    </div>
  )
}

function usePeriodText() {
  const lang = useLang()
  const t = useT()
  return useMemo(() => {
    const monthYear = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' })
    const month = new Intl.DateTimeFormat(lang, { month: 'long' })
    const dayMonth = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short' })
    const fullDate = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long', year: 'numeric' })
    const last = (s: StatsResponse) => new Date(day(s.end).getTime() - 86_400_000)
    return {
      fullDate: (iso: string) => fullDate.format(day(iso)),
      title: (s: StatsResponse) => {
        if (s.period === 'month') return monthYear.format(day(s.start))
        if (s.period === 'year') return s.start.slice(0, 4)
        if (s.period === 'all') return t('stats.since', { date: monthYear.format(day(s.start)) })
        return `${dayMonth.format(day(s.start))} – ${dayMonth.format(last(s))}`
      },
      previous: (s: StatsResponse) => {
        if (s.period === 'month') {
          const d = day(s.start)
          d.setMonth(d.getMonth() - 1)
          return month.format(d)
        }
        if (s.period === 'year') return String(Number(s.start.slice(0, 4)) - 1)
        return t('stats.prevWeek')
      },
    }
  }, [lang, t])
}

function PeriodNav({ s, onStep }: { s: StatsResponse; onStep: (d: number) => void }) {
  const t = useT()
  const text = usePeriodText()
  return (
    <div className="mb-4 flex items-center gap-2">
      {s.period !== 'all' && (
        <IconButton label={t('stats.prev')} disabled={!s.has_previous} onClick={() => onStep(1)}>
          <ChevronLeft className="size-5" />
        </IconButton>
      )}
      <h2 className="min-w-0 truncate text-xl font-bold text-ink-hi first-letter:uppercase">{text.title(s)}</h2>
      {s.period !== 'all' && (
        <IconButton label={t('stats.next')} disabled={!s.has_next} onClick={() => onStep(-1)}>
          <ChevronRight className="size-5" />
        </IconButton>
      )}
    </div>
  )
}

/** The period's figures in one deck readout, like the admin overview. */
function Readout({ s }: { s: StatsResponse }) {
  const t = useT()
  const text = usePeriodText()
  const readings: [string, number][] = [
    [t('stats.listens'), s.totals.listens],
    [t('stats.songs'), s.totals.tracks],
    [t('stats.artists'), s.totals.artists],
    [t('stats.days'), s.totals.days],
  ]
  return (
    <section className="settings-card mb-9">
      <div className="flex flex-col-reverse">
        <span className="mt-1 text-sm text-ink-mid">{t('stats.minutesListened')}</span>
        <span className="font-pixel text-6xl leading-none tabular-nums text-cool [text-shadow:0_0_14px_currentColor] sm:text-7xl">
          {fmtNumber(s.totals.minutes)}
        </span>
      </div>
      {s.previous && <Comparison s={s} prev={text.previous(s)} />}
      <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
        {readings.map(([label, value]) => (
          <div key={label} className="flex flex-col-reverse">
            <dt className="mt-1 text-sm text-ink-mid">{label}</dt>
            <dd className="font-pixel text-4xl leading-none tabular-nums text-ink-hi">{fmtNumber(value)}</dd>
          </div>
        ))}
      </dl>
      {s.estimated_until && (
        <p className="mt-4 text-sm text-ink-lo">{t('stats.estimated', { date: text.fullDate(s.estimated_until) })}</p>
      )}
    </section>
  )
}

function Comparison({ s, prev }: { s: StatsResponse; prev: string }) {
  const t = useT()
  const p = s.previous!
  if (p.minutes === 0) return <p className="mt-2 text-sm text-ink-lo">{t('stats.vsNone', { prev })}</p>
  const pct = Math.round(((s.totals.minutes - p.minutes) / p.minutes) * 100)
  const sign = pct > 0 ? '+' : pct < 0 ? '−' : '±'
  return (
    <p className="mt-2 text-sm text-ink-mid">
      <span className={`font-pixel text-lg ${pct >= 0 ? 'text-cool' : 'text-sun'}`}>
        {sign}
        {fmtPercent(Math.abs(pct))}
      </span>{' '}
      {t(p.partial ? 'stats.vsPartial' : 'stats.vs', { prev })}
    </p>
  )
}

function Body({ s }: { s: StatsResponse }) {
  const t = useT()
  const lang = useLang()
  const playFrom = usePlayFrom()
  const tracks = useMemo(() => s.top_tracks.map(catalogToLibrary), [s.top_tracks])
  const newTracks = useMemo(() => (s.discoveries?.tracks ?? []).map(catalogToLibrary), [s.discoveries])
  const ctx = { label: t('stats.topSongs'), to: '/stats', kind: 'stats' }
  const min = (n: number) => t('stats.min', { n: fmtNumber(n) })

  return (
    <>
      <Section title={t('stats.timeline')}>
        <Bars bars={timelineBars(s, lang, t)} caption={t('stats.timeline')} />
      </Section>

      {s.top_artists.length > 0 && (
        <Section title={t('stats.topArtists')}>
          <Shelf>
            {s.top_artists.map((a) => (
              <ArtistCard key={a.artist} name={a.artist} subtitle={min(a.minutes)} />
            ))}
          </Shelf>
        </Section>
      )}

      {tracks.length > 0 && (
        <Section title={t('stats.topSongs')}>
          <TrackList>
            {tracks.map((x, i) => (
              <TrackRow
                key={`${x.video_id}/${x.codec}/${x.bitrate}`}
                track={x}
                index={i + 1}
                owned={!!s.top_tracks[i]?.is_owned}
                trailing={<span className="hidden shrink-0 font-pixel text-lg text-ink-mid sm:inline">{min(s.top_tracks[i].minutes)}</span>}
                onPlay={() => playFrom(tracks, i, ctx)}
              />
            ))}
          </TrackList>
        </Section>
      )}

      {s.top_albums.length > 0 && (
        <Section title={t('stats.topAlbums')}>
          <Shelf>
            {s.top_albums.map((a) => (
              <MediaCard
                key={`${a.album}/${a.artist}`}
                art={<Cover src={a.thumbnail_url} size="md" />}
                title={a.album}
                subtitle={[a.artist, min(a.minutes)].filter(Boolean).join(' · ')}
                to={albumPath(a.album, a.artist)}
              />
            ))}
          </Shelf>
        </Section>
      )}

      {s.top_genres.length > 0 && (
        <Section title={t('stats.genres')}>
          <ul className="stats-panel space-y-3 py-4">
            {s.top_genres.map((g) => (
              <li key={g.slug}>
                <Link to={`/explore/${g.slug}`} className="group focus-vis flex items-center gap-3 rounded-sm">
                  <span className="w-36 shrink-0 truncate text-sm font-semibold text-ink-hi group-hover:text-cool sm:w-48">
                    {lang === 'en' ? g.title_en : g.title}
                  </span>
                  <span className="relative h-2.5 flex-1">
                    <span className="stats-bar absolute inset-y-0 left-0 !rounded-r-[4px] !rounded-l-none" style={{ width: `${Math.max(1, g.share * 100)}%` }} />
                  </span>
                  <span className="w-12 shrink-0 text-right font-pixel text-lg tabular-nums text-ink-mid">
                    {fmtPercent(g.share * 100)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {s.discoveries && (s.discoveries.artist_count > 0 || s.discoveries.track_count > 0) && (
        <Section
          title={t('stats.discoveries')}
          note={`${t('stats.newArtists', { n: s.discoveries.artist_count })} · ${t('stats.newSongs', { n: s.discoveries.track_count })}`}
        >
          {s.discoveries.artists.length > 0 && (
            <Shelf className="mb-4">
              {s.discoveries.artists.map((a) => (
                <ArtistCard key={a.artist} name={a.artist} subtitle={min(a.minutes)} />
              ))}
            </Shelf>
          )}
          {newTracks.length > 0 && (
            <TrackList>
              {newTracks.map((x, i) => (
                <TrackRow
                  key={`${x.video_id}/${x.codec}/${x.bitrate}`}
                  track={x}
                  owned={!!s.discoveries!.tracks[i]?.is_owned}
                  onPlay={() => playFrom(newTracks, i, { label: t('stats.discoveries'), to: '/stats', kind: 'stats' })}
                />
              ))}
            </TrackList>
          )}
        </Section>
      )}

      <Section title={t('stats.when')}>
        <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
          <div>
            <h3 className="mb-2 text-sm text-ink-mid">{t('stats.byHour')}</h3>
            <Bars
              caption={t('stats.byHour')}
              bars={s.clock.hours.map((m, h) => ({
                key: String(h),
                value: m,
                label: `${h}:00`,
                reading: min(m),
                tick: h % 6 === 0 ? String(h) : null,
              }))}
            />
          </div>
          <div>
            <h3 className="mb-2 text-sm text-ink-mid">{t('stats.byWeekday')}</h3>
            <Bars caption={t('stats.byWeekday')} bars={weekdayBars(s, lang, min)} />
          </div>
        </div>
      </Section>
    </>
  )
}

function weekdayBars(s: StatsResponse, lang: string, min: (n: number) => string): Bar[] {
  const long = new Intl.DateTimeFormat(lang, { weekday: 'long' })
  const short = new Intl.DateTimeFormat(lang, { weekday: 'short' })
  // 2024-01-01 was a Monday, the first weekday the server counts from.
  return s.clock.weekdays.map((m, i) => {
    const d = new Date(2024, 0, 1 + i, 12)
    return { key: String(i), value: m, label: long.format(d), reading: min(m), tick: short.format(d).replace('.', '') }
  })
}

function timelineBars(s: StatsResponse, lang: string, t: TFn): Bar[] {
  const min = (n: number) => t('stats.min', { n: fmtNumber(n) })
  const n = s.timeline.length
  if (s.unit === 'day') {
    const label = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short' })
    const weekday = new Intl.DateTimeFormat(lang, { weekday: 'short' })
    return s.timeline.map((b, i) => {
      const d = day(b.bucket)
      const tick = n <= 7 ? weekday.format(d).replace('.', '') : i === 0 || (i + 1) % 5 === 0 ? String(d.getDate()) : null
      return { key: b.bucket, value: b.minutes, label: label.format(d), reading: min(b.minutes), tick }
    })
  }
  if (s.unit === 'month') {
    const label = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' })
    const short = new Intl.DateTimeFormat(lang, { month: 'narrow' })
    return s.timeline.map((b) => {
      const d = day(`${b.bucket}-01`)
      return { key: b.bucket, value: b.minutes, label: label.format(d), reading: min(b.minutes), tick: short.format(d) }
    })
  }
  return s.timeline.map((b) => ({ key: b.bucket, value: b.minutes, label: b.bucket, reading: min(b.minutes), tick: b.bucket }))
}
