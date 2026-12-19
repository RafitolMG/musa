// A few seconds after an iPhone app goes to the background with nothing
// playing, iOS suspends it. The paused <audio> can come back from that with
// its connection gone, and WebKit can pause it again as it wakes up, after the
// lock screen's play: the song stopped at once. These rules decide when a
// resume loads the song again first, and when a pause nobody asked for is
// undone.

/** How long after a resume a pause nobody asked for is undone (once). */
export const REPLAY_WINDOW_MS = 2_000
/** Paused and in the background this long, the app has likely been suspended. */
export const SUSPEND_AFTER_MS = 4_000
/** How long a skip from the lock screen waits for the song it starts (the
 *  continuation at the end of the queue is fetched first). */
export const ARMED_LOAD_MS = 10_000

const HAVE_NOTHING = 0
const NETWORK_LOADING = 2
const NETWORK_NO_SOURCE = 3

/** What's read off the <audio> element. */
export type MediaState = { error: unknown; networkState: number; readyState: number }

export type PauseVerdict = 'ours' | 'theirs' | 'replay'

export class ResumeGuard {
  // The app paused, or swapped the source, on purpose since the last resume.
  private asked = false
  private pausedAt: number | null = null
  private pausedHidden = false
  // Since when the page has been hidden while paused.
  private hiddenFrom: number | null = null
  private suspended = false
  private stale = false
  private attempt = { id: 0, until: 0, spent: true }
  private armedUntil = 0

  /** The app pauses, or changes the source, on purpose. */
  willPause(): void {
    this.asked = true
  }

  /** A new source went in, paused until something plays it. */
  loaded(now: number, hidden: boolean): void {
    this.stale = false
    this.notePaused(now, hidden)
  }

  /** The element failed while paused: the next resume loads it again. */
  markStale(): void {
    this.stale = true
  }

  playing(): void {
    this.pausedAt = null
    this.pausedHidden = false
    this.hiddenFrom = null
    this.suspended = false
  }

  visibility(hidden: boolean, now: number): void {
    if (this.pausedAt == null) return
    if (hidden) {
      this.hiddenFrom ??= now
      return
    }
    if (this.hiddenFrom != null && now - this.hiddenFrom >= SUSPEND_AFTER_MS) this.suspended = true
    this.hiddenFrom = null
  }

  /** A play starts on purpose. Returns its id, for refused(). */
  begin(now: number): number {
    this.asked = false
    this.armedUntil = 0
    this.attempt = { id: this.attempt.id + 1, until: now + REPLAY_WINDOW_MS, spent: false }
    return this.attempt.id
  }

  /** A skip from the lock screen: the song it starts gets the same watch as
   *  a resume, when it starts. */
  armLoad(now: number): void {
    this.armedUntil = now + ARMED_LOAD_MS
  }

  /** Is the song starting now the one a skip from the lock screen asked
   *  for? Once. */
  takeArmed(now: number): boolean {
    const armed = this.armedUntil > 0 && now <= this.armedUntil
    this.armedUntil = 0
    return armed
  }

  /** Must the paused element load its source again before it plays? */
  mustReload(el: MediaState, now: number): boolean {
    if (el.error || el.networkState === NETWORK_NO_SOURCE || this.stale) return true
    if (el.readyState === HAVE_NOTHING && el.networkState !== NETWORK_LOADING) return true
    if (this.suspended || this.pausedHidden) return true
    return this.hiddenFrom != null && now - this.hiddenFrom >= SUSPEND_AFTER_MS
  }

  /** The element paused: on purpose, or not, and then undone once right
   *  after a resume. */
  paused(now: number, hidden: boolean, ended: boolean): PauseVerdict {
    const ours = this.asked || ended
    const a = this.attempt
    if (!ours && !a.spent && now <= a.until) {
      a.spent = true
      return 'replay'
    }
    this.notePaused(now, hidden)
    return ours ? 'ours' : 'theirs'
  }

  /** play() of attempt `id` was refused: once more, or give up. */
  refused(id: number): 'retry' | 'giveUp' | 'ignore' {
    const a = this.attempt
    if (id !== a.id || this.asked) return 'ignore'
    if (a.spent) return 'giveUp'
    a.spent = true
    return 'retry'
  }

  /** Gave up playing: it stays paused, and the next resume loads it again. */
  gaveUp(now: number, hidden: boolean): void {
    this.notePaused(now, hidden)
    this.stale = true
  }

  get attemptId(): number {
    return this.attempt.id
  }

  private notePaused(now: number, hidden: boolean): void {
    this.pausedAt = now
    this.pausedHidden = hidden
    this.hiddenFrom = hidden ? now : null
    this.suspended = false
  }
}

/** What a load error does: `stale` waits for the next resume, `retry` loads it
 *  again once per song (with a fresh media token from the API), `fail` gives
 *  up on it. A song that played and then fails while paused has only lost its
 *  connection: that mustn't use up the retry, nor hold or skip it. One that
 *  never played (restored on launch, a transfer buffering) is a load that
 *  failed, as before. */
export function afterLoadError(o: {
  playing: boolean
  hadPlayed: boolean
  retryLeft: boolean
  fromApi: boolean
  at: number
  online: boolean
}): 'stale' | 'retry' | 'fail' {
  if (!o.playing && o.hadPlayed) return 'stale'
  if (o.online && o.retryLeft && (o.fromApi || (o.playing && o.at > 0))) return 'retry'
  return 'fail'
}
