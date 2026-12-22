/**
 * Brings the playlists saved on the phone in line with the server once the
 * app starts with a connection: a list renamed, reordered or with songs taken
 * out on another device, deleted or made private, reaches its copy without
 * its page being opened here. Songs added to a copy saved whole are saved too
 * (see mirrorCollection).
 *
 * Gently, as coverRefresh and listCovers: only on the connections the user
 * allows for it, one list at a time, a couple of seconds apart, and not again
 * for a while after a run that got through them all. A lost connection or a
 * server error stops it there; the rest waits for another start.
 *
 * Kept apart from the filesystem and React so it can be tested on plain Node.
 */
import { isPlaylist, type Manifest, type TrackFacts } from './manifest.ts'

/** A playlist as the server has it now. */
export type ServerList<T extends TrackFacts = TrackFacts> = { name: string; tracks: T[]; cover: string | null }

export type SyncIO<T extends TrackFacts = TrackFacts> = {
  /** The manifest as it is now: downloads and removals change it meanwhile. */
  manifest: () => Manifest
  user: string
  /** The list from the server. 'gone': it isn't there for us any more (404,
   *  403). 'stop': it can't be had now (no connection, a server error, the
   *  session gone). */
  fetch: (id: string) => Promise<ServerList<T> | 'gone' | 'stop'>
  /** Bring the copy in line with the list. */
  apply: (id: string, list: ServerList<T>) => Promise<void>
  /** Remove the copy. */
  drop: (id: string) => Promise<void>
  /** Whether a request may go out now. */
  mayFetch: () => boolean
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** The app is going away, or another account signed in: stop where it is. */
  cancelled: () => boolean
}

/** Between one list and the next. */
export const SYNC_GAP_MS = 2_000
/** After a run that got through every list, the next start that soon asks
 *  nothing. */
export const SYNC_EVERY_MS = 15 * 60_000

/** Whether a run is due, given when the last whole one ended (null: never). */
export function syncDue(lastRun: number | null, now: number): boolean {
  return lastRun === null || now - lastRun >= SYNC_EVERY_MS || now < lastRun
}

/** The playlists `user` saved: not Liked Songs, which follows the library,
 *  nor albums, which have no list on the server. */
export function listsToSync(m: Manifest, user: string): string[] {
  return Object.values(m.playlists).flatMap((c) => (c.user === user && c.id && isPlaylist(c.id) ? [c.id] : []))
}

export type SyncSummary = { synced: number; dropped: number; stopped: boolean }

export async function syncLists<T extends TrackFacts>(io: SyncIO<T>): Promise<SyncSummary> {
  const out: SyncSummary = { synced: 0, dropped: 0, stopped: false }
  let last: number | null = null
  for (const id of listsToSync(io.manifest(), io.user)) {
    const wait = last === null ? 0 : last + SYNC_GAP_MS - io.now()
    if (wait > 0) await io.sleep(wait)
    if (io.cancelled() || !io.mayFetch()) return { ...out, stopped: true }
    // Removed meanwhile.
    if (!listsToSync(io.manifest(), io.user).includes(id)) continue
    const got = await io.fetch(id)
    if (io.cancelled() || got === 'stop') return { ...out, stopped: true }
    if (got === 'gone') {
      await io.drop(id)
      out.dropped++
    } else {
      await io.apply(id, got)
      out.synced++
    }
    // From the end of it: applying can mean saving new songs.
    last = io.now()
  }
  return out
}
