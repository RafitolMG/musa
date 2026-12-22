export type JobStatus =
  | 'queued'
  | 'downloading'
  | 'merging'
  | 'transcoding'
  | 'done'
  | 'error'
  | 'interrupted'
  | 'cancelled'

export const ACTIVE_STATUSES: ReadonlyArray<JobStatus> = [
  'queued',
  'downloading',
  'merging',
  'transcoding',
]

export type JobRow = {
  id: string
  url: string
  title: string | null
  uploader: string | null
  thumbnail_url: string | null
  duration_sec: number | null
  format_code: string
  resolution: string | null
  ext: string | null
  size_bytes: number | null
  status: JobStatus
  progress_pct: number
  error_message: string | null
  is_playlist: 0 | 1
  playlist_title: string | null
  playlist_count: number | null
  created_at: string
  started_at: string | null
  completed_at: string | null
  /** Owning user — only populated on the admin jobs view (all owners). */
  owner_id?: string | null
  /** A finished file or zip still waiting on the server to be saved (it can
   *  be fetched once). Only on the caller's own job list. */
  file_name?: string | null
  /** The job a retry of this one started: it isn't offered again. */
  retried_as?: string | null
}

export type FormatInfo = {
  format_code: string
  resolution: string
  ext: string
  needs_merge: boolean
  size_display: string
}

export type PlaylistTrack = {
  id: string
  title: string
  url: string
  duration_sec: number | null
  thumbnail: string | null
}

export type ResolutionsResponse =
  | {
      is_playlist: true
      title: string
      count: number
      thumbnail_url: string | null
      tracks: PlaylistTrack[]
    }
  | {
      is_playlist?: false
      formats: FormatInfo[]
      thumbnail_url: string | null
      ffmpeg_available: boolean
      /** True when the video looks like a song — categories includes "Music",
       * uploader is a "- Topic" channel, or YouTube Music metadata is set.
       * Drives whether the "add to library" audio option is shown. */
      is_music: boolean
    }

// ── Search ────────────────────────────────────────────────────────────────────

export type SuggestResponse = {
  suggestions: string[]
}

export type SearchResultItem = {
  id: string
  title: string
  channel: string | null
  channel_url: string | null
  thumbnail: string | null
  duration_seconds: number | null
  view_count: number | null
  url: string
}

export type SearchResponse = {
  results: SearchResultItem[]
  /** The next page's `offset`; null at the end (100 deep at most). */
  next_offset?: number | null
}

/** GET /api/video/{id}: a YouTube video to watch through the server
 *  (docs/VIDEO.md). The URLs are paths carrying their own playback token. */
export type VideoInfo = {
  video_id: string
  title: string | null
  channel: string | null
  duration_sec: number | null
  thumbnail: string | null
  is_music: boolean
  hls: string | null
  progressive: string | null
  /** Seconds the URLs stay valid. */
  expires_in: number
}

/** A video as lists show it: related, recommended, the watch history. */
export type VideoCard = {
  video_id: string
  title: string
  channel: string | null
  duration_sec: number | null
  thumbnail: string | null
}

/** GET /api/video/recommended: the list, and how many "No me interesa" the
 *  user has. */
export type RecommendedVideos = {
  items: VideoCard[]
  dismissed?: number
}

export type VideoHistoryEntry = VideoCard & {
  position_sec: number
  /** Watched to the end (the last 5 % or 20 s). */
  finished: boolean
  /** ISO 8601. */
  watched_at: string
}

export type VideoHistoryPage = { items: VideoHistoryEntry[]; next: string | null }

/** A new upload of a channel the user follows on YouTube. */
export type SubscriptionVideo = VideoCard & {
  /** ISO 8601. */
  published_at: string
}

export type YoutubeLinkState = 'ok' | 'syncing' | 'revoked' | 'error'

/** GET /api/youtube/link. With the feature off on the server, only
 *  `available: false` and `linked: false` come. */
export type YoutubeLink = {
  available: boolean
  linked: boolean
  channel?: { title: string; thumbnail: string | null } | null
  subscriptions?: number
  likes?: number
  /** ISO 8601. */
  synced_at?: string | null
  state?: YoutubeLinkState
}

