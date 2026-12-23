/**
 * An iPhone stops a video's sound as soon as the app goes to the background
 * or the screen locks (WebKit only lets a video with sound go on in picture in
 * picture, and not even there once locked), but lets audio go on. So the
 * video hands its sound over to an <audio> playing the stream's audio alone,
 * from the same place, and takes it back where the audio got to when the
 * page shows again.
 */

/** What the handoff uses of a media element. */
export type Media = {
  currentTime: number
  readonly paused: boolean
  readonly readyState: number
  playbackRate: number
  src: string
  play(): Promise<void>
  pause(): void
  load(): void
  removeAttribute(name: string): void
  addEventListener(type: string, fn: () => void, options?: { once?: boolean }): void
  removeEventListener(type: string, fn: () => void): void
}

const HAVE_METADATA = 1

export class AudioHandoff {
  private on = false
  /** Where the audio was asked to start, until it has loaded. */
  private from = 0
  private seek: (() => void) | null = null
  private readonly video: Media
  private readonly audio: Media

  constructor(video: Media, audio: Media) {
    this.video = video
    this.audio = audio
  }

  get active(): boolean {
    return this.on
  }

  /** The element the sound comes from now. */
  get media(): Media {
    return this.on ? this.audio : this.video
  }

  /** Where it is: the audio's place while it plays alone. */
  get position(): number {
    if (!this.on) return this.video.currentTime
    return this.audio.readyState >= HAVE_METADATA ? this.audio.currentTime : this.from
  }

  /** The sound goes on alone from where the video is, at the same speed. */
  start(url: string): void {
    if (this.on) return
    this.on = true
    const at = this.video.currentTime
    this.from = at
    this.video.pause()
    // Loading from the place itself, not from the start and then a seek; the
    // seek is there for a player that ignores the fragment.
    this.audio.src = `${url}#t=${at.toFixed(2)}`
    this.audio.playbackRate = this.video.playbackRate
    this.seek = () => {
      this.seek = null
      if (Math.abs(this.audio.currentTime - at) > 1) this.audio.currentTime = at
    }
    this.audio.addEventListener('loadedmetadata', this.seek, { once: true })
    // Within the same task: an iPhone suspends an app in the background that
    // has nothing playing.
    void this.audio.play().catch(() => {})
  }

  /** Back to the video, where the audio got to; it plays on if `play`.
   *  Returns that place, or null when the video had its sound. */
  stop(play: boolean): number | null {
    if (!this.on) return null
    const at = this.position
    this.on = false
    if (this.seek) this.audio.removeEventListener('loadedmetadata', this.seek)
    this.seek = null
    this.audio.pause()
    this.audio.removeAttribute('src')
    this.audio.load()
    this.video.currentTime = at
    if (play) void this.video.play().catch(() => {})
    return at
  }
}
