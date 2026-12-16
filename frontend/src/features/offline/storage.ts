/**
 * Native-only filesystem primitives for offline downloads. Everything lives
 * under `Directory.Data/offline/` — private to the app, survives restarts, no
 * runtime permissions on modern Android. Audio is streamed straight to disk via
 * @capacitor/file-transfer (never held in memory as base64). The convertFileSrc
 * URLs handed back are what an <audio>/<img> element can actually load.
 *
 * Every export is a no-op / null off-native, so callers don't need to branch.
 */
import { Capacitor } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { FileTransfer } from '@capacitor/file-transfer'
import type { PlaylistTrackRow } from '@/shared/api/types'
import {
  MANIFEST,
  MANIFEST_BROKEN,
  MANIFEST_NEXT,
  ROOT,
  audioRel,
  basename,
  coverRel,
  emptyManifest,
  failureOf,
  parseManifest,
  serverRefused,
  type FileStat,
  type Manifest,
} from './manifest'

export type { Manifest, ManifestEntry } from './manifest'

// On iOS Data is Documents, which the Files app shows (that's where saved files
// go); there the offline copies stay in Library, out of Files and iCloud backups.
const DIR = Capacitor.getPlatform() === 'ios' ? Directory.LibraryNoCloud : Directory.Data

/** iOS plays a local file by what its name says it is; Android looks inside. */
export const playsByName = Capacitor.getPlatform() === 'ios'

export function isOfflineSupported(): boolean {
  return Capacitor.isNativePlatform()
}

async function ensureRoot(): Promise<void> {
  try {
    await Filesystem.mkdir({ path: ROOT, directory: DIR, recursive: true })
  } catch {
    // already exists
  }
}

/** Relative on-disk path → URL an <audio>/<img> element can load. One bridge
 *  call for the whole library: hydrating used to cost two per track. */
export async function playableUrlResolver(): Promise<(relPath: string) => string> {
  const { uri } = await Filesystem.getUri({ path: '', directory: DIR })
  const base = uri.endsWith('/') ? uri : `${uri}/`
  return (relPath) => Capacitor.convertFileSrc(base + relPath)
}

/** Read a downloaded cover off disk as a base64 `data:` URL (native only). The
 *  media-session plugin's native loader can't fetch a capacitor_file URL, so it
 *  needs the bytes inline; returns null when there's no local cover. */
export async function readCoverDataUrl(videoId: string): Promise<string | null> {
  if (!Capacitor.isNativePlatform()) return null
  try {
    const { data } = await Filesystem.readFile({ path: coverRel(videoId), directory: DIR })
    // Binary reads (no Encoding) come back base64-encoded on native.
    return typeof data === 'string' ? `data:image/jpeg;base64,${data}` : null
  } catch {
    return null // no local cover for this video
  }
}

/** Stream a track's audio (and best-effort its cover) to disk. Returns the
 *  relative paths + audio byte size; throws if the audio download fails. */
export async function downloadTrackFiles(
  track: PlaylistTrackRow,
  streamUrl: string,
  coverRemoteUrl: string | null,
): Promise<{ audioFile: string; coverFile: string | null; bytes: number }> {
  await ensureRoot()

  const aRel = audioRel(track.video_id, track.codec, track.bitrate)
  const aUri = (await Filesystem.getUri({ path: aRel, directory: DIR })).uri
  try {
    await FileTransfer.downloadFile({ url: streamUrl, path: aUri })
  } catch (e) {
    // Asked before the partial file goes, while the disk is still full.
    const full = !failureOf(e) && !serverRefused(e) && !(await canWrite())
    // A transfer cut short leaves what it got; with the disk full that's the
    // space the manifest needs to be saved.
    await deleteFiles([aRel])
    throw full ? new Error('ENOSPC: no space left on the device') : e
  }

  let cRel: string | null = null
  const coverSrc = coverRemoteUrl || track.thumbnail_url
  if (coverSrc) {
    try {
      const rel = coverRel(track.video_id)
      const cUri = (await Filesystem.getUri({ path: rel, directory: DIR })).uri
      await FileTransfer.downloadFile({ url: coverSrc, path: cUri })
      cRel = rel
    } catch {
      cRel = null // art is best-effort; audio is what matters
    }
  }

  let bytes = 0
  try {
    bytes = (await Filesystem.stat({ path: aRel, directory: DIR })).size ?? 0
  } catch {
    // stat is informational only
  }
  return { audioFile: aRel, coverFile: cRel, bytes }
}

const PROBE = `${ROOT}/space.probe`
// 48 KB of zeros, base64: more than f2fs or ext4 keep inside the inode, so it
// needs a free block like any download.
const PROBE_DATA = 'A'.repeat(64 * 1024)

/** Whether there is room left to write a file. */
async function canWrite(): Promise<boolean> {
  try {
    await Filesystem.writeFile({ path: PROBE, directory: DIR, data: PROBE_DATA })
    return true
  } catch {
    return false
  } finally {
    await deleteFiles([PROBE])
  }
}

export async function deleteFiles(paths: string[]): Promise<void> {
  for (const p of paths) {
    try {
      await Filesystem.deleteFile({ path: p, directory: DIR })
    } catch {
      // already gone
    }
  }
}

/** Move a file to another name in the offline directory. False if it failed. */
export async function renameFile(from: string, to: string): Promise<boolean> {
  try {
    await Filesystem.rename({ from, to, directory: DIR })
    return true
  } catch {
    return false
  }
}

/** The offline directory's files, or null when it can't be listed (it doesn't
 *  exist yet, most likely). */
export async function listFiles(): Promise<FileStat[] | null> {
  try {
    const { files } = await Filesystem.readdir({ path: ROOT, directory: DIR })
    // capacitor returns FileInfo objects; tolerate a plain-string shape too.
    return files.map((f) =>
      typeof f === 'string' ? { name: f, mtime: null } : { name: f.name, mtime: typeof f.mtime === 'number' ? f.mtime : null },
    )
  } catch {
    return null
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    const { data } = await Filesystem.readFile({ path, directory: DIR, encoding: Encoding.UTF8 })
    return typeof data === 'string' ? data : null
  } catch {
    return null
  }
}

export type ManifestRead = {
  manifest: Manifest
  /** When the manifest that was read was saved; null when there was none or
   *  it couldn't be read, and then nothing on disk may be taken for a leftover. */
  savedAt: number | null
  files: FileStat[] | null
}

export async function readManifest(): Promise<ManifestRead> {
  const files = await listFiles()
  const stat = (path: string) => files?.find((f) => f.name === basename(path))
  // A whole MANIFEST_NEXT is newer than MANIFEST: the rename after it didn't
  // happen, or MANIFEST was already deleted to make room for it.
  for (const path of [MANIFEST_NEXT, MANIFEST]) {
    if (files && !stat(path)) continue
    const text = await readText(path)
    const manifest = text === null ? null : parseManifest(text)
    if (manifest) return { manifest, savedAt: stat(path)?.mtime ?? null, files }
  }
  if (stat(MANIFEST)) {
    // Unreadable: keep it for a look rather than overwrite it with the next save.
    await renameFile(MANIFEST, MANIFEST_BROKEN)
  }
  return { manifest: emptyManifest(), savedAt: null, files }
}

export async function writeManifest(manifest: Manifest): Promise<void> {
  await ensureRoot()
  await Filesystem.writeFile({
    path: MANIFEST_NEXT,
    directory: DIR,
    encoding: Encoding.UTF8,
    data: JSON.stringify(manifest),
  })
  await Filesystem.rename({ from: MANIFEST_NEXT, to: MANIFEST, directory: DIR })
}