/** What the player tells the history: PUT /api/video/history/{id}. */
export type VideoProgress = {
  title: string
  channel: string | null
  thumbnail: string | null
  duration_sec: number | null
  position_sec: number
}

export type HistoryItem = {
  id: string
  title: string | null
  channel: string | null
  thumbnail: string | null
  duration_seconds: number | null
  url: string
  completed_at: string | null
}

export type HistoryResponse = {
  items: HistoryItem[]
}

// ── Music library ────────────────────────────────────────────────────────────

export type LibraryItem = {
  video_id: string
  codec: string
  bitrate: string
  title: string | null
  /** All credited artists, joined ", " by the backend (multi-artist display). */
  artist: string | null
  album?: string | null
  album_artist?: string | null
  release_year?: number | null
  duration_sec: number | null
  thumbnail_url: string | null
  source_url: string
  file_size: number | null
  added_at: string
  source_playlist_title: string | null
  /** A preview that is never kept in the catalog, however long it plays: a
   *  plain YouTube video (Search › Videos), not a song. */
  no_keep?: boolean
}

export type LibraryResponse = {
  items: LibraryItem[]
}

// ── Shared catalog ───────────────────────────────────────────────────────────

export type CatalogSort = 'newest' | 'popular' | 'title' | 'artist'

export type CatalogItem = {
  video_id: string
  codec: string
  bitrate: string
  title: string | null
  /** All credited artists, joined ", " by the backend (multi-artist display). */
  artist: string | null
  album?: string | null
  album_artist?: string | null
  release_year?: number | null
  duration_sec: number | null
  thumbnail_url: string | null
  source_url: string
  file_size: number | null
  downloaded_at: string
  /** Number of users that have this track in their library — used both as the
   * social signal (♥ N) and as the "popular" sort key. */
  owner_count: number
  /** SQLite returns 0/1 for EXISTS subqueries; treat as boolean at the edge. */
  is_owned: 0 | 1
}

export type CatalogResponse = {
  items: CatalogItem[]
}

/** Result from /api/catalog/discover for tracks not yet in the catalog —
 * just enough metadata to render a row + fire a download. */
export type ExternalCatalogItem = {
  video_id: string
  title: string | null
  artist: string | null
  thumbnail_url: string | null
  duration_sec: number | null
  source_url: string
}

export type DiscoverResponse = {
  db: CatalogItem[]
  external: ExternalCatalogItem[]
}

/** At-rest suggestions from /api/catalog/suggestions — YouTube Mix tracks
 * related to the catalog's popular songs that aren't downloaded yet. */
export type SuggestionsResponse = {
  external: ExternalCatalogItem[]
}

/** Recently played tracks carry the same shape as catalog items (the player
 * only needs the base fields); extra play stats are ignored at the edge. */
export type RecentResponse = {
  items: CatalogItem[]
}

export type CatalogAccent = 'hot' | 'cool' | 'violet'

/** A YouTube Music genre or mood. `mine`/`affinity`/`artists` are the
 *  viewer's: how much of their library falls in it, and who. */
export type ExploreCard = {
  slug: string
  kind: 'genre' | 'mood'
  title: string
  title_en: string
  mine: number
  affinity: number
  artists: string[]
  covers: string[]
}

export type ExploreOverview = {
  genres: ExploreCard[]
  moods: ExploreCard[]
  /** Slugs of the viewer's own genres, best first. */
  yours: string[]
  /** Pages still loading upstream: ask again shortly. */
  pending: number
}

/** A YouTube Music track, with its catalog row when it is already here. */
export type ExploreTrack = ExternalCatalogItem & { catalog: CatalogItem | null }

export type YtmPlaylistCard = { id: string; title: string; subtitle: string; thumbnail_url: string | null }

export type YtmAlbumCard = { id: string; title: string; artist: string | null; thumbnail_url: string | null }

