import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

/**
 * One media-session surface for both platforms.
 *
 * On the web we drive `navigator.mediaSession` directly. In the native app we
 * also feed the app's own MediaSession plugin (`media/MediaSessionPlugin.java`):
 * a real Android MediaSession **and a foreground service** — that service is
 * what keeps the WebView's <audio> playing (and the `ended → next` auto-advance
 * firing) when the screen is off, shows the lock-screen / notification controls
 * and is what Android Auto browses and controls. Setting the playback state to
 * 'playing' is what starts the service, so we always push it.
 */
// Only the Android app has the plugin. On iOS the WebView's own
// navigator.mediaSession drives the lock screen, as on the web.
const isAndroid = Capacitor.getPlatform() === 'android'

type Meta = {
  title: string
  artist: string
  album?: string
  artworkUrl?: string | null
}
type Action =
  | 'play'
  | 'pause'
  | 'previoustrack'
  | 'nexttrack'
  | 'seekto'
  | 'seekbackward'
  | 'seekforward'
  | 'stop'

/** The subset of MediaSession action details we consume. Both the web
 * `MediaSessionActionDetails` and the plugin's `ActionDetails` are supersets of
 * this, so a handler typed against it works on either platform. `seekTime` is
 * an absolute target (seekto); `seekOffset` is a relative delta (seek±). */
export type MediaActionDetails = { seekTime?: number | null; seekOffset?: number | null }

/** An entry of Android Auto's browse tree or queue. `art` is one cover, or four
 *  for a collage; `icon` a built-in icon instead (tabs, library rows). `group`
 *  puts consecutive items under a header, `style` is how the item itself is
 *  drawn and `children` how its children are. */
export type CarItem = {
  id: string
  title: string
  subtitle?: string
  art?: string[]
  playable?: boolean
  group?: string
  style?: 'list' | 'grid' | 'category'
  children?: 'list' | 'grid'
  icon?: CarIcon
}
export type CarIcon =
  | 'home' | 'explore' | 'library' | 'recent' | 'playlists' | 'albums'
  | 'songs' | 'artists' | 'downloads' | 'liked' | 'mix' | 'search'
export type CarQueueItem = { id: number; title: string; subtitle?: string; art?: string[] }

/** Why something asked for from the car couldn't play. */
export type CarFailure = 'auth' | 'network' | 'notFound' | 'endOfQueue' | 'other'

type NativeMediaSession = {
  /** All fields empty clears what the session shows. */
  setMetadata(o: { title: string; artist: string; album?: string; artwork: { src: string }[] }): Promise<void>
  setPlaybackState(o: { playbackState: 'playing' | 'paused' | 'buffering' | 'none' }): Promise<void>
  /** Something asked for (from the car, voice or the queue) couldn't play: the car shows `message`. */
  playFailed(o: { message: string; reason?: CarFailure }): Promise<void>
  /** These lists changed: the car reloads them if it's showing them. */
  browseChanged(o: { parentIds: string[] }): Promise<void>
  /** Forget every cached list (logout, another account). */
  clearBrowse(): Promise<void>
  /** A new page: drop action handlers left by the previous one. */
  reset(): Promise<void>
  setPositionState(o: { duration: number; position: number; playbackRate: number }): Promise<void>
  setActionHandler(o: { action: Action }, cb: (d: MediaActionDetails) => void): Promise<string>
  removeActionHandler(o: { action: Action }): Promise<void>
  setQueue(o: { items: CarQueueItem[]; activeId: number | null }): Promise<void>
  /** Answers a `browse` event; no `items` means "couldn't load, use the last answer". */
  browseResult(o: { requestId: string; items?: CarItem[] }): Promise<void>
  cacheBrowse(o: { lists: Record<string, CarItem[]> }): Promise<void>
  carCanLaunch(): Promise<{ allowed: boolean }>
  openCarLaunchSettings(): Promise<void>
  addListener(e: 'browse', cb: (d: { requestId: string; parentId: string }) => void): Promise<PluginListenerHandle>
  /** The car's search box; answered with browseResult too. */
  addListener(e: 'search', cb: (d: { requestId: string; query: string }) => void): Promise<PluginListenerHandle>
  addListener(e: 'playFromId', cb: (d: { mediaId: string }) => void): Promise<PluginListenerHandle>
  addListener(e: 'playFromSearch', cb: (d: { query: string }) => void): Promise<PluginListenerHandle>
  addListener(e: 'skipToQueueItem', cb: (d: { id: number }) => void): Promise<PluginListenerHandle>
}

