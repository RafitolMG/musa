/**
 * What the phone app is told about the video playing, so that it goes on with
 * the screen off and in a small window (see screen.ts).
 */

/** A rectangle on the page, in CSS pixels. */
export type Box = { x: number; y: number; width: number; height: number }

/** Where the picture is in an element that shows it whole (object-fit:
 *  contain): what the small window grows out of. */
export function pictureBox(box: Box, videoWidth: number, videoHeight: number): Box {
  if (!(videoWidth > 0 && videoHeight > 0 && box.width > 0 && box.height > 0)) return box
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight)
  const width = videoWidth * scale
  const height = videoHeight * scale
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height }
}

export type PlayState = { playing: boolean; width?: number; height?: number; rect?: Box }

/**
 * One say for the whole app, from the player that has it: the one that goes
 * hands it to the next, and in between (one video ends, "Up next" starts) the
 * app hears nothing, so it doesn't let the page hide for that moment. Only
 * the last say of a tick is sent, and only when it changed.
 */
export function createPlayHold(
  send: (s: PlayState) => void,
  later: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms),
) {
  let holder: object | null = null
  let state: PlayState = { playing: false }
  let sent = JSON.stringify(state)
  let queued = false
  // Bumped by every say: a wait for the next video ends with the first.
  let turn = 0
  const flush = () => {
    queued = false
    const key = JSON.stringify(state)
    if (key === sent) return
    sent = key
    send(state)
  }
  const queue = () => {
    if (queued) return
    queued = true
    later(flush, 0)
  }
  return {
    /** `owner` says what plays, or lets go with null (ignored once another
     *  has it). Letting go with `wait`, the app goes on that long for the
     *  next video, which takes it from there. */
    set(owner: object, s: PlayState | null, wait = 0): void {
      const mine = ++turn
      if (s === null) {
        if (holder !== owner) return
        holder = null
        if (wait > 0 && state.playing) {
          later(() => {
            if (turn !== mine) return
            state = { playing: false }
            queue()
          }, wait)
          return
        }
        state = { playing: false }
      } else {
        holder = owner
        state = s
      }
      queue()
    },
  }
}
