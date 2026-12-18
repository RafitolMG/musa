/**
 * Who this device and this connection are (docs/CONNECT.md, "Terms"). No app
 * imports, so the naming can be tested on plain Node.
 */

export type DeviceKind = 'web' | 'android' | 'ios' | 'desktop'
export type Caps = { volume: boolean; transfer: boolean }

const DEVICE_KEY = 'musa.device'
const CONN_KEY = 'musa.conn'

export function newId(): string {
  // randomUUID only exists in secure contexts: not on http://<LAN address>.
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** One per browser (or app install), shared by every tab. */
export function deviceId(store: Store): string {
  try {
    const saved = store.getItem(DEVICE_KEY)
    if (saved) return saved
    const id = newId()
    store.setItem(DEVICE_KEY, id)
    return id
  } catch {
    return newId()
  }
}

/** This tab's connection, and the last state number it sent, if a reload of
 *  it left them. Taken out of storage while the tab lives: a duplicated tab
 *  copies sessionStorage, and two sockets on one conn close each other. */
export function takeTabConn(store: Store): { id: string; seq: number } {
  try {
    const raw = store.getItem(CONN_KEY)
    store.removeItem(CONN_KEY)
    const v = raw ? (JSON.parse(raw) as { id?: unknown; seq?: unknown }) : null
    if (v && typeof v.id === 'string' && v.id) {
      return { id: v.id, seq: typeof v.seq === 'number' && Number.isFinite(v.seq) ? v.seq : 0 }
    }
  } catch {
    /* storage off or junk: a new one */
  }
  return { id: newId(), seq: 0 }
}

/** For the reload: written as the page goes away. */
export function keepTabConn(store: Store, id: string, seq: number): void {
  try {
    store.setItem(CONN_KEY, JSON.stringify({ id, seq }))
  } catch {
    /* ignore */
  }
}

export function dropTabConn(store: Store): void {
  try {
    store.removeItem(CONN_KEY)
  } catch {
    /* ignore */
  }
}

function osOf(ua: string, touchPoints: number): string {
  if (/Android/.test(ua)) return 'Android'
  if (/iPhone|iPod/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return 'iPad'
  if (/CrOS/.test(ua)) return 'ChromeOS'
  if (/Windows/.test(ua)) return 'Windows'
  if (/Macintosh|Mac OS X/.test(ua)) return 'macOS'
  if (/Linux/.test(ua)) return 'Linux'
  return ''
}

function browserOf(ua: string): string {
  if (/Edg(A|iOS)?\//.test(ua)) return 'Edge'
  if (/OPR\/|Opera/.test(ua)) return 'Opera'
  if (/SamsungBrowser\//.test(ua)) return 'Samsung Internet'
  if (/Firefox\/|FxiOS\//.test(ua)) return 'Firefox'
  if (/Chrome\/|CriOS\/|Chromium\//.test(ua)) return 'Chrome'
  if (/Safari\//.test(ua)) return 'Safari'
  return 'Web'
}

export type Platform = 'web' | 'android' | 'ios'

/** Name, kind and abilities of this device, as `hello` sends them. */
export function describeDevice(
  platform: Platform,
  ua: string,
  touchPoints = 0,
): { name: string; kind: DeviceKind; caps: Caps } {
  const os = osOf(ua, touchPoints)
  // iOS gives the volume to the system: the element ignores it.
  const caps = { volume: os !== 'iPhone' && os !== 'iPad', transfer: true }
  if (platform === 'android') {
    // The WebView's user agent carries the model, unless it's been reduced to "K".
    const model = /Android [^;)]*; ([^;)]+?)(?: Build\/[^;)]*)?[;)]/.exec(ua)?.[1]?.trim()
    return { name: model && model !== 'K' && model !== 'wv' ? model : 'Android', kind: 'android', caps }
  }
  if (platform === 'ios') return { name: os === 'iPad' ? 'iPad' : 'iPhone', kind: 'ios', caps: { ...caps, volume: false } }
  const browser = browserOf(ua)
  return { name: os ? `${browser} · ${os}` : browser, kind: 'web', caps }
}
