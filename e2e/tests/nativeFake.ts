// The phone app's offline downloads, in the browser: the page believes it runs
// in the Capacitor app (a custom platform), and the plugins it needs answer
// from here. Files live in this process, so they outlive a reload as they
// outlive a restart on the phone, and the page reads them back through
// https://<origin>/_capacitor_file_/…, the same shape of URL the app gets there.
// The lock screen and the video's own screen plugin answer too, and a test can
// press their buttons.
import type { Page, Route } from '@playwright/test'
import { crc32, deflateSync } from 'node:zlib'

type StoredFile = { data: Buffer; mtime: number }
type Size = { w: number; h: number }

const ROOT = 'fakefs://data/'
const FILE_PATH = '/_capacitor_file_/'

// i.ytimg.com's frames and their sizes.
const FRAMES: Record<string, Size> = {
  maxresdefault: { w: 1280, h: 720 },
  sddefault: { w: 640, h: 480 },
  hqdefault: { w: 480, h: 360 },
  mqdefault: { w: 320, h: 180 },
  default: { w: 120, h: 90 },
}

export type NativeCall = { plugin: string; method: string; options: Record<string, unknown> }

export type NativeFake = {
  /** Files by their path in the app's data directory (`offline/…`). */
  files: Map<string, StoredFile>
  /** Remote images asked for through FileTransfer, in order. */
  imageRequests: string[]
  /** What the app last put on the lock screen / notification. */
  sessionArt: () => string | null
  /** Cookies the app took out of its own jar (CapacitorCookies), by name. */
  cookiesDeleted: string[]
  /** Hold the transfers whose URL contains this for so long. */
  delay: (urlPart: string, ms: number) => void
  /** Answer the remote images whose URL contains this with an HTTP error, as
   *  i.ytimg.com does for a frame size a video lacks (404) or Google after a
   *  burst (429). Null takes the refusal back. */
  refuse: (urlPart: string, status: number | null) => void
  /** The connection goes: the API and anything remote fail, as on a phone in
   *  flight mode, while the app's own files still load. A reload after it is
   *  a start with no connection. */
  goOffline: () => Promise<void>
  /** What the page asked of MediaSession and VideoScreen, in order. */
  calls: NativeCall[]
  /** The lock screen, the notification or a media key: false when nobody
   *  handles `action`. */
  mediaAction: (action: string, details?: Record<string, unknown>) => Promise<boolean>
  /** The app's window goes into picture in picture, or out of it. */
  pip: (e: { active: boolean; closed?: boolean }) => Promise<void>
}

function png({ w, h }: Size, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const row = Buffer.alloc(1 + w * 3)
  for (let x = 0; x < w; x++) row.set(rgb, 1 + x * 3)
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** The size of the remote image at `url`: YouTube's frame by its name, a
 *  square for YT Music's art. */
function remoteSize(url: URL): Size {
  const frame = url.pathname.match(/\/vi\/[^/]+\/([a-z]+)\.jpg$/)?.[1]
  if (frame && FRAMES[frame]) return FRAMES[frame]
  const side = Number(url.href.match(/=w(\d+)-h\d+/)?.[1] ?? 544)
  return { w: side, h: side }
}

const colorOf = (s: string): [number, number, number] => {
  const n = crc32(s) >>> 0
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]
}

const fail = (code: string, message: string, extra: object = {}) => ({ __error: { code, message, ...extra } })

/** Run the page as the phone app with its downloads in `fake.files`. Call
 *  before the first navigation. */