/** The native plugin; only call it in the Android app. */
export const NativeMedia = registerPlugin<NativeMediaSession>('MediaSession')

function artworkOf(url?: string | null) {
  // One already-resolved, verified URL (the caller passes the square YT Music
  // cover when available). Labelled square — it is (1080×1080) — so the OS
  // doesn't expect a 16:9 frame. The native plugin loads this single URL; the
  // web session uses it for every slot.
  return url ? [{ src: url, sizes: '1080x1080', type: 'image/jpeg' }] : []
}

/**
 * Artwork the native plugin can use without touching the network: a `data:`
 * URL, or nothing. A blocking fetch there could hang, and there's no reliable
 * way to know a URL is reachable (a downloaded cover's
 * `https://localhost/_capacitor_file_/…`, no network, WiFi without internet);
 * `nativeCover.ts` turns the cover into a data: URL first.
 */
function nativeSafeArtwork(url?: string | null): string | null {
  return url && url.startsWith('data:') ? url : null
}

// On native we feed BOTH sessions: the WebView's automatic navigator.mediaSession
// (the one Android's notification actually renders its artwork from) AND the
// plugin (whose foreground service enables background playback). Setting only
// the plugin left the WebView session on its default art — the blurry/16:9
// notification image. The web build just uses navigator.mediaSession.

const hasWebMS = typeof navigator !== 'undefined' && 'mediaSession' in navigator
// On an iPhone or iPad the lock screen trades previous and next for -10/+10 s
// buttons as soon as seekbackward or seekforward has a handler, as for a
// podcast. A music player wants previous and next there.
export const isIOS =
  Capacitor.getPlatform() === 'ios' ||
  (typeof navigator !== 'undefined' &&
    (/iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)))

// While a video plays it has the session (the lock screen, the notification,
// media keys, the OS media controls): what the music sets meanwhile is kept
// here and goes back when the video lets go, or when the music plays again.
let lease: VideoSession | null = null
const kept: {
  metadata: MediaMetadata | null
  state: MediaSessionPlaybackState
  position: MediaPositionState | null
  handlers: Map<Action, ((details: MediaActionDetails) => void) | null>
} = { metadata: null, state: 'none', position: null, handlers: new Map() }
// The same for Android's session, as the plugin was (or would have been) told.
type NativeMeta = Parameters<NativeMediaSession['setMetadata']>[0]
type NativeState = Parameters<NativeMediaSession['setPlaybackState']>[0]['playbackState']
type NativePosition = Parameters<NativeMediaSession['setPositionState']>[0]
const keptNative: {
  metadata: NativeMeta
  state: NativeState
  position: NativePosition | null
  queue: { items: CarQueueItem[]; activeId: number | null }
} = {
  metadata: { title: '', artist: '', album: '', artwork: [] },
  state: 'none',
  position: null,
  queue: { items: [], activeId: null },
}

const ALL_ACTIONS: Action[] = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto', 'seekbackward', 'seekforward', 'stop']

function webHandler(action: Action, handler: ((details: MediaActionDetails) => void) | null) {
  try {
    navigator.mediaSession.setActionHandler(action, handler as MediaSessionActionHandler | null)
  } catch {
    // Some browsers throw NotSupportedError for actions they don't implement
    // (e.g. seekto on older Safari) — degrade gracefully rather than crash.
  }
}

