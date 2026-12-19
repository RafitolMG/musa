import { useSyncExternalStore } from 'react'
import { Capacitor } from '@capacitor/core'
import { IS_REMOTE, ensureMediaToken, wsUrl } from '@/shared/api/client'
import type { LibraryItem } from '@/shared/api/types'
import { ServerClock } from './clock'
import {
  describeDevice,
  deviceId,
  dropTabConn,
  keepTabConn,
  newId,
  takeTabConn,
  type Caps,
  type DeviceKind,
  type Platform,
} from './device'
import { SeqFilter, backoffMs, isRepeat, type RepeatMode } from './logic'
import { toTrack, type Snapshot } from './snapshot'

/**
 * The socket to the account's other devices (docs/CONNECT.md). One per tab,
 * open while someone is signed in. It keeps the list of devices, which one
 * plays and what it's doing; the player registers as its host to run what
 * other devices ask of this one.
 */

export type ConnectDevice = { id: string; name: string; kind: DeviceKind; caps: Caps }
export type Active = { device: string | null; conn: string | null; epoch: number }

export type PlayerState = {
  track: LibraryItem | null
  playing: boolean
  buffering: boolean
  position: number
  at: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: RepeatMode
  can_prev: boolean
  can_next: boolean
}
export type RemoteState = PlayerState & { device: string; conn: string }

export type Ack = { ok: boolean; error?: string }

export type ConnectView = {
  /** The socket is open and welcomed: without it everything stays local. */
  live: boolean
  device: string
  conn: string
  devices: ConnectDevice[]
  active: Active
  /** The last state the active device sent. */
  state: RemoteState | null
}

/** What the player does for the other devices. */
export type ConnectHost = {
  command(action: string, arg: Record<string, unknown>): Ack | Promise<Ack>
  /** The snapshot for a transfer out of here; null with nothing loaded. */
  handoff(xfer: string): Snapshot | null
  /** Resolves when ready, or null when it was called off meanwhile. */
  prepare(xfer: string, snapshot: unknown, play: boolean): Promise<Ack | null>
  switchAt(xfer: string, at: number): void
  abort(xfer: string): void
  activeChanged(active: Active, previous: Active): void
  /** `claimOwed`: a claim made here that the server never confirmed (the
   *  socket was down, or had died without the page knowing yet). */
  welcomed(active: Active, claimOwed: boolean): void
  /** The socket is gone, and with it any transfer it was the target of: the
   *  server ends those as `offline` without an `abort`. */
  dropped(): void
}

const PROTO = 1
const PING_MS = 20_000
// The server closes at 50 s of silence; a socket that hears nothing for this
// long is dead without having said so (a phone that changed networks).
const DEAD_MS = 65_000
const COMMAND_MS = 8_000
const TRANSFER_MS = 20_000
const NO_ACTIVE: Active = { device: null, conn: null, epoch: 0 }

const platform = Capacitor.getPlatform() as Platform
const session = typeof sessionStorage === 'undefined' ? null : sessionStorage

/** Calls `fn` every `ms` from a worker: a hidden tab's own timers can be held
 *  back to one a minute, and then the server takes it for gone. */
