/**
 * Covers already turned into `data:` URLs for the media session, kept across
 * launches (IndexedDB): a song played before gets its cover on the lock screen
 * together with the title, without asking the server or downloading the image
 * again. Native only. The least recently used go first past MAX.
 */
const DB = 'ytdl-art'
const STORE = 'covers'
// 150–550 KB each.
const MAX = 150

export type SavedArt = { url: string | null; native: string }
type Row = SavedArt & { t: number }

let opening: Promise<IDBDatabase | null> | null = null

function open(): Promise<IDBDatabase | null> {
  if (!opening) {
    opening = new Promise((resolve) => {
      try {
        const r = indexedDB.open(DB, 2)
        r.onupgradeneeded = (e) => {
          if (e.oldVersion < 1) r.result.createObjectStore(STORE).createIndex('t', 't')
          // v2: covers come square; the ones saved before kept YouTube's frame.
          else r.transaction?.objectStore(STORE).clear()
        }
        r.onsuccess = () => resolve(r.result)
        r.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }
  return opening
}

export async function savedArt(videoId: string): Promise<SavedArt | null> {
  const db = await open()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const store = db.transaction(STORE, 'readwrite').objectStore(STORE)
      const r = store.get(videoId)
      r.onsuccess = () => {
        const row = r.result as Row | undefined
        if (row) store.put({ ...row, t: Date.now() }, videoId)
        resolve(row ? { url: row.url, native: row.native } : null)
      }
      r.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function saveArt(videoId: string, art: SavedArt): Promise<void> {
  const db = await open()
  if (!db) return
  try {
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE)
    store.put({ ...art, t: Date.now() } satisfies Row, videoId)
    const count = store.count()
    count.onsuccess = () => {
      let extra = count.result - MAX
      if (extra <= 0) return
      store.index('t').openKeyCursor().onsuccess = (e) => {
        const cur = (e.target as IDBRequest<IDBCursor | null>).result
        if (!cur || extra-- <= 0) return
        store.delete(cur.primaryKey)
        cur.continue()
      }
    }
  } catch {
    // Full or unavailable: it just won't be there next time.
  }
}
