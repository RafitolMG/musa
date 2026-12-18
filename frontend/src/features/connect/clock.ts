/**
 * The server's clock, as seen from here. Every time on the wire is server
 * epoch ms; this turns them into local ones and back. Apart from the socket
 * so it can be tested on plain Node.
 */

const SAMPLES = 8

type Sample = { rtt: number; offset: number }

export class ServerClock {
  private samples: Sample[] = []
  private rough: number | null = null

  /** The `now` of a welcome, before any pong: off by up to the trip one way. */
  seed(serverNow: number, clientNow: number): void {
    this.rough = serverNow - clientNow
  }

  /** A pong for the ping sent at `t`, answered at server time `now`. */
  pong(t: number, now: number, clientNow: number): void {
    const rtt = clientNow - t
    if (!Number.isFinite(rtt) || rtt < 0 || !Number.isFinite(now)) return
    this.samples.push({ rtt, offset: now - (t + rtt / 2) })
    if (this.samples.length > SAMPLES) this.samples.shift()
  }

  /** Server time minus local time, from the sample with the shortest trip. */
  offset(): number {
    let best: Sample | null = null
    for (const s of this.samples) if (!best || s.rtt < best.rtt) best = s
    return best ? best.offset : (this.rough ?? 0)
  }

  /** Whole ms, as every time on the wire. */
  now(clientNow: number = Date.now()): number {
    return Math.round(clientNow + this.offset())
  }

  /** How long from now until server time `at`, in local ms. */
  until(at: number, clientNow: number = Date.now()): number {
    return at - this.now(clientNow)
  }

  reset(): void {
    this.samples = []
    this.rough = null
  }
}
