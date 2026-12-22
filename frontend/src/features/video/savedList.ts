/**
 * The list of videos this app saved to the device (Library › Videos), as kept
 * in local storage, one per account. Only the list's rules live here, so they can be tested on
 * plain Node; reading and checking the files is in savedVideos.ts.
 */

/** Where the file is. Android: the DownloadManager download that wrote it,
 *  and once it's finished the content:// URI to read it through. iOS: its
 *  name in the app's Documents folder, whose absolute path changes with every
 *  app update. */
export type SavedFile =
  | { platform: 'android'; id: number; uri?: string }
  | { platform: 'ios'; path: string }

export type SavedVideo = {
  /** The list's own id, for the player's route. */
  id: string
  video_id: string
  title: string
  channel: string | null
  thumbnail: string | null
  duration_sec: number | null
  filename: string
  file: SavedFile
  size: number | null
  /** ISO 8601. */
  saved_at: string
}

/** What a look at the file found. */
export type FileCheck =
  | { state: 'done'; uri?: string; size?: number | null }
  | { state: 'running'; pct: number }
  | { state: 'gone' }

export const SAVED_MAX = 500

/** Where the list was kept, one for the device, before it was per account. */
export const SHARED_KEY = 'ytdl.videos.saved'

/** Where an account's list is kept. */
export const savedKey = (user: string) => `${SHARED_KEY}.${encodeURIComponent(user)}`

/** The account's stored list. The one from before the lists were per account
 *  is the first account's to sign in (`shared`: to move it to theirs). */
export function storedFor(read: (key: string) => string | null, user: string): { raw: string | null; shared: boolean } {
  const own = read(savedKey(user))
  if (own !== null) return { raw: own, shared: false }
  const old = read(SHARED_KEY)
  return { raw: old, shared: old !== null }
}

/** The same file, however many times it was recorded. */
export function fileKey(f: SavedFile): string {
  return f.platform === 'android' ? `a:${f.id}` : `i:${f.path}`
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const optStr = (v: unknown): v is string | null => v === null || typeof v === 'string'
const optNum = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v))

function validFile(f: unknown): f is SavedFile {
  if (!f || typeof f !== 'object') return false
  const o = f as Record<string, unknown>
  if (o.platform === 'android') return typeof o.id === 'number' && Number.isFinite(o.id) && (o.uri === undefined || str(o.uri))
  if (o.platform === 'ios') return str(o.path)
  return false
}

function valid(v: unknown): v is SavedVideo {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    str(o.id) &&
    str(o.video_id) &&
    str(o.title) &&
    optStr(o.channel) &&
    optStr(o.thumbnail) &&
    optNum(o.duration_sec) &&
    str(o.filename) &&
    validFile(o.file) &&
    optNum(o.size) &&
    str(o.saved_at)
  )
}

/** The stored list, newest first. Whatever can't be read is left out rather
 *  than taking the rest down with it. */
export function parseSaved(raw: string | null): SavedVideo[] {
  if (!raw) return []
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return []
  }
  return Array.isArray(data) ? newestFirst(data.filter(valid)) : []
}

export function newestFirst(list: readonly SavedVideo[]): SavedVideo[] {
  return [...list].sort((a, b) => b.saved_at.localeCompare(a.saved_at))
}

/** The list with `entry` on top. A file recorded before is replaced, and the
 *  oldest go past `max`. */
export function addSaved(list: readonly SavedVideo[], entry: SavedVideo, max = SAVED_MAX): SavedVideo[] {
  const key = fileKey(entry.file)
  return [entry, ...list.filter((v) => fileKey(v.file) !== key && v.id !== entry.id)].slice(0, max)
}

export function removeSaved(list: readonly SavedVideo[], id: string): SavedVideo[] {
  return list.filter((v) => v.id !== id)
}

/** The list after looking at the files (by entry id): the gone ones dropped,
 *  what was learnt about the rest kept. The same array when nothing changed. */
export function applyChecks(list: SavedVideo[], checks: ReadonlyMap<string, FileCheck>): SavedVideo[] {
  let changed = false
  const out: SavedVideo[] = []
  for (const v of list) {
    const c = checks.get(v.id)
    if (c?.state === 'gone') {
      changed = true
      continue
    }
    if (c?.state === 'done') {
      let next = v
      if (c.size != null && c.size !== v.size) next = { ...next, size: c.size }
      if (c.uri && next.file.platform === 'android' && next.file.uri !== c.uri) next = { ...next, file: { ...next.file, uri: c.uri } }
      if (next !== v) changed = true
      out.push(next)
      continue
    }
    out.push(v)
  }
  return changed ? out : list
}