export type ExploreDetail = {
  category: Pick<ExploreCard, 'slug' | 'kind' | 'title' | 'title_en'>
  library: CatalogItem[]
  library_total: number
  songs: ExploreTrack[]
  shelves: { title: string; playlists: YtmPlaylistCard[] }[]
  albums: YtmAlbumCard[]
}

export type YtmPlaylistDetail = {
  playlist: {
    id: string
    title: string
    author: string | null
    description: string | null
    thumbnail_url: string | null
    url: string
  }
  tracks: ExploreTrack[]
}

/** "More like this" radio for a track: what you already have (playable) plus
 * new candidates to download. */
/** Why the engine picked a track: close to the session, from upstream radio,
 * a favourite, or something the listener has never played. */
export type PickReason = 'similar' | 'radio' | 'favorite' | 'discovery'

export type RadioFeed = {
  db: (CatalogItem & { reason?: PickReason })[]
  external: ExternalCatalogItem[]
}

export type QueueNextResponse = {
  /** 'artist': more of the artist the queue was started from. */
  items: (CatalogItem & { reason: PickReason | 'artist'; seed: string | null })[]
  external: ExternalCatalogItem[]
  /** Video ids of both lists in the order they play: more recommendations of
   *  a playlist, catalog and YouTube Music mixed. */
  order?: string[]
}

/** A song to add to one of your playlists: already in the catalog (added at
 * once) or on YouTube Music (downloaded straight into the playlist). */
export type PlaylistRecommendation =
  | (CatalogItem & { source: 'catalog'; reason: PickReason })
  | (ExternalCatalogItem & { source: 'external' })

export type PlaylistRecommendationsResponse = {
  items: PlaylistRecommendation[]
}

export type ListenOutcome = 'complete' | 'skip' | 'partial'

/** A preview being kept in the catalog: there (`ready`), downloading
 *  (`pending`, its job on /ws/progress), `failed` lately, refused for now
 *  (`busy`) or never asked for (`none`). */
export type PreviewKeep =
  | { status: 'ready'; track: CatalogItem }
  | { status: 'pending'; job_id: string }
  | { status: 'failed' | 'busy' | 'none' }

/** One of the daily-mix kinds the backend blends for variety. */
export type DailyMixKind =
  | 'artist'
  | 'cluster'
  | 'decade'
  | 'on_repeat'
  | 'deep_cuts'
  | 'discovery'
  | 'rediscover'

/** A rotating daily mix. Depending on `kind` it's playable catalog tracks
 * (anchored to an artist / era / listening history) or, for `discovery`, mostly
 * `external` tracks not downloaded yet (playing one fetches it to the catalog). */
export type DailyMix = {
  id: string
  kind: DailyMixKind
  title: string
  subtitle: string
  accent: CatalogAccent
  tracks: CatalogItem[]
  external: ExternalCatalogItem[]
  /** Up to 4 thumbnails for a collage cover. */
  cover_urls: string[]
}

export type DailyMixesResponse = {
  mixes: DailyMix[]
  /** True when mixes are built from the user's own listening history. */
  personalized: boolean
}

/** A library-addition event for the shared activity feed. Carries enough to
 * render + play the track, plus who added it and when. */
export type ActivityItem = {
  username: string | null
  added_at: string
  video_id: string
  codec: string
  bitrate: string
  title: string | null
  artist: string | null
  album?: string | null
  album_artist?: string | null
  release_year?: number | null
  duration_sec: number | null
  thumbnail_url: string | null
  source_url: string
  file_size: number | null
}

export type ActivityResponse = {
  items: ActivityItem[]
}


/** Personal listening stats over a window — a lightweight "wrapped". */
export type StatsPeriod = 'week' | 'month' | 'year' | 'all' | 'days'

