import type {
  AdminOverview,
  AdminUsersResponse,
  AdminDevicesResponse,
  AdminJobsResponse,
  AdminTrackSort,
  AdminTracksResponse,
  AdminDeleteTrackResponse,
  AdminSystem,
  JobStatus,
  CatalogResponse,
  CatalogSort,
  DiscoverResponse,
  HistoryResponse,
  JobRow,
  LibraryResponse,
  PlaylistDetail,
  PlaylistRecommendationsResponse,
  PlaylistVisibility,
  PlaylistsResponse,
  ActivityResponse,
  AlbumsSearchResponse,
  AlbumDetailResponse,
  ArtistPageResponse,
  ArtistRelease,
  DailyMixesResponse,
  ExploreDetail,
  ExploreOverview,
  RadioFeed,
  QueueNextResponse,
  ListenOutcome,
  PreviewKeep,
  RecentResponse,
  StatsPeriod,
  StatsResponse,
  ResolutionsResponse,
  SearchResponse,
  SuggestionsResponse,
  SuggestResponse,
  VideoCard,
  VideoHistoryEntry,
  VideoHistoryPage,
  VideoInfo,
  VideoProgress,
  SubscriptionVideo,
  RecommendedVideos,
  YoutubeLink,
  YtmPlaylist,
  YtmPlaylistDetail,
  YtmSync,
} from './types'
import { detailText } from './errors'
import { mediaTokenSchema, whoamiSchema, type Validator } from './schemas'

/**
 * Absolute base URL for the API. Empty on the web build — the SPA is served
 * from the same origin as the backend (or proxied in dev), so relative
 * `/api/...` paths just work. In the native (Capacitor) build it's set via
 * VITE_API_BASE to the public backend URL, because the app is served from its
 * own origin (https://localhost) and must reach the backend cross-origin.
 */
export const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '')

/** True when the SPA and API live on different origins (native build). */
export const IS_REMOTE = API_BASE !== ''

/** Prefix a root-relative path with API_BASE; pass through anything else. */
export function apiUrl(path: string): string {
  return path.startsWith('/') ? API_BASE + path : path
}

/** Build a WebSocket URL. Same-origin on the web (the httponly session cookie
 *  rides along); derived from API_BASE (http→ws, https→wss) in the native build,
 *  where the WebView can't send that cookie cross-origin so we append the same
 *  media-scoped `mt` token used for <audio>/download. */
