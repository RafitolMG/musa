/**
 * What the offline manifest means, apart from the filesystem and React so it
 * can be tested on plain Node. No app imports here.
 */

export const ROOT = 'offline'
export const MANIFEST = `${ROOT}/manifest.json`
/** Written first and then renamed over MANIFEST, so a write cut short never
 *  leaves the only copy half-written. */
export const MANIFEST_NEXT = `${ROOT}/manifest.json.next`
/** Where an unreadable manifest is moved aside instead of being overwritten,
 *  one per time it happened so a second one doesn't replace the first. */
export function brokenCopy(at: number): string {
  return `${ROOT}/manifest.json.${at}.broken`
}

export const isBrokenCopy = (name: string) => /^manifest\.json\.(\d+\.)?broken$/.test(name)

/** One downloaded track, with everything needed to rebuild a queue item offline
 *  and to reference-count it across the collections that pulled it in. */
export type ManifestEntry = {
  video_id: string
  codec: string
  bitrate: string
  title: string | null
  artist: string | null
  /** Missing on the downloads made before they were kept. */
  album?: string | null
  album_artist?: string | null
  release_year?: number | null
  duration_sec: number | null
  thumbnail_url: string | null
  source_url: string
  /** Relative paths under the app's data directory; URLs are recomputed on load. */
  audioFile: string
  coverFile: string | null
  /** The cover was looked at and there's no bigger frame to fetch for it (see
   *  coverRefresh). Missing on downloads nobody looked at yet. */
  coverChecked?: boolean
  bytes: number
  /** Keys (see collectionKey) of the collections this track was downloaded
   *  for; the file is removed when none is left. */
  playlistIds: string[]
}

/** A downloaded playlist or album. `user` and `id` are missing on the ones
 *  saved before downloads belonged to an account. `order`: its songs (see
 *  trackKey) in the order of the list, missing on the ones saved before it was
 *  kept. */
export type CollectionMeta = {
  name: string
  user?: string
  id?: string
  order?: string[]
  /** The playlist's own cover as the server gave it, null when it has none.
   *  Missing when nobody looked yet: saved before these were kept, or its file
   *  went missing. */
  coverUrl?: string | null
  /** Where that cover is saved; null when the server had no such file. */
  coverFile?: string | null
  /** An album's id on YouTube Music, for finding its copy from /albums/:id,
   *  where neither its title nor its artist is known with no connection. */
  ytmId?: string
  /** Saved whole: every song of the list was saved the last time it was asked
   *  for, so the songs added to it later are saved too. False after a save
   *  that left some out; missing on the copies saved before this was kept. */
  whole?: boolean
}

export type Manifest = {
  tracks: ManifestEntry[]
  playlists: Record<string, CollectionMeta>
}

export function emptyManifest(): Manifest {
  return { tracks: [], playlists: {} }
}

const isEntry = (e: unknown): e is ManifestEntry =>
  !!e &&
  typeof e === 'object' &&
  typeof (e as ManifestEntry).video_id === 'string' &&
  typeof (e as ManifestEntry).audioFile === 'string' &&
  Array.isArray((e as ManifestEntry).playlistIds)

/** The manifest in `text`, or null when it isn't a whole one. */
export function parseManifest(text: string): Manifest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const { tracks, playlists } = parsed as { tracks?: unknown; playlists?: unknown }
  return {
    tracks: Array.isArray(tracks) ? tracks.filter(isEntry) : [],
    playlists: playlists && typeof playlists === 'object' && !Array.isArray(playlists) ? (playlists as Manifest['playlists']) : {},
  }
}

/** Add what a copy set aside lists to `into`. Adding the same copy twice
 *  changes nothing. */
export function mergeManifest(into: Manifest, from: Manifest): void {
  for (const [key, meta] of Object.entries(from.playlists)) into.playlists[key] ??= meta
  const have = new Map(into.tracks.map((e) => [trackKey(e.video_id, e.codec, e.bitrate), e]))
  for (const e of from.tracks) {
    const same = have.get(trackKey(e.video_id, e.codec, e.bitrate))
    if (same) {
      same.playlistIds = [...new Set([...same.playlistIds, ...e.playlistIds])]
    } else {
      into.tracks.push(e)
      have.set(trackKey(e.video_id, e.codec, e.bitrate), e)
    }
  }
}