function nativeHandler(action: Action, handler: ((details: MediaActionDetails) => void) | null) {
  if (handler) void NativeMedia.setActionHandler({ action }, (d) => handler(d))
  else void NativeMedia.removeActionHandler({ action })
}

function webPosition(state: MediaPositionState | null) {
  if (!navigator.mediaSession.setPositionState) return
  try {
    navigator.mediaSession.setPositionState(state ?? undefined)
  } catch {
    /* a position the browser rejects: it shows none */
  }
}

/** What a video shows and does on the lock screen while it has the session. */
export type VideoSession = {
  /** False once the music has taken the session back, or after release(). */
  readonly active: boolean
  /** `artwork` is a URL for the browser's session; `nativeArtwork` a data:
   *  URL for Android's, which can't fetch one. */
  setMetadata(m: { title: string; artist: string; artwork: string | null; artworkSizes: string; nativeArtwork: string | null }): void
  setPlaybackState(state: 'playing' | 'paused' | 'buffering' | 'none'): void
  setPosition(duration: number, position: number, playbackRate: number): void
  setActionHandler(action: Action, handler: ((details: MediaActionDetails) => void) | null): void
  /** The music's session back, unless another video has it by then. */
  release(): void
}

/** Hand the session to a video until it lets go, or the music plays. A video
 *  after another takes it straight from that one. */
export function msLendSession(): VideoSession {
  const previous = lease
  let live = true
  const session: VideoSession = {
    get active() {
      return live
    },
    setMetadata(m) {
      if (!live) return
      if (hasWebMS) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: m.title,
          artist: m.artist,
          artwork: m.artwork ? [{ src: m.artwork, sizes: m.artworkSizes, type: 'image/jpeg' }] : [],
        })
      }
      if (isAndroid) {
        void NativeMedia.setMetadata({ title: m.title, artist: m.artist, album: '', artwork: artworkOf(nativeSafeArtwork(m.nativeArtwork)) })
      }
    },
    setPlaybackState(state) {
      if (!live) return
      if (hasWebMS) navigator.mediaSession.playbackState = state === 'buffering' ? 'playing' : state
      if (isAndroid) void NativeMedia.setPlaybackState({ playbackState: state })
    },
    setPosition(duration, position, playbackRate) {
      if (!live || !(Number.isFinite(duration) && duration > 0)) return
      const state = { duration, position: Math.max(0, Math.min(position, duration)), playbackRate: playbackRate || 1 }
      if (hasWebMS) webPosition(state)
      if (isAndroid) void NativeMedia.setPositionState(state)
    },
    setActionHandler(action, handler) {
      if (!live) return
      // As for the music: next on an iPhone's lock screen, and the bar to seek.
      if (isIOS && (action === 'seekbackward' || action === 'seekforward')) handler = null
      if (hasWebMS) webHandler(action, handler)
      if (isAndroid) nativeHandler(action, handler)
    },
    release() {
      if (!live) return
      live = false
      if (lease !== session) return
      lease = null
      giveBack()
    },
  }
  lease = session
  previous?.release()
  for (const action of ALL_ACTIONS) {
    if (hasWebMS) webHandler(action, null)
    if (isAndroid) nativeHandler(action, null)
  }
  // Android Auto's queue is the music's.
  if (isAndroid) void NativeMedia.setQueue({ items: [], activeId: null })
  return session
}

/** What the music had, back where it shows. */
function giveBack() {
  if (hasWebMS) {
    navigator.mediaSession.metadata = kept.metadata
    navigator.mediaSession.playbackState = kept.state
    for (const action of ALL_ACTIONS) webHandler(action, kept.handlers.get(action) ?? null)
    webPosition(kept.position)
  }
  if (isAndroid) {
    void NativeMedia.setMetadata(keptNative.metadata)
    // The position before the state: native republishes it with each state.
    if (keptNative.position) void NativeMedia.setPositionState(keptNative.position)
    void NativeMedia.setPlaybackState({ playbackState: keptNative.state })
    for (const action of ALL_ACTIONS) nativeHandler(action, kept.handlers.get(action) ?? null)
    void NativeMedia.setQueue(keptNative.queue)
  }
}

