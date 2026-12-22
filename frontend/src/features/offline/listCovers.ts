/**
 * A saved playlist's own cover, the image its owner uploaded, kept on the
 * device with the songs so it shows with no connection.
 *
 * It is fetched when the playlist is saved, and again whenever the list is
 * seen online with another cover (see OfflineDownloadButton's mirror). The
 * playlists saved before covers were kept get theirs on a later start, with
 * the same care as coverRefresh: on the connections the user allows for it
 * (Wi-Fi only unless told otherwise), one request at a time.
 *
 * Kept apart from the filesystem and React so it can be tested on plain Node.
 */
import { FETCH_GAP_MS } from './coverRefresh.ts'
import {
  applyListCovers,
  listCoverRel,
  listCoversDue,
  listCoverStale,
  notFound,
  type ListCoverResult,
  type Manifest,
} from './manifest.ts'

export type ListCoverIO = {
  /** The manifest as it is now: downloads and removals change it meanwhile. */
  manifest: () => Manifest
  /** Save the image at `url` as `file`. Throws what the transfer throws. */
  download: (url: string, file: string) => Promise<void>
  remove: (files: string[]) => Promise<void>
  /** Runs `fn` with nothing else changing the manifest. */
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>
  save: () => Promise<void>
  /** The manifest changed: show what it says now. */
  changed: () => void
  now: () => number
}

let lastStamp = 0
// Never the same twice: two fetches for one list in the same millisecond
// would write, and then delete, one file.
function stamp(now: number): number {
  lastStamp = Math.max(now, lastStamp + 1)
  return lastStamp
}

/** Fetch `url` for the saved collection `key`, under a name of its own. Null
 *  when it can't be had now (no connection, a refusal): the list is still
 *  behind, and the next time it's seen it is tried again. */
export async function fetchListCover(
  io: Pick<ListCoverIO, 'download' | 'remove' | 'now'>,
  key: string,
  url: string | null,
): Promise<ListCoverResult | null> {
  if (!url) return { key, url, file: null }
  const file = listCoverRel(key, stamp(io.now()))
  try {
    await io.download(url, file)
    return { key, url, file }
  } catch (e) {
    await io.remove([file])
    // The names never come back, so asking again wouldn't change it.
    return notFound(e) ? { key, url, file: null } : null
  }
}

/** Record results and save the manifest; the files nobody uses any more go
 *  after it. Not from inside `io.exclusive`. */
export async function commitListCovers(io: ListCoverIO, results: ListCoverResult[]): Promise<void> {
  if (results.length === 0) return
  await io.exclusive(async () => {
    const { changed, files } = applyListCovers(io.manifest(), results)
    if (changed) {
      io.changed()
      try {
        await io.save()
      } catch {
        // The manifest on disk still names the old cover, and the new one is a
        // leftover the next start deletes.
        return
      }
    }
    await io.remove(files)
  })
}

/** Bring a saved playlist's cover in line with `url`, its own cover as the
 *  server has it now. Nothing when it isn't saved or is up to date. */
export async function syncListCover(io: ListCoverIO, key: string, url: string | null): Promise<void> {
  if (!listCoverStale(io.manifest(), key, url)) return
  const result = await fetchListCover(io, key, url)
  if (result) await commitListCovers(io, [result])
}

/** Every playlist the account can see and its own cover. `complete` is false
 *  when the server cut the list short. */
export type VisibleLists = { covers: Map<string, string | null>; complete: boolean }

export type BackfillIO = ListCoverIO & {
  user: string
  /** One request for all of them; null when it failed. */
  lists: () => Promise<VisibleLists | null>
  /** Whether a request may go out now. */
  mayFetch: () => boolean
  sleep: (ms: number) => Promise<void>
  /** The app is going away, or another account signed in: stop where it is. */
  cancelled: () => boolean
}

/** Fetch the covers of `user`'s saved playlists nobody looked at yet (see
 *  listCoversDue). Nothing at all when there are none, which is every start
 *  once they're done. */
export async function backfillListCovers(io: BackfillIO): Promise<void> {
  if (listCoversDue(io.manifest(), io.user).length === 0 || !io.mayFetch()) return
  const lists = await io.lists()
  if (!lists) return
  const results: ListCoverResult[] = []
  let lastFetch: number | null = null
  for (const key of listCoversDue(io.manifest(), io.user)) {
    if (io.cancelled()) return
    const id = io.manifest().playlists[key]?.id ?? key
    // Not there: deleted, or someone else's that went private, so there's no
    // cover to be had. Unless the list was cut short.
    if (!lists.covers.has(id) && !lists.complete) continue
    const url = lists.covers.get(id) ?? null
    if (url) {
      if (!io.mayFetch()) break
      const wait = lastFetch === null ? 0 : lastFetch + FETCH_GAP_MS - io.now()
      if (wait > 0) await io.sleep(wait)
      lastFetch = io.now()
    }
    const result = await fetchListCover(io, key, url)
    // The connection went, or the server said no: the rest on another start.
    if (!result) break
    results.push(result)
  }
  if (io.cancelled()) return
  await commitListCovers(io, results)
}