// ── File names ───────────────────────────────────────────────────────────────

function safe(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_')
}

// The extension has to match the container: iOS plays a local file by what its
// name says it is.
const AUDIO_EXT: Record<string, string> = { mp3: 'mp3', m4a: 'm4a', flac: 'flac' }

export function audioRel(videoId: string, codec: string, bitrate: string): string {
  return `${ROOT}/${safe(videoId)}__${safe(codec)}__${safe(bitrate)}.${AUDIO_EXT[codec] ?? 'mp3'}`
}

export function coverRel(videoId: string): string {
  return `${ROOT}/${safe(videoId)}.jpg`
}

/** A bigger cover that replaces the one saved with the download. A name of its
 *  own: the old file stays what the manifest on disk points at until the new
 *  one is saved, and nothing that cached the old image by its URL (the
 *  WebView, Android Auto's covers) keeps showing it. */
export function refreshedCoverRel(videoId: string, at: number): string {
  return `${ROOT}/${safe(videoId)}__${at.toString(36)}.jpg`
}

/** A playlist's own cover. Named after the collection, so two accounts that
 *  saved the same list each keep their own, and after the time, so a new
 *  cover never takes the name the WebView may have cached the old one under. */
export function listCoverRel(key: string, at: number): string {
  return `${ROOT}/list__${safe(key)}__${at.toString(36)}.jpg`
}

export function basename(relPath: string): string {
  return relPath.split('/').pop() ?? relPath
}

/** Names of the audio and cover files this module writes. Anything else in the
 *  directory (the manifest and its copies) is never treated as a leftover. */
const OWN_FILE = /^[\w-]+\.(mp3|m4a|flac|jpg)$/

// ── Accounts ─────────────────────────────────────────────────────────────────

/** Manifest key of one account's copy of a collection. Two accounts can both
 *  save `liked`, and neither sees or removes the other's. */
export function collectionKey(user: string, id: string): string {
  return `${encodeURIComponent(user)}/${id}`
}

/** A playlist, which can have a cover of its own: not Liked Songs, nor an
 *  album, whose ids are `liked` and `album:<key>`. */
export function isPlaylist(id: string): boolean {
  return id !== 'liked' && !id.startsWith('album:')
}

/** The ids an album's copy can be under, the one a new copy takes first:
 *  `album:<title>|<first artist>`, the same from the library's album page
 *  and from YouTube Music's, which may credit more artists; then all of them,
 *  as the copies saved before were named. Lowercase and trimmed, as albumKey
 *  in libraryAlbums. */
export function albumCopyIds(title: string, artist: string | null | undefined): string[] {
  const norm = (s: string) => s.trim().toLowerCase()
  const first = norm((artist ?? '').split(',')[0])
  return [...new Set([`album:${norm(title)}|${first}`, `album:${norm(title)}|${norm(artist ?? '')}`])]
}

/** The id `user` saved this album under: the first of `ids` saved, else the
 *  copy saved with its YouTube Music id (`ytmId`). Null when there is none. */
export function albumCopy(m: Manifest, user: string, ids: string[], ytmId?: string | null): string | null {
  const mine = Object.values(m.playlists).filter((c) => c.user === user && c.id)
  const byId = ids.find((id) => mine.some((c) => c.id === id))
  if (byId) return byId
  return (ytmId && mine.find((c) => c.ytmId === ytmId && !isPlaylist(c.id!))?.id) || null
}

export function hasUnowned(m: Manifest): boolean {
  return Object.values(m.playlists).some((c) => !c.user)
}

/** Give the collections saved before downloads were per account to `user`,
 *  the first account signed in since. Returns whether anything changed. */
export function claimUnowned(m: Manifest, user: string): boolean {
  const renamed = new Map<string, string>()
  for (const [key, meta] of Object.entries(m.playlists)) {
    if (meta.user) continue
    const next = collectionKey(user, key)
    renamed.set(key, next)
    delete m.playlists[key]
    m.playlists[next] = { ...meta, user, id: key }
  }
  if (renamed.size === 0) return false
  for (const e of m.tracks) {
    e.playlistIds = [...new Set(e.playlistIds.map((p) => renamed.get(p) ?? p))]
  }
  return true
}

