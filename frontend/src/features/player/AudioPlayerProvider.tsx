import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Capacitor } from '@capacitor/core'
import { API_BASE, ApiError, IS_REMOTE, api, ensureMediaToken } from '@/shared/api/client'
import type { LibraryItem, ListenOutcome } from '@/shared/api/types'
import { useAuth } from '@/features/auth/AuthProvider'
import {
  isIOS,
  msPlayFailed,
  msReset,
  msSetActionHandler,
  msSetMetadata,
  msSetPlaybackState,
  msSetPosition,
  msSetQueue,
} from './mediaSession'
import { knownTrackArt, trackArt, type TrackArt } from './trackArt'
import { cancelCarRequest, withTimeout } from './carLogic'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { useOffline } from '@/features/offline/OfflineProvider'
import { useLocalCover } from '@/features/offline/useLocalCover'
import { getPlaybackTime, setPlaybackTime, setRemoteTime } from './playbackStore'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { toPreviewItem } from '@/features/catalog/lib'
import { useToast } from '@/shared/ui/ToastProvider'
import { t as tr } from '@/shared/i18n'
import { classifyListen, ListeningSession } from './listeningSession'
import { nowPlayingKey, setNowPlaying } from './nowPlayingStore'
import { notePreviewLoading, warmPreviews } from './previewWarm'
import { keepPreview, onPreviewKept, withKept } from './previewKeep'
import { sessionPosition } from './sessionSync'
import { setSleepTimer } from './sleepTimer'
import { getPlayContext, restorePlayContext, setPlayContext, setPlayingDevice, setSentPlayContext, takePlayContext, takeRemotePlayContext } from './playContext'
import { mergeContinuation } from './continuation'
import { keptListens, keptPlays, sendLater } from './statsOutbox'
import { readQueuePos, restoreQueue, resumePoint, trackKey } from './restore'
import { afterLoadError, ResumeGuard } from './resumeGuard'
import {
  connect,
  useConnect,
  type Ack,
  type Active,
  type ConnectDevice,
  type ConnectHost,
  type PlayerState,
} from '@/features/connect/client'
import { afterWelcome, isRepeat, nextRepeat, shownPosition } from '@/features/connect/logic'
import { contextOut, fitQueue, fitSnapshot, parseSnapshot, playContextOf, toTrack, toTracks, type Snapshot } from '@/features/connect/snapshot'

// Skip past this many consecutive unplayable tracks before giving up, so a
// systemic failure (expired media token, offline, deleted files) stops the
// player instead of racing through the whole queue skipping every track.
const MAX_CONSECUTIVE_LOAD_FAILURES = 3

const PLAYER_SNAPSHOT_KEY = 'ytdl.player.v1'
const PLAYER_POSITION_KEY = 'ytdl.player.position'
const PLAYER_QUEUE_POS_KEY = 'ytdl.player.pos'
const PLAYER_VOLUME_KEY = 'ytdl.player.volume'
// A listen left open by a reload goes on if the song is picked up within this;
// later it's sent on its own, dated when it was left.
const LISTEN_CARRY_MS = 30 * 60_000
const LATE_LISTEN_MAX_SEC = 30 * 86400
// How long another tab has to answer that the player is theirs.
const TAB_ANSWER_MS = 1_500
// What the continuation resolves to when the session turned out to be gone.
const SIGNED_OUT = -2
// A song a dropped connection paused goes on by itself only this long after;
// later, only play does. Meanwhile the server is asked every HOLD_POLL_MS.
const HOLD_MAX_MS = 10 * 60_000
const HOLD_POLL_MS = 20_000
// Those checks give up after this: in a tunnel a request can hang for long.
const CHECK_TIMEOUT_MS = 5_000
// Right after launch, how long a song waits for the downloads to be read.
const OFFLINE_WAIT_MS = 3_000

export type RepeatMode = 'off' | 'one' | 'all'

type PlayerCtx = {
  /** Track currently loaded in the <audio> element. Null = nothing playing. */
  current: LibraryItem | null
  /** Square album-cover URL for `current` (YT Music), resolved async; null until
   *  loaded or when none exists. Falls back to the 16:9 thumbnail in the UI. */
  coverUrl: string | null
  /** All tracks in the current queue (original order — not affected by shuffle). */
  queue: LibraryItem[]
  /** Index of `current` within `queue`. -1 when nothing is loaded. */
  index: number
  /** Position within the play *order* (0-based). Unlike `index` this tracks
   * the play sequence, so it's the right value for an "N of M" counter under
   * shuffle. -1 when nothing is loaded. */
  orderPos: number
  /** True when `next()` will produce a track to play. In shuffle mode that
   * includes the implicit reshuffle on wrap. Drives the next button's
   * disabled state — `index < queue.length-1` would be wrong in shuffle. */
  canGoNext: boolean
  /** True when `prev()` will land on a previous track (vs. just restarting
   * the current one). */
  canGoPrev: boolean
  isPlaying: boolean
  /** Media is loading and cannot play yet. `isPlaying` alone can't say this:
   *  the `play` event fires before the first frame is buffered. */
  isBuffering: boolean
  /** Waiting at the end of the queue for what plays next. */
  loadingNext: boolean
  // Live position/duration are NOT here — they tick many times a second and
  // would re-render every consumer. Read them from `usePlaybackTime()` instead.
  shuffle: boolean
  repeat: RepeatMode
  /** Output volume, 0..1. */
  volume: number
  setVolume: (v: number) => void
  /** Mute, or go back to the level it had before muting. */
  toggleMute: () => void
  /**
   * Replace the queue and start playback at `startAt` (queue index, default 0).
   * If shuffle is on, the surrounding tracks are randomized but `startAt`
   * plays first.
   */
  play: (queue: LibraryItem[], startAt?: number) => void
  togglePlay: () => void
  /** Play the current track; a no-op when it already plays (unlike togglePlay). */
  resume: () => void
  /** Pause only; a no-op when already paused (unlike togglePlay). */
  pause: () => void
  next: () => void
  prev: () => void
  stop: () => void
  seek: (seconds: number) => void
  toggleShuffle: () => void
  cycleRepeat: () => void
  /** Insert a track, or several in their order, to play right after the
   * current one. Starts playing them if nothing is loaded. Resolves to whether
   * another device took them, when one plays. */
  playNext: (tracks: LibraryItem | LibraryItem[]) => void | Promise<boolean>
  /** Append to the end of the play order (starts playback if idle). */
  enqueue: (tracks: LibraryItem | LibraryItem[]) => void | Promise<boolean>
  /** Drop the entry at the given position in the play order (no-op for the
   * currently playing one). */
  removeFromQueueAt: (orderPos: number) => void
  /** Drop every queue entry of a track that no longer exists on the server. If
   * it's the one playing, the next track takes over (or playback stops). */
  dropTrack: (track: TrackKey) => void
  /** Jump playback to the given position in the play order. */
  jumpTo: (orderPos: number) => void
  /** The queue in play order — what's up next, top to bottom. */
  orderedQueue: { track: LibraryItem; orderPos: number; isCurrent: boolean }[]
  /** Another device of the account plays: everything above is what it's
   *  doing (its queue isn't known here), and the actions go to it. */
  remote: ConnectDevice | null
}

const Ctx = createContext<PlayerCtx | null>(null)

const ACTION_KEYS = [
  'play', 'togglePlay', 'resume', 'pause', 'next', 'prev', 'stop', 'seek', 'toggleShuffle',
  'cycleRepeat', 'playNext', 'enqueue', 'removeFromQueueAt', 'dropTrack',
  'jumpTo', 'setVolume', 'toggleMute',
] as const
type ActionKey = (typeof ACTION_KEYS)[number]
export type PlayerActions = Pick<PlayerCtx, ActionKey>
const ActionsCtx = createContext<PlayerActions | null>(null)
const LocalActionsCtx = createContext<PlayerActions | null>(null)

// A transfer's source waits this long for the switch before it plays on as
// if nothing happened (the server gives up within 3 + 8 s).
const HANDOFF_WAIT_MS = 15_000
// How long a target buffers before it says ready all the same.
const PREPARE_MAX_MS = 6_000
// The volume slider of another device follows the finger until then.
const REMOTE_VOLUME_HOLD_MS = 800
const REMOTE_VOLUME_EVERY_MS = 120

type Transfer =
  | { role: 'source'; xfer: string; timer: number; switching?: boolean }
  | {
      role: 'target'
      xfer: string
      snap: Snapshot
      play: boolean
      switching?: boolean
      /** How this device was, to go back to on an abort. */
      before: {
        queue: LibraryItem[]
        order: number[]
        pos: number
        shuffle: boolean
        repeat: RepeatMode
        at: number
        ctx: ReturnType<typeof getPlayContext>
      }
    }

type TrackKey = Pick<LibraryItem, 'video_id' | 'codec' | 'bitrate'>

const NO_TRACKS: LibraryItem[] = []
const NO_ENTRIES: PlayerCtx['orderedQueue'] = []