export type StatsResponse = {
  period: StatsPeriod
  offset: number
  start: string
  end: string
  /** Whether the user has listened to anything at all, in any period. */
  has_listens: boolean
  has_previous: boolean
  has_next: boolean
  /** Set when the period has plays from before the app measured listening
   *  time; those count as the whole song. The date measuring began. */
  estimated_until: string | null
  totals: { minutes: number; listens: number; tracks: number; artists: number; days: number }
  previous: { minutes: number; listens: number; partial: boolean } | null
  unit: 'day' | 'month' | 'year'
  timeline: { bucket: string; minutes: number }[]
  clock: { hours: number[]; weekdays: number[] }
  top_tracks: (CatalogItem & { minutes: number; listens: number })[]
  top_artists: { artist: string; minutes: number; listens: number }[]
  top_albums: { album: string; artist: string | null; minutes: number; tracks: number; thumbnail_url: string | null }[]
  top_genres: { slug: string; title: string; title_en: string; minutes: number; share: number }[]
  discoveries: {
    artists: { artist: string; minutes: number }[]
    artist_count: number
    tracks: (CatalogItem & { minutes: number })[]
    track_count: number
  } | null
}

// ── Albums (YouTube Music) ────────────────────────────────────────────────────

/** An album cover card from `/api/albums/search`. */
export type AlbumCard = {
  album_id: string
  title: string | null
  artist: string | null
  thumbnail: string | null
  track_count: number
  /** Canonical album URL — handed to the playlist-download flow to grab it all. */
  url: string
}

export type AlbumsSearchResponse = {
  albums: AlbumCard[]
}

/** Full album: header + the ordered tracklist. `tracks` is every track in album
 * order (external shape); `db` holds the ones already in the catalog (playable
 * now) — the client matches them by video_id to pick a playable vs download row. */
export type AlbumDetailResponse = {
  album: AlbumCard
  tracks: ExternalCatalogItem[]
  db: CatalogItem[]
}

// ── Artists (YouTube Music) ──────────────────────────────────────────────────

/** One of an artist's most played songs; `db` is the catalog copy that plays
 *  it, when there is one. */
export type ArtistSong = ExternalCatalogItem & { db: CatalogItem | null }

/** An album, single or EP on the artist's page; opens at /albums/:album_id. */
export type ArtistRelease = {
  album_id: string
  title: string | null
  year: string | null
  thumbnail: string | null
  type: 'album' | 'single' | 'ep'
}

export type RelatedArtist = { id: string; name: string; image: string | null }

/** `/api/artists/page`. `ytm` says whether YouTube Music answered, doesn't
 *  know the artist or failed; `catalog` (what the catalog has by them and
 *  isn't in `top`) comes back in every case. */
export type ArtistPageResponse = {
  id: string | null
  name: string
  image: string | null
  ytm: 'ok' | 'unknown' | 'failed'
  top: ArtistSong[]
  albums: ArtistRelease[]
  singles: ArtistRelease[]
  /** Whether YouTube Music has more of each kind than the page's shelf
   *  (`/api/artists/discography`). */
  more: Record<'albums' | 'singles', boolean>
  related: RelatedArtist[]
  catalog: CatalogItem[]
}

// ── Playlists ────────────────────────────────────────────────────────────────

export type PlaylistVisibility = 'public' | 'private'

export type PlaylistSummary = {
  id: string
  owner_id: string
  name: string
  description: string | null
  visibility: PlaylistVisibility
  cover_url: string | null
  /** Covers of the first distinct albums, for the collage when there's no cover_url. */
  cover_urls: string[]
  source_url: string | null
  created_at: string
  updated_at: string
  track_count: number
  is_owner: boolean
}

export type PlaylistTrackRow = {
  video_id: string
  codec: string
  bitrate: string
  title: string | null
  artist: string | null
  album?: string | null
  album_artist?: string | null
  release_year?: number | null
  duration_sec: number | null
  thumbnail_url: string | null
  source_url: string
  file_size: number | null
  position: number
  added_at: string
}

export type PlaylistDetail = {
  id: string
  owner_id: string
  name: string
  description: string | null
  visibility: PlaylistVisibility
  cover_url: string | null
  /** Where an imported playlist came from. */
  source_url: string | null
  created_at: string
  updated_at: string
  is_owner: boolean
  tracks: PlaylistTrackRow[]
}

export type PlaylistsResponse = {
  items: PlaylistSummary[]
  liked_count?: number
}

// ── Admin ──────────────────────────────────────────────────────────────────