function ownedKeys(m: Manifest, user: string): Set<string> {
  return new Set(Object.entries(m.playlists).flatMap(([k, c]) => (c.user === user ? [k] : [])))
}

/** Every track one of `user`'s collections holds. */
export function userTracks(m: Manifest, user: string): ManifestEntry[] {
  const mine = ownedKeys(m, user)
  return m.tracks.filter((e) => e.playlistIds.some((p) => mine.has(p)))
}

/** A collection's tracks in the order of its list. On disk they are in the
 *  order their transfers ended, and one saved earlier for another list is
 *  wherever it was then. */
export function collectionTracks(m: Manifest, key: string): ManifestEntry[] {
  const tracks = m.tracks.filter((e) => e.playlistIds.includes(key))
  const order = m.playlists[key]?.order
  if (!order) return tracks
  const at = new Map(order.map((k, i) => [k, i]))
  const place = (e: ManifestEntry) => at.get(trackKey(e.video_id, e.codec, e.bitrate)) ?? order.length
  return tracks.sort((a, b) => place(a) - place(b))
}

/** Put the tracks one save added (from `from` on) in the order of its list,
 *  which is the order the downloads show in. */
export function listOrder(m: Manifest, from: number, order: string[]): void {
  const at = new Map(order.map((k, i) => [k, i]))
  const place = (e: ManifestEntry) => at.get(trackKey(e.video_id, e.codec, e.bitrate)) ?? order.length
  m.tracks.push(...m.tracks.splice(from).sort((a, b) => place(a) - place(b)))
}

/** What of a list can be saved: no previews, which aren't in the catalog, and
 *  each song once. An album can list one twice (two of its tracks matched to
 *  the same song by title), and two transfers would write the same file. */
export function saveable<T extends { video_id: string; codec: string; bitrate: string }>(tracks: readonly T[]): T[] {
  const seen = new Set<string>()
  return tracks.filter((t) => {
    const k = trackKey(t.video_id, t.codec, t.bitrate)
    if (t.codec === 'preview' || seen.has(k)) return false
    seen.add(k)
    return true
  })
}

export type UserCollection = { key: string; id: string; name: string; trackCount: number }

