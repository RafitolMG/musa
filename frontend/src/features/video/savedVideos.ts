/**
 * Library › Videos on the phone apps: the video files this app saved to the
 * device, kept in local storage on this device, a list per account (the files
 * are where they are, whoever is signed in). A browser can't say where its
 * downloads went, so there it stays empty.
 *
 * Files can disappear behind the app's back (deleted or moved from the Files
 * app), so every look at the list checks them and drops the ones that are gone.
 */
import { useSyncExternalStore } from 'react'
import { Capacitor } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { api } from '@/shared/api/client'
import { androidDownload, removeAndroidDownload, type SavedToDevice } from '@/shared/lib/fileSaver'
import { SHARED_KEY, addSaved, applyChecks, parseSaved, removeSaved, savedKey, storedFor, type FileCheck, type SavedVideo } from './savedList'

export type { SavedVideo } from './savedList'

const VIDEO_FILE = /\.(mp4|m4v|mov|webm|mkv)$/i

// Whose list it is: none until someone signs in.
let account: string | null = null
let list: SavedVideo[] = []
// Android downloads still under way, by entry: how far along (0–100).
const progress = new Map<string, number>()
const listeners = new Set<() => void>()

const emit = () => listeners.forEach((l) => l())

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

function commit(next: SavedVideo[]) {
  if (next === list) return
  list = next
  try {
    if (account) localStorage.setItem(savedKey(account), JSON.stringify(list))
  } catch {
    /* storage full or unavailable: kept for this run */
  }
  emit()
}

/** The account signed in, whose list Library › Videos shows. Signing out
 *  leaves it there until someone signs in. */
export function setSavedVideosAccount(user: string): void {
  if (user === account) return
  account = user
  let raw: string | null = null
  try {
    const stored = storedFor((k) => localStorage.getItem(k), user)
    raw = stored.raw
    if (stored.shared && raw !== null) {
      localStorage.setItem(savedKey(user), raw)
      localStorage.removeItem(SHARED_KEY)
    }
  } catch {
    /* unavailable: an empty list for this run */
  }
  list = parseSaved(raw)
  progress.clear()
  emit()
}

export type SavedMeta = {
  video_id: string
  title: string | null
  channel: string | null
  thumbnail: string | null
  duration_sec: number | null
}

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

/** Note a file the app just saved, if it is a video. */
export function rememberSavedVideo(saved: SavedToDevice | null, meta: SavedMeta): void {
  if (!saved?.file || !VIDEO_FILE.test(saved.filename)) return
  commit(
    addSaved(list, {
      id: newId(),
      video_id: meta.video_id,
      title: meta.title || saved.filename.replace(/\.[^.]+$/, ''),
      channel: meta.channel,
      thumbnail: meta.thumbnail,
      duration_sec: meta.duration_sec,
      filename: saved.filename,
      file: saved.file,
      size: null,
      saved_at: new Date().toISOString(),
    }),
  )
}

/** The same for a job's file, with what the job list says about it. */
export async function rememberSavedJobVideo(jobId: string, saved: SavedToDevice | null): Promise<void> {
  if (!saved?.file || !VIDEO_FILE.test(saved.filename)) return
  const job = (await api.jobs().catch(() => null))?.jobs.find((j) => j.id === jobId)
  const videoId = job && !job.is_playlist ? youtubeId(job.url) : null
  if (!job || !videoId) return
  rememberSavedVideo(saved, {
    video_id: videoId,
    title: job.title,
    channel: job.uploader,
    thumbnail: job.thumbnail_url,
    duration_sec: job.duration_sec,
  })
}

/** What is there now. Null: couldn't tell (an older app build without the
 *  native call, say), which keeps the entry. */
async function check(v: SavedVideo): Promise<FileCheck | null> {
  try {
    if (v.file.platform === 'android') {
      const d = await androidDownload(v.file.id)
      if (d.status === 'done') return { state: 'done', uri: d.uri, size: d.size }
      if (d.status === 'running') return { state: 'running', pct: d.total > 0 ? (d.bytes / d.total) * 100 : 0 }
      return { state: 'gone' }
    }
    const s = await Filesystem.stat({ path: v.file.path, directory: Directory.Documents })
    return { state: 'done', size: s.size }
  } catch {
    // Filesystem.stat rejects for a file that isn't there; the Android call
    // only for a build without it.
    return v.file.platform === 'ios' ? { state: 'gone' } : null
  }
}

function learn(checks: Map<string, FileCheck>) {
  let moved = false
  for (const [id, c] of checks) {
    if (c.state === 'running') {
      if (progress.get(id) !== c.pct) {
        progress.set(id, c.pct)
        moved = true
      }
    } else if (progress.delete(id)) moved = true
  }
  const next = applyChecks(list, checks)
  if (next !== list) commit(next)
  else if (moved) emit()
}

let checking: Promise<void> | null = null

/** Look at every file: drop the ones that are gone, learn sizes, follow the
 *  downloads still under way. */
export function checkSavedVideos(): Promise<void> {
  if (checking) return checking
  checking = (async () => {
    const checks = new Map<string, FileCheck>()
    await Promise.all(
      list.map(async (v) => {
        const c = await check(v)
        if (c) checks.set(v.id, c)
      }),
    )
    learn(checks)
  })().finally(() => {
    checking = null
  })
  return checking
}

/** Delete the file and its entry. A file already gone just loses its entry. */
export async function deleteSavedVideo(v: SavedVideo): Promise<void> {
  try {
    if (v.file.platform === 'android') await removeAndroidDownload(v.file.id)
    else await Filesystem.deleteFile({ path: v.file.path, directory: Directory.Documents })
  } catch {
    /* not there any more */
  }
  progress.delete(v.id)
  commit(removeSaved(list, v.id))
}

/** A URL the <video> can play the file from; 'gone' (and the entry dropped)
 *  when it isn't there any more, 'pending' while Android still downloads it. */
export async function savedVideoSrc(v: SavedVideo): Promise<string | 'gone' | 'pending'> {
  const c = await check(v)
  if (c) learn(new Map([[v.id, c]]))
  if (c?.state === 'gone') return 'gone'
  if (c?.state === 'running') return 'pending'
  if (v.file.platform === 'android') {
    const uri = c?.state === 'done' ? c.uri : v.file.uri
    return uri ? Capacitor.convertFileSrc(uri) : 'gone'
  }
  const { uri } = await Filesystem.getUri({ path: v.file.path, directory: Directory.Documents })
  return Capacitor.convertFileSrc(uri)
}

export function savedVideo(id: string): SavedVideo | undefined {
  return list.find((v) => v.id === id)
}

export function useSavedVideos(): SavedVideo[] {
  return useSyncExternalStore(subscribe, () => list, () => list)
}

/** Whether an Android download of a saved video is still under way. */
export function useSavingAny(): boolean {
  return useSyncExternalStore(subscribe, () => progress.size > 0, () => false)
}

/** How far an Android download still under way is (0–100), null otherwise. */
export function useSavedProgress(id: string): number | null {
  return useSyncExternalStore(subscribe, () => progress.get(id) ?? null, () => null)
}

/** The 11-character id of a YouTube watch or youtu.be link. */
export function youtubeId(url: string): string | null {
  try {
    const u = new URL(url)
    const id = u.hostname.endsWith('youtu.be') ? u.pathname.slice(1) : u.searchParams.get('v')
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null
  } catch {
    return null
  }
}