export function wsUrl(path: string): string {
  if (IS_REMOTE) {
    const authed = mediaToken
      ? `${path}${path.includes('?') ? '&' : '?'}mt=${encodeURIComponent(mediaToken)}`
      : path
    return API_BASE.replace(/^http/, 'ws') + authed
  }
  const loc = window.location
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${loc.host}${path}`
}

// ── media token (native only) ────────────────────────────────────────────────
// <audio>/download requests are issued by the element, not by JS, so in the
// native build they can't carry the httponly session cookie cross-origin. We
// fetch a short-lived, signed, media-scoped token (over a normal cookie-authed
// request) and append it as `mt`. It expires, so we re-fetch ahead of expiry
// (AuthProvider also polls this while signed in). No-op on the web.
let mediaToken: string | null = null
let mediaTokenExpiresAt = 0 // epoch ms; 0 = none
// Refresh this far before expiry so a long listen never streams with a dead
// token (the synchronous URL builder reads whatever is cached at play time).
const MEDIA_TOKEN_REFRESH_MARGIN_MS = 30 * 60_000

/** Per-session cache of square album-cover URLs (null = looked up, none found). */
const coverCache = new Map<string, string | null>()

/** Fetch + cache the media token, refreshing when near expiry. Returns null
 *  (and does nothing) on the web, where the cookie rides along same-origin. */
let mediaTokenInflight: Promise<string | null> | null = null
// Bumped when the token held stops counting (signed out, another account): an
// answer still on its way for the old session is dropped.
let mediaTokenGen = 0

export async function ensureMediaToken(force = false): Promise<string | null> {
  if (!IS_REMOTE) return null
  // One on its way wins over the one held: a sign-in forces it, and the one
  // held may be the last session's.
  if (mediaTokenInflight && !force) return mediaTokenInflight
  const fresh = mediaToken && Date.now() < mediaTokenExpiresAt - MEDIA_TOKEN_REFRESH_MARGIN_MS
  if (fresh && !force) return mediaToken
  const gen = ++mediaTokenGen
  const p: Promise<string | null> = (async () => {
    try {
      const r = await json('/api/auth/media-token', undefined, mediaTokenSchema)
      if (gen !== mediaTokenGen) return mediaToken
      mediaToken = r.token
      mediaTokenExpiresAt = Date.now() + (r.expires_in ?? 3600) * 1000
    } catch {
      if (gen !== mediaTokenGen) return mediaToken
      mediaToken = null
      mediaTokenExpiresAt = 0
    }
    return mediaToken
  })().finally(() => {
    if (mediaTokenInflight === p) mediaTokenInflight = null
  })
  mediaTokenInflight = p
  return p
}

/** One-shot token for /api/file. Not cached: it is used immediately and expires
 *  in seconds, so there is nothing to reuse. */
async function mintFileToken(): Promise<string | null> {
  if (!IS_REMOTE) return null
  try {
    const r = await json('/api/auth/media-token?scope=file', undefined, mediaTokenSchema)
    return r.token
  } catch {
    return null
  }
}

/** Drop the cached media token: on sign-out, on a 401 and on another account. */
export function clearMediaToken(): void {
  mediaToken = null
  mediaTokenExpiresAt = 0
  mediaTokenGen += 1
  mediaTokenInflight = null
}

/** Append the media token to a media URL in the native build. */
function mediaUrl(path: string): string {
  if (!IS_REMOTE || !mediaToken) return apiUrl(path)
  const sep = path.includes('?') ? '&' : '?'
  return apiUrl(`${path}${sep}mt=${encodeURIComponent(mediaToken)}`)
}

/** Uploaded covers come back root-relative; the native app needs them absolute. */
function withCoverUrl<T extends { cover_url: string | null }>(p: T): T {
  return p.cover_url ? { ...p, cover_url: apiUrl(p.cover_url) } : p
}

export class ApiError extends Error {
  status: number
  /** The server's own `detail`, without the status code. */
  detail: string
  /** Seconds to wait before asking again, from a 429's Retry-After. */
  retryAfter: number | null
  /** The body's `reason`, a code for the failure the app can put in words. */
  reason: string | null
  constructor(
    status: number,
    message: string,
    detail = message,
    retryAfter: number | null = null,
    reason: string | null = null,
  ) {
    super(message)
    this.status = status
    this.detail = detail
    this.retryAfter = retryAfter
    this.reason = reason
  }
}

let onUnauthorized: (() => void) | null = null

let onJobsChanged: (() => void) | null = null

/** Register a handler for every request that creates, restarts or ends a job:
 * the jobs list only polls while something is active, so it has to be told
 * when that changes from outside the queue page. */
export function setJobsChangedHandler(fn: (() => void) | null) {
  onJobsChanged = fn
}

function jobsChanged<T>(p: Promise<T>): Promise<T> {
  return p.then((r) => {
    onJobsChanged?.()
    return r
  })
}

/** Register a global handler invoked whenever the backend returns 401. */
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn
}

async function json<T>(
  input: RequestInfo,
  init?: RequestInit,
  schema?: Validator<T>,
): Promise<T> {
  const res = await fetch(typeof input === 'string' ? apiUrl(input) : input, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
  if (res.status === 401 && onUnauthorized) {
    onUnauthorized()
  }
  if (!res.ok) {
    const body = await res.text()
    let detail: unknown = body
    let reason: string | null = null
    try {
      const parsed = JSON.parse(body)
      detail = parsed.detail ?? body
      if (typeof parsed.reason === 'string') reason = parsed.reason
    } catch {
      // body is not JSON
    }
    const text = detailText(detail)
    const wait = Number(res.headers.get('Retry-After'))
    throw new ApiError(res.status, `${res.status}: ${text}`, text, wait > 0 ? wait : null, reason)
  }
  const data = await res.json()
  // Validate at the boundary when a schema is supplied — a contract drift then
  // surfaces as a clear error here instead of a bad type deep in a component.
  if (schema) {
    if (!schema(data)) {
      const where = typeof input === 'string' ? input : 'response'
      throw new ApiError(res.status, `unexpected response shape from ${where}`)
    }
    return data
  }
  return data as T
}

/** A request answered with an empty 204. */
async function noContent(path: string, init: RequestInit): Promise<void> {
  const res = await fetch(apiUrl(path), { credentials: 'include', ...init })
  if (res.status === 401 && onUnauthorized) onUnauthorized()
  if (!res.ok) throw new ApiError(res.status, `${res.status}`, res.statusText)
}

type TrackKey = { video_id: string; codec: string; bitrate: string }

/** What the server takes in one request (MAX_IMPORT_TRACKS × 4). */
const BULK_MAX = 2000

/** POST `tracks`, in as many requests as it takes; the counts it answers with
 *  added up. */
async function inBulk<K extends string>(path: string, tracks: TrackKey[], extra: Record<string, unknown> = {}): Promise<Record<K, number>> {
  const sum: Record<string, number> = {}
  for (let i = 0; i < tracks.length; i += BULK_MAX) {
    const slice = tracks.slice(i, i + BULK_MAX).map(({ video_id, codec, bitrate }) => ({ video_id, codec, bitrate }))
    const r = await json<Record<string, number | true>>(path, { method: 'POST', body: JSON.stringify({ ...extra, tracks: slice }) })
    for (const [k, n] of Object.entries(r)) if (typeof n === 'number') sum[k] = (sum[k] ?? 0) + n
  }
  return sum
}

export const api = {
  resolutions: (url: string) =>
    json<ResolutionsResponse>('/api/resolutions', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),

  download: (payload: {
    url: string
    format_code: string
    resolution?: string | null
    ext?: string | null
    as_file?: boolean
    /** false → register in the shared catalog without owning (favouriting) it. */
    own?: boolean
    /** One of your playlists to add the track to once it's in the library. */
    playlist_id?: string
  }) =>
    jobsChanged(
      json<{ job_id: string }>('/api/download', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    ),

  downloadPlaylist: (
    url: string,
    opts: { quality?: string; as_file?: boolean; name?: string } = {},
  ) =>
    jobsChanged(
      json<{ job_id: string }>('/api/download-playlist', {
        method: 'POST',
        body: JSON.stringify({
          url,
          quality: opts.quality ?? 'mp3-320',
          as_file: opts.as_file ?? false,
          name: opts.name || null,
        }),
      }),
    ),

  /** Bulk-import a Spotify playlist link or a pasted "Artist - Title" / CSV
   *  list. Each track is re-found on YT Music and downloaded. Returns a job id
   *  to follow over the same /ws/progress channel as a playlist download.
   *  `name` overrides the one a Spotify playlist brings. */
  importTracklist: (source: string, name?: string) =>
    jobsChanged(
      json<{ job_id: string }>('/api/import/tracklist', {
        method: 'POST',
        body: JSON.stringify({ source, name: name || null }),
      }),
    ),

  jobs: () => json<{ jobs: JobRow[] }>('/api/jobs'),

  retry: (jobId: string) =>
    jobsChanged(json<{ job_id: string }>(`/api/jobs/${jobId}/retry`, { method: 'POST' })),

  cancel: (jobId: string) =>
    jobsChanged(json<{ ok: true }>(`/api/jobs/${jobId}/cancel`, { method: 'POST' })),

  delete: (jobId: string) =>
    jobsChanged(json<{ ok: true }>(`/api/jobs/${jobId}`, { method: 'DELETE' })),

  /** URL for a finished job's file. Async because /api/file takes its own
   *  narrow, seconds-long token — a streaming `mt` is not accepted there, so a
   *  leaked media URL can't pull down someone's downloads. */
  fileUrl: async (jobId: string): Promise<string> => {
    const path = `/api/file/${jobId}`
    if (!IS_REMOTE) return apiUrl(path)
    const token = await mintFileToken()
    return token ? apiUrl(`${path}?mt=${encodeURIComponent(token)}`) : apiUrl(path)
  },

  // ── auth ──
  login: (usernameOrEmail: string, password: string, mfaCode?: string) =>
    json(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ usernameOrEmail, password, mfaCode }) },
      whoamiSchema,
    ),

  logout: () =>
    fetch(apiUrl('/api/auth/logout'), { method: 'POST', credentials: 'include' }),

  whoami: () => json('/api/auth/whoami', undefined, whoamiSchema),

  /** Which app and version this device runs. A bare fetch like logout: the
   *  answer is an empty 204, and a 401 here mustn't sign anyone out. */
  reportClient: (body: { platform: 'web' | 'android' | 'ios'; version: string }) =>
    fetch(apiUrl('/api/app/client'), {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  authConfig: () =>
    json<{ homeauth_base_url: string; register_url: string; account_url?: string; forgot_url?: string }>(
      '/api/auth/config',
    ),

  // ── search ──
  suggest: (q: string, hl = 'es') =>
    json<SuggestResponse>(
      `/api/search/suggest?q=${encodeURIComponent(q)}&hl=${encodeURIComponent(hl)}`,
    ),

  search: (q: string, limit = 20, offset = 0) =>
    json<SearchResponse>(
      `/api/search?q=${encodeURIComponent(q)}&limit=${limit}${offset ? `&offset=${offset}` : ''}`,
    ),

  history: (limit = 20) => json<HistoryResponse>(`/api/history?limit=${limit}`),

  /** A YouTube video to watch (not music: nothing is recorded). Resolving one
   *  that isn't cached takes a few seconds. */
  video: (videoId: string) => json<VideoInfo>(`/api/video/${encodeURIComponent(videoId)}`),

  /** What YouTube suggests after a video; empty when it can't say. */
  videoRelated: (videoId: string, limit = 20) =>
    json<{ items: VideoCard[] }>(`/api/video/${encodeURIComponent(videoId)}/related?limit=${limit}`),

  videoRecommended: (limit = 24) => json<RecommendedVideos>(`/api/video/recommended?limit=${limit}`),

  /** The user's watch history, newest first; `before` is the last page's `next`. */
  videoHistory: (opts: { limit?: number; before?: string | null } = {}) => {
    const qs = new URLSearchParams({ limit: String(opts.limit ?? 50) })
    if (opts.before) qs.set('before', opts.before)
    return json<VideoHistoryPage>(`/api/video/history?${qs}`)
  },

  /** One video's entry in the history, null when it has none. */
  videoHistoryEntry: (videoId: string) =>
    json<VideoHistoryEntry>(`/api/video/history/${encodeURIComponent(videoId)}`).catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 404) return null
      throw e
    }),

  /** Where the user is in a video. A bare fetch like reportClient: nobody
   *  waits for it, and offline (a saved video) it just fails. `keepalive`
   *  lets the last one out while the page goes away. Resolves to the HTTP
   *  status, 0 when it didn't reach the server. */
  videoProgress: (videoId: string, body: VideoProgress): Promise<number> =>
    fetch(apiUrl(`/api/video/history/${encodeURIComponent(videoId)}`), {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    }).then(
      (r) => r.status,
      () => 0,
    ),

  forgetVideo: (videoId: string) => noContent(`/api/video/history/${encodeURIComponent(videoId)}`, { method: 'DELETE' }),

  clearVideoHistory: () => noContent('/api/video/history', { method: 'DELETE' }),

  /** New uploads of the channels the user follows; empty when not linked. */
  videoSubscriptions: (limit = 30) => json<{ items: SubscriptionVideo[] }>(`/api/video/subscriptions?limit=${limit}`),

  /** "No me interesa": never again in the recommended list. */
  dismissVideo: (videoId: string) =>
    noContent(`/api/video/recommended/${encodeURIComponent(videoId)}/dismiss`, { method: 'POST' }),

  clearDismissedVideos: () => noContent('/api/video/recommended/dismissed', { method: 'DELETE' }),

  // ── the user's own YouTube account, read only (Settings) ──
  youtubeLink: () => json<YoutubeLink>('/api/youtube/link'),

  /** HomeAuth's page that connects the account, which goes on to Google's.
   *  `web` comes back to /videos in this tab; `app` ends on a page that says
   *  to go back, in `lang`. */
  youtubeLinkStart: (back: 'web' | 'app', lang?: string) =>
    json<{ url: string }>('/api/youtube/link', { method: 'POST', body: JSON.stringify({ return: back, lang }) }),

  youtubeUnlink: () => noContent('/api/youtube/link', { method: 'DELETE' }),

  /** Sync now; the server does nothing if it synced under a minute ago. */
  youtubeSync: () => noContent('/api/youtube/sync', { method: 'POST' }),

  // ── albums (youtube music) ──
  albumSearch: (q: string, limit = 12) =>
    json<AlbumsSearchResponse>(
      `/api/albums/search?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),

  album: (albumId: string) =>
    json<AlbumDetailResponse>(`/api/albums/${encodeURIComponent(albumId)}`),

  /** Re-find a library album (title-grouped owned tracks, no album id) on
   *  YouTube Music so the client can show the tracks the user is missing. */
  albumResolve: (title: string, artist?: string | null) =>
    json<AlbumDetailResponse>(
      `/api/albums/resolve?title=${encodeURIComponent(title)}` +
        (artist ? `&artist=${encodeURIComponent(artist)}` : ''),
    ),

  // ── admin: metadata backfill (offline, from embedded file tags) ──
  adminBackfillMetadata: (
    opts: { onlyMissing?: boolean; overwriteArtist?: boolean } = {},
  ) => {
    const qs = new URLSearchParams()
    qs.set('only_missing', String(opts.onlyMissing ?? true))
    qs.set('overwrite_artist', String(opts.overwriteArtist ?? true))
    return json<{
      scanned: number
      updated: number
      no_file: number
      no_new_tags: number
    }>(`/api/admin/tracks/backfill-metadata?${qs.toString()}`, { method: 'POST' })
  },

  // ── admin: re-normalize over-stuffed artist strings (offline, in-DB) ──
  adminNormalizeArtists: () =>
    json<{
      scanned: number
      updated: number
      samples: { before: string; after: string }[]
    }>(`/api/admin/tracks/normalize-artists`, { method: 'POST' }),

  // ── admin: re-fetch clean performer lists from YouTube Music (online) ──
  adminRefetchArtists: () =>
    json<{
      scanned: number
      updated: number
      no_clean: number
      samples: { before: string; after: string }[]
    }>(`/api/admin/tracks/refetch-artists`, { method: 'POST' }),

  // ── music library ──
  // Default high so the whole library loads — the Liked/Playlists/Albums views
  // sort, search and "play all" over the full set client-side. Backend caps at
  // the same ceiling; 500 used to silently truncate larger libraries.
  library: (limit = 10000) =>
    json<LibraryResponse>(`/api/library?limit=${limit}`),

  removeFromLibrary: (videoId: string, codec: string, bitrate: string) =>
    json<{ ok: true; orphaned: boolean }>(
      `/api/library/${encodeURIComponent(videoId)}?codec=${encodeURIComponent(codec)}&bitrate=${encodeURIComponent(bitrate)}`,
      { method: 'DELETE' },
    ),

  trackStreamUrl: (videoId: string, codec: string, bitrate: string) =>
    mediaUrl(
      `/api/track/${encodeURIComponent(videoId)}/stream?codec=${encodeURIComponent(codec)}&bitrate=${encodeURIComponent(bitrate)}`,
    ),

  /** Proxy-stream URL for previewing a not-yet-downloaded track. */
  previewUrl: (videoId: string) => mediaUrl(`/api/preview/${encodeURIComponent(videoId)}`),

  /** Have the server resolve these previews in the background, most wanted
   *  first (at most 20), so a later play starts without the wait. */
  warmPreviews: (ids: string[]) =>
    json<{ queued: number }>('/api/preview/warm', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),

  /** This preview has been heard for as long as a play takes to count: the
   *  server downloads it into the catalog (not your library) and counts the
   *  play once it's there. */
  keepPreview: (videoId: string) =>
    json<PreviewKeep>(`/api/preview/${encodeURIComponent(videoId)}/keep`, { method: 'POST' }),

  /** How keeping that preview goes, without asking for it. */
  previewKeep: (videoId: string) => json<PreviewKeep>(`/api/preview/${encodeURIComponent(videoId)}/keep`),

  /** Square album cover (YT Music) for the now-playing screen + notification —
   *  the stored thumbnail is a 16:9 video frame. Cached per session. */
  trackCover: async (videoId: string): Promise<{ cover_url: string | null }> => {
    const hit = coverCache.get(videoId)
    if (hit !== undefined) return { cover_url: hit }
    const r = await json<{ cover_url: string | null }>(
      `/api/track/${encodeURIComponent(videoId)}/cover`,
    )
    coverCache.set(videoId, r.cover_url)
    return r
  },

  // ── shared catalog ──
  catalog: (params: {
    q?: string
    sort?: CatalogSort
    owned_only?: boolean
    limit?: number
    offset?: number
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.q) qs.set('q', params.q)
    if (params.sort) qs.set('sort', params.sort)
    if (params.owned_only) qs.set('owned_only', 'true')
    if (params.limit != null) qs.set('limit', String(params.limit))
    if (params.offset != null) qs.set('offset', String(params.offset))
    const tail = qs.toString()
    return json<CatalogResponse>(`/api/catalog/tracks${tail ? `?${tail}` : ''}`)
  },

  discover: (params: {
    q: string
    limit?: number
    external_limit?: number
    scope?: 'all' | 'local' | 'external'
  }) => {
    const qs = new URLSearchParams()
    qs.set('q', params.q)
    if (params.scope) qs.set('scope', params.scope)
    if (params.limit != null) qs.set('limit', String(params.limit))
    if (params.external_limit != null) qs.set('external_limit', String(params.external_limit))
    return json<DiscoverResponse>(`/api/catalog/discover?${qs.toString()}`)
  },

  suggestions: (params: { limit?: number; refresh?: number } = {}) => {
    const qs = new URLSearchParams()
    if (params.limit != null) qs.set('limit', String(params.limit))
    if (params.refresh) qs.set('refresh', String(params.refresh))
    const tail = qs.toString()
    return json<SuggestionsResponse>(
      `/api/catalog/suggestions${tail ? `?${tail}` : ''}`,
    )
  },

  // ── browse: play history, explore, daily mixes ──
  recordPlay: (key: {
    video_id: string
    codec: string
    bitrate: string
    /** For a play sent late: how long ago it was heard. */
    ago_sec?: number
  }) =>
    json<{ ok: true }>('/api/track/play', {
      method: 'POST',
      body: JSON.stringify(key),
    }),

  recordListen: (body: {
    video_id: string
    listened_sec: number
    duration_sec: number | null
    outcome: ListenOutcome
    context?: string
    session_id?: string
    /** For a listen reported late: how long ago it ended. */
    ago_sec?: number
  }) =>
    json<{ ok: true }>('/api/track/listen', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  queueNext: (body: {
    context: { video_id: string; skipped: boolean }[]
    exclude: string[]
    count?: number
    /** The queue was started from this artist: it keeps to them first. */
    artist?: string
    artist_id?: string
    /** The queue was started from this playlist's recommendations: it goes on
     *  with more of them while it has any. */
    playlist_id?: string
    /** Up to this many YouTube Music songs (in `external`) for a listener
     *  whose own catalog runs thin. */
    previews?: number
  }) =>
    json<QueueNextResponse>('/api/queue/next', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  recentPlays: (limit = 20) =>
    json<RecentResponse>(`/api/me/recent?limit=${limit}`),

  myStats: (period: StatsPeriod, offset = 0) =>
    json<StatsResponse>(
      `/api/me/stats?period=${period}&offset=${offset}&tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`,
    ),

  activity: (limit = 30) =>
    json<ActivityResponse>(`/api/activity?limit=${limit}`),

  explore: () => json<ExploreOverview>('/api/explore'),

  exploreCategory: (slug: string) => json<ExploreDetail>(`/api/explore/${encodeURIComponent(slug)}`),

  explorePlaylist: (id: string) => json<YtmPlaylistDetail>(`/api/explore/playlists/${encodeURIComponent(id)}`),

  radio: (
    videoId: string,
    opts: { external_limit?: number; refresh?: number } = {},
  ) => {
    const qs = new URLSearchParams()
    if (opts.external_limit != null)
      qs.set('external_limit', String(opts.external_limit))
    if (opts.refresh) qs.set('refresh', String(opts.refresh))
    const tail = qs.toString()
    return json<RadioFeed>(
      `/api/catalog/radio/${encodeURIComponent(videoId)}${tail ? `?${tail}` : ''}`,
    )
  },

  dailyMixes: (opts: { count?: number; size?: number; refresh?: number } = {}) => {
    const qs = new URLSearchParams()
    // 6 distinct-kind mixes (artist / era / on-repeat / deep-cuts / discovery)
    // now that the backend diversifies them; was 4 near-identical artist mixes.
    qs.set('count', String(opts.count ?? 6))
    qs.set('size', String(opts.size ?? 40))
    if (opts.refresh) qs.set('refresh', String(opts.refresh))
    return json<DailyMixesResponse>(`/api/catalog/daily-mixes?${qs.toString()}`)
  },

  catalogAdopt: (videoId: string, codec: string, bitrate: string) =>
    json<{ ok: true; owned: true }>(
      `/api/catalog/tracks/${encodeURIComponent(videoId)}/${encodeURIComponent(codec)}/${encodeURIComponent(bitrate)}/own`,
      { method: 'POST' },
    ),

  catalogUnown: (videoId: string, codec: string, bitrate: string) =>
    json<{ ok: true; owned: false; orphaned?: boolean }>(
      `/api/catalog/tracks/${encodeURIComponent(videoId)}/${encodeURIComponent(codec)}/${encodeURIComponent(bitrate)}/own`,
      { method: 'DELETE' },
    ),

  /** Both take many at once; `changed` leaves out the ones already so. */
  catalogAdoptMany: (tracks: TrackKey[]) => inBulk<'changed'>('/api/catalog/own', tracks),
  catalogUnownMany: (tracks: TrackKey[]) => inBulk<'changed'>('/api/catalog/unown', tracks),

  // ── playlists ──
  playlists: async (opts: { owner?: 'me' | string; limit?: number } = {}) => {
    const qs = new URLSearchParams()
    if (opts.owner) qs.set('owner_id', opts.owner)
    if (opts.limit != null) qs.set('limit', String(opts.limit))
    const tail = qs.toString()
    const r = await json<PlaylistsResponse>(`/api/playlists${tail ? `?${tail}` : ''}`)
    return { ...r, items: r.items.map(withCoverUrl) }
  },

  createPlaylist: (payload: {
    name: string
    description?: string | null
    visibility?: PlaylistVisibility
  }) =>
    json<{ id: string }>(`/api/playlists`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  playlist: async (id: string) =>
    withCoverUrl(await json<PlaylistDetail>(`/api/playlists/${encodeURIComponent(id)}`)),

  /** Upload a playlist's own cover as a `data:` URL; see `prepareCover`. */
  uploadPlaylistCover: (id: string, image: string) =>
    json<{ cover_url: string }>(`/api/playlists/${encodeURIComponent(id)}/cover`, {
      method: 'PUT',
      body: JSON.stringify({ image }),
    }),

  removePlaylistCover: (id: string) =>
    json<{ ok: true }>(`/api/playlists/${encodeURIComponent(id)}/cover`, { method: 'DELETE' }),

  updatePlaylist: (
    id: string,
    patch: {
      name?: string
      description?: string | null
      visibility?: PlaylistVisibility
      cover_url?: string | null
    },
  ) =>
    json<{ ok: true }>(`/api/playlists/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deletePlaylist: (id: string) =>
    json<{ ok: true }>(`/api/playlists/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  addToPlaylist: (
    id: string,
    key: { video_id: string; codec: string; bitrate: string },
  ) =>
    json<{ ok: true; added: boolean }>(
      `/api/playlists/${encodeURIComponent(id)}/tracks`,
      { method: 'POST', body: JSON.stringify(key) },
    ),

  /** Songs like the ones in one of your playlists, to add to it. `refresh`
   *  asks for another batch. */
  playlistRecommendations: (id: string, opts: { limit?: number; refresh?: number } = {}) => {
    const qs = new URLSearchParams()
    if (opts.limit != null) qs.set('limit', String(opts.limit))
    if (opts.refresh) qs.set('refresh', String(opts.refresh))
    const tail = qs.toString()
    return json<PlaylistRecommendationsResponse>(
      `/api/playlists/${encodeURIComponent(id)}/recommendations${tail ? `?${tail}` : ''}`,
    )
  },

  /** Append many tracks in one request (vs. N sequential addToPlaylist calls). */
  addTracksToPlaylist: (id: string, tracks: TrackKey[]) =>
    inBulk<'added'>(`/api/playlists/${encodeURIComponent(id)}/tracks/bulk`, tracks),

  removeTracksFromPlaylist: (id: string, tracks: TrackKey[]) =>
    inBulk<'removed'>(`/api/playlists/${encodeURIComponent(id)}/tracks/remove`, tracks),

  /** To the end of another playlist of yours. `added` leaves out the ones it
   *  already had. */
  movePlaylistTracks: (id: string, to: string, tracks: TrackKey[]) =>
    inBulk<'added' | 'removed'>(`/api/playlists/${encodeURIComponent(id)}/tracks/move`, tracks, { to }),

  removeFromPlaylist: (
    id: string,
    videoId: string,
    codec: string,
    bitrate: string,
  ) =>
    json<{ ok: true }>(
      `/api/playlists/${encodeURIComponent(id)}/tracks/${encodeURIComponent(videoId)}/${encodeURIComponent(codec)}/${encodeURIComponent(bitrate)}`,
      { method: 'DELETE' },
    ),

  reorderPlaylist: (
    id: string,
    order: Array<{ video_id: string; codec: string; bitrate: string }>,
  ) =>
    json<{ ok: true; reordered: number }>(
      `/api/playlists/${encodeURIComponent(id)}/order`,
      { method: 'PATCH', body: JSON.stringify({ order }) },
    ),

  // ── admin ──
  adminOverview: () => json<AdminOverview>('/api/admin/overview'),

  adminUsers: () => json<AdminUsersResponse>('/api/admin/users'),

  adminDevices: () => json<AdminDevicesResponse>('/api/admin/devices'),

  adminJobs: (params: { status?: JobStatus; limit?: number } = {}) => {
    const qs = new URLSearchParams()
    if (params.status) qs.set('status', params.status)
    if (params.limit != null) qs.set('limit', String(params.limit))
    const tail = qs.toString()
    return json<AdminJobsResponse>(`/api/admin/jobs${tail ? `?${tail}` : ''}`)
  },

  adminTracks: (
    params: {
      sort?: AdminTrackSort
      limit?: number
      offset?: number
    } = {},
  ) => {
    const qs = new URLSearchParams()
    if (params.sort) qs.set('sort', params.sort)
    if (params.limit != null) qs.set('limit', String(params.limit))
    if (params.offset != null) qs.set('offset', String(params.offset))
    const tail = qs.toString()
    return json<AdminTracksResponse>(`/api/admin/tracks${tail ? `?${tail}` : ''}`)
  },

  adminDeleteTrack: (
    videoId: string,
    codec: string,
    bitrate: string,
    opts: { force?: boolean } = {},
  ) => {
    const qs = new URLSearchParams()
    if (opts.force) qs.set('force', 'true')
    const tail = qs.toString()
    return json<AdminDeleteTrackResponse>(
      `/api/admin/tracks/${encodeURIComponent(videoId)}/${encodeURIComponent(codec)}/${encodeURIComponent(bitrate)}${tail ? `?${tail}` : ''}`,
      { method: 'DELETE' },
    )
  },

  adminSystem: () => json<AdminSystem>('/api/admin/system'),

  artistPage: (name: string, id?: string | null) =>
    json<ArtistPageResponse>(
      `/api/artists/page?name=${encodeURIComponent(name)}${id ? `&id=${encodeURIComponent(id)}` : ''}`,
    ),

  artistDiscography: (id: string, kind: 'albums' | 'singles') =>
    json<{ items: ArtistRelease[] }>(`/api/artists/discography?id=${encodeURIComponent(id)}&kind=${kind}`),

  artistImages: (names: string[]) =>
    json<{ images: Record<string, string | null>; pending: string[] }>(
      `/api/artists/images?${names.map((n) => `name=${encodeURIComponent(n)}`).join('&')}`,
    ),

  ytmSync: () => json<YtmSync>('/api/ytm-sync'),
  /** The playlists of the account behind the server's cookies (admin only). */
  ytmPlaylists: () => json<YtmPlaylist[]>('/api/ytm/playlists'),
  setYtmSync: (enabled: boolean) =>
    jobsChanged(json<YtmSync>('/api/ytm-sync', { method: 'PUT', body: JSON.stringify({ enabled }) })),
  runYtmSync: () => jobsChanged(json<YtmSync>('/api/ytm-sync/run', { method: 'POST' })),
}