function every(ms: number, fn: () => void): () => void {
  try {
    const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms})`], { type: 'text/javascript' }))
    const w = new Worker(url)
    w.onmessage = () => {
      URL.revokeObjectURL(url)
      fn()
    }
    return () => w.terminate()
  } catch {
    const id = window.setInterval(fn, ms)
    return () => window.clearInterval(id)
  }
}

function asDevice(x: unknown): ConnectDevice | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  if (typeof o.id !== 'string' || !o.id) return null
  const kind: DeviceKind = o.kind === 'android' || o.kind === 'ios' || o.kind === 'desktop' ? o.kind : 'web'
  const caps = (o.caps && typeof o.caps === 'object' ? o.caps : {}) as Record<string, unknown>
  return {
    id: o.id,
    name: typeof o.name === 'string' && o.name ? o.name : kind,
    kind,
    caps: { volume: caps.volume !== false, transfer: caps.transfer !== false },
  }
}

function asActive(x: unknown): Active | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  return {
    device: typeof o.device === 'string' && o.device ? o.device : null,
    conn: typeof o.conn === 'string' && o.conn ? o.conn : null,
    epoch: typeof o.epoch === 'number' ? o.epoch : 0,
  }
}

function asState(x: unknown): RemoteState | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  if (typeof o.device !== 'string' || typeof o.conn !== 'string') return null
  const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  return {
    device: o.device,
    conn: o.conn,
    track: toTrack(o.track),
    playing: o.playing === true,
    buffering: o.buffering === true,
    position: n(o.position, 0),
    at: n(o.at, 0),
    volume: Math.max(0, Math.min(1, n(o.volume, 1))),
    muted: o.muted === true,
    shuffle: o.shuffle === true,
    repeat: isRepeat(o.repeat) ? o.repeat : 'off',
    can_prev: o.can_prev === true,
    can_next: o.can_next === true,
  }
}

const sameActive = (a: Active, b: Active) => a.device === b.device && a.conn === b.conn && a.epoch === b.epoch

class ConnectClient {
  private readonly me: { device: string; conn: string }
  private seq: number
  private view: ConnectView
  private listeners = new Set<() => void>()
  private ws: WebSocket | null = null
  private wanted = false
  private attempt = 0
  private retry = 0
  private stopBeat: (() => void) | null = null
  private heardAt = 0
  private readonly clock = new ServerClock()
  private readonly seqs = new SeqFilter()
  private pending = new Map<string, (a: Ack) => void>()
  private host: ConnectHost | null = null
  private claimOwed = false
  /** Told when the server says the session is gone. */
  onAuthLost: (() => void) | null = null

  constructor() {
    const tab = session ? takeTabConn(session) : { id: newId(), seq: 0 }
    this.me = { device: typeof localStorage === 'undefined' ? newId() : deviceId(localStorage), conn: tab.id }
    this.seq = tab.seq
    this.view = { live: false, ...this.me, devices: [], active: NO_ACTIVE, state: null }
    if (typeof window === 'undefined') return
    window.addEventListener('pagehide', () => {
      if (session) keepTabConn(session, this.me.conn, this.seq)
    })
    window.addEventListener('pageshow', (e) => {
      if (e.persisted && session) dropTabConn(session)
    })
    const kick = () => {
      if (!this.wanted || this.ws || document.visibilityState === 'hidden') return
      window.clearTimeout(this.retry)
      this.attempt = 0
      void this.open()
    }
    window.addEventListener('online', kick)
    document.addEventListener('visibilitychange', kick)
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  getView = () => this.view

  private set(patch: Partial<ConnectView>) {
    this.view = { ...this.view, ...patch }
    this.listeners.forEach((l) => l())
  }

  setHost(host: ConnectHost | null) {
    this.host = host
  }

  /** Server time now, in epoch ms. */
  serverNow(): number {
    return this.clock.now()
  }

  /** Local ms until server time `at`. */
  until(at: number): number {
    return this.clock.until(at)
  }

  /** This connection plays for the account. */
  isPrimary(): boolean {
    const { live, active } = this.view
    return live && active.device === this.me.device && active.conn === this.me.conn
  }

  start() {
    if (this.wanted) return
    this.wanted = true
    this.attempt = 0
    void this.open()
  }

  /** Signed out: let the others know nothing plays here any more, and close. */
  stop() {
    if (!this.wanted) return
    this.release()
    this.wanted = false
    this.claimOwed = false
    window.clearTimeout(this.retry)
    const ws = this.ws
    this.dropSocket()
    ws?.close(1000)
  }

  private async open() {
    if (!this.wanted || this.ws) return
    // The app has no cookie on the socket: its media token goes in the URL.
    if (IS_REMOTE && !(await ensureMediaToken())) {
      this.scheduleRetry()
      return
    }
    if (!this.wanted || this.ws) return
    let ws: WebSocket
    try {
      ws = new WebSocket(wsUrl('/ws/connect'))
    } catch {
      this.scheduleRetry()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      const d = describeDevice(platform, navigator.userAgent, navigator.maxTouchPoints ?? 0)
      this.send({
        type: 'hello',
        proto: PROTO,
        conn: this.me.conn,
        device: { id: this.me.device, name: d.name, kind: d.kind },
        caps: d.caps,
      })
    }
    ws.onmessage = (e) => {
      if (this.ws !== ws) return
      this.heardAt = Date.now()
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(String(e.data))
      } catch {
        return
      }
      if (msg && typeof msg === 'object') this.receive(msg)
    }
    ws.onclose = (e) => {
      if (this.ws !== ws) return
      this.dropSocket()
      if (!this.wanted) return
      if (e.code === 4401) {
        // Until signing in again.
        this.wanted = false
        this.onAuthLost?.()
      } else if (e.code === 4403 || e.code === 4409) {
        this.wanted = false
      } else {
        this.scheduleRetry()
      }
    }
  }

  private dropSocket() {
    const ws = this.ws
    this.ws = null
    if (ws) ws.onopen = ws.onmessage = ws.onclose = null
    this.stopBeat?.()
    this.stopBeat = null
    for (const done of this.pending.values()) done({ ok: false, error: 'offline' })
    this.pending.clear()
    if (this.view.live) this.set({ live: false })
    if (ws) this.host?.dropped()
  }

  private scheduleRetry() {
    window.clearTimeout(this.retry)
    this.retry = window.setTimeout(() => void this.open(), backoffMs(this.attempt++))
  }

  private send(msg: Record<string, unknown>): boolean {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify(msg))
    return true
  }

  private ping() {
    this.send({ type: 'ping', t: Date.now() })
  }

  private receive(msg: Record<string, unknown>) {
    switch (msg.type) {
      case 'welcome': {
        this.attempt = 0
        this.seqs.reset()
        this.clock.reset()
        if (typeof msg.now === 'number') this.clock.seed(msg.now, Date.now())
        const active = asActive(msg.active) ?? NO_ACTIVE
        const state = asState(msg.state)
        if (state) this.seqs.accept(state.device, state.conn, msg.state && (msg.state as { seq?: unknown }).seq)
        this.set({ live: true, devices: this.devicesOf(msg.devices), active, state: active.device ? state : null })
        this.ping()
        window.setTimeout(() => this.ping(), 300)
        window.setTimeout(() => this.ping(), 600)
        this.stopBeat?.()
        this.stopBeat = every(PING_MS, () => {
          if (Date.now() - this.heardAt > DEAD_MS) {
            const ws = this.ws
            this.dropSocket()
            ws?.close()
            this.scheduleRetry()
            return
          }
          this.ping()
        })
        const owed = this.claimOwed
        this.claimOwed = false
        this.host?.welcomed(active, owed)
        return
      }
      case 'pong':
        if (typeof msg.t === 'number' && typeof msg.now === 'number') this.clock.pong(msg.t, msg.now, Date.now())
        return
      case 'devices': {
        this.set({ devices: this.devicesOf(msg.devices) })
        const active = asActive(msg.active)
        if (active) this.setActive(active)
        return
      }
      case 'active': {
        const active = asActive(msg)
        if (active) this.setActive(active)
        return
      }
      case 'state': {
        const state = asState(msg)
        if (!state || !this.seqs.accept(state.device, state.conn, msg.seq)) return
        this.set({ state })
        return
      }
      case 'ack': {
        const done = typeof msg.id === 'string' ? this.pending.get(msg.id) : undefined
        if (!done) return
        this.pending.delete(msg.id as string)
        done(msg.ok === true ? { ok: true } : { ok: false, error: typeof msg.error === 'string' ? msg.error : 'failed' })
        return
      }
      case 'cmd':
        void this.runCommand(msg)
        return
      case 'handoff_req': {
        if (typeof msg.xfer !== 'string') return
        const snapshot = this.host?.handoff(msg.xfer)
        this.send(
          snapshot
            ? { type: 'handoff', xfer: msg.xfer, snapshot }
            : { type: 'handoff', xfer: msg.xfer, ok: false, error: 'nothing_loaded' },
        )
        return
      }
      case 'prepare': {
        const xfer = msg.xfer
        if (typeof xfer !== 'string') return
        const host = this.host
        const ready: Promise<Ack | null> = host
          ? host.prepare(xfer, msg.snapshot, msg.play === true)
          : Promise.resolve({ ok: false, error: 'unsupported' })
        void ready.then((a) => {
          if (a) this.send(a.ok ? { type: 'ready', xfer } : { type: 'ready', xfer, ok: false, error: a.error })
        })
        return
      }
      case 'switch':
        if (typeof msg.xfer === 'string' && typeof msg.at === 'number') this.host?.switchAt(msg.xfer, msg.at)
        return
      case 'abort':
        if (typeof msg.xfer === 'string') this.host?.abort(msg.xfer)
        return
    }
  }

  private devicesOf(x: unknown): ConnectDevice[] {
    if (!Array.isArray(x)) return this.view.devices
    return x.map(asDevice).filter((d): d is ConnectDevice => d !== null)
  }

  private setActive(active: Active) {
    if (active.device === this.me.device && active.conn === this.me.conn) this.claimOwed = false
    const previous = this.view.active
    if (sameActive(active, previous)) return
    // The last state stays on screen while the device it came from was the
    // one playing (a transfer, until the new one speaks); anything older is
    // another moment's.
    const state = this.view.state
    const keep = !!state && !!active.device && state.device === previous.device
    this.set({ active, state: keep ? state : null })
    this.host?.activeChanged(active, previous)
  }

  private async runCommand(msg: Record<string, unknown>) {
    const id = msg.id
    if (typeof id !== 'string' || typeof msg.action !== 'string') return
    const arg = msg.arg && typeof msg.arg === 'object' ? (msg.arg as Record<string, unknown>) : {}
    let ack: Ack
    try {
      ack = this.host ? await this.host.command(msg.action, arg) : { ok: false, error: 'unsupported' }
    } catch {
      ack = { ok: false, error: 'bad_arg' }
    }
    this.send(ack.ok ? { type: 'ack', id, ok: true } : { type: 'ack', id, ok: false, error: ack.error ?? 'failed' })
  }

  private request(msg: Record<string, unknown>, ms: number): Promise<Ack> {
    const id = newId()
    if (!this.view.live || !this.send({ ...msg, id })) return Promise.resolve({ ok: false, error: 'offline' })
    return new Promise((resolve) => {
      this.pending.set(id, resolve)
      window.setTimeout(() => {
        if (!this.pending.delete(id)) return
        resolve({ ok: false, error: 'timeout' })
      }, ms)
    })
  }

  /** Playback starts here because of something done here: this plays now. */
  claim() {
    if (!this.wanted || this.isPrimary()) return
    // Owed until the server names this connection: a socket that died while
    // the app was frozen in the background still looks open, and what goes
    // out on it is lost. Android: the car plays there with the app in the
    // background.
    if (platform === 'android') this.claimOwed = true
    if (this.view.live) this.send({ type: 'claim' })
  }

  /** Nothing loaded here any more. */
  release() {
    if (this.isPrimary()) this.send({ type: 'release' })
  }

  sendState(s: PlayerState) {
    if (!this.isPrimary()) return
    const track = s.track && {
      video_id: s.track.video_id,
      codec: s.track.codec,
      bitrate: s.track.bitrate,
      title: s.track.title,
      artist: s.track.artist,
      album: s.track.album ?? null,
      duration_sec: s.track.duration_sec,
      thumbnail_url: s.track.thumbnail_url,
    }
    this.seq += 1
    this.send({ type: 'state', seq: this.seq, ...s, track })
  }

  command(to: string, action: string, arg?: Record<string, unknown>): Promise<Ack> {
    return this.request({ type: 'cmd', to, action, ...(arg ? { arg } : {}) }, COMMAND_MS)
  }

  /** Move playback to `to`; `play` null keeps what the source was doing. */
  transfer(to: string, play: boolean | null = null): Promise<Ack> {
    return this.request({ type: 'transfer', to, play }, TRANSFER_MS)
  }
}

export const connect = new ConnectClient()

export function useConnect(): ConnectView {
  return useSyncExternalStore(connect.subscribe, connect.getView)
}
