import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type HlsType from 'hls.js'
import { Capacitor } from '@capacitor/core'
import { Check, ChevronsLeft, ChevronsRight, Maximize, Minimize, PictureInPicture2, Play, RotateCcw, Settings, Volume1, Volume2, VolumeX } from 'lucide-react'
import { apiUrl } from '@/shared/api/client'
import type { VideoCard } from '@/shared/api/types'
import { useAudioPlayer, useLocalPlayerActions } from '@/features/player/AudioPlayerProvider'
import { msLendSession, type VideoSession } from '@/features/player/mediaSession'
import { remoteCoverDataUrl } from '@/features/player/nativeCover'
import { useBackClose, useModalDismiss } from '@/shared/lib/backStack'
import { isCoarsePointer } from '@/shared/lib/device'
import { fmtTime } from '@/shared/lib/format'
import { getLang, useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { PixelLyre } from '@/shared/ui/Lyre'
import { createPlayHold, pictureBox } from './background'
import { REPORT_EVERY_MS } from './history'
import { bufferedEnd, pickEngine, type Engine, type EngineEnv } from './playback'
import { levelFor, masterAudio, masterLevels, parseQuality, qualityChoices, qualityOf, withMaxHeight, type Level, type Quality } from './quality'
import {
  appFullscreen,
  appPipActive,
  appPipAvailable,
  canPip,
  enterVideoFullscreen,
  exitVideoFullscreen,
  fullscreenWay,
  lockLandscape,
  onAppPip,
  setAppPlaying,
  subscribeAppPip,
  togglePip,
  unlockOrientation,
} from './screen'
import { NO_TAPS, tap, tapSide, type TapSide, type TapState } from './taps'
import { useHandoff } from './useHandoff'

/** What to play: a stream through MUSA (its URLs from GET /api/video/{id};
 *  `rev` changes with every new set of URLs), or a file on the device. */
export type VideoSource =
  | { kind: 'stream'; hls: string | null; progressive: string | null; rev: number }
  | { kind: 'file'; url: string }

/** Why the player asks for new URLs: a 401 from the stream (the playback
 *  token ran out), or the user's Retry after it gave up. */
export type RenewReason = 'expired' | 'retry'

const QUALITY_KEY = 'ytdl.video.quality'
const VOLUME_KEY = 'ytdl.video.volume'
const SEEK_STEP = 10
const IDLE_MS = 2600
/** How long the lock screen and the Android app wait for the next video to
 *  load before they let go. */
const NEXT_WAIT_MS = 15_000
// A second tap on the same side within this long seeks; further taps within
// SEEK_STREAK_MS of the last one add another step each.
const DOUBLE_TAP_MS = 280
const SEEK_STREAK_MS = 750
const NEXT_IN_SEC = 5

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const
// Kept for the next video (autoplay, a related one), not past this run.
let sessionSpeed = 1

/** Where the player is, for the watch history. */
export type WatchProgress = { position: number; duration: number | null }

/** The video that plays after this one. */
export type UpNext = { video: VideoCard; onGo: () => void }

function mseH264(): boolean {
  const w = window as { ManagedMediaSource?: typeof MediaSource; MediaSource?: typeof MediaSource }
  const MS = w.ManagedMediaSource ?? w.MediaSource
  return !!MS?.isTypeSupported?.('video/mp4; codecs="avc1.42E01E,mp4a.40.2"')
}

const platform = Capacitor.getPlatform()
// The Android app's own picture in picture and screen-off playback; the
// iPhone app's sound alone in the background.
const androidApp = platform === 'android'
const iosApp = platform === 'ios'

/** What the Android app is told; one player has it at a time. */
const playHold = createPlayHold(setAppPlaying)

const ENV: EngineEnv =
  typeof document === 'undefined'
    ? { apple: false, nativeHls: false, mse: false }
    : {
        apple: Capacitor.getPlatform() === 'ios' || /^Apple/.test(navigator.vendor ?? ''),
        nativeHls: !!document.createElement('video').canPlayType('application/vnd.apple.mpegurl'),
        mse: mseH264(),
      }

let hlsModule: Promise<typeof import('hls.js')> | null = null

/** hls.js is ~180 KB gzipped: only fetched where it plays. */
function loadHls() {
  hlsModule ??= import('hls.js').catch((e) => {
    hlsModule = null
    throw e
  })
  return hlsModule
}

/** Start fetching what will play a stream while its URLs are still on their
 *  way (the first look at a video takes the server seconds). */
export function warmVideoEngine(): void {
  if (pickEngine(ENV, { hls: true, progressive: true }) === 'hlsjs') void loadHls().catch(() => {})
}

/** CapacitorHttp routes the page's XHRs through the native side (its
 *  native-bridge.js); hls.js opens its own with the WebView's untouched XHR,
 *  which keeps segments off the bridge. The URLs carry their credential in
 *  the path and answer any origin. hls.js skips its own open() on an XHR that
 *  is already open. */
function webViewXhr(xhr: XMLHttpRequest, url: string) {
  const own = (window as Window & { CapacitorWebXMLHttpRequest?: { open: XMLHttpRequest['open'] } }).CapacitorWebXMLHttpRequest
  own?.open.call(xhr, 'GET', url, true)
}

function readVolume(): { level: number; muted: boolean } {
  try {
    const v = JSON.parse(localStorage.getItem(VOLUME_KEY) ?? 'null') as { level?: unknown; muted?: unknown } | null
    const level = typeof v?.level === 'number' && v.level >= 0 && v.level <= 1 ? v.level : 1
    return { level, muted: v?.muted === true }
  } catch {
    return { level: 1, muted: false }
  }
}

function readQuality(): Quality | null {
  try {
    return parseQuality(localStorage.getItem(QUALITY_KEY))
  } catch {
    return null
  }
}

export function VideoPlayer({
  source,
  title,
  channel,
  poster,
  durationHint,
  onRenew,
  renewAt,
  onFileError,
  startAt = 0,
  onProgress,
  upNext,
  autoNext = false,
}: {
  source: VideoSource
  title: string
  channel: string | null
  poster: string | null
  durationHint: number | null
  /** Get new URLs for the stream; false when that can't be done now. */
  onRenew?: (why: RenewReason) => boolean
  /** When the stream's URLs should be renewed, before they run out. */
  renewAt?: number | null
  /** A file that won't play: it may be gone. */
  onFileError?: () => void
  /** Seconds in to start from (the watch history). */
  startAt?: number
  /** Where it is: when it starts, every so often while it plays, on pause,
   *  at the end and on leaving. */
  onProgress?: (p: WatchProgress) => void
  /** What plays next: by itself at the end when `autoplay`, and from the
   *  media keys and Shift+N. */
  upNext?: UpNext | null
  autoNext?: boolean
}) {
  const t = useT()
  const music = useLocalPlayerActions()
  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  const hlsRef = useRef<HlsType | null>(null)
  // Where to start the next load from: a fallback, new URLs or another
  // quality go on from the same place, playing or not.
  const resume = useRef({ at: startAt, play: true })

  const srcKey = source.kind === 'file' ? `file|${source.url}` : `${source.rev}|${source.hls}|${source.progressive}`
  const [failed, setFailed] = useState<{ key: string; engines: ReadonlySet<Engine> }>({ key: srcKey, engines: new Set() })
  const failedNow = failed.key === srcKey ? failed.engines : new Set<Engine>()
  const engine: Engine | 'file' | null =
    source.kind === 'file' ? 'file' : pickEngine(ENV, { hls: !!source.hls, progressive: !!source.progressive }, failedNow)

  const [quality, setQuality] = useState<Quality | null>(readQuality)
  const qualityRef = useRef(quality)
  qualityRef.current = quality
  const nativeCap = engine === 'native' ? quality : null
  const [hlsLevels, setHlsLevels] = useState<Level[]>([])
  const [nativeLevels, setNativeLevels] = useState<Level[]>([])
  const [activeLevel, setActiveLevel] = useState(-1)

  const [playing, setPlaying] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [vol, setVol] = useState(readVolume)
  const [fs, setFs] = useState<'off' | 'element' | 'app'>('off')
  const fsRef = useRef(fs)
  fsRef.current = fs
  const [pip, setPip] = useState(false)
  // Android: the whole app in the small window, whichever player is in it.
  const appPip = useSyncExternalStore(subscribeAppPip, appPipActive)
  const inPip = androidApp ? appPip : pip
  const pipRef = useRef(inPip)
  pipRef.current = inPip
  const [menu, setMenu] = useState(false)
  const [idle, setIdle] = useState(false)
  const idleTimer = useRef(0)
  const [speed, setSpeed] = useState(sessionSpeed)
  const speedRef = useRef(speed)
  speedRef.current = speed
  const [ended, setEnded] = useState(false)
  // The user wants it playing, or the next one once it ends: what keeps it
  // going in the background. A pause they didn't ask for (the system's)
  // leaves it as it was.
  const [wantPlay, setWantPlayState] = useState(resume.current.play)
  const wantPlayRef = useRef(wantPlay)
  const setWantPlay = useCallback((on: boolean) => {
    wantPlayRef.current = on
    setWantPlayState(on)
  }, [])
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null)
  const [soundUrl, setSoundUrl] = useState<string | null>(null)

  const renewRef = useRef(onRenew)
  renewRef.current = onRenew

  const setVideoEl = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el
    setVideo(el)
  }, [])

  const fail = useCallback(
    (which: Engine) => {
      setFailed((f) => ({ key: srcKey, engines: new Set([...(f.key === srcKey ? f.engines : []), which]) }))
    },
    [srcKey],
  )

  // ── Loading: one engine at a time, the next one when it fails ──────────────
  useEffect(() => {
    const el = videoRef.current
    if (!el || !engine) return
    setError(null)
    setWaiting(true)
    const start = resume.current
    let dead = false
    const keepPlace = () => {
      if (el.readyState > 0 && el.currentTime > 0) resume.current = { at: el.currentTime, play: !el.paused }
    }
    const autoplay = () => {
      // An iPhone won't play a video in the background: its sound alone
      // starts instead (useHandoff).
      if (iosApp && document.visibilityState === 'hidden') return
      // Blocked (a browser that wants a tap first): the big button stays.
      if (start.play) el.play().catch(() => setPlaying(false))
    }

    if (engine === 'hlsjs') {
      if (source.kind !== 'stream' || !source.hls) return
      const master = apiUrl(source.hls)
      let hls: HlsType | null = null
      let recovered = false
      loadHls().then(
        ({ default: Hls }) => {
          if (dead) return
          if (!Hls.isSupported()) return fail('hlsjs')
          const h = new Hls({
            // Phones don't fetch 1080p for a 400-pixel-wide player.
            capLevelToPlayerSize: true,
            startPosition: start.at > 0 ? start.at : -1,
            xhrSetup: webViewXhr,
          })
          hls = h
          hlsRef.current = h
          h.on(Hls.Events.MANIFEST_PARSED, (_e, d) => {
            el.playbackRate = speedRef.current
            const levels = d.levels.map((l) => ({ width: l.width, height: l.height, bitrate: l.bitrate }))
            setHlsLevels(levels)
            const pick = levelFor(levels, qualityRef.current)
            if (pick !== -1) h.currentLevel = pick
            autoplay()
          })
          h.on(Hls.Events.LEVEL_SWITCHED, (_e, d) => setActiveLevel(d.level))
          h.on(Hls.Events.ERROR, (_e, d) => {
            if (d.response?.code === 401) {
              // The playback token ran out (or the session went): new URLs
              // carry on from here. Asked again too soon, it's something else.
              if (renewRef.current?.('expired')) return
              h.stopLoad()
              return setError(t('video.cantPlay'))
            }
            if (!d.fatal) return
            if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
              recovered = true
              h.recoverMediaError()
              return
            }
            fail('hlsjs')
          })
          h.loadSource(master)
          h.attachMedia(el)
        },
        () => !dead && fail('hlsjs'),
      )
      return () => {
        dead = true
        keepPlace()
        hls?.destroy()
        hlsRef.current = null
        setHlsLevels([])
        setActiveLevel(-1)
      }
    }

    const url =
      source.kind === 'file'
        ? source.url
        : engine === 'native'
          ? withMaxHeight(apiUrl(source.hls!), nativeCap)
          : apiUrl(source.progressive!)
    const onMeta = () => {
      if (start.at > 0) el.currentTime = start.at
      el.playbackRate = speedRef.current
      autoplay()
    }
    el.addEventListener('loadedmetadata', onMeta, { once: true })
    el.src = url
    return () => {
      dead = true
      el.removeEventListener('loadedmetadata', onMeta)
      keepPlace()
      el.removeAttribute('src')
      el.load()
    }
    // `source` changes with srcKey.
  }, [engine, srcKey, nativeCap, fail])

  // WebKit's own player doesn't say which qualities it has: the master does.
  const hlsPath = source.kind === 'stream' ? source.hls : null
  // It also names the stream's audio, which an iPhone plays alone in the
  // background.
  useEffect(() => {
    if (engine !== 'native' || !hlsPath) return
    let dead = false
    const master = new URL(apiUrl(hlsPath), location.href)
    fetch(master.href)
      .then((r) => (r.ok ? r.text() : ''))
      .then((text) => {
        if (dead) return
        setNativeLevels(masterLevels(text))
        const audio = masterAudio(text)
        setSoundUrl(audio ? new URL(audio, master).href : null)
      })
      .catch(() => {})
    return () => {
      dead = true
      setSoundUrl(null)
    }
  }, [engine, hlsPath])

  const noEngine = engine === null
  useEffect(() => {
    if (noEngine) setWaiting(false)
  }, [noEngine])

  // The URLs are renewed a little before they run out, and when the app comes
  // back after a long time away (timers sleep with the phone).
  useEffect(() => {
    if (!renewAt) return
    const due = () => Date.now() >= renewAt && renewRef.current?.('expired')
    const id = window.setTimeout(due, Math.max(0, renewAt - Date.now()))
    const onShow = () => document.visibilityState === 'visible' && due()
    document.addEventListener('visibilitychange', onShow)
    return () => {
      window.clearTimeout(id)
      document.removeEventListener('visibilitychange', onShow)
    }
  }, [renewAt])

  // ── Volume ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!video) return
    video.volume = vol.level
    video.muted = vol.muted
    try {
      localStorage.setItem(VOLUME_KEY, JSON.stringify(vol))
    } catch {
      /* not remembered */
    }
  }, [video, vol])

  // ── Speed ───────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!video) return
    // A new source starts at the default rate: both, so it stays.
    video.defaultPlaybackRate = speed
    video.playbackRate = speed
  }, [video, speed])

  const pickSpeed = (s: number) => {
    sessionSpeed = s
    setSpeed(s)
  }
  const stepSpeed = useCallback((dir: 1 | -1) => {
    const i = SPEEDS.indexOf(speedRef.current as (typeof SPEEDS)[number])
    const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, (i === -1 ? 2 : i) + dir))]
    sessionSpeed = next
    setSpeed(next)
  }, [])

  // ── Up next ─────────────────────────────────────────────────────────────────
  const upNextRef = useRef(upNext)
  upNextRef.current = upNext
  // Set when this one hands over to the next: what it holds waits for it.
  const goingNextRef = useRef(false)
  const goNext = useCallback(() => {
    const next = upNextRef.current
    if (!next) return
    goingNextRef.current = true
    next.onGo()
  }, [])

  // ── iPhone in the background: the sound alone ─────────────────────────────
  const handoff = useHandoff({
    video,
    audio: audioEl,
    url: iosApp && engine === 'native' ? soundUrl : null,
    wantPlay: wantPlayRef,
    pip: pipRef,
    // Nobody sees a countdown: the next one starts at once.
    onEnded: () => (autoNext && upNextRef.current ? goNext() : setWantPlay(false)),
  })
  /** What sounds now: the video, or its audio alone. */
  const media = useCallback((): HTMLMediaElement | null => (handoff.current?.active ? audioEl : videoRef.current), [handoff, audioEl])

  useEffect(() => {
    // Swiping home from the iPhone's own full-screen player goes on in a small window.
    if (iosApp && video) video.setAttribute('autopictureinpicture', '')
  }, [video])

  // ── Watch history: where it is, told as it goes ────────────────────────────
  const progressRef = useRef(onProgress)
  progressRef.current = onProgress
  const hintRef = useRef(durationHint)
  hintRef.current = durationHint
  useEffect(() => {
    if (!video) return
    // The last place known for sure: a reload empties the element, and its
    // clock reads 0 until the new source is in.
    let pos = startAt
    let started = false
    let sentAt = 0
    const report = () => {
      if (!started || !progressRef.current) return
      sentAt = Date.now()
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : hintRef.current
      progressRef.current({ position: pos, duration: dur })
    }
    const onTime = () => {
      const h = handoff.current
      if (h?.active) {
        pos = h.position
        if (started && !h.media.paused && Date.now() - sentAt >= REPORT_EVERY_MS) report()
        return
      }
      if (video.readyState === 0) return
      pos = video.currentTime
      if (started && !video.paused && Date.now() - sentAt >= REPORT_EVERY_MS) report()
    }
    const onPlaying = () => {
      if (started) return
      started = true
      if (video.readyState > 0) pos = video.currentTime
      report()
    }
    const onPause = () => {
      // The audio alone pausing: where it got to.
      const h = handoff.current
      if (h?.active) pos = h.position
      if (video.readyState > 0 && !video.ended) report()
    }
    const onEnd = () => {
      if (Number.isFinite(video.duration)) pos = video.duration
      report()
    }
    const onHide = () => document.visibilityState === 'hidden' && report()
    video.addEventListener('timeupdate', onTime)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('pause', onPause)
    video.addEventListener('ended', onEnd)
    audioEl?.addEventListener('timeupdate', onTime)
    audioEl?.addEventListener('pause', onPause)
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', report)
    return () => {
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('ended', onEnd)
      audioEl?.removeEventListener('timeupdate', onTime)
      audioEl?.removeEventListener('pause', onPause)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', report)
      // Leaving the player.
      report()
    }
    // The start is read once: the player is mounted per video.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, audioEl])

  // ── Actions ─────────────────────────────────────────────────────────────────
  const play = useCallback(() => {
    const el = media()
    if (!el) return
    setWantPlay(true)
    void el.play().catch(() => {})
  }, [media, setWantPlay])
  const pause = useCallback(() => {
    setWantPlay(false)
    media()?.pause()
  }, [media, setWantPlay])
  const togglePlay = useCallback(() => {
    const el = media()
    if (!el) return
    if (el.paused || el.ended) play()
    else pause()
  }, [media, play, pause])

  const seekTo = useCallback(
    (s: number) => {
      const el = media()
      if (!el) return
      const end = Number.isFinite(el.duration) ? el.duration : s
      el.currentTime = Math.max(0, Math.min(s, Math.max(0, end - 0.1)))
    },
    [media],
  )
  const seekBy = useCallback((d: number) => seekTo((media()?.currentTime ?? 0) + d), [media, seekTo])

  const toggleMute = useCallback(() => setVol((v) => (v.muted || v.level === 0 ? { level: v.level || 1, muted: false } : { ...v, muted: true })), [])

  const poke = useCallback(() => {
    setIdle(false)
    window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => setIdle(true), IDLE_MS)
  }, [])
  useEffect(() => () => window.clearTimeout(idleTimer.current), [])

  const exitFullscreen = useCallback(() => {
    if (fsRef.current === 'app') {
      setFs('off')
      appFullscreen(false)
    } else if (document.fullscreenElement) {
      unlockOrientation()
      void document.exitFullscreen().catch(() => {})
    }
  }, [])

  const toggleFullscreen = useCallback(() => {
    if (fsRef.current !== 'off') return exitFullscreen()
    const el = videoRef.current
    const stage = stageRef.current
    if (!el || !stage) return
    const landscape = !el.videoWidth || el.videoWidth >= el.videoHeight
    switch (fullscreenWay(el)) {
      case 'app':
        setFs('app')
        appFullscreen(true, landscape)
        break
      case 'element':
        stage
          .requestFullscreen({ navigationUI: 'hide' })
          .then(() => landscape && isCoarsePointer && lockLandscape())
          .catch(() => {})
        break
      case 'video':
        enterVideoFullscreen(el)
        break
    }
  }, [exitFullscreen])

  useEffect(() => {
    const onChange = () => {
      const on = !!stageRef.current && document.fullscreenElement === stageRef.current
      setFs((f) => (f === 'app' ? f : on ? 'element' : 'off'))
      if (!on) unlockOrientation()
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      // Closing the video leaves whatever full screen it was in.
      if (fsRef.current === 'app') appFullscreen(false)
      else if (document.fullscreenElement && document.fullscreenElement === stageRef.current) {
        unlockOrientation()
        void document.exitFullscreen().catch(() => {})
      }
    }
  }, [])
  // Back leaves the app's full screen before it leaves the video.
  useBackClose(fs === 'app', exitFullscreen)

  useEffect(() => {
    if (!video) return
    const on = () => setPip(true)
    const off = () => setPip(false)
    const webkit = () => setPip((video as HTMLVideoElement & { webkitPresentationMode?: string }).webkitPresentationMode === 'picture-in-picture')
    video.addEventListener('enterpictureinpicture', on)
    video.addEventListener('leavepictureinpicture', off)
    video.addEventListener('webkitpresentationmodechanged', webkit)
    return () => {
      video.removeEventListener('enterpictureinpicture', on)
      video.removeEventListener('leavepictureinpicture', off)
      video.removeEventListener('webkitpresentationmodechanged', webkit)
    }
  }, [video])

  // Android: the app's own small window, where the phone and the user allow it.
  const [appPipOk, setAppPipOk] = useState(false)
  useEffect(() => {
    let live = true
    void appPipAvailable().then((ok) => live && setAppPipOk(ok))
    return () => {
      live = false
    }
  }, [])
  // Closing the small window stops the video, as it does the app.
  useEffect(() => onAppPip((e) => e.closed && pause()), [pause])
  useEffect(() => {
    if (androidApp && appPip) setMenu(false)
  }, [appPip])

  const hasNext = !!upNext

  // ── Keyboard: space/k, j/l and the arrows ±10 s, f, m, < > speed, Shift+N ──
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      const tag = el?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return
      if (el?.closest?.('[role="menu"], [role="dialog"]')) return
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key
      // Space presses the focused button, as anywhere else.
      if (k === ' ' && (tag === 'BUTTON' || tag === 'A' || el?.getAttribute('role') === 'button')) return
      // Captured before the music's own shortcuts, which then stand aside.
      const act: Record<string, () => void> = {
        ' ': togglePlay,
        k: togglePlay,
        j: () => seekBy(-SEEK_STEP),
        ArrowLeft: () => seekBy(-SEEK_STEP),
        l: () => seekBy(SEEK_STEP),
        ArrowRight: () => seekBy(SEEK_STEP),
        f: toggleFullscreen,
        m: toggleMute,
      }
      if (e.shiftKey && k === 'n') act.n = goNext
      if (k === '<' || k === '>') act[k] = () => stepSpeed(k === '>' ? 1 : -1)
      const fn = act[k]
      if (!fn) return
      e.preventDefault()
      if (e.repeat && !k.startsWith('Arrow')) return
      fn()
      poke()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [togglePlay, seekBy, toggleFullscreen, toggleMute, poke, stepSpeed, goNext])

  // ── Media session: the lock screen, the notification and media keys drive
  // the video once it plays, until the music plays again ───────────────────
  const sessionRef = useRef<VideoSession | null>(null)
  const actionsRef = useRef({ play, pause, seekBy, seekTo })
  actionsRef.current = { play, pause, seekBy, seekTo }
  // Android's session can't fetch a cover: the poster's centre as a data: URL.
  const [nativeArt, setNativeArt] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setNativeArt(null)
    void remoteCoverDataUrl(poster).then((a) => live && setNativeArt(a))
    return () => {
      live = false
    }
  }, [poster])
  const metaRef = useRef({ title, channel, poster, nativeArt })
  metaRef.current = { title, channel, poster, nativeArt }
  const showMeta = useCallback((s: VideoSession) => {
    const m = metaRef.current
    s.setMetadata({ title: m.title, artist: m.channel ?? '', artwork: m.poster, artworkSizes: '1280x720', nativeArtwork: m.nativeArt })
  }, [])
  const nextHandler = useCallback((s: VideoSession) => {
    s.setActionHandler('nexttrack', upNextRef.current ? goNext : null)
  }, [goNext])

  const waitingRef = useRef(waiting)
  waitingRef.current = waiting
  const syncSession = useCallback((buffering = waitingRef.current) => {
    const s = sessionRef.current
    const el = media()
    if (!s?.active || !el) return
    // The position first: Android republishes it with each state.
    s.setPosition(el.duration, el.currentTime, el.playbackRate)
    // Ended with the next one coming: still going, for the lock screen.
    const next = el.ended && wantPlayRef.current
    s.setPlaybackState(next ? 'buffering' : el.paused ? 'paused' : buffering ? 'buffering' : 'playing')
  }, [media])

  const lendSession = useCallback(() => {
    if (sessionRef.current?.active) return
    const s = msLendSession()
    sessionRef.current = s
    const a = actionsRef
    s.setActionHandler('play', () => a.current.play())
    s.setActionHandler('pause', () => a.current.pause())
    s.setActionHandler('stop', () => a.current.pause())
    s.setActionHandler('seekbackward', (d) => a.current.seekBy(-(d.seekOffset || SEEK_STEP)))
    s.setActionHandler('seekforward', (d) => a.current.seekBy(d.seekOffset || SEEK_STEP))
    s.setActionHandler('seekto', (d) => d.seekTime != null && a.current.seekTo(d.seekTime))
    // As in YouTube: back to the start of the video.
    s.setActionHandler('previoustrack', () => a.current.seekTo(0))
    nextHandler(s)
    showMeta(s)
  }, [nextHandler, showMeta])
  useEffect(
    () => () => {
      const s = sessionRef.current
      if (!s?.active) return
      if (!goingNextRef.current) return s.release()
      s.setPlaybackState('buffering')
      window.setTimeout(() => s.release(), NEXT_WAIT_MS)
    },
    [],
  )

  useEffect(() => {
    const s = sessionRef.current
    if (s?.active) showMeta(s)
  }, [title, channel, poster, nativeArt, showMeta])
  useEffect(() => {
    const s = sessionRef.current
    if (s?.active) nextHandler(s)
  }, [hasNext, nextHandler])

  // ── Element events ──────────────────────────────────────────────────────────
  const onPlay = () => {
    setPlaying(true)
    setEnded(false)
    setWantPlay(true)
    // A video takes over from this device's music; another device's goes on.
    music.pause()
    lendSession()
    syncSession()
    poke()
  }
  const onPause = () => {
    setPlaying(false)
    syncSession()
  }
  const onEnd = () => {
    // Kept going for the next one, which plays by itself.
    setWantPlay(autoNext && !!upNextRef.current)
    onPause()
    setEnded(true)
    // An iPhone's own full-screen player would hide what comes next.
    if (autoNext && upNextRef.current && videoRef.current) exitVideoFullscreen(videoRef.current)
  }
  const onError = () => {
    // hls.js says what went wrong itself.
    if (engine === 'hlsjs' || !engine) return
    if (engine === 'file') {
      setError(t('video.fileError'))
      onFileError?.()
      return
    }
    // The element can't tell a 401: an expired token is the likely one.
    if (renewAt && Date.now() >= renewAt && onRenew?.('expired')) return
    fail(engine)
  }

  const retry = () => {
    setError(null)
    if (source.kind === 'stream') onRenew?.('retry')
  }

  const levels = engine === 'hlsjs' ? hlsLevels : engine === 'native' ? nativeLevels : []
  const choices = qualityChoices(levels)
  const activeQ = activeLevel >= 0 && hlsLevels[activeLevel] ? qualityOf(hlsLevels[activeLevel].width, hlsLevels[activeLevel].height) : null
  const pickQuality = (q: Quality | null) => {
    setQuality(q)
    qualityRef.current = q
    try {
      if (q === null) localStorage.removeItem(QUALITY_KEY)
      else localStorage.setItem(QUALITY_KEY, String(q))
    } catch {
      /* not remembered */
    }
    // WebKit's player loads the master again under the new cap (nativeCap).
    if (hlsRef.current) hlsRef.current.currentLevel = levelFor(hlsLevels, q)
    setMenu(false)
  }

  const shownError = error ?? (noEngine ? t('video.cantPlay') : null)

  // ── Android: on with the screen off, and in a small window when left ──────
  const [holdOwner] = useState(() => ({}))
  const holding = androidApp && wantPlay && !shownError
  const holdingRef = useRef(holding)
  holdingRef.current = holding
  const pushHold = useCallback(() => {
    if (!androidApp) return
    if (!holdingRef.current) return playHold.set(holdOwner, { playing: false })
    const v = videoRef.current
    const w = v?.videoWidth || 16
    const h = v?.videoHeight || 9
    const r = stageRef.current?.getBoundingClientRect()
    // What the small window grows out of.
    const box = r && pictureBox({ x: r.x, y: r.y, width: r.width, height: r.height }, w, h)
    const rect = box && { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
    playHold.set(holdOwner, { playing: true, width: w, height: h, rect })
  }, [holdOwner])
  useEffect(pushHold, [pushHold, holding, fs])
  useEffect(() => {
    if (!holding || !video) return
    let timer = 0
    const later = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(pushHold, 250)
    }
    window.addEventListener('resize', later)
    window.addEventListener('scroll', later, true)
    video.addEventListener('loadedmetadata', later)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('resize', later)
      window.removeEventListener('scroll', later, true)
      video.removeEventListener('loadedmetadata', later)
    }
  }, [holding, pushHold, video])
  // Going on to the next video, the app waits for it to load.
  useEffect(() => () => playHold.set(holdOwner, null, goingNextRef.current ? NEXT_WAIT_MS : 0), [holdOwner])

  const chrome = !playing || menu || !!shownError || !idle
  const chromeRef = useRef(chrome)
  chromeRef.current = chrome
  const playingRef = useRef(playing)
  playingRef.current = playing

  // ── Taps: a mouse click plays or pauses; a finger shows or hides the
  // controls, and a double tap on a side seeks ─────────────────────────────
  const pointerKind = useRef('')
  const taps = useRef<TapState>(NO_TAPS)
  const tapTimer = useRef(0)
  const fxTimer = useRef(0)
  const [seekFx, setSeekFx] = useState<{ side: TapSide; total: number; n: number; x: number; y: number } | null>(null)
  useEffect(
    () => () => {
      window.clearTimeout(tapTimer.current)
      window.clearTimeout(fxTimer.current)
    },
    [],
  )

  const plainTap = () => {
    if (chromeRef.current && playingRef.current) {
      window.clearTimeout(idleTimer.current)
      setIdle(true)
    } else poke()
  }

  const onStageClick = (e: React.MouseEvent) => {
    const kind = pointerKind.current
    if (kind === 'mouse' || (!kind && !isCoarsePointer)) {
      togglePlay()
      poke()
      return
    }
    if (kind !== 'touch') return plainTap()
    const r = e.currentTarget.getBoundingClientRect()
    const [next, out] = tap(taps.current, tapSide(e.clientX - r.left, r.width), performance.now(), {
      step: SEEK_STEP,
      doubleMs: DOUBLE_TAP_MS,
      streakMs: SEEK_STREAK_MS,
    })
    taps.current = next
    window.clearTimeout(tapTimer.current)
    if (out.kind === 'tap') return plainTap()
    if (out.kind === 'wait') {
      tapTimer.current = window.setTimeout(plainTap, DOUBLE_TAP_MS)
      return
    }
    seekBy(out.step)
    if (playingRef.current) {
      window.clearTimeout(idleTimer.current)
      setIdle(true)
    }
    const x = e.clientX - r.left
    const y = e.clientY - r.top
    setSeekFx((f) => ({ side: out.side, total: out.total, n: (f?.n ?? 0) + 1, x, y }))
    window.clearTimeout(fxTimer.current)
    fxTimer.current = window.setTimeout(() => setSeekFx(null), SEEK_STREAK_MS)
  }

  const [nextCancelled, setNextCancelled] = useState(false)
  useEffect(() => {
    if (!ended) setNextCancelled(false)
  }, [ended])
  const showNext = ended && autoNext && !!upNext && !nextCancelled && !shownError
  const fsWay = fullscreenWay(video)
  const VolIcon = vol.muted || vol.level === 0 ? VolumeX : vol.level < 0.5 ? Volume1 : Volume2

  return (
    <div
      ref={stageRef}
      className={`video-stage ${fs === 'app' ? 'is-app-fullscreen' : ''} ${chrome ? '' : 'is-idle'} ${showNext ? 'is-next' : ''}`}
      onPointerMove={(e) => e.pointerType === 'mouse' && poke()}
    >
      <video
        ref={setVideoEl}
        playsInline
        preload="auto"
        poster={poster ?? undefined}
        x-webkit-airplay="allow"
        onPlay={onPlay}
        onPause={onPause}
        onEnded={onEnd}
        onWaiting={() => {
          setWaiting(true)
          syncSession(true)
        }}
        onPlaying={() => {
          setWaiting(false)
          syncSession(false)
        }}
        onCanPlay={() => setWaiting(false)}
        onSeeked={() => syncSession()}
        onSeeking={() => setEnded(false)}
        onRateChange={() => syncSession()}
        onLoadedMetadata={() => syncSession()}
        onError={onError}
      />
      {iosApp && (
        <audio
          ref={setAudioEl}
          preload="none"
          onPlay={() => syncSession()}
          onPause={() => syncSession()}
          onSeeked={() => syncSession()}
          onRateChange={() => syncSession()}
          onWaiting={() => syncSession(true)}
          onPlaying={() => syncSession(false)}
        />
      )}
      {video && (
        <PauseForMusic
          video={video}
          onMusic={() => {
            setWantPlay(false)
            handoff.current?.stop(false)
            if (ended) setNextCancelled(true)
          }}
        />
      )}

      {/* Taps land here. */}
      <div
        className="absolute inset-0"
        onPointerDown={(e) => {
          pointerKind.current = e.pointerType
        }}
        onClick={onStageClick}
        onDoubleClick={() => (pointerKind.current === 'mouse' || (!pointerKind.current && !isCoarsePointer)) && toggleFullscreen()}
        aria-hidden
      />

      {seekFx && (
        <div className="video-seek" aria-hidden>
          <div className={`video-seek-arc is-${seekFx.side}`}>
            <span className="flex items-center gap-1 text-ink-hi">
              {seekFx.side === 'back' && <ChevronsLeft className="size-6 text-cool" />}
              <span className="font-pixel text-3xl leading-none tabular-nums">
                {t('video.seconds', { n: `${seekFx.total < 0 ? '−' : '+'}${Math.abs(seekFx.total)}` })}
              </span>
              {seekFx.side === 'fwd' && <ChevronsRight className="size-6 text-cool" />}
            </span>
          </div>
          <span key={seekFx.n} className="video-seek-ripple" style={{ left: seekFx.x, top: seekFx.y }} />
        </div>
      )}

      {fs !== 'off' && (
        <div className="video-top">
          <div className="truncate text-base font-semibold text-ink-hi">{title}</div>
          {channel && <div className="truncate text-sm text-ink-mid">{channel}</div>}
        </div>
      )}

      {shownError ? (
        <div className="video-center flex-col gap-3 px-6 text-center" role="alert">
          <p className="max-w-sm text-base font-semibold text-ink-hi">{shownError}</p>
          {source.kind === 'stream' && onRenew && (
            <Button size="sm" icon={<RotateCcw className="size-4" />} onClick={retry}>
              {t('common.retry')}
            </Button>
          )}
        </div>
      ) : waiting && (playing || !video?.readyState) ? (
        <div className="video-center pointer-events-none">
          <span className="pp-btn is-waiting size-16 rounded-full inline-flex items-center justify-center" role="status" aria-label={t('player.buffering')}>
            <PixelLyre className="pp-wait size-8" />
          </span>
        </div>
      ) : (
        (!playing || (chrome && isCoarsePointer)) && (
          <div className="video-center pointer-events-none">
            <button
              type="button"
              onClick={() => {
                togglePlay()
                poke()
              }}
              aria-label={playing ? t('common.pause') : t('common.play')}
              className="pointer-events-auto focus-vis pp-btn play-fab text-page size-16 rounded-full inline-flex items-center justify-center"
            >
              <span className={`pp-glyph is-lg ${playing ? 'is-pause' : ''}`} aria-hidden>
                <span />
                <span />
              </span>
            </button>
          </div>
        )
      )}

      <div className="video-chrome" onPointerDown={poke}>
        <VideoScrubber video={video} hint={durationHint} onSeek={seekTo} />
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={togglePlay}
            aria-label={playing ? t('common.pause') : t('common.play')}
            title={playing ? t('common.pause') : t('common.play')}
            className="focus-vis pp-btn transport-btn !text-ink-hi"
          >
            <span className={`pp-glyph ${playing ? 'is-pause' : ''}`} aria-hidden>
              <span />
              <span />
            </span>
          </button>
          <div className="video-volume">
            <button
              type="button"
              onClick={toggleMute}
              aria-label={vol.muted || vol.level === 0 ? t('player.unmute') : t('player.mute')}
              title={vol.muted || vol.level === 0 ? t('player.unmute') : t('player.mute')}
              className={`focus-vis transport-btn ${vol.muted || vol.level === 0 ? '!text-crit' : ''}`}
            >
              <VolIcon className="size-5" />
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={vol.muted ? 0 : vol.level}
              onChange={(e) => setVol({ level: Number(e.target.value), muted: false })}
              aria-label={t('player.volume')}
              className="volume-range w-24"
              style={{ ['--vol' as string]: `${(vol.muted ? 0 : vol.level) * 100}%` }}
            />
          </div>
          <VideoTime video={video} hint={durationHint} />
          <span className="flex-1" />
          {speed !== 1 && <span className="mr-1 font-pixel text-base tabular-nums text-cool">{fmtSpeed(speed)}</span>}
          <button
            type="button"
            onClick={() => setMenu((m) => !m)}
            aria-haspopup="menu"
            aria-expanded={menu}
            aria-label={t('video.settings')}
            title={t('video.settings')}
            className={`focus-vis transport-btn ${menu ? 'is-on' : ''}`}
          >
            <Settings className="size-5" />
          </button>
          {canPip(video, appPipOk) && (
            <button
              type="button"
              onClick={() => video && togglePip(video)}
              aria-pressed={pip}
              aria-label={t('video.pip')}
              title={t('video.pip')}
              className={`focus-vis transport-btn ${pip ? 'is-on' : ''}`}
            >
              <PictureInPicture2 className="size-5" />
            </button>
          )}
          {fsWay && (
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={fs !== 'off' ? t('video.exitFullscreen') : t('video.fullscreen')}
              title={fs !== 'off' ? t('video.exitFullscreen') : t('video.fullscreen')}
              className="focus-vis transport-btn"
            >
              {fs !== 'off' ? <Minimize className="size-5" /> : <Maximize className="size-5" />}
            </button>
          )}
        </div>
      </div>

      {menu && !showNext && (
        <SettingsMenu
          choices={choices}
          current={quality}
          auto={activeQ}
          onPick={pickQuality}
          speed={speed}
          onSpeed={(s) => {
            pickSpeed(s)
            setMenu(false)
          }}
          onClose={() => setMenu(false)}
        />
      )}

      {showNext && upNext && (
        <NextOverlay
          key={upNext.video.video_id}
          next={upNext.video}
          onGo={goNext}
          onCancel={() => {
            setNextCancelled(true)
            setWantPlay(false)
          }}
        />
      )}
    </div>
  )
}