/** Fisher-Yates shuffle. Returns a fresh array; does not mutate input. */
function shuffleArray<T>(arr: T[]): T[] {
  const out = arr.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** Build a play order. When shuffled, `startAt` is forced to position 0
 * and everything else is randomized around it. */
function buildOrder(length: number, startAt: number, shuffle: boolean): number[] {
  const identity = Array.from({ length }, (_, i) => i)
  if (!shuffle) return identity
  const rest = identity.filter((i) => i !== startAt)
  return [startAt, ...shuffleArray(rest)]
}

export function AudioPlayerProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient()
  const showToast = useToast()
  const offline = useOffline()
  const offlineRef = useRef(offline)
  offlineRef.current = offline
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [queue, setQueue] = useState<LibraryItem[]>([])
  /** Permutation of queue indices. `order[pos]` is the queue index playing. */
  const [order, setOrder] = useState<number[]>([])
  /** Position within `order`. -1 when nothing is loaded. */
  const [pos, setPos] = useState(-1)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isBuffering, setIsBuffering] = useState(false)
  // Waiting for the radio at the tail. Loading to the UI, but not to the
  // session: the current song may still be playing.
  const [radioLoading, setRadioLoading] = useState(false)
  const radioLoadingRef = useRef(false)
  radioLoadingRef.current = radioLoading
  // Bumped to load the current track again from the start.
  const [reloads, setReloads] = useState(0)
  // That reload is a new play of the same song (repeat-all over one track, a
  // copy queued right after it), not a retry.
  const restartRef = useRef(false)
  // Bumped to report the session state again when nothing in it changed: a
  // request from the car shows as loading until it hears one.
  const [republish, setRepublish] = useState(0)
  // position/duration live in the external playbackStore, not React state — see
  // playbackStore.ts. The <audio> element itself remains the source of truth and
  // is read directly where a precise current value is needed (seek, mediaSession).
  const [shuffle, setShuffle] = useState(false)
  const [repeat, setRepeat] = useState<RepeatMode>('off')
  const [volume, setVolumeState] = useState(1)
  // What unmuting goes back to: muted from 20 %, it mustn't come back at 100 %.
  const unmuteToRef = useRef(1)
  // Persistence + auto-radio. Hydrated once the saved queue has been looked
  // at, which waits for a signed-in user.
  const hydratedRef = useRef(false)
  const volumeReadRef = useRef(false)
  // The account the queue belongs to.
  const ownerRef = useRef<string | null>(null)
  const userIdRef = useRef<string | null>(null)
  // With the session gone, the account whose downloads still play here.
  const localIdRef = useRef<string | null>(null)
  const pendingSeekRef = useRef<number | null>(null)
  // Suppress autoplay for the one track restored on mount (resume paused);
  // every subsequent track load autoplays normally.
  const autoplayRef = useRef(true)
  const autoRadioRef = useRef<Promise<number> | null>(null)
  // Queue length at which the engine last came back empty, so the prefetch
  // doesn't re-ask until the queue changes.
  const autoRadioDryAtRef = useRef(-1)
  const autoRadioSeenRef = useRef<Set<string>>(new Set())
  // Bumped when the queue is replaced or emptied: a continuation asked for the
  // old one is dropped when it comes back.
  const queueGenRef = useRef(0)
  // Bumped to call off the jump to the continuation at the tail (a new queue,
  // or pausing while it loads).
  const tailWaitRef = useRef(0)
  const sessionRef = useRef(new ListeningSession())
  const prevTrackRef = useRef<LibraryItem | null>(null)
  const endedNaturallyRef = useRef(false)
  // Counts back-to-back track load failures; reset once any track loads. Bounds
  // the auto-skip so a systemic failure stops rather than skip-storming.
  const consecutiveFailuresRef = useRef(0)
  // The song paused where a failed load left it (and since when), to pick up
  // once the server can be reached again.
  const heldRef = useRef<{ key: string; since: number } | null>(null)
  // One tab plays at a time: starting in one pauses the others, and only the
  // one that played last saves the player, so a reload brings back its queue.
  const tabRef = useRef({ id: Math.random().toString(36).slice(2), active: true })
  const tabsRef = useRef<BroadcastChannel | null>(null)
  // Bumped when this tab takes over: it saves its queue again.
  const [claims, setClaims] = useState(0)
  // Another tab answered for the player since this one last asked.
  const answeredRef = useRef(false)
  // The late listen a start found, sent once no other tab says it's theirs.
  const lateListenRef = useRef(0)
  // The track (key) already reloaded once with a fresh media token.
  const tokenRetryRef = useRef<string | null>(null)
  // The track whose src the <audio> holds. Its load can wait for the media
  // token, and until then the element still has the previous one.
  const loadedKeyRef = useRef<string | null>(null)
  // Stopped from the session (car, assistant, swiping the notification): the
  // queue stays, but the session shows nothing until something plays again.
  const releasedRef = useRef(false)
  // Asked to play before the <audio> holds the current track (right after
  // launch it waits for the media token): load() starts it.
  const playOnLoadRef = useRef(false)
  // Which pauses were ours, and when a resume loads the song again first.
  const [resumeGuard] = useState(() => new ResumeGuard())
  // The song playHere() last started, watched by the guard.
  const guardedTrackRef = useRef<LibraryItem | null>(null)
  // Inside the lock screen's previous/next on an iPhone: the song it moves to
  // starts right there (startNow), and the load effect finds it started.
  const sessionSkipRef = useRef(false)
  const prestartRef = useRef<string | null>(null)
  const [coverUrl, setCoverUrl] = useState<string | null>(null)
  // A transfer to or from another device under way (docs/CONNECT.md).
  const xferRef = useRef<Transfer | null>(null)
  // The 20 s play that came due while handing off: this device's, if it stays.
  const playDueRef = useRef(-1)
  // What the state sent to other devices hangs on besides the player's own:
  // every seek, the element's length once known, and a nudge to send it again.
  const [seeks, setSeeks] = useState(0)
  const [loadedDur, setLoadedDur] = useState<number | null>(null)
  const [stateKick, setStateKick] = useState(0)

  const index = pos >= 0 && pos < order.length ? order[pos] : -1
  const current = index >= 0 && index < queue.length ? queue[index] : null

  // Live mirrors of the queue state, refreshed every render. triggerAutoRadio is
  // async: between awaiting the radio feed and committing the new queue, the user
  // may have edited it. Reading these refs *after* the await sees the latest
  // state instead of the snapshot captured when the call started, so concurrent
  // edits aren't clobbered.
  const queueRef = useRef(queue)
  const orderRef = useRef(order)
  const posRef = useRef(pos)
  const currentRef = useRef(current)
  queueRef.current = queue
  orderRef.current = order
  posRef.current = pos
  currentRef.current = current
  const shuffleRef = useRef(shuffle)
  const repeatRef = useRef(repeat)
  const volumeRef = useRef(volume)
  const isPlayingRef = useRef(isPlaying)
  shuffleRef.current = shuffle
  repeatRef.current = repeat
  volumeRef.current = volume
  isPlayingRef.current = isPlaying

  const cx = useConnect()
  // Another device plays, and it's online to be told what to do (its primary
  // gone, within the server's grace for a reload, this one plays its own).
  // Another tab of this browser doesn't count: tabs sort it out among them.
  const remote =
    cx.live && cx.active.device && cx.active.device !== cx.device
      ? (cx.devices.find((d) => d.id === cx.active.device) ?? null)
      : null
  const remoteRef = useRef(remote)
  remoteRef.current = remote
  const isPrimary = cx.live && cx.active.device === cx.device && cx.active.conn === cx.conn
  // Past the tail, repeat='all' loops and anything else continues via radio.
  const canGoNext = pos >= 0 && (pos < order.length - 1 || repeat !== 'one')
  // canGoPrev: there's an earlier position to walk back to, or repeat='all'
  // wraps to the tail. The >3s rewind-to-start nicety lives in prev() itself
  // and doesn't need to be reflected in this flag.
  const canGoPrev = pos > 0 || (pos >= 0 && repeat === 'all')

  // The listen of `prevTrackRef`'s song: seconds of it actually heard (seeks
  // and stalls add nothing), where the last timeupdate left it (`mark`, with
  // the clock then), whether it started at all, and `cut` when it was carried
  // over a reload. Started again with every new play of a song.
  const heardRef = useRef({ sec: 0, mark: null as number | null, wall: 0, started: false, cut: false, kind: undefined as string | undefined })
  // Has this play of the song been counted? Feeds "recently played" and the
  // daily mixes. `listenedMsRef` is the time it has been playing (not paused),
  // toward the 20 s that count it.
  const playRecordedRef = useRef(false)
  const listenedMsRef = useRef(0)
  // Bumped with every new play, so the play timer starts over even when the
  // song and isPlaying look the same (repeat-one going round).
  const listenGenRef = useRef(0)
  const [listenGen, setListenGen] = useState(0)
  // The listen a reload brought back, for the restored song's first load.
  const carriedListenRef = useRef<{ key: string; sec: number; played: boolean } | null>(null)
  // The play of a preview that asked to be kept (whether the server took it).
  const keptRef = useRef<{ gen: number; videoId: string; accepted: Promise<boolean> } | null>(null)
  // The song playing as a preview just landed in the catalog: from and to keys.
  const landedRef = useRef<{ from: string; to: string } | null>(null)
  // Since then the element still streams the preview.
  const keptStreamRef = useRef(false)

  /** Is `t` the song whose listen is open? */
  function listeningTo(t: LibraryItem | null): t is LibraryItem {
    const open = prevTrackRef.current
    return !!t && !!open && trackKey(open) === trackKey(t)
  }

  /** `carried.cut`: what came before isn't known exactly (a reload), so it
   *  can't end as a skip. A transfer's is. */
  function startListen(carried?: { sec: number; played: boolean; cut?: boolean }) {
    // The listen is logged with the kind of queue it was heard in.
    heardRef.current = { sec: carried?.sec ?? 0, mark: null, wall: 0, started: false, cut: !!carried && carried.cut !== false, kind: getPlayContext()?.kind }
    playRecordedRef.current = carried?.played ?? false
    listenedMsRef.current = (carried?.sec ?? 0) * 1000
    listenGenRef.current += 1
    setListenGen(listenGenRef.current)
  }

  /** Length of `t`, from the element while it holds it. */
  function durationOf(t: LibraryItem): number | null {
    const el = audioRef.current
    if (el && loadedKeyRef.current === trackKey(t) && Number.isFinite(el.duration)) return el.duration
    return t.duration_sec ?? null
  }

  /** The play of `t` is over: the engine's session hears how it went, and the
   *  listen is logged. A preview's only once the server keeps the song, and
   *  it logs it when the song is in the catalog. Nothing for a song that
   *  never started. */
  function endListen(t: LibraryItem, how: { ended?: boolean; interrupted?: boolean } = {}) {
    const h = heardRef.current
    if (!h.started && h.sec === 0) return
    const dur = durationOf(t)
    const outcome = classifyListen(h.sec, dur, !!how.ended, !!how.interrupted || h.cut)
    sessionRef.current.record(t.video_id, outcome)
    if (t.codec !== 'preview') {
      sendListen(t.video_id, h.sec, dur, outcome, undefined, h.kind)
      return
    }
    const kept = keptRef.current
    if (!kept || kept.gen !== listenGenRef.current || kept.videoId !== t.video_id) return
    const sec = h.sec
    const kind = h.kind
    const endedAt = Date.now()
    void kept.accepted.then((ok) => {
      const ago = (Date.now() - endedAt) / 1000
      if (ok) sendListen(t.video_id, sec, dur, outcome, ago >= 1 ? Math.round(ago) : undefined, kind)
    })
  }

  function sendListen(videoId: string, sec: number, dur: number | null, outcome: ListenOutcome, agoSec?: number, context?: string) {
    const body = {
      video_id: videoId,
      listened_sec: Math.round(sec),
      duration_sec: dur,
      outcome,
      session_id: sessionRef.current.id,
      context,
    }
    const user = userIdRef.current
    void api.recordListen({ ...body, ago_sec: agoSec }).catch((e: unknown) => {
      // Kept to go out with the network: what's heard offline counts too.
      if (user && sendLater(e)) keptListens.add(user, body, Date.now() - (agoSec ?? 0) * 1000)
    })
  }

  /** On every timeupdate: add what played since the last one. */
  function countHeard(el: HTMLAudioElement) {
    const cur = currentRef.current
    const h = heardRef.current
    if (!listeningTo(cur) || loadedKeyRef.current !== trackKey(cur) || el.seeking) {
      h.mark = null
      return
    }
    const now = performance.now()
    const t = el.currentTime
    if (h.mark != null && !el.paused) {
      const d = t - h.mark
      // Further than the clock went is a seek, not listening.
      if (d > 0 && d <= (now - h.wall) / 1000 + 1) h.sec += d
    }
    h.mark = t
    h.wall = now
  }

  /** Where the song is and what's been heard of it, for a reload or a kill. */
  function savePosition() {
    const cur = currentRef.current
    // Until the restored resume point is applied the store still reads 0.
    if (!hydratedRef.current || !tabRef.current.active || pendingSeekRef.current != null || !listeningTo(cur)) return
    try {
      localStorage.setItem(
        PLAYER_POSITION_KEY,
        JSON.stringify({
          key: trackKey(cur),
          at: Math.floor(getPlaybackTime().position),
          vid: cur.video_id,
          // A preview's listen isn't logged (the song isn't in the catalog).
          heard: cur.codec === 'preview' ? 0 : Math.round(heardRef.current.sec),
          played: playRecordedRef.current,
          dur: durationOf(cur),
          ts: Date.now(),
        }),
      )
    } catch {
      /* ignore */
    }
  }

  // Load the new src whenever the logical current track changes.
  useEffect(() => {
    const el = audioRef.current
    if (!el || !current) return
    let cancelled = false
    // The element still holds the previous track here, so the listen that
    // ends reads that one's length.
    const prevTrack = prevTrackRef.current
    const restarted = restartRef.current
    restartRef.current = false
    // The preview playing is in the catalog now: the same play goes on, and
    // so does the stream that's sounding.
    const up = landedRef.current
    landedRef.current = null
    const landed =
      !restarted && !!up && !!prevTrack && up.from === trackKey(prevTrack) && up.to === trackKey(current)
    if (landed) {
      prevTrackRef.current = current
      if (loadedKeyRef.current === up.from && !el.error) {
        loadedKeyRef.current = up.to
        keptStreamRef.current = true
        savePosition()
        return
      }
    }
    // Not a retry or a reload of the same play.
    const newPlay = !landed && (!prevTrack || restarted || trackKey(prevTrack) !== trackKey(current))
    if (newPlay) {
      if (prevTrack) endListen(prevTrack, { ended: endedNaturallyRef.current })
      const carried = carriedListenRef.current
      carriedListenRef.current = null
      startListen(carried?.key === trackKey(current) ? carried : undefined)
      endedNaturallyRef.current = false
    }
    prevTrackRef.current = current
    tokenRetryRef.current = null
    if (newPlay) heldRef.current = null
    // codec 'preview' = a not-yet-downloaded track proxy-streamed from YouTube.
    // Offline-first: if this track has been downloaded to the device, play the
    // local file (faster, no data, works with no connection) regardless of net.
    const track = current
    const localFor = () =>
      track.codec === 'preview' ? null : offlineIndex.get(track.video_id, track.codec, track.bitrate)
    const localUrl = localFor()
    // autoplayRef is false only for the track restored from localStorage on
    // mount — we resume paused, then re-enable autoplay for later track changes.
    const autoplay = autoplayRef.current
    autoplayRef.current = true
    // The resume point belongs to the restored track: another one started
    // before it loaded (e.g. from Android Auto) begins at 0.
    if (autoplay) pendingSeekRef.current = null
    const prestarted = prestartRef.current === trackKey(track) && loadedKeyRef.current === trackKey(track)
    prestartRef.current = null
    setPlaybackTime(prestarted ? { position: el.currentTime, duration: el.duration } : { position: 0, duration: NaN })
    // The saved listen is this one's now: a kill must not send the last again.
    if (newPlay) savePosition()
    if (prestarted) {
      // Its play event may have come before this listen opened.
      if (!el.paused) heardRef.current.started = true
      return
    }
    const load = (local: string | null) => {
      if (track.codec === 'preview') notePreviewLoading(track.video_id)
      resumeGuard.willPause()
      resumeGuard.loaded(Date.now(), document.visibilityState === 'hidden')
      el.src = local ?? remoteUrl(track)
      loadedKeyRef.current = trackKey(track)
      keptStreamRef.current = false
      el.currentTime = 0
      // Ignore the AbortError from a play() that a rapid track switch interrupts:
      // only flip isPlaying off if this load is still the active one. Otherwise a
      // stale rejection desyncs the UI after the next track has already started.
      if (autoplay || playOnLoadRef.current) {
        playOnLoadRef.current = false
        // Signed out while it waited for the token or the downloads.
        if (!userIdRef.current && !(localIdRef.current && local)) {
          setIsPlaying(false)
          return
        }
        // The song a skip from the lock screen asked for, when it couldn't
        // start there (the end of the queue, the same song again).
        if (resumeGuard.takeArmed(Date.now())) {
          playHere(el, track, false, resumeGuard.begin(Date.now()))
          return
        }
        void el.play().catch(() => {
          if (!cancelled) setIsPlaying(false)
        })
      }
    }
    // On the app the stream URL carries the media token, and right after launch
    // the restored track gets here before the first token does: without it the
    // stream fails, the player skipped ahead and the next track started on its own.
    const start = (local: string | null) => {
      if (IS_REMOTE && !local) {
        void ensureMediaToken().then(() => {
          if (!cancelled) load(null)
        })
      } else {
        load(local)
      }
    }
    if (!localUrl && track.codec !== 'preview' && !offlineRef.current.ready) {
      // Right after launch the downloads may not be read yet: a downloaded song
      // would go to the network, and with none it failed and was skipped.
      void withTimeout(offlineRef.current.whenReady(), OFFLINE_WAIT_MS)
        .catch(() => undefined)
        .then(() => {
          if (!cancelled) start(localFor())
        })
    } else {
      start(localUrl)
    }
    return () => {
      cancelled = true
    }
  }, [current && trackKey(current), reloads])

  // Record a play after ~20s of actual listening so skips don't pollute the
  // history that drives "recently played" and personalized daily mixes. The
  // 20s is cumulative across pause/resume: each playing segment adds its
  // wall-clock to `listenedMsRef`, and the timer is armed for only the time
  // still remaining. A segment of an earlier play adds nothing.
  useEffect(() => {
    if (!current || !isPlaying || playRecordedRef.current) return
    const gen = listenGenRef.current
    const segmentStart = Date.now()
    const remaining = Math.max(0, 20_000 - listenedMsRef.current)
    const t = setTimeout(() => {
      if (gen !== listenGenRef.current) return
      // Being handed to another device, which counts it if it goes there.
      if (xferRef.current?.role === 'source') {
        playDueRef.current = gen
        return
      }
      countPlay(current, gen)
    }, remaining)
    return () => {
      if (gen === listenGenRef.current) listenedMsRef.current += Date.now() - segmentStart
      clearTimeout(t)
    }
  }, [current && trackKey(current), isPlaying, listenGen, queryClient])

  function countPlay(track: LibraryItem, gen: number) {
    playRecordedRef.current = true
    // A preview isn't in the catalog, where a play has to point: the server
    // keeps the song, and counts the play once it's in. One that is never
    // kept (a plain video) isn't counted at all.
    if (track.codec === 'preview') {
      if (!track.no_keep) keptRef.current = { gen, videoId: track.video_id, accepted: keepPreview(track.video_id) }
      return
    }
    const key = { video_id: track.video_id, codec: track.codec, bitrate: track.bitrate }
    const user = userIdRef.current
    void api
      .recordPlay(key)
      .then(() => {
        // Daily mixes are deliberately not refreshed per play: they are a
        // day's lineup, and rebuilding one every track cost a heavy request.
        queryClient.invalidateQueries({ queryKey: ['recent'] })
      })
      .catch((e: unknown) => {
        // Kept to go out with the network, dated when it was heard.
        if (user && sendLater(e)) keptPlays.add(user, key)
      })
  }

  const play = useCallback(
    (nextQueue: LibraryItem[], startAt = 0) => {
      takePlayContext()
      if (nextQueue.length === 0) return
      // Fresh queue → let auto-radio seed from scratch again.
      dropContinuation()
      ownerRef.current = userIdRef.current ?? localIdRef.current
      consecutiveFailuresRef.current = 0
      const clamped = Math.max(0, Math.min(startAt, nextQueue.length - 1))
      const newOrder = buildOrder(nextQueue.length, clamped, shuffle)
      autoplayRef.current = true
      // Picking the track that's already loaded doesn't change the current
      // track: paused (e.g. the one restored on launch) or failed, it loads
      // again so it plays; playing, it just goes on.
      const cur = currentRef.current
      const el = audioRef.current
      if (cur && trackKey(cur) === trackKey(nextQueue[clamped])) {
        if (el?.paused || el?.error) setReloads((n) => n + 1)
        else setRepublish((n) => n + 1)
      }
      setQueue(nextQueue)
      setOrder(newOrder)
      // When shuffled, buildOrder parks `startAt` at order[0] so pos=0 is the
      // start. When not shuffled, order is identity, so pos must = clamped to
      // actually start at the clicked track instead of always falling back to
      // queue[0].
      setPos(shuffle ? 0 : clamped)
    },
    [shuffle],
  )

  // ── Queue editing ─────────────────────────────────────────────────────────
  // These read the current queue/order/pos via closure (deps below) and update
  // both arrays together, keeping `order` a valid permutation of `queue` indices.

  const insertAt = useCallback(
    (at: number, given: LibraryItem | LibraryItem[]) => {
      const tracks = [given].flat()
      if (pos < 0) {
        play(tracks)
        return
      }
      setQueue([...queue, ...tracks])
      setOrder([...order.slice(0, at), ...tracks.map((_, i) => queue.length + i), ...order.slice(at)])
    },
    [queue, order, pos, play],
  )
  const enqueue = useCallback((tracks: LibraryItem | LibraryItem[]) => insertAt(order.length, tracks), [insertAt, order.length])
  const playNext = useCallback((tracks: LibraryItem | LibraryItem[]) => insertAt(pos + 1, tracks), [insertAt, pos])

  const removeFromQueueAt = useCallback(
    (orderPos: number) => {
      // Removing the playing track is left to next()/stop(); ignore it here.
      if (orderPos < 0 || orderPos >= order.length || orderPos === pos) return
      // Drop it from `queue` too: the counter, shuffle and repeat-all all read
      // queue.length, and a stale entry there came back on the next reshuffle.
      const gone = order[orderPos]
      setQueue(queue.filter((_, i) => i !== gone))
      setOrder(order.filter((_, i) => i !== orderPos).map((i) => (i > gone ? i - 1 : i)))
      if (orderPos < pos) setPos(pos - 1)
    },
    [queue, order, pos],
  )

  /** Asked to play with nobody signed in: the car and the lock screen say so. */
  const signInFirst = () => msPlayFailed(tr('car.signIn'), 'auth')

  /** Signed in, or `t` is on the phone for the account whose session ended. */
  const mayPlay = (t: LibraryItem | null | undefined) =>
    !!userIdRef.current ||
    (!!localIdRef.current && !!t && t.codec !== 'preview' && !!offlineIndex.get(t.video_id, t.codec, t.bitrate))

  /** Call off the jump to the continuation the tail is waiting for. */
  const cancelTailWait = () => {
    if (!radioLoadingRef.current) return
    tailWaitRef.current += 1
    radioLoadingRef.current = false
    setRadioLoading(false)
  }

  const pause = useCallback(() => {
    resumeGuard.willPause()
    cancelTailWait()
    if (playOnLoadRef.current) {
      playOnLoadRef.current = false
      setIsPlaying(false)
    }
    audioRef.current?.pause()
  }, [])

  /** Play the current track whatever the element is doing; a no-op if it
   * already plays, unlike togglePlay. */
  const resume = useCallback(() => {
    const el = audioRef.current
    const cur = currentRef.current
    if (!el || !cur || radioLoadingRef.current) return
    // Signed out, the queue is kept for the next sign-in, not for a media key.
    if (!mayPlay(cur)) return signInFirst()
    heldRef.current = null
    // On an iPhone, played right here: a play the lock screen asks for only
    // starts from the background within its command. A song gone stale loads
    // again first, where it was.
    if (isIOS && loadedKeyRef.current === trackKey(cur) && (el.paused || el.error)) {
      consecutiveFailuresRef.current = 0
      const now = Date.now()
      playHere(el, cur, resumeGuard.mustReload(el, now), resumeGuard.begin(now))
      return
    }
    if (el.error) {
      // A failed load rejects play() at once, without a play event: load it
      // again, from where it was.
      consecutiveFailuresRef.current = 0
      if (el.currentTime > 1) pendingSeekRef.current = el.currentTime
      autoplayRef.current = false
      setReloads((n) => n + 1)
    } else if (loadedKeyRef.current === trackKey(cur)) {
      if (el.paused) void el.play().catch(() => setIsPlaying(false))
      else setRepublish((n) => n + 1)
      return
    }
    playOnLoadRef.current = true
    releasedRef.current = false
    setIsPlaying(true)
    setIsBuffering(true)
    setRepublish((n) => n + 1)
  }, [])

  const togglePlay = useCallback(() => {
    const el = audioRef.current
    if (!el || !currentRef.current) return
    // After a failed load the element may still read as not paused.
    if (radioLoadingRef.current || playOnLoadRef.current || (!el.paused && !el.error)) pause()
    else resume()
  }, [pause, resume])

  /** Go to a position in the play order. One holding the same song changes no
   * track key, so the load effect wouldn't run: load it again from the start. */
  const moveTo = useCallback((target: number, ord: number[] = orderRef.current) => {
    // A song picked while the continuation loads: the radio mustn't cut it.
    cancelTailWait()
    const next = queueRef.current[ord[target]]
    const cur = currentRef.current
    if (next && cur && trackKey(next) === trackKey(cur)) {
      restartRef.current = true
      setReloads((n) => n + 1)
    } else if (next && sessionSkipRef.current) {
      startNow(next)
    }
    setPos(target)
  }, [])

  const jumpTo = useCallback(
    (orderPos: number) => {
      if (orderPos < 0 || orderPos >= order.length) return
      if (!mayPlay(queueRef.current[orderRef.current[orderPos]])) return signInFirst()
      // The song that's already there (paused, maybe still loading) plays.
      if (orderPos === posRef.current) {
        cancelTailWait()
        resume()
      }
      else moveTo(orderPos)
    },
    [order.length, resume, moveTo],
  )

  // Only the app's own stop button empties the queue.
  const release = useCallback(() => {
    releasedRef.current = true
    pause()
    msSetPlaybackState('none')
  }, [pause])

  /** End-of-queue advancement shared by `next()` and the audio `ended` event.
   * Behaviour at the tail of the queue:
   *   - shuffle on  + queue.length > 1 → reshuffle (excluding the just-played
   *     track from position 0 so it doesn't repeat back-to-back) and continue.
   *   - shuffle off + repeat 'all'    → loop back to position 0.
   *   - otherwise                     → stay put.
   */
  const advanceOrReshuffle = useCallback(() => {
    if (pos < 0) return
    if (pos + 1 < order.length) {
      moveTo(pos + 1)
      return
    }
    if (repeat !== 'all') {
      void continueAtTail()
      return
    }
    if (shuffle && queue.length > 1) {
      const lastQueueIdx = order[pos]
      const candidates = Array.from({ length: queue.length }, (_, i) => i)
        .filter((i) => i !== lastQueueIdx)
      const reshuffled = shuffleArray(candidates)
      // Park the just-played at the end of the new rotation so the cycle stays
      // complete on subsequent wraps.
      const reordered = [...reshuffled, lastQueueIdx]
      setOrder(reordered)
      moveTo(0, reordered)
      return
    }
    moveTo(0)
  }, [order, pos, queue.length, repeat, shuffle, moveTo])

  const next = useCallback(() => {
    if (!userIdRef.current && !localIdRef.current) return signInFirst()
    advanceOrReshuffle()
  }, [advanceOrReshuffle])

  const pushPosition = useCallback(() => {
    const el = audioRef.current
    const cur = currentRef.current
    if (!el || !cur) return
    const p = sessionPosition(loadedKeyRef.current === trackKey(cur), el, cur.duration_sec)
    msSetPosition(p.duration, p.position)
  }, [])

  const seek = useCallback((seconds: number) => {
    const el = audioRef.current
    if (!el || Number.isNaN(el.duration)) return
    el.currentTime = Math.max(0, Math.min(seconds, el.duration))
    setPlaybackTime({ position: el.currentTime })
    pushPosition()
  }, [pushPosition])

  const prev = useCallback(() => {
    const el = audioRef.current
    const p = posRef.current
    if (p < 0) return
    if (!userIdRef.current && !localIdRef.current) return signInFirst()
    // More than 3s in, or nothing to step back to: restart the track. Through
    // seek(), so the session's bar goes back too.
    if ((el && el.currentTime > 3) || (p === 0 && repeat !== 'all')) {
      seek(0)
      return
    }
    moveTo(p > 0 ? p - 1 : order.length - 1)
  }, [order.length, repeat, seek, moveTo])

  const stop = useCallback(() => {
    const el = audioRef.current
    if (el) {
      resumeGuard.willPause()
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
    if (prevTrackRef.current) endListen(prevTrackRef.current)
    startListen()
    try {
      if (tabRef.current.active) localStorage.removeItem(PLAYER_POSITION_KEY)
    } catch {
      /* ignore */
    }
    // A tab left waiting for another that's closed since: the stopped queue
    // must not come back on a reload.
    if (!tabRef.current.active) takeOverIfAlone()
    loadedKeyRef.current = null
    playOnLoadRef.current = false
    prevTrackRef.current = null
    consecutiveFailuresRef.current = 0
    heldRef.current = null
    dropContinuation()
    // A timer set for this queue would pause the next one.
    setSleepTimer(null, () => {})
    setQueue([])
    setOrder([])
    setPos(-1)
    setIsPlaying(false)
    setPlaybackTime({ position: 0, duration: NaN })
  }, [])

  const dropTrack = useCallback(
    (track: TrackKey) => {
      const k = trackKey(track)
      const gone = new Set<number>()
      queue.forEach((t, i) => {
        if (trackKey(t) === k) gone.add(i)
      })
      if (gone.size === 0 || pos < 0) return
      // Removed entries before the current one shift it back; a removed current
      // hands over to whichever survivor now sits at its position.
      const newPos = pos - order.slice(0, pos).filter((i) => gone.has(i)).length
      const remap = new Map<number, number>()
      queue.forEach((_, i) => {
        if (!gone.has(i)) remap.set(i, remap.size)
      })
      const newOrder = order.filter((i) => !gone.has(i)).map((i) => remap.get(i)!)
      if (newPos >= newOrder.length) {
        stop()
        return
      }
      // A paused player stays paused on the track that takes over.
      if (gone.has(order[pos])) autoplayRef.current = !audioRef.current?.paused
      setQueue(queue.filter((_, i) => !gone.has(i)))
      setOrder(newOrder)
      setPos(newPos)
    },
    [queue, order, pos, stop],
  )

  // Signed out, by hand or because the session expired (a 401): pause and
  // keep the queue and where it was, so signing in again picks it up. Another
  // account signing in on this device gets none of it. With the session
  // expired the account's downloads still play (`localId`); signed out by
  // hand, nothing does.
  const { user, local: kept, confirm: confirmSession } = useAuth()
  const userId = user?.user_id ?? null
  const localId = !userId && offline.supported ? kept?.user_id ?? null : null
  const who = userId ?? localId
  userIdRef.current = userId
  localIdRef.current = localId
  useEffect(() => {
    if (!userId) {
      dropContinuation()
      setSleepTimer(null, () => {})
      release()
    }
    if (!who) return
    if (!hydratedRef.current) {
      restoreSaved(who)
      return
    }
    if (ownerRef.current && ownerRef.current !== who) {
      forgetQueue()
      stop()
    }
    ownerRef.current = who
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, who])

  /** No other tab answering for the player: this one takes over, and what's
   *  saved goes with the queue it just stopped. */
  function takeOverIfAlone() {
    const me = tabRef.current
    answeredRef.current = false
    tabsRef.current?.postMessage({ type: 'who', id: me.id })
    window.setTimeout(() => {
      if (answeredRef.current || me.active || currentRef.current) return
      me.active = true
      try {
        localStorage.removeItem(PLAYER_SNAPSHOT_KEY)
        localStorage.removeItem(PLAYER_POSITION_KEY)
        localStorage.removeItem(PLAYER_QUEUE_POS_KEY)
      } catch {
        /* ignore */
      }
    }, TAB_ANSWER_MS)
  }

  /** Drop the last account's queue without reporting its listen as this one's,
   *  nor continuing from what it heard. */
  function forgetQueue() {
    prevTrackRef.current = null
    startListen()
    setPlayContext(null)
    sessionRef.current = new ListeningSession()
  }

  // Computed outside any state updater: StrictMode runs updaters twice, and a
  // nested setOrder would then reshuffle an already shuffled order.
  const toggleShuffle = useCallback(() => {
    const willBeOn = !shuffle
    setShuffle(willBeOn)
    if (order.length === 0) return
    // Rebuild `order` around the playing track so nothing audibly changes.
    // ON: buildOrder puts it at order[0] → pos 0. OFF: order is identity →
    // pos is its queue index.
    const currentQueueIdx = pos >= 0 ? order[pos] : 0
    setOrder(buildOrder(order.length, currentQueueIdx, willBeOn))
    setPos(willBeOn ? 0 : currentQueueIdx)
  }, [shuffle, order, pos])

  const cycleRepeat = useCallback(() => {
    setRepeat((r) => (r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'))
  }, [])

  const setVolume = useCallback((v: number) => {
    const clamped = Math.max(0, Math.min(1, v))
    const el = audioRef.current
    if (el) el.volume = clamped
    // Dragging the slider down to 0 passes through levels too low to hear.
    if (clamped >= 0.05) unmuteToRef.current = clamped
    setVolumeState(clamped)
  }, [])

  const toggleMute = useCallback(() => {
    if (volume > 0) {
      unmuteToRef.current = volume
      setVolume(0)
    } else {
      setVolume(unmuteToRef.current)
    }
  }, [volume, setVolume])

  // Re-apply volume whenever a new src loads (the element resets to 1 on some
  // browsers) so the user's chosen level sticks across tracks.
  useEffect(() => {
    const el = audioRef.current
    if (el) el.volume = volume
  }, [current && trackKey(current), volume])

  // ── Persistence: restore once signed in (paused), then snapshot on change ──
  useEffect(() => {
    // Volume lives in its own key so it survives a cleared queue.
    try {
      const v = localStorage.getItem(PLAYER_VOLUME_KEY)
      if (v != null) {
        const n = Number(v)
        if (n >= 0 && n <= 1) setVolumeState(n)
        // Muted when the page closed: unmuting can't know the old level.
        unmuteToRef.current = n > 0 ? n : 0.5
      }
    } catch {
      /* ignore storage errors */
    }
    volumeReadRef.current = true
  }, [])

  function restoreSaved(userId: string) {
    hydratedRef.current = true
    ownerRef.current = userId
    try {
      const raw = localStorage.getItem(PLAYER_SNAPSHOT_KEY)
      if (raw) {
        const snap = JSON.parse(raw)
        if (snap.owner && snap.owner !== userId) {
          // Left by another account on this device.
          setPlayContext(null)
          localStorage.removeItem(PLAYER_SNAPSHOT_KEY)
          localStorage.removeItem(PLAYER_POSITION_KEY)
          localStorage.removeItem(PLAYER_QUEUE_POS_KEY)
          return
        }
        const at = readQueuePos(localStorage.getItem(PLAYER_QUEUE_POS_KEY), snap.pos)
        // Previews are dropped: they proxy a live, expiring YouTube URL.
        const r = restoreQueue<LibraryItem>(snap.queue, snap.order, at.pos, at.key)
        if (r) {
          autoplayRef.current = false // resume paused
          setQueue(r.queue)
          setOrder(r.order)
          setPos(r.pos)
          if (snap.shuffle) setShuffle(true)
          if (snap.repeat === 'one' || snap.repeat === 'all') setRepeat(snap.repeat)
          const key = trackKey(r.queue[r.order[r.pos]])
          const saved = localStorage.getItem(PLAYER_POSITION_KEY)
          pendingSeekRef.current = resumePoint(saved, key, r.same)
          pickUpListen(saved, key)
        }
      }
    } catch {
      /* corrupt snapshot — start fresh */
    }
  }

  // The queue (up to ~700 KB serialized) is rewritten only when it changes;
  // the queue position has its own tiny key, written on every track change.
  useEffect(() => {
    if (!hydratedRef.current || !tabRef.current.active) return
    let written = false
    const write = () => {
      if (written || !tabRef.current.active) return
      written = true
      try {
        if (queue.length === 0) {
          localStorage.removeItem(PLAYER_SNAPSHOT_KEY)
          localStorage.removeItem(PLAYER_POSITION_KEY)
          localStorage.removeItem(PLAYER_QUEUE_POS_KEY)
        } else {
          localStorage.setItem(
            PLAYER_SNAPSHOT_KEY,
            JSON.stringify({ queue, order, shuffle, repeat, owner: ownerRef.current }),
          )
        }
      } catch {
        /* ignore quota errors */
      }
    }
    // Debounced, but flushed when the page goes away: a reload or the app
    // being backgrounded right after starting a queue used to lose it.
    const id = setTimeout(write, 800)
    const onHidden = () => {
      if (document.visibilityState === 'hidden') write()
    }
    window.addEventListener('pagehide', write)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      clearTimeout(id)
      window.removeEventListener('pagehide', write)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [queue, order, shuffle, repeat, claims])

  // With the song's key, so a queue saved at another moment can't put the
  // position on another song.
  const currentKey = current ? trackKey(current) : null
  useEffect(() => {
    if (!hydratedRef.current || !tabRef.current.active || pos < 0 || !currentKey) return
    try {
      localStorage.setItem(PLAYER_QUEUE_POS_KEY, JSON.stringify({ pos, key: currentKey }))
    } catch {
      /* ignore */
    }
  }, [pos, currentKey, claims])

  /** The listen a reload or a kill left open: it goes on if it's the restored
   *  song and recent; otherwise it's sent now, dated when it was left. */
  function pickUpListen(saved: string | null, key: string) {
    let rec: { key?: unknown; vid?: unknown; heard?: unknown; played?: unknown; dur?: unknown; ts?: unknown }
    try {
      rec = JSON.parse(saved ?? 'null')
    } catch {
      return
    }
    if (!rec || typeof rec !== 'object' || typeof rec.heard !== 'number' || rec.heard <= 0) return
    const ago = typeof rec.ts === 'number' ? Date.now() - rec.ts : Infinity
    if (rec.key === key && ago < LISTEN_CARRY_MS) {
      carriedListenRef.current = { key, sec: rec.heard, played: rec.played === true }
      return
    }
    // Unless another tab still has it open: it answers within a moment.
    window.clearTimeout(lateListenRef.current)
    lateListenRef.current = window.setTimeout(() => {
      const dur = typeof rec.dur === 'number' ? rec.dur : null
      const heard = rec.heard as number
      if (typeof rec.vid === 'string' && ago / 1000 <= LATE_LISTEN_MAX_SEC) {
        sendListen(rec.vid, heard, dur, classifyListen(heard, dur, false, true), Math.round(ago / 1000))
      }
      try {
        localStorage.setItem(PLAYER_POSITION_KEY, JSON.stringify({ ...rec, heard: 0, played: false }))
      } catch {
        /* ignore */
      }
    }, TAB_ANSWER_MS)
  }

  // Resume point: saved when playback pauses, when the app goes to the
  // background, and every 15s while playing — not every 2s regardless.
  useEffect(() => {
    if (queue.length === 0) return
    const save = () => savePosition()
    const onHide = () => {
      if (document.visibilityState === 'hidden') save()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', save)
    const id = isPlaying ? setInterval(save, 15_000) : null
    if (!isPlaying) save()
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', save)
      if (id) clearInterval(id)
    }
  }, [queue.length, isPlaying])

  useEffect(() => {
    if (!volumeReadRef.current) return
    try {
      localStorage.setItem(PLAYER_VOLUME_KEY, String(volume))
    } catch {
      /* ignore */
    }
  }, [volume])

  // Ask the engine to continue the queue from this listening session and
  // append what it picks: catalog tracks; for a queue started from an
  // artist, their songs on YouTube Music too, as previews, before the radio
  // takes over; for one started from a playlist's recommendations, more of
  // them, mixed as the server orders them; and for a listener with little
  // history of their own, YouTube Music songs as previews where the catalog
  // has nothing of theirs.
  // Resolves to how many tracks were appended, -1 when the request failed, or
  // SIGNED_OUT when it found the session gone.
  // Single-flight: a caller that arrives mid-fetch awaits the same request.
  function triggerAutoRadio(): Promise<number> {
    const cur = currentRef.current
    if (!cur) return Promise.resolve(0)
    if (autoRadioRef.current) return autoRadioRef.current
    const gen = queueGenRef.current
    const from = getPlayContext()
    const keepTo =
      from?.kind === 'artist'
        ? { artist: from.label, artist_id: from.id }
        : from?.kind === 'playlist-recs' && from.id
          ? { playlist_id: from.id }
          : {}
    const run = (async () => {
      try {
        const seen = autoRadioSeenRef.current
        const exclude = [...new Set([...queueRef.current.map((t) => t.video_id), ...seen])]
        const feed = await api.queueNext({
          context: sessionRef.current.context(cur.video_id),
          // The server takes 2000 at most; the latest matter the most.
          exclude: exclude.slice(-2000),
          count: 15,
          ...keepTo,
          previews: 15,
        })
        if (gen !== queueGenRef.current) return 0
        // Re-read queue/order after the await: the user may have edited it.
        const curQueue = queueRef.current
        const curOrder = orderRef.current
        const existing = new Set(curQueue.map(trackKey))
        const fresh = mergeContinuation(feed.items.map(catalogToLibrary), feed.external.map(toPreviewItem), {
          order: feed.order,
          ofArtist: feed.items[0]?.reason === 'artist',
        }).filter((t) => !existing.has(trackKey(t)) && !seen.has(t.video_id))
        if (fresh.length === 0) {
          autoRadioDryAtRef.current = curOrder.length
          return 0
        }
        fresh.forEach((t) => seen.add(t.video_id))
        const startIdx = curQueue.length
        setQueue([...curQueue, ...fresh])
        setOrder([...curOrder, ...fresh.map((_, i) => startIdx + i)])
        return fresh.length
      } catch (e) {
        if (gen !== queueGenRef.current) return 0
        // Signing in again asks again.
        if (e instanceof ApiError && e.status === 401) return SIGNED_OUT
        autoRadioDryAtRef.current = orderRef.current.length
        return -1
      } finally {
        if (gen === queueGenRef.current) autoRadioRef.current = null
      }
    })()
    autoRadioRef.current = run
    return run
  }

  async function continueAtTail() {
    const wait = tailWaitRef.current
    const tail = orderRef.current.length
    setRadioLoading(true)
    const added = await triggerAutoRadio()
    if (wait !== tailWaitRef.current) return
    setRadioLoading(false)
    // On the login page now: nothing ended, nothing to tell.
    if (added === SIGNED_OUT || !userIdRef.current) return
    if (added > 0 || orderRef.current.length > tail) {
      setPos(tail)
    } else if (added < 0) {
      showToast({ message: tr('player.radioFailed'), variant: 'err' })
      msPlayFailed(tr('player.radioFailed'), 'network')
    } else {
      // Settings promises radio is always on, so an unexplained stop reads as
      // a bug. Say the queue is finished instead of just falling silent.
      showToast({ message: tr('player.queueEnd'), variant: 'info' })
      msPlayFailed(tr('player.queueEnd'), 'endOfQueue')
    }
  }

  /** Forget the continuation of the queue being replaced or emptied. */
  function dropContinuation() {
    queueGenRef.current += 1
    tailWaitRef.current += 1
    autoRadioRef.current = null
    autoRadioDryAtRef.current = -1
    autoRadioSeenRef.current.clear()
    setRadioLoading(false)
  }

  // Top the queue up while a few tracks remain, so the continuation is
  // already there when the last one ends instead of a gap at the tail.
  useEffect(() => {
    if (!current || repeat !== 'off' || pos < 0) return
    if (order.length - pos > 3) return
    if (autoRadioDryAtRef.current === order.length) return
    void triggerAutoRadio()
  }, [pos, order.length, repeat, current && trackKey(current)])

  // A kept preview landed: the queue has it from the catalog from now on, the
  // one playing included (the load effect lets it go on as it is).
  useEffect(
    () =>
      onPreviewKept((videoId, track) => {
        void queryClient.invalidateQueries({ queryKey: ['recent'] })
        const isIt = (t: LibraryItem) => t.video_id === videoId && t.codec === 'preview'
        if (!queueRef.current.some(isIt)) return
        const cur = currentRef.current
        if (cur && isIt(cur)) landedRef.current = { from: trackKey(cur), to: trackKey(track) }
        setQueue((q) => q.map((t) => (isIt(t) ? track : t)))
      }),
    [queryClient],
  )

  const orderedQueue = useMemo(
    () =>
      order
        .map((qi, orderPos) => ({
          track: queue[qi],
          orderPos,
          isCurrent: orderPos === pos,
        }))
        .filter((x) => x.track != null),
    [order, queue, pos],
  )

  const actionsRef = useRef<PlayerActions | null>(null)
  actionsRef.current = {
    play, togglePlay, resume, pause, next, prev, stop, seek, toggleShuffle, cycleRepeat,
    playNext, enqueue, removeFromQueueAt, dropTrack, jumpTo, setVolume, toggleMute,
  }

  // ── Other devices (docs/CONNECT.md) ──────────────────────────────────────
  // Every action goes through one of two proxies. `actions` (the app's
  // controls) follows another device while it plays: the action becomes a
  // command to it. `localActions` (the car, the lock screen, commands that
  // came here) always plays here. Either way, starting playback here makes
  // this device the one that plays for the account.

  /** Will the action start playback here? */
  function startsPlayback(k: ActionKey, args: unknown[]): boolean {
    const cur = currentRef.current
    const el = audioRef.current
    switch (k) {
      case 'play':
        return Array.isArray(args[0]) && args[0].length > 0
      case 'resume':
      case 'next':
      case 'jumpTo':
        return !!cur
      case 'togglePlay':
        return !!cur && !radioLoadingRef.current && !playOnLoadRef.current && (!el || el.paused || !!el.error)
      case 'prev':
        // More than 3 s in it starts the song again, playing or not.
        return !!cur && !(el && el.currentTime > 3) && (posRef.current > 0 || repeatRef.current === 'all')
      case 'playNext':
      case 'enqueue':
        return posRef.current < 0
      default:
        return false
    }
  }

  function remoteSend(action: string, arg?: Record<string, unknown>, orElse?: () => void, onOk?: () => void, onFail?: () => void) {
    const to = remoteRef.current
    if (!to) return
    void connect.command(to.id, action, arg).then((a) => {
      if (a.ok) return onOk?.()
      onFail?.()
      // Gone without a word (the server holds it a few seconds in case it
      // comes back): what was asked for plays here instead.
      if (a.error === 'offline' && orElse) return orElse()
      // Busy: a transfer is moving it, and what it does next is what shows.
      if (a.error !== 'busy') showToast({ message: tr('connect.commandFailed', { device: to.name }), variant: 'err' })
    })
  }

  // The volume of another device follows the slider here, and the commands
  // go out at most every REMOTE_VOLUME_EVERY_MS while it's dragged.
  const [remoteVolume, setRemoteVolume] = useState<number | null>(null)
  const remoteVolRef = useRef({ value: 0, last: 0, timer: 0, hold: 0 })
  const remoteState = remote ? cx.state : null
  const remoteStateRef = useRef(remoteState)
  remoteStateRef.current = remoteState

  function remoteSetVolume(v: number) {
    const value = Math.max(0, Math.min(1, v))
    const st = remoteVolRef.current
    st.value = value
    setRemoteVolume(value)
    if (!st.timer) {
      st.timer = window.setTimeout(
        () => {
          st.timer = 0
          st.last = Date.now()
          const muted = remoteStateRef.current?.muted
          remoteSend('volume', muted && st.value > 0 ? { volume: st.value, muted: false } : { volume: st.value })
        },
        Math.max(0, st.last + REMOTE_VOLUME_EVERY_MS - Date.now()),
      )
    }
    window.clearTimeout(st.hold)
    st.hold = window.setTimeout(() => setRemoteVolume(null), REMOTE_VOLUME_HOLD_MS)
  }

  /** Queue songs on the other device. A command carries one, and they go in
   *  turn so they arrive in order. Resolves with the first; from one that fails
   *  on, no more are sent. */
  async function remoteQueue(action: 'play_next' | 'enqueue', tracks: LibraryItem[]): Promise<boolean> {
    const send = (track: LibraryItem) =>
      new Promise<boolean>((done) => {
        if (!remoteRef.current) return done(false)
        remoteSend(action, { track }, undefined, () => done(true), () => done(false))
      })
    const [first, ...rest] = tracks
    if (!first || !(await send(first))) return false
    void (async () => {
      for (const track of rest) if (!(await send(track))) return
    })()
    return true
  }

  const remoteActionsRef = useRef<Partial<PlayerActions>>({})
  remoteActionsRef.current = {
    play: (q, startAt = 0) => {
      const ctx = takeRemotePlayContext()
      if (q.length === 0) return
      const fit = fitQueue(q, Math.max(0, Math.min(startAt, q.length - 1)))
      const context = contextOut(ctx)
      const to = remoteRef.current?.id ?? null
      remoteSend(
        'load',
        { queue: fit.queue, start: fit.start, ...(ctx?.label ? { label: ctx.label } : {}), ...(context ? { context } : {}) },
        () => {
          setPlayContext(ctx)
          localActions.play(q, startAt)
        },
        () => setSentPlayContext(to, ctx),
      )
    },
    // Never a toggle on the wire: late or twice, it mustn't flip back.
    togglePlay: () => remoteSend(remoteState?.playing ? 'pause' : 'play'),
    resume: () => remoteSend('play'),
    pause: () => remoteSend('pause'),
    next: () => remoteSend('next'),
    prev: () => remoteSend('prev'),
    seek: (seconds) => remoteSend('seek', { position: Math.max(0, seconds) }),
    toggleShuffle: () => remoteSend('shuffle', { on: !remoteState?.shuffle }),
    cycleRepeat: () => remoteSend('repeat', { mode: nextRepeat(remoteState?.repeat ?? 'off') }),
    // Each goes in right after the song playing, so the last one goes first.
    playNext: (tracks) => (remoteState?.track ? remoteQueue('play_next', [tracks].flat().reverse()) : remoteQueue('enqueue', [tracks].flat())),
    enqueue: (tracks) => remoteQueue('enqueue', [tracks].flat()),
    setVolume: (v) => {
      if (remote?.caps.volume) remoteSetVolume(v)
    },
    toggleMute: () => {
      if (!remote?.caps.volume || !remoteState) return
      remoteSend('volume', { muted: !(remoteState.muted || remoteState.volume === 0) })
    },
  }

  /** A list loaded before one of its previews landed in the catalog still
   *  has it as a preview: it's queued as what it is now. */
  function withLanded(k: ActionKey, args: unknown[]): unknown[] {
    if (k === 'play') return [withKept(args[0] as LibraryItem[]), ...args.slice(1)]
    if (k === 'playNext' || k === 'enqueue') return [withKept([args[0] as LibraryItem | LibraryItem[]].flat())]
    return args
  }

  const makeActions = (followRemote: boolean) =>
    Object.fromEntries(
      ACTION_KEYS.map((k) => [
        k,
        (...given: unknown[]) => {
          const args = withLanded(k, given)
          const there = followRemote && remoteRef.current ? remoteActionsRef.current[k] : undefined
          if (there) return (there as (...a: unknown[]) => unknown)(...args)
          if (startsPlayback(k, args)) connect.claim()
          return (actionsRef.current![k] as (...a: unknown[]) => unknown)(...args)
        },
      ]),
    ) as PlayerActions
  // Identity never changes, so components that only trigger playback don't
  // re-render with the player.
  const actions = useMemo(() => makeActions(true), [])
  const localActions = useMemo(() => makeActions(false), [])

  // Open while someone is signed in. A session the server finds gone is
  // checked here too, so the app signs out instead of sitting disconnected.
  useEffect(() => {
    // Another account gets a socket of its own, not the last one's.
    connect.stop()
    if (userId) connect.start()
  }, [userId])
  useEffect(() => {
    connect.onAuthLost = () => void sessionAlive(confirmSession)
    return () => {
      connect.onAuthLost = null
    }
  }, [confirmSession])

  /** Another device or tab plays now: stop here, as a tab does when another
   *  takes over. What was heard is a listen of its own. */
  function yieldPlayback() {
    const el = audioRef.current
    const playing = isPlayingRef.current || radioLoadingRef.current || (!!el && !el.paused)
    if (!playing) return
    const open = prevTrackRef.current
    if (open) endListen(open, { interrupted: true })
    carriedListenRef.current = null
    startListen()
    pause()
  }

  /** Where the song is here, by the element or the resume point waiting for it. */
  function positionHere(): number {
    const cur = currentRef.current
    const el = audioRef.current
    if (pendingSeekRef.current != null) return pendingSeekRef.current
    return cur && el && loadedKeyRef.current === trackKey(cur) ? el.currentTime : 0
  }

  function runCommand(action: string, arg: Record<string, unknown>): Ack {
    const ok: Ack = { ok: true }
    const bad: Ack = { ok: false, error: 'bad_arg' }
    const nothing: Ack = { ok: false, error: 'nothing_loaded' }
    const has = !!currentRef.current
    switch (action) {
      case 'play':
        if (!has) return nothing
        localActions.resume()
        return ok
      case 'pause':
        localActions.pause()
        return ok
      case 'next':
      case 'prev':
        if (!has) return nothing
        localActions[action]()
        return ok
      case 'seek': {
        const p = arg.position
        if (typeof p !== 'number' || !Number.isFinite(p) || p < 0) return bad
        if (!has) return nothing
        localActions.seek(p)
        return ok
      }
      case 'volume': {
        const v = arg.volume
        const m = arg.muted
        const level = typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null
        if ((v !== undefined && level === null) || (m !== undefined && typeof m !== 'boolean') || (level === null && m === undefined)) {
          return bad
        }
        if (m === true) {
          const back = level ?? volumeRef.current
          if (back >= 0.05) unmuteToRef.current = back
          setVolume(0)
        } else if (level !== null) {
          setVolume(level)
        } else if (volumeRef.current === 0) {
          setVolume(unmuteToRef.current)
        }
        return ok
      }
      case 'shuffle':
        if (typeof arg.on !== 'boolean') return bad
        if (arg.on !== shuffleRef.current) localActions.toggleShuffle()
        return ok
      case 'repeat':
        if (!isRepeat(arg.mode)) return bad
        setRepeat(arg.mode)
        return ok
      case 'load': {
        const queue = toTracks(arg.queue)
        const start = arg.start ?? 0
        if (!queue || typeof start !== 'number' || !Number.isInteger(start) || start < 0 || start >= queue.length) return bad
        setPlayContext(playContextOf(arg.label, arg.context))
        localActions.play(queue, start)
        return ok
      }
      case 'play_next':
      case 'enqueue': {
        const track = toTrack(arg.track)
        if (!track) return bad
        if (action === 'play_next') localActions.playNext(track)
        else localActions.enqueue(track)
        return ok
      }
      default:
        return { ok: false, error: 'unsupported' }
    }
  }

  /** A transfer out of here: what's playing, for the device it goes to. It
   *  goes on playing until the switch. */
  function handoff(xfer: string): Snapshot | null {
    const cur = currentRef.current
    const p = posRef.current
    if (!cur || p < 0) return null
    const h = heardRef.current
    const heard = listeningTo(cur) && (h.started || h.sec > 0)
    const prevXfer = xferRef.current
    if (prevXfer?.role === 'source') window.clearTimeout(prevXfer.timer)
    xferRef.current = { role: 'source', xfer, timer: window.setTimeout(() => handoffFailed(xfer), HANDOFF_WAIT_MS) }
    return fitSnapshot({
      queue: queueRef.current,
      order: orderRef.current,
      pos: p,
      position: positionHere(),
      at: connect.serverNow(),
      playing: isPlayingRef.current || radioLoadingRef.current,
      shuffle: shuffleRef.current,
      repeat: repeatRef.current,
      label: getPlayContext()?.label ?? null,
      context: contextOut(getPlayContext()),
      listen: heard ? { sec: h.sec, played: playRecordedRef.current, session: sessionRef.current.snapshot() } : null,
    })
  }

  /** No switch came: it stays here, and so does the play that came due. */
  function handoffFailed(xfer: string) {
    const x = xferRef.current
    if (x?.role !== 'source' || x.xfer !== xfer) return
    xferRef.current = null
    const cur = currentRef.current
    const gen = listenGenRef.current
    if (cur && playDueRef.current === gen && !playRecordedRef.current && listeningTo(cur)) countPlay(cur, gen)
  }

  /** A transfer to here: load the queue and buffer the song where it will
   *  be at the switch, without a sound, and say when it's ready. */
  function prepare(xfer: string, raw: unknown, play: boolean): Promise<Ack | null> {
    const snap = parseSnapshot(raw)
    if (!snap) return Promise.resolve({ ok: false, error: 'bad_arg' })
    const el = audioRef.current
    if (!el || !userIdRef.current) return Promise.resolve({ ok: false, error: 'unsupported' })
    const prevXfer = xferRef.current
    const before =
      prevXfer?.role === 'target'
        ? prevXfer.before
        : {
            queue: queueRef.current,
            order: orderRef.current,
            pos: posRef.current,
            shuffle: shuffleRef.current,
            repeat: repeatRef.current,
            at: positionHere(),
            ctx: getPlayContext(),
          }
    if (prevXfer?.role === 'source') window.clearTimeout(prevXfer.timer)
    // What was open here ends as if another queue had been started.
    yieldPlayback()
    const open = prevTrackRef.current
    if (open && prevXfer?.role !== 'target') endListen(open, { interrupted: true })
    prevTrackRef.current = null
    carriedListenRef.current = null
    startListen()

    const at = snap.playing ? snap.position + Math.max(0, connect.serverNow() - snap.at) / 1000 + 0.5 : snap.position
    dropContinuation()
    ownerRef.current = userIdRef.current
    consecutiveFailuresRef.current = 0
    heldRef.current = null
    playOnLoadRef.current = false
    autoplayRef.current = false
    pendingSeekRef.current = at > 0 ? at : null
    // Not just the metadata: the song itself, so it starts at once.
    el.preload = 'auto'
    restorePlayContext(playContextOf(snap.label, snap.context))
    heardRef.current.kind = snap.context?.kind
    setQueue(snap.queue)
    setOrder(snap.order)
    setPos(snap.pos)
    setShuffle(snap.shuffle)
    setRepeat(snap.repeat)
    // The same song may be loaded here already: it loads again all the same.
    setReloads((n) => n + 1)
    xferRef.current = { role: 'target', xfer, snap, play, before }
    return buffered(xfer, trackKey(snap.queue[snap.order[snap.pos]]))
  }

  /** Resolves once the element holds the song at the resume point with data
   *  to play; null if the transfer was called off meanwhile. */
  function buffered(xfer: string, key: string): Promise<Ack | null> {
    const since = Date.now()
    let failedAt = 0
    return new Promise((resolve) => {
      const check = () => {
        const x = xferRef.current
        if (x?.role !== 'target' || x.xfer !== xfer) return resolve(null)
        const el = audioRef.current
        if (el && loadedKeyRef.current === key) {
          // A failed load may still be tried again with a fresh token.
          if (el.error) {
            failedAt ||= Date.now()
            if (Date.now() - failedAt > 1500) return resolve({ ok: false, error: 'unsupported' })
          } else {
            failedAt = 0
            if (pendingSeekRef.current == null && !el.seeking && el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
              return resolve({ ok: true })
            }
          }
        }
        // Slow to buffer: better late than not at all.
        if (Date.now() - since > PREPARE_MAX_MS) return resolve({ ok: true })
        window.setTimeout(check, 100)
      }
      check()
    })
  }

  function switchAt(xfer: string, at: number) {
    const x = xferRef.current
    if (!x || x.xfer !== xfer) return
    const wait = Math.max(0, connect.until(at))
    if (x.role === 'source') {
      window.clearTimeout(x.timer)
      x.switching = true
      // This queue plays on the device the switch makes active.
      setSentPlayContext(null, getPlayContext())
      window.setTimeout(() => {
        if (xferRef.current !== x) return
        xferRef.current = null
        // The listen went along with the song: nothing is reported here, and
        // playing here again later starts a new one.
        pause()
        startListen()
      }, wait)
      return
    }
    x.switching = true
    window.setTimeout(() => {
      if (xferRef.current !== x) return
      xferRef.current = null
      arrive(x.snap, x.play, at)
    }, wait)
  }

  /** The switch, on the device the song came to: where it would be by now,
   *  with the listen it brought, playing if it should. */
  function arrive(snap: Snapshot, play: boolean, at: number) {
    const el = audioRef.current
    const cur = currentRef.current
    if (!el || !cur) return
    el.preload = 'metadata'
    const elapsed = snap.playing ? Math.max(0, (at - snap.at) / 1000) : 0
    const to = snap.position + elapsed
    if (loadedKeyRef.current === trackKey(cur) && Number.isFinite(el.duration)) {
      pendingSeekRef.current = null
      el.currentTime = Math.max(0, Math.min(to, el.duration - 0.5))
      setPlaybackTime({ position: el.currentTime })
    } else {
      pendingSeekRef.current = to > 1 ? to : null
    }
    if (snap.listen) {
      if (snap.listen.session) sessionRef.current.adopt(snap.listen.session)
      startListen({ sec: snap.listen.sec + elapsed, played: snap.listen.played, cut: false })
    }
    if (play) resume()
    setStateKick((n) => n + 1)
  }

  /** The transfer here was called off: back to how this device was. */
  function abortTransfer(xfer: string) {
    const x = xferRef.current
    if (!x || x.xfer !== xfer) return
    xferRef.current = null
    if (x.role !== 'target') {
      window.clearTimeout(x.timer)
      return
    }
    const el = audioRef.current
    if (el) el.preload = 'metadata'
    const b = x.before
    restorePlayContext(b.ctx)
    if (b.pos < 0 || b.queue.length === 0) {
      stop()
      return
    }
    dropContinuation()
    prevTrackRef.current = null
    startListen()
    autoplayRef.current = false
    pendingSeekRef.current = b.at > 1 ? b.at : null
    setQueue(b.queue)
    setOrder(b.order)
    setPos(b.pos)
    setShuffle(b.shuffle)
    setRepeat(b.repeat)
    setReloads((n) => n + 1)
  }

  function activeChanged(active: Active) {
    if (!active.device || (active.device === cx.device && active.conn === cx.conn)) return
    // Handing off: the switch pauses it on time, and the listen goes along.
    const x = xferRef.current
    if (x?.role === 'source' && x.switching) return
    yieldPlayback()
  }

  function dropped() {
    // With the switch already here, it plays here all the same: the server
    // made this device the active one when it sent it.
    const x = xferRef.current
    if (x?.role === 'target' && !x.switching) abortTransfer(x.xfer)
  }

  function welcomed(active: Active, claimOwed: boolean) {
    dropped()
    const here = active.device === cx.device && active.conn === cx.conn
    const x = xferRef.current
    if (x?.role === 'source' && active.device && !here) {
      // The switch went out while the socket was down: the song is on the
      // other device now, listen included.
      if (!x.switching) {
        window.clearTimeout(x.timer)
        xferRef.current = null
        setSentPlayContext(active.device, getPlayContext())
        pause()
        startListen()
      }
      return
    }
    if (here) return
    if (afterWelcome(!!active.device, claimOwed) === 'yield') {
      yieldPlayback()
      return
    }
    // Played here while the socket was down: it's this device that plays.
    const el = audioRef.current
    if (isPlayingRef.current || (!!el && !el.paused)) connect.claim()
  }

  const hostRef = useRef<ConnectHost | null>(null)
  hostRef.current = { command: runCommand, handoff, prepare, switchAt, abort: abortTransfer, activeChanged, welcomed, dropped }
  useEffect(() => {
    const host = (): ConnectHost => hostRef.current!
    connect.setHost({
      command: (action, arg) => host().command(action, arg),
      handoff: (xfer) => host().handoff(xfer),
      prepare: (xfer, snapshot, play) => host().prepare(xfer, snapshot, play),
      switchAt: (xfer, at) => host().switchAt(xfer, at),
      abort: (xfer) => host().abort(xfer),
      activeChanged: (active, previous) => host().activeChanged(active, previous),
      welcomed: (active, claimOwed) => host().welcomed(active, claimOwed),
      dropped: () => host().dropped(),
    })
    return () => connect.setHost(null)
  }, [])

  // The state, to the other devices, on every change and never on a timer:
  // they move the position on by themselves. Nothing loaded: nothing plays.
  useEffect(() => {
    if (!isPrimary) return
    // Arriving from another device: the switch says it, once it's there.
    if (xferRef.current?.role === 'target') return
    if (!current) {
      connect.release()
      return
    }
    const el = audioRef.current
    const holds = !!el && loadedKeyRef.current === trackKey(current) && Number.isFinite(el.duration)
    const state: PlayerState = {
      track: { ...current, duration_sec: holds ? el.duration : current.duration_sec },
      playing: isPlaying || radioLoading,
      buffering: isBuffering || radioLoading,
      position: positionHere(),
      at: connect.serverNow(),
      volume: volume > 0 ? volume : unmuteToRef.current,
      muted: volume === 0,
      shuffle,
      repeat,
      can_prev: canGoPrev,
      can_next: canGoNext,
    }
    connect.sendState(state)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPrimary, current && trackKey(current), isPlaying, isBuffering, radioLoading, seeks, loadedDur, volume, shuffle, repeat, canGoPrev, canGoNext, stateKick])

  // Where the other device is in its song, moved on between its states.
  useEffect(() => {
    if (!remoteState) {
      setRemoteTime(null)
      return
    }
    const s = remoteState
    const duration = s.track?.duration_sec ?? NaN
    const tick = () => setRemoteTime({ position: shownPosition(s, connect.serverNow()), duration })
    tick()
    if (!s.playing || s.buffering) return
    const id = window.setInterval(tick, 250)
    return () => window.clearInterval(id)
  }, [remoteState])
  useEffect(() => () => setRemoteTime(null), [])

  const remoteTrack = remoteState?.track ?? null
  const [remoteCover, setRemoteCover] = useState<string | null>(null)
  useEffect(() => {
    if (!remoteTrack) {
      setRemoteCover(null)
      return
    }
    const known = knownTrackArt(remoteTrack.video_id)
    if (known) {
      setRemoteCover(known.url)
      return
    }
    let cancelled = false
    setRemoteCover(null)
    const show = (art: TrackArt) => {
      if (!cancelled) setRemoteCover(art.url)
    }
    void trackArt(remoteTrack, show).then(show)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteTrack?.video_id])

  // ── MediaSession: lock-screen / notification / headphone controls + native
  // background playback (the plugin's foreground service keeps audio alive and
  // auto-advancing when the screen is off). See ./mediaSession. ───────────────
  // The cover saved with the song's download can change while it plays:
  // swapped for a bigger one (see coverRefresh), the old file deleted right
  // after, or gone with the download. Then the cover is looked up again.
  const savedCover = useLocalCover(current?.video_id ?? '')
  const artOfRef = useRef<string | null>(null)
  useEffect(() => {
    // Signed out, the lock screen and the notification no longer show the song.
    if (!current || !who) {
      artOfRef.current = null
      msSetMetadata(null)
      setCoverUrl(null)
      return
    }
    let cancelled = false
    const vid = current.video_id
    // The same song: its title is up already, and the old cover stays until
    // the new one is read.
    const again = artOfRef.current === trackKey(current)
    artOfRef.current = trackKey(current)
    const base = {
      title: current.title ?? current.video_id,
      artist: current.artist ?? '',
      album: current.album ?? undefined,
    }
    // The square YT Music cover when there is one, else a verified hi-res video
    // frame (see trackArt). Usually ready already: it was fetched while the
    // previous song played, so title and cover change together.
    const show = (art: TrackArt) => {
      setCoverUrl(art.url)
      msSetMetadata({ ...base, artworkUrl: art.native ?? art.url })
    }
    const known = knownTrackArt(vid)
    if (known) {
      show(known)
      return
    }
    // A cover kept on disk takes a moment to read; past that the title goes up
    // alone, it can't wait for the network. A smaller copy may come first.
    let shown = again
    const alone = window.setTimeout(() => {
      if (!shown) msSetMetadata({ ...base, artworkUrl: null })
    }, 150)
    const showArt = (art: TrackArt) => {
      if (cancelled) return
      shown = true
      show(art)
    }
    void trackArt(current, showArt).then(showArt)
    return () => {
      cancelled = true
      window.clearTimeout(alone)
    }
  }, [current && trackKey(current), savedCover, who])

  // The covers around this song (the next two and the previous one) once its
  // own is up, so skipping either way finds them ready. Not right away, so they
  // don't compete with the song that just started.
  const near = [pos + 1, pos + 2, pos - 1]
    .filter((i) => pos >= 0 && i >= 0 && i < order.length)
    .map((i) => queue[order[i]])
  const nearKey = near.map((t) => t.video_id).join()
  useEffect(() => {
    if (!current || near.length === 0) return
    let stop = false
    void (async () => {
      await trackArt(current)
      await new Promise((r) => window.setTimeout(r, 1000))
      for (const t of near) {
        if (stop) return
        await trackArt(t)
      }
    })()
    return () => {
      stop = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.video_id, nearKey])

  // A preview spends ~5 s being resolved on the server before it can start, so
  // have the next few in the play order resolved ahead of time, and the current
  // one while it hasn't loaded yet (one already loading is skipped).
  const toWarm: string[] = []
  if (current?.codec === 'preview' && !isPlaying) toWarm.push(current.video_id)
  for (let i = pos + 1; pos >= 0 && i <= pos + 3 && i < order.length; i++) {
    const t = queue[order[i]]
    if (t?.codec === 'preview') toWarm.push(t.video_id)
  }
  const toWarmKey = toWarm.join()
  useEffect(() => {
    if (toWarm.length) warmPreviews(toWarm, { priority: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toWarmKey])

  // Keep the notification scrubber roughly in sync (the OS extrapolates while
  // playing, so a refresh on track change, play-pause and the end of a stall is
  // enough; seek() and onLoadedMetadata push their own update). The position
  // goes first: native republishes it with each state change.
  useEffect(() => {
    pushPosition()
    // A playing session ('playing' or 'buffering') is what keeps the native
    // foreground service up.
    msSetPlaybackState(
      !current || releasedRef.current
        ? 'none'
        : !isPlaying
          ? 'paused'
          : isBuffering
            ? 'buffering'
            : 'playing',
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current && trackKey(current), isPlaying, isBuffering, republish])

  // Unmounted (a crash above the ErrorBoundary), the <audio> goes silent: the
  // session mustn't stay playing with dead buttons.
  useEffect(() => () => msSetPlaybackState('none'), [])

  // Registered once: each re-registration is a bridge round-trip on native.
  useEffect(() => {
    let live = true
    const at = () => audioRef.current?.currentTime ?? 0
    void msReset().then(() => {
      if (!live) return
      // This device's own session (the lock screen, the car, headphones):
      // it plays here, whatever plays elsewhere.
      msSetActionHandler('play', () => localActions.resume())
      msSetActionHandler('pause', () => {
        cancelCarRequest()
        localActions.pause()
      })
      // On an iPhone the song a skip moves to starts within the command, as
      // a resume does (startNow), or is watched when it starts later.
      const skip = (go: () => void) => {
        if (!isIOS) return go()
        resumeGuard.armLoad(Date.now())
        sessionSkipRef.current = true
        try {
          go()
        } finally {
          sessionSkipRef.current = false
        }
      }
      msSetActionHandler('previoustrack', () => skip(() => localActions.prev()))
      msSetActionHandler('nexttrack', () => skip(() => localActions.next()))
      // Scrubbing + skip from the notification / lock screen / OS now-playing.
      msSetActionHandler('seekto', (d) => {
        if (typeof d.seekTime === 'number') localActions.seek(d.seekTime)
      })
      msSetActionHandler('seekbackward', (d) => localActions.seek(at() - (d.seekOffset ?? 10)))
      msSetActionHandler('seekforward', (d) => localActions.seek(at() + (d.seekOffset ?? 10)))
      msSetActionHandler('stop', () => {
        cancelCarRequest()
        release()
      })
    })
    return () => {
      live = false
      for (const a of [
        'play', 'pause', 'previoustrack', 'nexttrack',
        'seekto', 'seekbackward', 'seekforward', 'stop',
      ] as const) {
        msSetActionHandler(a, null)
      }
    }
  }, [localActions, release])

  // What's coming up, for Android Auto's queue view. Ids are queue positions,
  // so picking one there is a jumpTo.
  useEffect(() => {
    if (pos < 0) {
      msSetQueue([], null)
      return
    }
    const items = order.slice(pos, pos + 50).map((qi, k) => {
      const t = queue[qi]
      const cover = offlineIndex.getCover(t.video_id) ?? t.thumbnail_url
      return {
        id: pos + k,
        title: t.title ?? t.video_id,
        subtitle: t.artist ?? undefined,
        art: cover ? [cover] : undefined,
      }
    })
    msSetQueue(items, pos)
  }, [queue, order, pos])

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const tabs = new BroadcastChannel('musa-player')
    tabsRef.current = tabs
    const me = tabRef.current
    tabs.onmessage = (e: MessageEvent<{ type?: string; id?: string }>) => {
      if (e.data?.id === me.id) return
      const el = audioRef.current
      if (e.data?.type === 'who') {
        // A tab just opened: it mustn't save over this one.
        if (me.active && currentRef.current) tabs.postMessage({ type: 'here', id: me.id })
      } else if (e.data?.type === 'here') {
        // The song it restored is that tab's, and so is its listen.
        answeredRef.current = true
        me.active = false
        carriedListenRef.current = null
        window.clearTimeout(lateListenRef.current)
        startListen()
      } else if (e.data?.type === 'playing') {
        if (me.active) {
          me.active = false
          // That tab plays now: what this one heard is a listen of its own.
          const open = prevTrackRef.current
          if (open) endListen(open, { interrupted: true })
          carriedListenRef.current = null
          startListen()
        }
        if (el && !el.paused) localActions.pause()
      }
    }
    tabs.postMessage({ type: 'who', id: me.id })
    return () => {
      tabsRef.current = null
      tabs.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Back online, or back to the app: the song a dropped connection paused
  // goes on, once the server answers.
  useEffect(() => {
    const retry = () => {
      if (!heldRef.current || document.visibilityState === 'hidden') return
      void serverReachable().then((ok) => {
        if (ok) resumeHeld()
      })
    }
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', retry)
    return () => {
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', retry)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The controls go through the proxies, so an action reaches the device that
  // plays, and while another one plays they show what it's doing.
  const value = useMemo<PlayerCtx>(
    () =>
      remote
        ? {
            ...actions,
            current: remoteState?.track ?? null,
            coverUrl: remoteCover,
            queue: NO_TRACKS,
            index: -1,
            orderPos: -1,
            canGoNext: !!remoteState?.can_next,
            canGoPrev: !!remoteState?.can_prev,
            isPlaying: !!remoteState?.playing,
            isBuffering: !!remoteState?.buffering,
            loadingNext: false,
            shuffle: !!remoteState?.shuffle,
            repeat: remoteState?.repeat ?? 'off',
            volume: remoteVolume ?? (remoteState ? (remoteState.muted ? 0 : remoteState.volume) : 1),
            orderedQueue: NO_ENTRIES,
            remote,
          }
        : {
            ...actions,
            current,
            coverUrl,
            queue,
            index,
            orderPos: pos,
            canGoNext,
            canGoPrev,
            isPlaying,
            isBuffering: isBuffering || radioLoading,
            loadingNext: radioLoading,
            shuffle,
            repeat,
            volume,
            orderedQueue,
            remote: null,
          },
    [
      actions, remote, remoteState, remoteCover, remoteVolume,
      current, coverUrl, queue, index, pos, canGoNext, canGoPrev, isPlaying, isBuffering,
      radioLoading, shuffle, repeat, volume, orderedQueue,
    ],
  )

  const shown = value.current
  useLayoutEffect(() => {
    setNowPlaying(shown ? nowPlayingKey(shown.video_id, shown.codec, shown.bitrate) : null, value.isPlaying)
  }, [shown, value.isPlaying])
  const playingOn = cx.active.device === cx.device ? 'here' : (remote?.id ?? null)
  useLayoutEffect(() => setPlayingDevice(playingOn), [playingOn])

  /** Load `url` again where the song was. */
  const reloadAt = (url: string, at: number, play: boolean) => {
    const el = audioRef.current
    if (!el) return
    resumeGuard.loaded(Date.now(), document.visibilityState === 'hidden')
    el.src = url
    keptStreamRef.current = false
    el.currentTime = at
    if (play && mayPlay(currentRef.current)) void el.play().catch(() => setIsPlaying(false))
  }

  /** Play the song the element holds, within the caller's call stack;
   *  `reload` loads it again first, where it was. A play() refused is tried
   *  once more, loading it again; after that it stays paused, and quietly. */
  function playHere(el: HTMLAudioElement, cur: LibraryItem, reload: boolean, attempt: number) {
    guardedTrackRef.current = cur
    if (reload) loadHere(el, cur, pendingSeekRef.current ?? el.currentTime)
    void el.play().catch((e: unknown) => {
      // Cut short by a pause or a new source, already playing again, or a
      // failed load (onError's): not this one's to handle.
      if ((e instanceof DOMException && e.name === 'AbortError') || !el.paused || el.error) return
      const next = resumeGuard.refused(attempt)
      if (next === 'retry') {
        playHere(el, cur, true, attempt)
      } else if (next === 'giveUp') {
        resumeGuard.gaveUp(Date.now(), document.visibilityState === 'hidden')
        setIsPlaying(false)
        msSetPlaybackState('paused')
      }
    })
  }

  /** Put `track` in the element, at `at`. */
  function loadHere(el: HTMLAudioElement, track: LibraryItem, at: number) {
    const local = track.codec === 'preview' ? null : offlineIndex.get(track.video_id, track.codec, track.bitrate)
    if (track.codec === 'preview') notePreviewLoading(track.video_id)
    resumeGuard.loaded(Date.now(), document.visibilityState === 'hidden')
    el.src = local ?? remoteUrl(track)
    loadedKeyRef.current = trackKey(track)
    keptStreamRef.current = false
    tokenRetryRef.current = null
    pendingSeekRef.current = at > 1 ? at : null
    el.currentTime = at
  }

  /** The song the lock screen's previous or next moves to starts within its
   *  command, as resume() does; the load effect then finds it started. Right
   *  after launch, with the downloads not read yet, the effect starts it. */
  function startNow(track: LibraryItem) {
    const el = audioRef.current
    if (!el || !mayPlay(track)) return
    if (track.codec !== 'preview' && !offlineRef.current.ready) return
    prestartRef.current = trackKey(track)
    loadHere(el, track, 0)
    playHere(el, track, false, resumeGuard.begin(Date.now()))
  }

  useEffect(() => {
    const onVisibility = () => resumeGuard.visibility(document.visibilityState === 'hidden', Date.now())
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [resumeGuard])

  /** A load that failed for good. `fromServer`: it streamed from the API. */
  const failed = (cur: LibraryItem, playing: boolean, at: number, fromServer: boolean) => {
    // Not asked to play (restored on launch, paused): it stays, paused, and
    // pressing play loads it again. Skipping started the next song on its own.
    if (!playing) {
      setIsPlaying(false)
      return
    }
    // The element never sees the status: a stream refused because the session
    // is gone looks like any other failure, and skipping on would move the
    // queue on through songs that fail the same way. Ask first; the answer's
    // 401 signs out, and signing out pauses.
    const el = audioRef.current
    if (fromServer && el && navigator.onLine !== false) {
      const src = el.currentSrc
      void sessionAlive(confirmSession).then((alive) => {
        const now = currentRef.current
        if (!alive || !userIdRef.current || !now || trackKey(now) !== trackKey(cur) || el.currentSrc !== src) return
        failedForGood(cur, at)
      })
      return
    }
    failedForGood(cur, at)
  }

  const failedForGood = (cur: LibraryItem, at: number) => {
    // Cut off mid-song, or no connection on the web: pause there instead of
    // skipping through songs that can't load either. Unless what comes next
    // is on the device: then it goes on with that, connection or not.
    if ((at > 0 || (navigator.onLine === false && !IS_REMOTE)) && !nextIsDownloaded()) {
      hold(cur, at)
      return
    }
    giveUp(cur)
  }

  function nextIsDownloaded(): boolean {
    const p = posRef.current
    const ord = orderRef.current
    const t = p >= 0 && p + 1 < ord.length ? queueRef.current[ord[p + 1]] : null
    return !!t && t.codec !== 'preview' && !!offlineIndex.get(t.video_id, t.codec, t.bitrate)
  }

  /** Pause where it was cut off; the connection coming back picks it up. */
  function hold(cur: LibraryItem, at: number) {
    const held = { key: trackKey(cur), since: Date.now() }
    heldRef.current = held
    pendingSeekRef.current = at > 1 ? at : null
    setIsPlaying(false)
    const message =
      navigator.onLine === false
        ? tr('player.offlineStopped')
        : tr('player.stoppedLoad', { title: cur.title || tr('player.thisTrack') })
    showToast({ message, variant: 'err' })
    msPlayFailed(message, 'network')
    // The Android WebView may never fire `online`: ask the server now and then.
    const poll = () => {
      if (heldRef.current !== held || Date.now() - held.since > HOLD_MAX_MS) return
      void serverReachable().then((ok) => {
        if (heldRef.current !== held) return
        if (ok) resumeHeld()
        else window.setTimeout(poll, HOLD_POLL_MS)
      })
    }
    window.setTimeout(poll, HOLD_POLL_MS)
  }

  /** Go on with the held song, if it's still the current one and not too late
   *  (hours later, the song mustn't start by itself). */
  function resumeHeld() {
    const held = heldRef.current
    const cur = currentRef.current
    if (!held || !cur || held.key !== trackKey(cur)) return
    if (Date.now() - held.since > HOLD_MAX_MS) {
      heldRef.current = null
      return
    }
    resume()
  }

  // A load that failed for good: count it, then skip, or stop if the whole
  // queue looks unplayable.
  const giveUp = (cur: LibraryItem) => {
    // Not a skip, so it must not count against it.
    if (prevTrackRef.current) endListen(prevTrackRef.current, { interrupted: true })
    prevTrackRef.current = null
    consecutiveFailuresRef.current += 1
    const title = cur.title || tr('player.thisTrack')
    if (consecutiveFailuresRef.current >= MAX_CONSECUTIVE_LOAD_FAILURES) {
      // Whole queue looks unplayable (expired media token, offline, missing
      // files) — stop instead of skipping through every remaining track.
      consecutiveFailuresRef.current = 0
      setIsPlaying(false)
      const offline = !navigator.onLine
      const message = offline ? tr('player.offlineStopped') : tr('player.stoppedLoad', { title })
      showToast({ message, variant: 'err' })
      // Even with a connection, a run of failed loads is mostly the network
      // (a tunnel, wifi without internet, the server down).
      msPlayFailed(message, 'network')
      return
    }
    showToast({ message: tr('player.skipFailed', { title }), variant: 'err' })
    // Advance like a natural end-of-track (radio continues at the tail).
    advanceOrReshuffle()
  }

  return (
    <Ctx.Provider value={value}>
     <ActionsCtx.Provider value={actions}>
     <LocalActionsCtx.Provider value={localActions}>
      {children}
      <audio
        ref={audioRef}
        onPlay={() => {
          releasedRef.current = false
          if (!tabRef.current.active) {
            tabRef.current.active = true
            setClaims((n) => n + 1)
          }
          tabsRef.current?.postMessage({ type: 'playing', id: tabRef.current.id })
          if (listeningTo(currentRef.current)) heardRef.current.started = true
          resumeGuard.playing()
          setIsPlaying(true)
        }}
        onPause={(e) => {
          const el = e.currentTarget
          // A play() since has taken over.
          if (!el.paused) return
          const now = Date.now()
          const verdict = resumeGuard.paused(now, document.visibilityState === 'hidden', el.ended)
          // Only right after a resume or a skip from the lock screen on an
          // iPhone: WebKit waking from a suspension can pause it again.
          // Undone once.
          const t = guardedTrackRef.current
          if (verdict === 'replay' && t && loadedKeyRef.current === trackKey(t)) {
            playHere(el, t, resumeGuard.mustReload(el, now), resumeGuard.attemptId)
            return
          }
          setIsPlaying(false)
        }}
        // `play` fires before the first frame is buffered, so these are the only
        // events that can tell "loading" from "playing". loadstart covers the
        // first load, where `waiting` may never fire at all.
        onLoadStart={() => setIsBuffering(true)}
        onWaiting={() => setIsBuffering(true)}
        // Stalled is the network, not the sound: it also fires while the
        // buffer still has plenty to play.
        onStalled={(e) => {
          if (e.currentTarget.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) setIsBuffering(true)
        }}
        onPlaying={() => setIsBuffering(false)}
        onCanPlay={() => setIsBuffering(false)}
        onTimeUpdate={(e) => {
          setPlaybackTime({ position: e.currentTarget.currentTime })
          countHeard(e.currentTarget)
        }}
        onSeeking={() => {
          heardRef.current.mark = null
        }}
        onSeeked={() => setSeeks((n) => n + 1)}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget
          // This track reached the browser → the streak of failures is broken.
          consecutiveFailuresRef.current = 0
          setPlaybackTime({ duration: el.duration })
          setLoadedDur(el.duration)
          // Resume to the persisted position once metadata (and thus duration)
          // is known. Clamp just shy of the end so it doesn't instantly 'ended'.
          if (pendingSeekRef.current != null) {
            const target = pendingSeekRef.current
            pendingSeekRef.current = null
            if (Number.isFinite(el.duration) && target < el.duration) {
              el.currentTime = target
              setPlaybackTime({ position: target })
            }
          }
          // Push the now-known duration to the media notification scrubber.
          pushPosition()
        }}
        onEnded={() => {
          // Kept while it played as a preview: round again from the catalog.
          if (repeat === 'one' && keptStreamRef.current) {
            endedNaturallyRef.current = true
            restartRef.current = true
            setReloads((n) => n + 1)
            return
          }
          if (repeat === 'one') {
            const el = audioRef.current
            const cur = prevTrackRef.current
            // Each time round is a play of its own.
            if (cur) endListen(cur, { ended: true })
            startListen()
            savePosition()
            if (el) {
              el.currentTime = 0
              void el.play().catch(() => setIsPlaying(false))
            }
            return
          }
          endedNaturallyRef.current = true
          advanceOrReshuffle()
        }}
        onError={() => {
          setIsBuffering(false)
          const el = audioRef.current
          const cur = current
          // Ignore spurious errors when nothing is genuinely loaded (e.g. the
          // src being cleared on stop() fires an error in some browsers).
          if (!cur || !el || !el.error || !el.currentSrc) return
          // Signed out (the stream answers 401): resume() loads it again once
          // signed back in. Not playing meanwhile, whatever the session showed.
          if (!mayPlay(cur)) {
            resumeGuard.willPause()
            el.pause()
            setIsPlaying(false)
            return
          }
          const failedSrc = el.currentSrc
          const at = el.currentTime
          // A failed load doesn't pause the element: not paused = asked to play.
          const playing = !el.paused
          // Downloaded, but the downloads were read after this load went out.
          const local = cur.codec === 'preview' ? null : offlineIndex.get(cur.video_id, cur.codec, cur.bitrate)
          if (local && failedSrc !== local) {
            reloadAt(local, at, playing)
            return
          }
          const fromApi = IS_REMOTE && failedSrc.startsWith(API_BASE)
          const plan = afterLoadError({
            playing,
            hadPlayed: el.played.length > 0,
            retryLeft: tokenRetryRef.current !== trackKey(cur),
            fromApi,
            at,
            online: navigator.onLine !== false,
          })
          // Played, then paused: its connection is gone. resume() loads it again.
          if (plan === 'stale') {
            resumeGuard.markStale()
            setIsPlaying(false)
            return
          }
          // Once per song, load it again where it was: an expired or voided
          // media token on the app (a deploy, a long pause) fails like a
          // missing file, and so does the connection dropping mid-song.
          if (plan === 'retry') {
            tokenRetryRef.current = trackKey(cur)
            void (fromApi ? ensureMediaToken(true) : Promise.resolve('')).then((token) => {
              if (el.currentSrc !== failedSrc) return
              // Getting the token was the session check: a 401 there signed out.
              if (token === null) return failed(cur, playing, at, false)
              reloadAt(remoteUrl(cur), at, playing)
            })
            return
          }
          failed(cur, playing, at, !local)
        }}
        preload="metadata"
        className="hidden"
      />
     </LocalActionsCtx.Provider>
     </ActionsCtx.Provider>
    </Ctx.Provider>
  )

}

// The server sends a preview in whichever format it picks, WebM/Opus included,
// which WebKit on iPhone and iPad can't be relied on to play: ask for AAC there.
const PREVIEW_AAC =
  Capacitor.getPlatform() === 'ios' ||
  (typeof navigator !== 'undefined' &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)))

/** The server answers: the connection is back. */
function serverReachable(): Promise<boolean> {
  return withTimeout(fetch(`${API_BASE}/api/health`, { cache: 'no-store' }), CHECK_TIMEOUT_MS).then(
    (r) => r.ok,
    () => false,
  )
}

/** Is the session still good, and still this account's? A 401 signs out, as
 *  any API call's would, and another account is a change of account (see
 *  AuthProvider's confirm). No answer counts as good. */
function sessionAlive(confirm: () => Promise<boolean | null>): Promise<boolean> {
  return withTimeout(confirm(), CHECK_TIMEOUT_MS).then(
    (same) => same !== false,
    () => true,
  )
}

/** Where the server streams a song from. */
function remoteUrl(t: LibraryItem): string {
  if (t.codec !== 'preview') return api.trackStreamUrl(t.video_id, t.codec, t.bitrate)
  const url = api.previewUrl(t.video_id)
  return PREVIEW_AAC ? `${url}${url.includes('?') ? '&' : '?'}format=m4a` : url
}

export function useAudioPlayer(): PlayerCtx {
  const ctx = useContext(Ctx)
  if (!ctx) {
    throw new Error('useAudioPlayer must be used inside an AudioPlayerProvider')
  }
  return ctx
}

/** Playback controls only — a stable object, so callers never re-render
 * because something else in the player changed. */
export function usePlayerActions(): PlayerActions {
  const ctx = useContext(ActionsCtx)
  if (!ctx) {
    throw new Error('usePlayerActions must be used inside an AudioPlayerProvider')
  }
  return ctx
}

/** Controls that always act on this device, whatever plays elsewhere: Android
 *  Auto's, since the car is plugged into this phone. */
export function useLocalPlayerActions(): PlayerActions {
  const ctx = useContext(LocalActionsCtx)
  if (!ctx) {
    throw new Error('useLocalPlayerActions must be used inside an AudioPlayerProvider')
  }
  return ctx
}
