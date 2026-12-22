//! The API's JSON shapes (frontend/src/shared/api/types.ts). Every track-like
//! row (library, catalog, playlist, activity, YouTube Music) reads into
//! `Track`: the fields one kind lacks stay empty.

use serde::{Deserialize, Deserializer, Serialize};

pub(crate) fn null_default<'de, D: Deserializer<'de>, T: Default + Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// SQLite hands back 0/1 for booleans in some rows.
fn loose_bool<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(match Option::<serde_json::Value>::deserialize(d)? {
        Some(serde_json::Value::Bool(b)) => b,
        Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        _ => false,
    })
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct WhoAmI {
    // Whose songs saved for offline are whose (offline/): kept with the
    // account, so they're there when starting with no connection.
    #[serde(default)]
    pub user_id: String,
    pub username: String,
    pub role: String,
    // The HomeAuth account as of the last login or refresh.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub surname: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub mfa_enabled: Option<bool>,
    #[serde(default)]
    pub member_since: Option<String>,
    #[serde(default)]
    pub avatar_url: Option<String>,
}

impl WhoAmI {
    /// "Name Surname" when HomeAuth has one, else the username.
    pub fn display_name(&self) -> String {
        let full = [self.name.as_deref(), self.surname.as_deref()].into_iter().flatten().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
        if full.is_empty() { self.username.clone() } else { full }
    }