export function msSetMetadata(m: Meta | null): void {
  if (hasWebMS) {
    kept.metadata = m
      ? new MediaMetadata({
          title: m.title,
          artist: m.artist,
          album: m.album,
          artwork: artworkOf(m.artworkUrl),
        })
      : null
    if (!lease) navigator.mediaSession.metadata = kept.metadata
  }
  if (isAndroid) {
    keptNative.metadata = m
      ? {
          title: m.title,
          artist: m.artist,
          album: m.album,
          artwork: artworkOf(nativeSafeArtwork(m.artworkUrl)),
        }
      : { title: '', artist: '', album: '', artwork: [] }
    if (!lease) void NativeMedia.setMetadata(keptNative.metadata)
  }
}

/** 'buffering': meant to be playing, but no sound yet (loading, network, seek). */
export function msSetPlaybackState(state: 'playing' | 'paused' | 'buffering' | 'none'): void {
  // The music playing again takes the session back from a video.
  if (lease && (state === 'playing' || state === 'buffering')) {
    if (hasWebMS) kept.state = 'playing'
    if (isAndroid) keptNative.state = state
    lease.release()
    return
  }
  // The web session has no such state: there it stays "playing".
  if (hasWebMS) {
    kept.state = state === 'buffering' ? 'playing' : state
    if (!lease) navigator.mediaSession.playbackState = kept.state
  }
  if (isAndroid) {
    keptNative.state = state
    if (!lease) void NativeMedia.setPlaybackState({ playbackState: state })
  }
}

/** Native forgets the action handlers a previous page left: a reload keeps the
 *  plugin but not their callbacks, and those would swallow the car's commands. */
export function msReset(): Promise<void> {
  return isAndroid ? NativeMedia.reset().catch(() => undefined) : Promise.resolve()
}

export function msSetActionHandler(
  action: Action,
  handler: ((details: MediaActionDetails) => void) | null,
): void {
  if (isIOS && (action === 'seekbackward' || action === 'seekforward')) handler = null
  kept.handlers.set(action, handler)
  if (lease) return
  if (hasWebMS) webHandler(action, handler)
  if (isAndroid) nativeHandler(action, handler)
}

/** A duration of 0 (or NaN) is not known yet: the native session then shows
 *  no bar rather than keep the previous song's. */
export function msSetPosition(durationSec: number, positionSec: number): void {
  const known = Number.isFinite(durationSec) && durationSec > 0
  const duration = known ? durationSec : 0
  const position =
    known && Number.isFinite(positionSec) ? Math.max(0, Math.min(positionSec, durationSec)) : 0
  // playbackRate MUST be non-zero: the Web MediaSession spec rejects 0 and
  // throws synchronously, and this runs inside a React effect that sits above
  // the ErrorBoundary — a single throw on pause / track-end unmounts the whole
  // app to a blank page. Paused state is conveyed via setPlaybackState('paused'),
  // not via a zero rate, so we always report the real (positive) rate.
  const state = { duration, position, playbackRate: 1 }
  if (known && hasWebMS && navigator.mediaSession.setPositionState) {
    kept.position = state
    if (!lease) navigator.mediaSession.setPositionState(state)
  }
  if (isAndroid) {
    keptNative.position = state
    if (!lease) void NativeMedia.setPositionState(state)
  }
}

/** Something asked for couldn't play: the car shows `message`. Native only. */
export function msPlayFailed(message: string, reason: CarFailure): void {
  if (isAndroid) void NativeMedia.playFailed({ message, reason })
}

/** What's coming up, for Android Auto's queue view. Native only. */
export function msSetQueue(items: CarQueueItem[], activeId: number | null): void {
  if (!isAndroid) return
  keptNative.queue = { items, activeId }
  if (!lease) void NativeMedia.setQueue(keptNative.queue)
}