export function userCollections(m: Manifest, user: string): UserCollection[] {
  return Object.entries(m.playlists)
    .flatMap(([key, c]) =>
      c.user === user ? [{ key, id: c.id ?? key, name: c.name, trackCount: collectionTracks(m, key).length }] : [],
    )
    .filter((c) => c.trackCount > 0)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Every key `user` owns, for removing all of their downloads. */
export function userKeys(m: Manifest, user: string): string[] {
  return [...ownedKeys(m, user)]
}

/** The keys that aren't `user`'s, including ones a track still refers to
 *  with no collection saved under them. */
export function otherKeys(m: Manifest, user: string): string[] {
  const mine = ownedKeys(m, user)
  const all = new Set([...Object.keys(m.playlists), ...m.tracks.flatMap((e) => e.playlistIds)])
  return [...all].filter((k) => !mine.has(k))
}

/** What the tracks none of `user`'s collections hold take on disk: what
 *  dropping otherKeys frees. */
export function otherBytes(m: Manifest, user: string): number {
  const mine = ownedKeys(m, user)
  return m.tracks.filter((e) => !e.playlistIds.some((p) => mine.has(p))).reduce((n, e) => n + (e.bytes || 0), 0)
}

export const trackKey = (videoId: string, codec: string, bitrate: string) => `${videoId}|${codec}|${bitrate}`

// ── Removing ─────────────────────────────────────────────────────────────────

/** Drop the collections in `keys`. Returns the tracks no collection holds any
 *  more and the files only they used: a cover is per video, so another copy of
 *  the same video can still need it. */
export function dropCollections(m: Manifest, keys: Iterable<string>): { gone: ManifestEntry[]; files: string[] } {
  const drop = new Set(keys)
  const kept: ManifestEntry[] = []
  const gone: ManifestEntry[] = []
  for (const e of m.tracks) {
    const ids = e.playlistIds.filter((p) => !drop.has(p))
    if (ids.length > 0) kept.push({ ...e, playlistIds: ids })
    else gone.push(e)
  }
  const covers = [...drop].map((k) => m.playlists[k]?.coverFile)
  for (const k of drop) delete m.playlists[k]
  m.tracks = kept
  return { gone, files: [...onlyTheirs(gone, kept), ...unusedListCovers(m, covers)] }
}

const filesOf = (e: ManifestEntry) => (e.coverFile ? [e.audioFile, e.coverFile] : [e.audioFile])

/** The files of `gone` none of `kept` uses. */
function onlyTheirs(gone: ManifestEntry[], kept: ManifestEntry[]): string[] {
  const used = new Set(kept.flatMap(filesOf))
  return [...new Set(gone.flatMap(filesOf).filter((f) => !used.has(f)))]
}

/** Of these playlist cover files, the ones no collection in `m` uses. */
function unusedListCovers(m: Manifest, files: (string | null | undefined)[]): string[] {
  const used = new Set(Object.values(m.playlists).flatMap((c) => (c.coverFile ? [c.coverFile] : [])))
  return [...new Set(files.filter((f): f is string => !!f && !used.has(f)))]
}

/** Whether a saved copy is one saved whole (see CollectionMeta.whole). A copy
 *  from before that was kept is, when it holds every song of its order. */
function isWhole(m: Manifest, key: string): boolean {
  const meta = m.playlists[key]
  if (!meta) return false
  if (meta.whole !== undefined) return meta.whole
  const have = new Set(collectionTracks(m, key).map((e) => trackKey(e.video_id, e.codec, e.bitrate)))
  return !!meta.order && meta.order.length > 0 && meta.order.every((k) => have.has(k))
}

export type Mirrored = {
  changed: boolean
  /** The files only the songs taken out used. */
  files: string[]
  /** The songs of the list a copy saved whole doesn't hold yet: to save. */
  missing: string[]
}

/** Bring a saved collection in line with its list as it is now: its name, its
 *  order, and without the songs taken out of the list since (unliked, removed
 *  from the playlist). Songs added to the list aren't fetched here; when the
 *  copy was saved whole they come back as `missing`, for saving it again. A
 *  collection that was never saved is left alone. */
export function mirrorCollection(m: Manifest, key: string, name: string, keys: string[]): Mirrored {
  const meta = m.playlists[key]
  if (!meta) return { changed: false, files: [], missing: [] }
  let changed = false
  // Told before the order changes, which is what an old copy is judged by.
  const whole = isWhole(m, key)
  if (whole && meta.whole === undefined) {
    meta.whole = true
    changed = true
  }
  if (meta.name !== name) {
    meta.name = name
    changed = true
  }
  if (meta.order?.join('\n') !== keys.join('\n')) {
    meta.order = [...keys]
    changed = true
  }
  const want = new Set(keys)
  const held = collectionTracks(m, key)
  const heldKeys = new Set(held.map((e) => trackKey(e.video_id, e.codec, e.bitrate)))
  const missing = whole ? keys.filter((k) => !heldKeys.has(k)) : []
  const out = held.filter((e) => !want.has(trackKey(e.video_id, e.codec, e.bitrate)))
  if (out.length === 0) return { changed, files: [], missing }
  const gone: ManifestEntry[] = []
  for (const e of out) {
    e.playlistIds = e.playlistIds.filter((p) => p !== key)
    if (e.playlistIds.length === 0) gone.push(e)
  }
  m.tracks = m.tracks.filter((e) => !gone.includes(e))
  if (collectionTracks(m, key).length > 0) return { changed: true, files: onlyTheirs(gone, m.tracks), missing }
  delete m.playlists[key]
  return { changed: true, files: [...onlyTheirs(gone, m.tracks), ...unusedListCovers(m, [meta.coverFile])], missing: [] }
}

/** What a song's row from the server says about it. A field left out isn't
 *  known there, and stays as saved. */
export type TrackFacts = {
  video_id: string
  codec: string
  bitrate: string
  title?: string | null
  artist?: string | null
  album?: string | null
  album_artist?: string | null
  release_year?: number | null
  duration_sec?: number | null
}

const FACTS = ['title', 'artist', 'album', 'album_artist', 'release_year', 'duration_sec'] as const

/** Bring what the saved songs say (title, artist, album, its artist, year and
 *  length) in line with the rows the server gives now: an artist corrected,
 *  an album filled in later. Returns whether anything changed. */
export function refreshFacts(m: Manifest, rows: readonly TrackFacts[]): boolean {
  const byKey = new Map(rows.map((r) => [trackKey(r.video_id, r.codec, r.bitrate), r]))
  let changed = false
  for (const e of m.tracks) {
    const r = byKey.get(trackKey(e.video_id, e.codec, e.bitrate))
    if (!r) continue
    for (const f of FACTS) {
      const v = r[f]
      if (v === undefined || e[f] === v) continue
      ;(e as Record<(typeof FACTS)[number], unknown>)[f] = v
      changed = true
    }
  }
  return changed
}

// ── A playlist's own cover ───────────────────────────────────────────────────

/** Whether a saved playlist's cover has to change to `url`, its own cover as
 *  the server has it now (null: it has none). Not when it isn't saved. */
export function listCoverStale(m: Manifest, key: string, url: string | null): boolean {
  const meta = m.playlists[key]
  return !!meta && meta.coverUrl !== url
}

/** `user`'s saved playlists whose cover nobody looked at yet. Not one left
 *  without songs (a removal stopped half-way), which doesn't show. */
export function listCoversDue(m: Manifest, user: string): string[] {
  const held = new Set(m.tracks.flatMap((e) => e.playlistIds))
  return Object.entries(m.playlists).flatMap(([key, c]) =>
    c.user === user && c.coverUrl === undefined && isPlaylist(c.id ?? key) && held.has(key) ? [key] : [],
  )
}

/** A cover fetched for a saved playlist: `file` is where it was saved, null
 *  when the server had no such file or the list has no cover. */
export type ListCoverResult = { key: string; url: string | null; file: string | null }

/** Record what was fetched. A result the collection no longer wants (removed,
 *  or brought up to date by another fetch meanwhile) is dropped. Returns
 *  whether anything changed and the files no collection uses any more, to
 *  delete once the manifest is saved: the covers replaced, and the new ones
 *  nobody took. */
export function applyListCovers(m: Manifest, results: ListCoverResult[]): { changed: boolean; files: string[] } {
  const touched: (string | null | undefined)[] = []
  let changed = false
  for (const r of results) {
    touched.push(r.file)
    if (!listCoverStale(m, r.key, r.url)) continue
    const meta = m.playlists[r.key]
    touched.push(meta.coverFile)
    meta.coverUrl = r.url
    meta.coverFile = r.file
    changed = true
  }
  return { changed, files: unusedListCovers(m, touched) }
}

// ── Reconciling with the disk ────────────────────────────────────────────────

export type FileStat = { name: string; mtime: number | null; size?: number | null }

/** Whether this entry's audio is stored under an old name (`.mp3` was used
 *  for every codec). */
export function isMisnamed(e: ManifestEntry): boolean {
  return e.audioFile !== audioRel(e.video_id, e.codec, e.bitrate)
}

/** The entries whose audio is stored under an old name and the name it should
 *  have. */
export function misnamed(m: Manifest): { entry: ManifestEntry; to: string }[] {
  return m.tracks.flatMap((entry) =>
    isMisnamed(entry) ? [{ entry, to: audioRel(entry.video_id, entry.codec, entry.bitrate) }] : [],
  )
}

/** Point the entries whose file already has its new name (a start stopped
 *  between renaming it and saving the manifest) at that name. Returns whether
 *  anything changed. */
export function adoptRenamed(m: Manifest, files: FileStat[]): boolean {
  const names = new Set(files.map((f) => f.name))
  let changed = false
  for (const { entry, to } of misnamed(m)) {
    if (!names.has(basename(to))) continue
    entry.audioFile = to
    changed = true
  }
  return changed
}

/** Drop the entries whose audio isn't on disk (the app was stopped between
 *  deleting a removed collection's files and saving the manifest), and covers
 *  that are gone. A playlist's own cover that is gone is fetched again (see
 *  listCoversDue). Returns whether anything changed. */
export function pruneMissing(m: Manifest, files: FileStat[]): boolean {
  const names = new Set(files.map((f) => f.name))
  let changed = false
  for (const c of Object.values(m.playlists)) {
    if (!c.coverFile || names.has(basename(c.coverFile))) continue
    delete c.coverUrl
    delete c.coverFile
    changed = true
  }
  m.tracks = m.tracks.filter((e) => {
    if (names.has(basename(e.audioFile))) {
      if (e.coverFile && !names.has(basename(e.coverFile))) {
        e.coverFile = null
        changed = true
      }
      return true
    }
    changed = true
    return false
  })
  return changed
}

// The manifest is saved every few tracks; a track whose audio landed just
// before a save can still be recorded after it.
const SAVE_SLACK_MS = 60_000

/** Files a download left behind without recording them: a track written after
 *  the manifest was last saved, the app stopped before the next save. Only
 *  those are leftovers. An older file nobody references may belong to a
 *  manifest that was lost, so it is kept: a missing, empty or unreadable
 *  manifest must never cost the downloads. */
export function leftovers(files: FileStat[], m: Manifest, savedAt: number): string[] {
  const keep = referenced(m)
  return files
    .filter((f) => OWN_FILE.test(f.name) && !keep.has(f.name) && f.mtime !== null && f.mtime >= savedAt - SAVE_SLACK_MS)
    .map((f) => `${ROOT}/${f.name}`)
}

function referenced(m: Manifest): Set<string> {
  const names = new Set<string>()
  for (const e of m.tracks) {
    names.add(basename(e.audioFile))
    if (e.coverFile) names.add(basename(e.coverFile))
  }
  for (const c of Object.values(m.playlists)) if (c.coverFile) names.add(basename(c.coverFile))
  return names
}

/** Our files no download refers to, however old, and the copies of the
 *  manifest that couldn't be read back: what a lost manifest listed. Only
 *  removed when the user asks, since nothing tells them from a download.
 *  With `since`, not the files written from then on: a cover being swapped
 *  for a bigger one is on disk before the manifest names it (see
 *  coverRefresh), and the next start cleans up any that never make it. */
export function unusedFiles(files: FileStat[], m: Manifest, since?: number): { paths: string[]; bytes: number } {
  const keep = referenced(m)
  const fresh = (f: FileStat) => since !== undefined && f.mtime !== null && f.mtime >= since
  const unused = files.filter((f) => !fresh(f) && ((OWN_FILE.test(f.name) && !keep.has(f.name)) || isBrokenCopy(f.name)))
  return { paths: unused.map((f) => `${ROOT}/${f.name}`), bytes: unused.reduce((n, f) => n + (f.size ?? 0), 0) }
}

// ── Errors ───────────────────────────────────────────────────────────────────

export type SaveFailure = 'space' | 'network'

const codeOf = (e: unknown) => String((e && typeof e === 'object' && (e as { code?: unknown }).code) || '')

/** Why a file couldn't be written or fetched, when it's something the user
 *  can act on. file-transfer reports a full disk like any other failed
 *  transfer: storage checks for it and throws an ENOSPC error of its own. */
export function failureOf(e: unknown): SaveFailure | null {
  const message = String((e && typeof e === 'object' ? (e as { message?: unknown }).message : e) ?? '')
  // "not enough space", and iOS's "there isn’t enough space".
  if (/ENOSPC|no space|enough (free )?space|out of space|disk (is )?full/i.test(message)) return 'space'
  // file-transfer's "Failed to connect to server", on Android and iOS alike.
  if (/FLTR-0*8$/.test(codeOf(e))) return 'network'
  return null
}

/** The server answered, and refused that one file: the next ones can still
 *  work, unlike after a transfer that broke. */
export function serverRefused(e: unknown): boolean {
  return /FLTR-0*(9|10)$/.test(codeOf(e))
}

/** The HTTP status a failed transfer got, when the server answered. */
export function httpStatus(e: unknown): number | null {
  if (!e || typeof e !== 'object') return null
  const { data, httpStatus } = e as { data?: { httpStatus?: unknown }; httpStatus?: unknown }
  const status = Number(data?.httpStatus ?? httpStatus)
  return Number.isFinite(status) && status > 0 ? status : null
}

/** The server answered that there's no such file (404, 410): what i.ytimg.com
 *  says for a frame size a video doesn't have. */
export function notFound(e: unknown): boolean {
  const status = httpStatus(e)
  return status === 404 || status === 410
}