    /// Who Home greets: the first name, else the username.
    pub fn first_name(&self) -> String {
        self.name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&self.username).to_string()
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct AuthConfig {
    #[serde(default)]
    pub register_url: Option<String>,
    #[serde(default)]
    pub account_url: Option<String>,
    #[serde(default)]
    pub forgot_url: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Track {
    #[serde(alias = "id")]
    pub video_id: String,
    #[serde(deserialize_with = "null_default")]
    pub codec: String,
    #[serde(deserialize_with = "null_default")]
    pub bitrate: String,
    #[serde(deserialize_with = "null_default")]
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub artist: String,
    #[serde(deserialize_with = "null_default")]
    pub album: String,
    #[serde(deserialize_with = "null_default")]
    pub album_artist: String,
    pub release_year: Option<i64>,
    pub duration_sec: Option<f64>,
    #[serde(alias = "thumbnail", deserialize_with = "null_default")]
    pub thumbnail_url: String,
    #[serde(alias = "url", deserialize_with = "null_default")]
    pub source_url: String,
    pub file_size: Option<i64>,
    #[serde(deserialize_with = "null_default")]
    pub added_at: String,
    #[serde(deserialize_with = "null_default")]
    pub downloaded_at: String,
    pub owner_count: Option<i64>,
    #[serde(deserialize_with = "loose_bool")]
    pub is_owned: bool,
    pub position: Option<i64>,
    #[serde(deserialize_with = "null_default")]
    pub username: String,
    #[serde(deserialize_with = "null_default")]
    pub reason: String,
    #[serde(deserialize_with = "null_default")]
    pub source_playlist_title: String,
    pub minutes: Option<f64>,
    pub listens: Option<i64>,
    /// YouTube Music rows carry the catalog row when the song is already here.
    pub catalog: Option<Box<Track>>,
    /// A plain YouTube video (search's Videos), not a song: it only ever
    /// plays as a preview, never kept into the catalog.
    pub no_keep: bool,
}

impl Track {
    /// In the catalog, so it plays from the server's file.
    pub fn playable(&self) -> bool {
        !self.codec.is_empty()
    }

    /// A preview the server can keep once its play counts (keep.rs).
    pub fn keepable(&self) -> bool {
        !self.playable() && !self.no_keep
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Items<T> {
    pub items: Vec<T>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct PlaylistSummary {
    pub id: String,
    pub owner_id: String,
    pub name: String,
    #[serde(deserialize_with = "null_default")]
    pub description: String,
    pub visibility: String,
    #[serde(deserialize_with = "null_default")]
    pub cover_url: String,
    pub cover_urls: Vec<String>,
    #[serde(deserialize_with = "null_default")]
    pub source_url: String,
    pub created_at: String,
    pub updated_at: String,
    pub track_count: i64,
    pub is_owner: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct PlaylistsResponse {
    pub items: Vec<PlaylistSummary>,
    pub liked_count: Option<i64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct PlaylistDetail {
    pub id: String,
    pub owner_id: String,
    pub name: String,
    #[serde(deserialize_with = "null_default")]
    pub description: String,
    pub visibility: String,
    #[serde(deserialize_with = "null_default")]
    pub cover_url: String,
    #[serde(deserialize_with = "null_default")]
    pub source_url: String,
    pub created_at: String,
    pub updated_at: String,
    pub is_owner: bool,
    pub tracks: Vec<Track>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Job {
    pub id: String,
    pub url: String,
    #[serde(deserialize_with = "null_default")]
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub uploader: String,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail_url: String,
    pub duration_sec: Option<f64>,
    pub format_code: String,
    #[serde(deserialize_with = "null_default")]
    pub resolution: String,
    #[serde(deserialize_with = "null_default")]
    pub ext: String,
    pub size_bytes: Option<i64>,
    pub status: String,
    pub progress_pct: f64,
    #[serde(deserialize_with = "null_default")]
    pub error_message: String,
    #[serde(deserialize_with = "loose_bool")]
    pub is_playlist: bool,
    #[serde(deserialize_with = "null_default")]
    pub playlist_title: String,
    pub playlist_count: Option<i64>,
    pub created_at: String,
    #[serde(deserialize_with = "null_default")]
    pub started_at: String,
    #[serde(deserialize_with = "null_default")]
    pub completed_at: String,
    #[serde(deserialize_with = "null_default")]
    pub owner_id: String,
    /// The job a Retry of this one started: it can't be retried again.
    pub retried_as: Option<String>,
    /// A finished file job's file, while the server still has it waiting
    /// (/api/jobs only).
    #[serde(deserialize_with = "null_default")]
    pub file_name: String,
}

impl Job {
    pub fn active(&self) -> bool {
        matches!(self.status.as_str(), "queued" | "downloading" | "merging" | "transcoding")
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct DailyMix {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub accent: String,
    pub tracks: Vec<Track>,
    pub external: Vec<Track>,
    pub cover_urls: Vec<String>,
}

impl DailyMix {
    /// What playing it plays: its songs here, then the ones still on
    /// YouTube Music as previews, as its page lists them.
    pub fn queue(&self) -> Vec<Track> {
        self.tracks.iter().chain(self.external.iter().filter(|t| !t.playable())).cloned().collect()
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct DailyMixes {
    pub mixes: Vec<DailyMix>,
    pub personalized: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Discover {
    pub db: Vec<Track>,
    pub external: Vec<Track>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct QueueNext {
    pub items: Vec<Track>,
    pub external: Vec<Track>,
    /// The play order across both, by video id, when it's set (a
    /// playlist's recommendations).
    #[serde(deserialize_with = "null_default")]
    pub order: Vec<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct AlbumCard {
    #[serde(alias = "id")]
    pub album_id: String,
    #[serde(deserialize_with = "null_default")]
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub artist: String,
    #[serde(alias = "thumbnail_url", deserialize_with = "null_default")]
    pub thumbnail: String,
    pub track_count: i64,
    #[serde(deserialize_with = "null_default")]
    pub url: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct AlbumDetail {
    pub album: AlbumCard,
    pub tracks: Vec<Track>,
    pub db: Vec<Track>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct SearchResult {
    pub id: String,
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub channel: String,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail: String,
    pub duration_seconds: Option<f64>,
    pub view_count: Option<i64>,
    pub url: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ExploreCard {
    pub slug: String,
    pub kind: String,
    pub title: String,
    pub title_en: String,
    pub mine: i64,
    pub affinity: f64,
    pub artists: Vec<String>,
    pub covers: Vec<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ExploreOverview {
    pub genres: Vec<ExploreCard>,
    pub moods: Vec<ExploreCard>,
    pub yours: Vec<String>,
    pub pending: i64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct YtmPlaylistCard {
    pub id: String,
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub subtitle: String,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail_url: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Shelf {
    pub title: String,
    pub playlists: Vec<YtmPlaylistCard>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ExploreDetail {
    pub category: ExploreCard,
    pub library: Vec<Track>,
    pub library_total: i64,
    pub songs: Vec<Track>,
    pub shelves: Vec<Shelf>,
    pub albums: Vec<AlbumCard>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct YtmPlaylistInfo {
    pub id: String,
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub author: String,
    #[serde(deserialize_with = "null_default")]
    pub description: String,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail_url: String,
    pub url: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct YtmPlaylistDetail {
    pub playlist: YtmPlaylistInfo,
    pub tracks: Vec<Track>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Totals {
    pub minutes: f64,
    pub listens: i64,
    pub tracks: i64,
    pub artists: i64,
    pub days: i64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Previous {
    pub minutes: f64,
    pub listens: i64,
    pub partial: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Bucket {
    pub bucket: String,
    pub minutes: f64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Clock {
    pub hours: Vec<f64>,
    pub weekdays: Vec<f64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct TopArtist {
    pub artist: String,
    pub minutes: f64,
    pub listens: i64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct TopAlbum {
    pub album: String,
    #[serde(deserialize_with = "null_default")]
    pub artist: String,
    pub minutes: f64,
    pub tracks: i64,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail_url: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct TopGenre {
    pub slug: String,
    pub title: String,
    pub title_en: String,
    pub minutes: f64,
    pub share: f64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Discoveries {
    pub artists: Vec<TopArtist>,
    pub artist_count: i64,
    pub tracks: Vec<Track>,
    pub track_count: i64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Stats {
    pub period: String,
    pub offset: i64,
    pub start: String,
    pub end: String,
    pub has_listens: bool,
    pub has_previous: bool,
    pub has_next: bool,
    #[serde(deserialize_with = "null_default")]
    pub estimated_until: String,
    pub totals: Totals,
    pub previous: Option<Previous>,
    pub unit: String,
    pub timeline: Vec<Bucket>,
    pub clock: Clock,
    pub top_tracks: Vec<Track>,
    pub top_artists: Vec<TopArtist>,
    pub top_albums: Vec<TopAlbum>,
    pub top_genres: Vec<TopGenre>,
    pub discoveries: Option<Discoveries>,
}

/// A year as YouTube Music gives it: text, or now and then a number.
fn loose_string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(match Option::<serde_json::Value>::deserialize(d)? {
        Some(serde_json::Value::String(s)) => s,
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => String::new(),
    })
}

/// One of an artist's most played songs on YouTube Music; `db` is the
/// catalog copy that plays it, when there is one.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ArtistSong {
    #[serde(flatten)]
    pub song: Track,
    pub db: Option<Track>,
}

/// An album, single or EP on an artist's page; opens as an album.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ArtistRelease {
    pub album_id: String,
    #[serde(deserialize_with = "null_default")]
    pub title: String,
    #[serde(deserialize_with = "loose_string")]
    pub year: String,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail: String,
    /// album, single or ep
    #[serde(rename = "type", deserialize_with = "null_default")]
    pub kind: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct RelatedArtist {
    pub id: String,
    pub name: String,
    #[serde(deserialize_with = "null_default")]
    pub image: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ReleasesMore {
    pub albums: bool,
    pub singles: bool,
}

/// `/api/artists/page`. `ytm` says whether YouTube Music answered ("ok"),
/// doesn't know them ("unknown") or failed; `catalog`, what the catalog has
/// by them besides `top`, comes back in every case.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ArtistView {
    pub id: Option<String>,
    pub name: String,
    #[serde(deserialize_with = "null_default")]
    pub image: String,
    pub ytm: String,
    pub top: Vec<ArtistSong>,
    pub albums: Vec<ArtistRelease>,
    pub singles: Vec<ArtistRelease>,
    pub more: ReleasesMore,
    pub related: Vec<RelatedArtist>,
    pub catalog: Vec<Track>,
}

/// `/api/preview/{id}/keep`: in the catalog (`ready`, with its row),
/// downloading (`pending`, its job), `failed` lately, refused for now
/// (`busy`) or never asked for (`none`).
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct PreviewKeep {
    pub status: String,
    pub track: Option<Track>,
    #[serde(deserialize_with = "null_default")]
    pub job_id: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ArtistImages {
    pub images: std::collections::HashMap<String, Option<String>>,
    pub pending: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::{Job, WhoAmI};

    #[test]
    fn a_job_reads_with_the_newer_fields() {
        let j: Job = serde_json::from_value(serde_json::json!({
            "id": "j2", "url": "https://youtu.be/x", "status": "error", "progress_pct": 0.0,
            "file_name": "x.mp3", "playlist_id": "p1", "retried_as": "j3"
        }))
        .unwrap();
        assert_eq!(j.retried_as.as_deref(), Some("j3"));
        // its file, still waiting on the server
        assert_eq!(j.file_name, "x.mp3");
        let j: Job = serde_json::from_value(serde_json::json!({ "id": "j1", "retried_as": null, "file_name": null })).unwrap();
        assert_eq!((j.retried_as, j.file_name.as_str()), (None, ""));
    }

    #[test]
    fn an_artist_page_reads_its_songs_with_their_catalog_copy() {
        let v: super::ArtistView = serde_json::from_value(serde_json::json!({
            "id": "UCx", "name": "Glass Harbor", "image": null, "ytm": "ok",
            "top": [
                { "video_id": "a1", "title": "Here", "artist": "Glass Harbor", "thumbnail_url": "t", "duration_sec": 200,
                  "source_url": "u", "db": { "video_id": "a1", "codec": "mp3", "bitrate": "320", "title": "Here", "is_owned": 1 } },
                { "video_id": "a2", "title": "Not yet", "artist": "Glass Harbor", "thumbnail_url": null, "duration_sec": null, "db": null }
            ],
            "albums": [{ "album_id": "MPREb_1", "title": "Low Tide", "year": 2021, "thumbnail": null, "type": "album" }],
            "singles": [{ "album_id": "MPREb_2", "title": null, "year": "2024", "thumbnail": "s", "type": "ep" }],
            "more": { "albums": false, "singles": true },
            "related": [{ "id": "UCy", "name": "Other", "image": null }],
            "catalog": [{ "video_id": "c1", "codec": "mp3", "bitrate": "320", "title": "Old one" }]
        }))
        .unwrap();
        assert_eq!(v.image, "");
        assert_eq!(v.top[0].song.video_id, "a1");
        assert!(v.top[0].db.as_ref().is_some_and(|t| t.playable() && t.is_owned));
        assert!(v.top[1].db.is_none() && !v.top[1].song.playable());
        assert_eq!((v.albums[0].year.as_str(), v.singles[0].year.as_str()), ("2021", "2024"));
        assert_eq!(v.singles[0].kind, "ep");
        assert!(v.more.singles && !v.more.albums);
        assert_eq!(v.related[0].name, "Other");
        assert_eq!(v.catalog[0].title, "Old one");
    }

    #[test]
    fn a_mix_plays_its_songs_then_its_previews() {
        let t = |id: &str, codec: &str| super::Track { video_id: id.into(), codec: codec.into(), ..Default::default() };
        let mix = super::DailyMix { tracks: vec![t("a", "mp3"), t("b", "opus")], external: vec![t("x", ""), t("y", "")], ..Default::default() };
        let ids: Vec<String> = mix.queue().into_iter().map(|t| t.video_id).collect();
        assert_eq!(ids, ["a", "b", "x", "y"]);
        let only = super::DailyMix { external: vec![t("x", "")], ..Default::default() };
        assert_eq!(only.queue().len(), 1);
    }

    #[test]
    fn keeping_a_preview_reads_each_answer() {
        let k = |v| serde_json::from_value::<super::PreviewKeep>(v).unwrap();
        let ready = k(serde_json::json!({ "status": "ready", "track": { "video_id": "a1", "codec": "mp3", "bitrate": "320" } }));
        assert!(ready.status == "ready" && ready.track.is_some_and(|t| t.playable()));
        let pending = k(serde_json::json!({ "status": "pending", "job_id": "j1" }));
        assert_eq!((pending.status.as_str(), pending.job_id.as_str()), ("pending", "j1"));
        let busy = k(serde_json::json!({ "status": "busy" }));
        assert!(busy.track.is_none() && busy.job_id.is_empty());
    }

    #[test]
    fn only_a_song_preview_is_kept() {
        let song = super::Track { video_id: "a".into(), codec: "mp3".into(), ..Default::default() };
        let preview = super::Track { video_id: "b".into(), ..Default::default() };
        let video = super::Track { no_keep: true, ..preview.clone() };
        assert!(!song.keepable() && preview.keepable() && !video.keepable());
        let back: super::Track = serde_json::from_value(serde_json::to_value(&video).unwrap()).unwrap();
        assert!(back.no_keep);
    }

    #[test]
    fn home_greets_the_first_name_else_the_username() {
        let me = |name: Option<&str>| WhoAmI { username: "admin".into(), name: name.map(str::to_string), surname: Some("Molina".into()), ..Default::default() };
        assert_eq!(me(Some("Rafael")).first_name(), "Rafael");
        assert_eq!(me(Some("  ")).first_name(), "admin");
        assert_eq!(me(None).first_name(), "admin");
    }
}
