import { apiUrl } from '@/shared/api/client'

export type ReleaseFile = { url: string; size: number | null; sha256: string | null }

export type MobileRelease = {
  version: string
  build: number
  published_at: string
  page: string
  notes: string
  files: Partial<Record<'YTDL-android.apk' | 'YTDL-ios.ipa', ReleaseFile>>
}

export type Releases = {
  desktop: { version: string; published_at: string; page: string; files: Record<string, ReleaseFile> } | null
  mobile: MobileRelease | null
}

/** Only files from the app's own releases get downloaded or offered: in
 *  musa-releases once the code repo goes private, in the code repo until then.
 *  That one used to be RafitolMG/ytDownloader; the server still hands out those
 *  URLs (GitHub redirects them) for the installs that only trust the old name. */
export const RELEASE_DOWNLOADS = [
  'https://github.com/RafitolMG/musa-releases/releases/download/',
  'https://github.com/RafitolMG/musa/releases/download/',
  'https://github.com/RafitolMG/ytDownloader/releases/download/',
]

const KEY = 'ytdl.releases'
const CHECK_EVERY_MS = 6 * 60 * 60_000

type Cached = { etag: string | null; body: Releases; at: number }

function readCache(): Cached | null {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? (JSON.parse(raw) as Cached) : null
  } catch {
    return null
  }
}

/** What the server says is current. Asks it at most every 6 hours unless
 *  `force`; in between, and when the server can't be reached, the last answer
 *  stands. A 304 costs a few bytes. */
export async function fetchReleases(force = false): Promise<Releases | null> {
  const cached = readCache()
  if (cached && !force && Date.now() - cached.at < CHECK_EVERY_MS) return cached.body
  try {
    const headers: Record<string, string> = {}
    if (cached?.etag) headers['If-None-Match'] = cached.etag
    const res = await fetch(apiUrl('/api/app/releases'), { headers, cache: 'no-store' })
    let body: Releases
    if (res.status === 304 && cached) body = cached.body
    else if (res.ok) body = (await res.json()) as Releases
    else throw new Error(`HTTP ${res.status}`)
    const etag = res.headers.get('ETag') ?? cached?.etag ?? null
    localStorage.setItem(KEY, JSON.stringify({ etag, body, at: Date.now() } satisfies Cached))
    return body
  } catch (e) {
    if (force) throw e
    return cached?.body ?? null
  }
}

export function trustedFile(f: ReleaseFile | undefined): ReleaseFile | null {
  return f && RELEASE_DOWNLOADS.some((p) => f.url.startsWith(p)) ? f : null
}