/** This device's music starting (from the notification, or sent here from
 *  another device) pauses the video, and stops the next one from starting on
 *  its own over it; music on another device has nothing to do with it. */
function PauseForMusic({ video, onMusic }: { video: HTMLVideoElement; onMusic: () => void }) {
  const p = useAudioPlayer()
  const local = !p.remote && p.isPlaying
  const was = useRef(local)
  const onMusicRef = useRef(onMusic)
  onMusicRef.current = onMusic
  useEffect(() => {
    if (local && !was.current) {
      if (!video.paused) video.pause()
      onMusicRef.current()
    }
    was.current = local
  }, [local, video])
  return null
}

function useClock(video: HTMLVideoElement | null, hint: number | null) {
  const [s, setS] = useState({ pos: 0, dur: hint ?? 0, buf: 0 })
  useEffect(() => {
    if (!video) return
    const read = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (hint ?? 0)
      setS({ pos: video.currentTime, dur, buf: bufferedEnd(video.buffered, video.currentTime) })
    }
    read()
    const events = ['timeupdate', 'durationchange', 'progress', 'seeking', 'seeked', 'loadedmetadata', 'emptied']
    events.forEach((e) => video.addEventListener(e, read))
    return () => events.forEach((e) => video.removeEventListener(e, read))
  }, [video, hint])
  return s
}