export type AdminOverview = {
  users: number
  tracks: number
  storage_bytes: number
  plays: number
  active_jobs: number
  playlists: number
  schema_version: number
  yt_dlp_version: string
}

export type AdminUser = {
  user_id: string
  username: string
  role: string
  avatar_url?: string | null
  last_seen_at: string
  library_count: number
  play_count: number
}

export type AdminUsersResponse = { users: AdminUser[] }

/** One signed-in device. platform is null until its app says what it is:
 *  builds from before the apps did, and browsers that haven't loaded since. */
export type AdminDevice = {
  username: string
  platform: 'web' | 'android' | 'ios' | 'desktop' | null
  variant: string | null
  version: string | null
  last_seen_at: string
  reported_at: string | null
  created_at: string
}

export type AdminDevicesResponse = {
  devices: AdminDevice[]
  /** Newest published version of each app; null when unknown. */
  latest: { desktop: string | null; mobile: string | null }
}

// Reuses the existing JobRow type (admin sees the same rows across all owners).
export type AdminJobsResponse = { jobs: JobRow[] }

export type AdminTrackSort = 'largest' | 'smallest' | 'newest' | 'oldest' | 'popular'

export type AdminTrack = {
  video_id: string
  codec: string
  bitrate: string
  title: string | null
  artist: string | null
  album: string | null
  duration_sec: number | null
  file_path: string
  file_size: number | null
  downloaded_at: string
  owner_count: number
  /** Number of playlists referencing this track — deleting it cascades these. */
  playlist_count: number
  file_exists: boolean
}

export type AdminTracksResponse = { tracks: AdminTrack[] }

export type AdminDeleteTrackResponse = {
  ok: true
  deleted: true
  bytes_reclaimed: number
  owner_count: number
  playlist_count: number
}

export type AdminSystem = {
  yt_dlp_version: string
  cookies: {
    configured: boolean
    source: 'data' | 'file' | 'repo' | 'none'
    error: string | null
    /** Expiry summary parsed from cookies.txt; null when no cookies file is set. */
    expiry: {
      total: number
      expired_count: number
      min_expiry: number | null
      days_remaining: number | null
    } | null
    /** Listings YouTube turned away without a session and that went again
     *  with the cookies, since the server started; `last_at` in unix time. */
    listing_fallbacks?: { count: number; last_at: number | null }
  }
  extraction: {
    ok: boolean | null
    error: string | null
    checked_at: number
  }
  db: { path: string; size_bytes: number }
  library: {
    path: string
    used_bytes: number
    total_bytes: number
    free_bytes: number
  }
}

export type WsEvent =
  | { type: 'snapshot'; job: JobRow }
  | {
      type: 'metadata'
      title?: string | null
      uploader?: string | null
      thumbnail_url?: string | null
      duration_sec?: number | null
      playlist_title?: string | null
      playlist_count?: number | null
    }
  | { type: 'progress'; value: number }
  | { type: 'status'; value: JobStatus }
  | { type: 'track'; index: number; total: number; title: string }
  | {
      type: 'track_skipped'
      index: number
      total: number
      title: string
      message: string
      /** 'no_match': a track-list import found nothing on YouTube Music. */
      reason?: string
    }
  | {
      type: 'done'
      filename: string | null
      imported?: number
      reused?: number
      skipped?: number
    }
  | {
      type: 'error'
      message: string
      /** 'not_music': a library import of something that isn't music.
       *  A playlist the server can't list: 'private_not_yours' (private and
       *  not on the linked YouTube account), 'link_to_import' (private, no
       *  account linked), 'relink' (the link was revoked), 'google_down'
       *  (Google didn't answer for the liked videos). */
      reason?: string
    }
  | { type: 'cancelled' }

export type YtmSync = {
  available: boolean
  enabled: boolean
  interval_sec: number
  last_run_at: string | null
  last_error: string | null
  last_added: number
  total_added: number
}

/** A playlist of the YouTube Music account the server signs in with. */
export type YtmPlaylist = {
  id: string
  title: string
  count: number | null
  thumbnail: string | null
  url: string
  /** The in-app copy, when it was imported already. */
  playlist_id: string | null
}