export async function fakeNative(page: Page, platform: 'android' | 'ios' = 'android'): Promise<NativeFake> {
  const files = new Map<string, StoredFile>()
  const dirs = new Set<string>()
  const imageRequests: string[] = []
  const cookiesDeleted: string[] = []
  const delays: [string, number][] = []
  const refusals = new Map<string, number>()
  let offline = false
  let art: string | null = null
  const calls: NativeCall[] = []

  const rel = (p: string) => (p.startsWith(ROOT) ? p.slice(ROOT.length) : p).replace(/^\/+/, '')
  const put = (path: string, data: Buffer) => files.set(path, { data, mtime: Date.now() })
  const info = (path: string, f: StoredFile) => ({
    name: path.split('/').pop(),
    type: 'file',
    size: f.data.length,
    mtime: f.mtime,
    ctime: f.mtime,
    uri: ROOT + path,
  })

  async function download(url: string, target: string) {
    if (offline) return fail('OS-PLUG-FLTR-0008', 'Failed to connect to server')
    const wait = delays.find(([part]) => url.includes(part))?.[1]
    if (wait) await new Promise((r) => setTimeout(r, wait))
    const u = new URL(url, page.url())
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      imageRequests.push(url)
      const refused = [...refusals].find(([part]) => url.includes(part))?.[1]
      if (refused) return fail('OS-PLUG-FLTR-0010', `HTTP ${refused}`, { httpStatus: refused, data: { httpStatus: refused } })
      put(target, png(remoteSize(u), colorOf(url)))
      return { path: ROOT + target }
    }
    const res = await page.request.get(u.href)
    if (!res.ok()) return fail('OS-PLUG-FLTR-0010', `HTTP ${res.status()}`, { httpStatus: res.status(), data: { httpStatus: res.status() } })
    put(target, await res.body())
    return { path: ROOT + target }
  }

  async function native(plugin: string, method: string, o: Record<string, unknown>): Promise<unknown> {
    if (plugin === 'MediaSession' || plugin === 'VideoScreen') calls.push({ plugin, method, options: o })
    if (plugin === 'VideoScreen') {
      if (method === 'pipInfo') return { available: true }
      if (method === 'enterPip') return { entered: true }
      return undefined
    }
    if (plugin === 'MediaSession') {
      if (method === 'setMetadata') {
        const list = (o.artwork as { src: string }[] | undefined) ?? []
        art = list[0]?.src ?? null
      }
      return method === 'carCanLaunch' ? { allowed: true } : undefined
    }
    if (plugin === 'AppUpdater') return undefined
    // The app's jar is the browser's here.
    if (plugin === 'CapacitorCookies') {
      if (method === 'deleteCookie') {
        cookiesDeleted.push(String(o.key))
        await page.context().clearCookies({ name: String(o.key) })
      }
      return undefined
    }
    if (plugin === 'FileTransfer') {
      if (method === 'downloadFile') return download(String(o.url), rel(String(o.path)))
      return undefined
    }
    if (plugin !== 'Filesystem') return fail('UNIMPLEMENTED', `${plugin}.${method}`)
    const path = rel(String(o.path ?? ''))
    switch (method) {
      case 'mkdir':
        dirs.add(path)
        return undefined
      case 'getUri':
        return { uri: ROOT + path }
      case 'writeFile': {
        const data = String(o.data)
        put(path, o.encoding ? Buffer.from(data, 'utf8') : Buffer.from(data, 'base64'))
        return { uri: ROOT + path }
      }
      case 'readFile': {
        const f = files.get(path)
        if (!f) return fail('OS-PLUG-FILE-0008', 'File does not exist')
        return { data: o.encoding ? f.data.toString('utf8') : f.data.toString('base64') }
      }
      case 'deleteFile':
        if (!files.delete(path)) return fail('OS-PLUG-FILE-0008', 'File does not exist')
        return undefined
      case 'rename': {
        const from = rel(String(o.from))
        const f = files.get(from)
        if (!f) return fail('OS-PLUG-FILE-0008', 'File does not exist')
        files.delete(from)
        files.set(rel(String(o.to)), f)
        return undefined
      }
      case 'stat': {
        const f = files.get(path)
        if (!f) return fail('OS-PLUG-FILE-0008', 'File does not exist')
        return info(path, f)
      }
      case 'readdir': {
        if (!dirs.has(path)) return fail('OS-PLUG-FILE-0008', 'Directory does not exist')
        const prefix = `${path}/`
        return {
          files: [...files.entries()]
            .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
            .map(([p, f]) => info(p, f)),
        }
      }
      default:
        return fail('UNIMPLEMENTED', `Filesystem.${method}`)
    }
  }

  await page.exposeFunction('__musaNative', native)
  await page.addInitScript(
    ({ platform, root, filePath }) => {
      const promise = (names: string[]) => names.map((name) => ({ name, rtype: 'promise' }))
      const call = (window as unknown as { __musaNative: (p: string, m: string, o: unknown) => Promise<unknown> }).__musaNative
      type Callback = (data: unknown) => void
      // What native code would call back: listeners and the media buttons.
      const listeners = new Map<string, { plugin: string; event: string; cb: Callback }>()
      const actions = new Map<string, Callback>()
      let ids = 0
      Object.assign(window, {
        __musaFire: (plugin: string, event: string, data: unknown) => {
          for (const l of [...listeners.values()]) if (l.plugin === plugin && l.event === event) l.cb(data)
        },
        __musaAction: (action: string, details: object) => {
          const cb = actions.get(action)
          cb?.({ action, ...details })
          return !!cb
        },
      })
      ;(window as unknown as Record<string, unknown>).CapacitorCustomPlatform = { name: platform, plugins: {} }
      ;(window as unknown as Record<string, unknown>).Capacitor = {
        PluginHeaders: [
          { name: 'Filesystem', methods: promise(['mkdir', 'getUri', 'readFile', 'writeFile', 'deleteFile', 'rename', 'readdir', 'stat']) },
          { name: 'FileTransfer', methods: [...promise(['downloadFile', 'removeAllListeners']), { name: 'addListener', rtype: 'callback' }] },
          { name: 'AppUpdater', methods: [...promise(['download', 'install', 'removeAllListeners']), { name: 'addListener', rtype: 'callback' }] },
          { name: 'CapacitorCookies', methods: promise(['getCookies', 'setCookie', 'deleteCookie', 'clearCookies', 'clearAllCookies']) },
          {
            name: 'VideoScreen',
            methods: [
              ...promise(['enter', 'exit', 'pipInfo', 'setPlaying', 'enterPip', 'removeListener', 'removeAllListeners']),
              { name: 'addListener', rtype: 'callback' },
            ],
          },
          {
            name: 'MediaSession',
            methods: [
              ...promise([
                'setMetadata', 'setPlaybackState', 'playFailed', 'browseChanged', 'clearBrowse', 'reset', 'setPositionState',
                'removeActionHandler', 'setQueue', 'browseResult', 'cacheBrowse', 'carCanLaunch', 'openCarLaunchSettings',
                'removeListener', 'removeAllListeners',
              ]),
              { name: 'setActionHandler', rtype: 'callback' },
              { name: 'addListener', rtype: 'callback' },
            ],
          },
        ],
        nativePromise: (plugin: string, method: string, options: Record<string, unknown> | undefined) => {
          if (method === 'removeListener') listeners.delete(String(options?.callbackId))
          if (method === 'removeAllListeners') for (const [id, l] of listeners) if (l.plugin === plugin) listeners.delete(id)
          if (plugin === 'MediaSession' && method === 'removeActionHandler') actions.delete(String(options?.action))
          return call(plugin, method, options ?? {}).then((r) => {
            if (r && typeof r === 'object' && '__error' in r) throw (r as { __error: unknown }).__error
            return r
          })
        },
        nativeCallback: (plugin: string, method: string, options: Record<string, unknown> | undefined, cb: Callback) => {
          const id = `cb-${++ids}`
          if (method === 'addListener') listeners.set(id, { plugin, event: String(options?.eventName), cb })
          if (plugin === 'MediaSession' && method === 'setActionHandler') {
            actions.set(String(options?.action), cb)
            void call(plugin, method, options ?? {})
          }
          return id
        },
        convertFileSrc: (p: string) => (p.startsWith(root) ? `${location.origin}${filePath}${p.slice(root.length)}` : p),
      }
    },
    { platform, root: ROOT, filePath: FILE_PATH },
  )

  const serve = async (route: Route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname.slice(FILE_PATH.length))
    const f = files.get(path)
    if (!f) return route.fulfill({ status: 404, body: '' })
    const type = /\.(jpg|png)$/.test(path) ? 'image/png' : /\.m4a$/.test(path) ? 'audio/mp4' : 'audio/mpeg'
    return route.fulfill({ status: 200, body: f.data, contentType: type })
  }
  await page.route((url) => url.pathname.startsWith(FILE_PATH), serve)

  return {
    files,
    imageRequests,
    sessionArt: () => art,
    cookiesDeleted,
    calls,
    mediaAction: (action, details = {}) =>
      page.evaluate(([a, d]) => (window as unknown as { __musaAction: (a: string, d: object) => boolean }).__musaAction(a, d), [action, details] as const),
    pip: (e) =>
      page.evaluate(
        (e) => (window as unknown as { __musaFire: (p: string, ev: string, d: unknown) => void }).__musaFire('VideoScreen', 'pip', e),
        { active: e.active, closed: !!e.closed },
      ),
    delay: (part, ms) => delays.push([part, ms]),
    refuse: (part, status) => (status === null ? refusals.delete(part) : refusals.set(part, status)),
    goOffline: async () => {
      offline = true
      await page.route(
        (url) => url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/') || !/^(127\.0\.0\.1|localhost)$/.test(url.hostname),
        (route) => route.abort('internetdisconnected'),
      )
      const flightMode = () => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
      // A start with no connection: the page never hears it go.
      await page.addInitScript(flightMode)
      await page.evaluate(flightMode)
      await page.evaluate(() => window.dispatchEvent(new Event('offline')))
    },
  }
}