function VideoTime({ video, hint }: { video: HTMLVideoElement | null; hint: number | null }) {
  const { pos, dur } = useClock(video, hint)
  return (
    <span className="ml-1 whitespace-nowrap font-pixel text-base tabular-nums text-ink-mid">
      {fmtTime(pos)} / {fmtTime(dur)}
    </span>
  )
}

/** The music player's scrubber, with what's buffered under the fill. Its own
 *  component so the clock re-renders only this. */
function VideoScrubber({ video, hint, onSeek }: { video: HTMLVideoElement | null; hint: number | null; onSeek: (s: number) => void }) {
  const t = useT()
  const { pos, dur, buf } = useClock(video, hint)
  const [drag, setDrag] = useState<number | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const ratio = drag ?? (dur > 0 ? Math.min(1, pos / dur) : 0)
  const bufRatio = dur > 0 ? Math.min(1, buf / dur) : 0

  const at = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect()
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width))
  }

  return (
    <div
      ref={bar}
      role="slider"
      tabIndex={0}
      aria-label={t('player.seek')}
      aria-valuemin={0}
      aria-valuemax={Math.floor(dur)}
      aria-valuenow={Math.floor(pos)}
      aria-valuetext={t('player.timeOf', { pos: fmtTime(pos), dur: fmtTime(dur) })}
      onKeyDown={(e) => {
        if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault()
          onSeek(e.key === 'Home' ? 0 : dur)
        }
      }}
      onPointerDown={(e) => {
        if (dur <= 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        setDrag(at(e.clientX))
      }}
      onPointerMove={(e) => {
        if (drag !== null) setDrag(at(e.clientX))
      }}
      onPointerUp={(e) => {
        if (drag === null) return
        onSeek(at(e.clientX) * dur)
        setDrag(null)
      }}
      onPointerCancel={() => setDrag(null)}
      className={`scrubber video-scrubber group/scrub focus-vis ${drag !== null ? 'is-dragging' : ''}`}
    >
      <div className="scrubber-rail">
        <div className="scrubber-buffered" style={{ transform: `scaleX(${bufRatio})` }} />
        <div className="scrubber-fill" style={{ transform: `scaleX(${ratio})` }} />
      </div>
      <div className="scrubber-knob" style={{ left: `${ratio * 100}%` }} />
      {drag !== null && (
        <span className="video-scrub-tip font-pixel text-base tabular-nums" style={{ left: `${ratio * 100}%` }}>
          {fmtTime(drag * dur)}
        </span>
      )}
    </div>
  )
}

/** 1.5 → "1,5×" in Spanish. */
function fmtSpeed(s: number): string {
  return `${new Intl.NumberFormat(getLang() === 'es' ? 'es-ES' : 'en-US').format(s)}×`
}

/** Speed and quality. Inside the player, not in a portal: in full screen
 *  only the player shows. */
function SettingsMenu({
  choices,
  current,
  auto,
  onPick,
  speed,
  onSpeed,
  onClose,
}: {
  choices: Quality[]
  current: Quality | null
  /** The quality Auto is on now. */
  auto: number | null
  onPick: (q: Quality | null) => void
  speed: number
  onSpeed: (s: number) => void
  onClose: () => void
}) {
  const t = useT()
  const id = useId()
  useModalDismiss(onClose)
  const item = (q: Quality | null, label: string, extra?: string | null) => (
    <button
      key={q ?? 'auto'}
      type="button"
      role="menuitemradio"
      aria-checked={current === q}
      onClick={() => onPick(q)}
      className="focus-vis video-menu-item"
    >
      <Check className={`size-4 shrink-0 ${current === q ? 'text-cool' : 'invisible'}`} aria-hidden />
      <span className="flex-1 text-left">{label}</span>
      {extra && <span className="font-pixel text-base text-ink-lo">{extra}</span>}
    </button>
  )
  return (
    <>
      <div className="absolute inset-0 z-[3]" onPointerDown={onClose} aria-hidden />
      <div role="menu" aria-label={t('video.settings')} className="video-menu animate-pop-in">
        <div role="group" aria-labelledby={`${id}-speed`} className="video-menu-group">
          <div id={`${id}-speed`} className="video-menu-head">
            {t('video.speed')}
          </div>
          <div className="grid grid-cols-3 gap-1 px-1 pb-1">
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                role="menuitemradio"
                aria-checked={speed === s}
                onClick={() => onSpeed(s)}
                className={`focus-vis video-speed ${speed === s ? 'is-on' : ''}`}
              >
                {fmtSpeed(s)}
              </button>
            ))}
          </div>
        </div>
        {choices.length > 1 && (
          <div role="group" aria-labelledby={`${id}-quality`} className="video-menu-group">
            <div id={`${id}-quality`} className="video-menu-head">
              {t('video.quality')}
            </div>
            {item(null, t('video.qualityAuto'), current === null && auto ? `${auto}p` : null)}
            {choices.map((q) => item(q, `${q}p`))}
          </div>
        )}
      </div>
    </>
  )
}

/** The end of a video, with autoplay on: what comes next, counting down. */
function NextOverlay({ next, onGo, onCancel }: { next: VideoCard; onGo: () => void; onCancel: () => void }) {
  const t = useT()
  const [left, setLeft] = useState(NEXT_IN_SEC)
  const goRef = useRef(onGo)
  goRef.current = onGo
  const box = useRef<HTMLDivElement>(null)

  // The controls hide under it: a keyboard user who was on one lands here
  // instead of on the page.
  useEffect(() => {
    const el = box.current
    if (el?.parentElement?.contains(document.activeElement)) el.focus()
  }, [])

  useEffect(() => {
    const from = Date.now()
    const id = window.setInterval(() => {
      const l = NEXT_IN_SEC - Math.floor((Date.now() - from) / 1000)
      if (l > 0) return setLeft(l)
      window.clearInterval(id)
      goRef.current()
    }, 200)
    return () => window.clearInterval(id)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onCancel()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onCancel])

  return (
    <div ref={box} tabIndex={-1} className="video-next outline-none" role="group" aria-label={t('video.upNext')}>
      <div className="video-next-card">
        <span className="video-next-thumb">
          <Cover src={next.thumbnail} shape="video" size="md" className="rounded-sm" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-baseline gap-2 text-sm text-ink-mid">
            {t('video.nextIn')}
            <span className="font-pixel text-2xl leading-none tabular-nums text-cool">{left}</span>
          </p>
          <p className="mt-1 line-clamp-2 font-semibold leading-snug text-ink-hi">{next.title}</p>
          {next.channel && <p className="video-next-channel truncate text-[13px] text-ink-lo">{next.channel}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" onClick={onCancel}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" variant="primary" icon={<Play className="size-4 fill-current" />} onClick={onGo}>
              {t('video.playNow')}
            </Button>
          </div>
        </div>
      </div>
      <span className="video-next-bar" style={{ animationDuration: `${NEXT_IN_SEC}s` }} aria-hidden />
    </div>
  )
}
