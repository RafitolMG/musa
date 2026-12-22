//! What the offline manifest means, apart from the disk and the UI so it can
//! be tested as it is. The phone's rules (frontend/src/features/offline/
//! manifest.ts), kept the same so both apps behave alike; there is no `user`
//! here, since every account has a directory of its own.

use crate::model::Track;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MANIFEST: &str = "manifest.json";
/// Written first and then renamed over MANIFEST, so a write cut short never
/// leaves the only copy half-written.
pub const MANIFEST_NEXT: &str = "manifest.json.next";
/// The saves still to finish (see `Pending`).
pub const PENDING: &str = "pending.json";
/// What a transfer writes to until it's complete.
pub const PART: &str = ".part";

/// Where an unreadable manifest is moved aside instead of being overwritten,
/// one per time it happened so a second one doesn't replace the first.
pub fn broken_copy(at_ms: i64) -> String {
    format!("manifest.json.{at_ms}.broken")
}

pub fn is_broken_copy(name: &str) -> bool {
    let Some(mid) = name.strip_prefix("manifest.json.").and_then(|r| r.strip_suffix("broken")) else { return false };
    mid.is_empty() || mid.strip_suffix('.').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// The collections that aren't a list of the server's.
pub const LIKED: &str = "liked";
/// Songs saved one by one, from the track menu.
pub const SONGS: &str = "songs";

/// What a collection is, by its id.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Liked,
    Songs,
    Album,
    Playlist,
}

impl Kind {
    pub fn of(id: &str) -> Kind {
        match id {
            LIKED => Kind::Liked,
            SONGS => Kind::Songs,
            _ if id.starts_with("album:") => Kind::Album,
            _ => Kind::Playlist,
        }
    }
}

/// An album's id: its title and first artist, trimmed and lowercase, so an
/// album by someone else with the same name is another one. Only the first
/// artist: YouTube Music names one ("Bad Bunny") where the songs name every
/// one on them ("Bad Bunny, Chencho Corleone"), and either way in is the
/// same album.
pub fn album_id(title: &str, artist: &str) -> String {
    let first = artist.split(',').map(str::trim).find(|a| !a.is_empty()).unwrap_or_default();
    format!("album:{}|{}", title.trim().to_lowercase(), first.to_lowercase())
}

/// The id an album saved under an older key has now (they had the whole
/// artist in it).
fn album_canon(id: &str) -> Option<String> {
    let (title, artist) = id.strip_prefix("album:")?.rsplit_once('|')?;
    Some(album_id(title, artist))
}

/// The saved album these names (title, artist) or this YouTube Music id
/// point at, under whatever key it was saved: the id they make, one saved
/// with that YouTube Music id, or one saved under an older key.
pub fn find_album(m: &Manifest, names: &[(&str, &str)], ytm: Option<&str>) -> Option<String> {
    let ids: Vec<String> = names.iter().filter(|(t, _)| !t.trim().is_empty()).map(|(t, a)| album_id(t, a)).collect();
    let albums = || m.playlists.iter().filter(|(k, _)| Kind::of(k) == Kind::Album);
    ids.iter()
        .find(|id| m.playlists.contains_key(*id))
        .cloned()
        .or_else(|| ytm.filter(|y| !y.is_empty()).and_then(|y| albums().find(|(_, c)| c.ytm_id.as_deref() == Some(y)).map(|(k, _)| k.clone())))
        .or_else(|| albums().find(|(k, _)| album_canon(k).is_some_and(|c| ids.contains(&c))).map(|(k, _)| k.clone()))
}

/// One saved track, with everything needed to play it with no server and to
/// count the collections that hold it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Entry {
    pub video_id: String,
    #[serde(default)]
    pub codec: String,
    #[serde(default)]
    pub bitrate: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub album_artist: Option<String>,
    #[serde(default)]
    pub release_year: Option<i64>,
    #[serde(default)]
    pub duration_sec: Option<f64>,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    /// File names in the account's directory.
    #[serde(rename = "audioFile")]
    pub audio_file: String,
    #[serde(rename = "coverFile", default)]
    pub cover_file: Option<String>,
    #[serde(default)]
    pub bytes: u64,
    /// The collections this track was saved for; its files go when none is
    /// left.
    #[serde(rename = "playlistIds")]
    pub playlist_ids: Vec<String>,
}

fn opt(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

impl Entry {
    pub fn key(&self) -> String {
        track_key(&self.video_id, &self.codec, &self.bitrate)
    }

    pub fn new(t: &Track, audio_file: String, cover_file: Option<String>, bytes: u64, collection: &str) -> Entry {
        Entry {
            video_id: t.video_id.clone(),
            codec: t.codec.clone(),
            bitrate: t.bitrate.clone(),
            title: opt(&t.title),
            artist: opt(&t.artist),
            album: opt(&t.album),
            album_artist: opt(&t.album_artist),
            release_year: t.release_year,
            duration_sec: t.duration_sec,
            thumbnail_url: opt(&t.thumbnail_url),
            source_url: opt(&t.source_url),
            audio_file,
            cover_file,
            bytes,
            playlist_ids: vec![collection.to_string()],
        }
    }

    /// The song as the rest of the app knows it.
    pub fn track(&self) -> Track {
        let s = |v: &Option<String>| v.clone().unwrap_or_default();
        Track {
            video_id: self.video_id.clone(),
            codec: self.codec.clone(),
            bitrate: self.bitrate.clone(),
            title: s(&self.title),
            artist: s(&self.artist),
            album: s(&self.album),
            album_artist: s(&self.album_artist),
            release_year: self.release_year,
            duration_sec: self.duration_sec,
            thumbnail_url: s(&self.thumbnail_url),
            source_url: s(&self.source_url),
            // owned is liked: only what Me gusta holds here
            is_owned: self.playlist_ids.iter().any(|p| p == LIKED),
            ..Default::default()
        }
    }

    /// The song's details as the server has them now (a title or an artist
    /// corrected, an album filled in). A field the row doesn't carry is left
    /// as it was. Whether anything changed.
    pub fn refresh(&mut self, t: &Track) -> bool {
        let before = self.clone();
        let text = |field: &mut Option<String>, v: &str| {
            if !v.is_empty() {
                *field = Some(v.to_string());
            }
        };
        text(&mut self.title, &t.title);
        text(&mut self.artist, &t.artist);
        text(&mut self.album, &t.album);
        text(&mut self.album_artist, &t.album_artist);
        if t.release_year.is_some() {
            self.release_year = t.release_year;
        }
        if t.duration_sec.is_some() {
            self.duration_sec = t.duration_sec;
        }
        *self != before
    }

    fn files(&self) -> Vec<&str> {
        let mut f = vec![self.audio_file.as_str()];
        if let Some(c) = &self.cover_file {
            f.push(c);
        }
        f
    }
}

/// A saved playlist, album, Me gusta or the songs saved one by one. `order`:
/// its songs (see `track_key`) in the order of its list.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Collection {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<Vec<String>>,
    /// A playlist's own cover, the one uploaded for it: the server's URL (a
    /// new upload gets a new one) and the copy here. Both or neither.
    #[serde(rename = "coverUrl", default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    #[serde(rename = "coverFile", default, skip_serializing_if = "Option::is_none")]
    pub cover_file: Option<String>,
    /// An album's id on YouTube Music, for the pages that go by it.
    #[serde(rename = "ytmId", default, skip_serializing_if = "Option::is_none")]
    pub ytm_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Manifest {
    pub tracks: Vec<Entry>,
    pub playlists: BTreeMap<String, Collection>,
}

pub fn track_key(video_id: &str, codec: &str, bitrate: &str) -> String {
    format!("{video_id}|{codec}|{bitrate}")
}

pub fn key_of(t: &Track) -> String {
    track_key(&t.video_id, &t.codec, &t.bitrate)
}

/// The manifest in `text`, or None when it isn't a whole one. Entries
/// without what's needed to play them are left out, not the whole file.
pub fn parse(text: &[u8]) -> Option<Manifest> {
    let v: serde_json::Value = serde_json::from_slice(text).ok()?;
    let o = v.as_object()?;
    let tracks = o
        .get("tracks")
        .and_then(|t| t.as_array())
        .map(|a| a.iter().filter_map(|e| serde_json::from_value::<Entry>(e.clone()).ok()).collect())
        .unwrap_or_default();
    let playlists = o
        .get("playlists")
        .and_then(|p| p.as_object())
        .map(|p| p.iter().filter_map(|(k, c)| serde_json::from_value::<Collection>(c.clone()).ok().map(|c| (k.clone(), c))).collect())
        .unwrap_or_default();
    Some(Manifest { tracks, playlists })
}

/// Add what a copy set aside lists to `into`. Adding the same copy twice
/// changes nothing.
pub fn merge(into: &mut Manifest, from: Manifest) {
    for (k, c) in from.playlists {
        let have = into.playlists.entry(k).or_insert_with(|| c.clone());
        // the lost copy knew its cover (dropped at open if the file went)
        if have.cover_file.is_none() && c.cover_file.is_some() {
            have.cover_url = c.cover_url;
            have.cover_file = c.cover_file;
        }
    }
    let mut have: HashMap<String, usize> = into.tracks.iter().enumerate().map(|(i, e)| (e.key(), i)).collect();
    for e in from.tracks {
        match have.get(&e.key()) {
            Some(&i) => {
                let same = &mut into.tracks[i];
                for p in e.playlist_ids {
                    if !same.playlist_ids.contains(&p) {
                        same.playlist_ids.push(p);
                    }
                }
            }
            None => {
                have.insert(e.key(), into.tracks.len());
                into.tracks.push(e);
            }
        }
    }
}

// ── File names ───────────────────────────────────────────────────────────────

pub fn safe(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect()
}

/// Names Windows keeps for devices, whatever the extension: "CON.jpg" can't
/// be a file there.
const RESERVED: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// `safe`, and never empty nor a Windows device name: a file or folder name
/// on every system.
pub fn safe_name(s: &str) -> String {
    let mut out = safe(s);
    if out.is_empty() || RESERVED.contains(&out.to_lowercase().as_str()) {
        out.insert(0, '_');
    }
    out
}

/// The extension follows the container, so a player outside the app can
/// open the file too.
fn audio_ext(codec: &str) -> &'static str {
    match codec {
        "m4a" => "m4a",
        "flac" => "flac",
        _ => "mp3",
    }
}

pub fn audio_name(video_id: &str, codec: &str, bitrate: &str) -> String {
    format!("{}__{}__{}.{}", safe(video_id), safe(codec), safe(bitrate), audio_ext(codec))
}

pub fn cover_name(video_id: &str) -> String {
    format!("{}.jpg", safe_name(video_id))
}

/// Where the server keeps the covers uploaded for playlists.
const LIST_COVERS: &str = "/api/playlist-covers/";

/// The file a playlist's own cover is saved as, named after the upload so a
/// new one never takes the old one's name (the covers cache goes by URL).
/// None when `url` isn't an uploaded cover: none, or an old YouTube
/// thumbnail, which the collage stands in for.
pub fn list_cover_name(url: &str) -> Option<String> {
    let (_, rest) = url.split_once(LIST_COVERS)?;
    let name = rest.split(['?', '#']).next().unwrap_or_default();
    let stem = name.strip_suffix(".jpg").unwrap_or(name);
    let ok = !stem.is_empty() && stem.len() <= 64 && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    ok.then(|| format!("list__{stem}.jpg"))
}

/// Names of the audio and cover files this module writes. Anything else in
/// the directory (the manifest and its copies) is never taken for a leftover.
pub fn is_own_file(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    !stem.is_empty() && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') && matches!(ext, "mp3" | "m4a" | "flac" | "jpg")
}

// ── Collections ──────────────────────────────────────────────────────────────

/// A collection's tracks in the order of its list. On disk they are in the
/// order their transfers ended, and one saved earlier for another list is
/// wherever it was then.
pub fn collection_tracks<'a>(m: &'a Manifest, key: &str) -> Vec<&'a Entry> {
    let mut tracks: Vec<&Entry> = m.tracks.iter().filter(|e| e.playlist_ids.iter().any(|p| p == key)).collect();
    let Some(order) = m.playlists.get(key).and_then(|c| c.order.as_ref()) else { return tracks };
    let at: HashMap<&str, usize> = order.iter().enumerate().map(|(i, k)| (k.as_str(), i)).collect();
    tracks.sort_by_key(|e| at.get(e.key().as_str()).copied().unwrap_or(order.len()));
    tracks
}

/// Put the tracks one save added (`added`) in the order of its list, after
/// the others: the order the songs section lists them in.
pub fn list_order(m: &mut Manifest, added: &HashSet<String>, order: &[String]) {
    let at: HashMap<&str, usize> = order.iter().enumerate().map(|(i, k)| (k.as_str(), i)).collect();
    let (mut new, old): (Vec<Entry>, Vec<Entry>) = std::mem::take(&mut m.tracks).into_iter().partition(|e| added.contains(&e.key()));
    new.sort_by_key(|e| at.get(e.key().as_str()).copied().unwrap_or(order.len()));
    m.tracks = old;
    m.tracks.extend(new);
}

/// What of a list can be saved: songs in the catalog (no previews), each
/// once. An album can list one twice (two of its tracks matched to the same
/// song by title), and two transfers would write the same file.
pub fn saveable(tracks: &[Track]) -> Vec<Track> {
    let mut seen = HashSet::new();
    tracks.iter().map(crate::lists::resolved).filter(|t| t.playable() && seen.insert(key_of(t))).collect()
}

/// A saved collection as the library shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct Saved {
    pub id: String,
    pub name: String,
    pub count: usize,
}

/// The collections with something saved, by name.
pub fn collections(m: &Manifest) -> Vec<Saved> {
    let mut count: HashMap<&str, usize> = HashMap::new();
    for e in &m.tracks {
        for p in &e.playlist_ids {
            *count.entry(p.as_str()).or_default() += 1;
        }
    }
    let mut out: Vec<Saved> = m
        .playlists
        .iter()
        .filter_map(|(k, c)| count.get(k.as_str()).map(|&n| Saved { id: k.clone(), name: c.name.clone(), count: n }))
        .collect();
    out.sort_by_cached_key(|c| c.name.to_lowercase());
    out
}

/// The keys of the tracks saved for `key`, or None when it was never saved.
/// A track saved for another collection doesn't count.
pub fn saved_keys(m: &Manifest, key: &str) -> Option<HashSet<String>> {
    m.playlists.get(key)?;
    Some(m.tracks.iter().filter(|e| e.playlist_ids.iter().any(|p| p == key)).map(Entry::key).collect())
}

pub fn total_bytes(m: &Manifest) -> u64 {
    m.tracks.iter().map(|e| e.bytes).sum()
}

// ── A playlist's own cover ───────────────────────────────────────────────────

/// What a saved playlist's own cover needs, given its `cover_url` as the
/// server has it now (empty for none).
#[derive(Clone, Debug, PartialEq)]
pub enum CoverPlan {
    /// As it should be, or nothing of ours (not saved, not a playlist).
    Keep,
    /// The picture at `url`, saved as `file`.
    Fetch { url: String, file: String },
    /// It has none of its own any more.
    Drop,
}

pub fn cover_plan(m: &Manifest, id: &str, url: &str) -> CoverPlan {
    // albums and Me gusta have no cover of their own
    if Kind::of(id) != Kind::Playlist {
        return CoverPlan::Keep;
    }
    let Some(c) = m.playlists.get(id) else { return CoverPlan::Keep };
    match list_cover_name(url) {
        Some(file) if c.cover_url.as_deref() == Some(url) && c.cover_file.as_deref() == Some(file.as_str()) => CoverPlan::Keep,
        Some(file) => CoverPlan::Fetch { url: url.to_string(), file },
        None if c.cover_url.is_some() || c.cover_file.is_some() => CoverPlan::Drop,
        None => CoverPlan::Keep,
    }
}

fn cover_used(m: &Manifest, file: &str) -> bool {
    m.playlists.values().any(|c| c.cover_file.as_deref() == Some(file))
}

/// Record a playlist's own cover (`cover`: its URL and the file it's saved
/// as; None: it has none). Returns whether the manifest changed and the
/// files to delete: the one it replaced, or the new one when the collection
/// went while it was being fetched.
pub fn set_cover(m: &mut Manifest, id: &str, cover: Option<(String, String)>) -> (bool, Vec<String>) {
    let (url, file) = cover.unzip();
    let (changed, old) = match m.playlists.get_mut(id) {
        Some(c) if c.cover_url == url && c.cover_file == file => return (false, vec![]),
        Some(c) => {
            c.cover_url = url;
            (true, std::mem::replace(&mut c.cover_file, file))
        }
        None => (false, file),
    };
    (changed, old.filter(|f| !cover_used(m, f)).into_iter().collect())
}

/// Take collection `key` out. Returns the files only it used: its own cover.
pub fn remove_collection(m: &mut Manifest, key: &str) -> Vec<String> {
    let Some(c) = m.playlists.remove(key) else { return vec![] };
    c.cover_file.filter(|f| !cover_used(m, f)).into_iter().collect()
}

// ── Removing ─────────────────────────────────────────────────────────────────

/// The files of `gone` none of `kept` uses: a cover is per video, so another
/// copy of the same video can still need it.
fn only_theirs(gone: &[Entry], kept: &[Entry]) -> Vec<String> {
    let used: HashSet<&str> = kept.iter().flat_map(Entry::files).collect();
    let mut out: Vec<String> = vec![];
    for f in gone.iter().flat_map(Entry::files) {
        if !used.contains(f) && !out.iter().any(|o| o == f) {
            out.push(f.to_string());
        }
    }
    out
}

/// Drop the collections in `keys`. Returns the tracks no collection holds
/// any more and the files only they used.
pub fn drop_collections(m: &mut Manifest, keys: &[String]) -> (Vec<Entry>, Vec<String>) {
    let drop: HashSet<&str> = keys.iter().map(String::as_str).collect();
    let mut kept = vec![];
    let mut gone = vec![];
    for mut e in std::mem::take(&mut m.tracks) {
        e.playlist_ids.retain(|p| !drop.contains(p.as_str()));
        if e.playlist_ids.is_empty() { gone.push(e) } else { kept.push(e) }
    }
    let covers: Vec<String> = keys.iter().flat_map(|k| remove_collection(m, k)).collect();
    let mut files = only_theirs(&gone, &kept);
    files.extend(covers);
    m.tracks = kept;
    (gone, files)
}

/// Take one song off the computer, out of every collection that holds it
/// (the track menu's «Quitar de sin conexión»). A collection left with
/// nothing goes too. Returns the files to delete.
pub fn remove_track(m: &mut Manifest, key: &str) -> Vec<String> {
    let (gone, kept): (Vec<Entry>, Vec<Entry>) = std::mem::take(&mut m.tracks).into_iter().partition(|e| e.key() == key);
    let emptied: Vec<String> = gone.iter().flat_map(|e| e.playlist_ids.iter().cloned()).filter(|p| !kept.iter().any(|k| k.playlist_ids.contains(p))).collect();
    let covers: Vec<String> = emptied.iter().flat_map(|p| remove_collection(m, p)).collect();
    let mut files = only_theirs(&gone, &kept);
    files.extend(covers);
    m.tracks = kept;
    files
}

/// Bring a saved collection in line with its list as it is now: its name, its
/// order, and without the songs taken out of the list since (unliked, removed
/// from the playlist). Returns whether anything changed and the files only
/// those songs used. Songs added to the list aren't fetched here: that is
/// saving it again. A collection that was never saved is left alone.
pub fn mirror(m: &mut Manifest, key: &str, name: &str, keys: &[String]) -> (bool, Vec<String>) {
    let Some(meta) = m.playlists.get_mut(key) else { return (false, vec![]) };
    let mut changed = false;
    if meta.name != name {
        meta.name = name.to_string();
        changed = true;
    }
    if meta.order.as_deref() != Some(keys) {
        meta.order = Some(keys.to_vec());
        changed = true;
    }
    let want: HashSet<&str> = keys.iter().map(String::as_str).collect();
    let out: HashSet<String> = m.tracks.iter().filter(|e| e.playlist_ids.iter().any(|p| p == key) && !want.contains(e.key().as_str())).map(Entry::key).collect();
    if out.is_empty() {
        return (changed, vec![]);
    }
    let mut gone = vec![];
    let mut kept = vec![];
    for mut e in std::mem::take(&mut m.tracks) {
        if out.contains(&e.key()) {
            e.playlist_ids.retain(|p| p != key);
        }
        if e.playlist_ids.is_empty() { gone.push(e) } else { kept.push(e) }
    }
    let covers = if kept.iter().any(|e| e.playlist_ids.iter().any(|p| p == key)) { vec![] } else { remove_collection(m, key) };
    let mut files = only_theirs(&gone, &kept);
    files.extend(covers);
    m.tracks = kept;
    (true, files)
}

/// The details of the saved songs in `tracks` (rows the server just sent)
/// as those rows have them. Whether any changed.
pub fn refresh(m: &mut Manifest, tracks: &[Track]) -> bool {
    let rows: HashMap<String, &Track> = tracks.iter().map(|t| (key_of(t), t)).collect();
    let mut changed = false;
    for e in &mut m.tracks {
        if let Some(t) = rows.get(&e.key()) {
            changed |= e.refresh(t);
        }
    }
    changed
}

/// A saved list that was whole when last seen and has songs in it now that
/// aren't here: those are new, and get saved. One saved without some of its
/// songs (one taken off by hand, one that failed) is left as it is.
pub fn grown(m: &Manifest, key: &str, keys: &[String]) -> bool {
    if !matches!(Kind::of(key), Kind::Playlist | Kind::Liked) {
        return false;
    }
    let (Some(before), Some(saved)) = (m.playlists.get(key).and_then(|c| c.order.as_ref()), saved_keys(m, key)) else { return false };
    before.iter().all(|k| saved.contains(k)) && keys.iter().any(|k| !saved.contains(k))
}

// ── Reconciling with the disk ────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Default)]
pub struct FileStat {
    pub name: String,
    /// ms since the epoch
    pub mtime: Option<i64>,
    pub size: u64,
}

/// Drop the entries whose audio isn't on disk (the app was stopped between
/// deleting a removed collection's files and saving the manifest), and covers
/// that are gone. Returns whether anything changed.
pub fn prune_missing(m: &mut Manifest, files: &[FileStat]) -> bool {
    let names: HashSet<&str> = files.iter().map(|f| f.name.as_str()).collect();
    let before = m.tracks.len();
    m.tracks.retain(|e| names.contains(e.audio_file.as_str()));
    let mut changed = m.tracks.len() != before;
    for e in &mut m.tracks {
        if e.cover_file.as_deref().is_some_and(|c| !names.contains(c)) {
            e.cover_file = None;
            changed = true;
        }
    }
    // a playlist's own cover that's gone is fetched again when it's next seen online
    for c in m.playlists.values_mut() {
        if c.cover_file.as_deref().is_some_and(|f| !names.contains(f)) {
            c.cover_file = None;
            c.cover_url = None;
            changed = true;
        }
    }
    changed
}

/// The manifest is saved every few tracks; a track whose audio landed just
/// before a save can still be recorded after it.
const SAVE_SLACK_MS: i64 = 60_000;

fn referenced(m: &Manifest) -> HashSet<&str> {
    m.tracks.iter().flat_map(Entry::files).chain(m.playlists.values().filter_map(|c| c.cover_file.as_deref())).collect()
}

/// Files a save left behind without recording them: written after the
/// manifest was last saved, the app stopped before the next save. Only
/// those are leftovers. An older file nobody references may belong to a
/// manifest that was lost, so it is kept: a missing, empty or unreadable
/// manifest must never cost the downloads.
pub fn leftovers(files: &[FileStat], m: &Manifest, saved_at: i64) -> Vec<String> {
    let keep = referenced(m);
    files
        .iter()
        .filter(|f| is_own_file(&f.name) && !keep.contains(f.name.as_str()) && f.mtime.is_some_and(|t| t >= saved_at - SAVE_SLACK_MS))
        .map(|f| f.name.clone())
        .collect()
}

/// Our files no save refers to, however old, and the copies of the manifest
/// that couldn't be read back: what a lost manifest listed. Only removed when
/// asked («Liberar espacio sin usar»). With `since`, not the files written
/// from then on: they may be on their way into the manifest.
pub fn unused_files(files: &[FileStat], m: &Manifest, since: Option<i64>) -> (Vec<String>, u64) {
    let keep = referenced(m);
    let fresh = |f: &FileStat| since.is_some_and(|s| f.mtime.is_some_and(|t| t >= s));
    let unused: Vec<&FileStat> = files.iter().filter(|f| !fresh(f) && ((is_own_file(&f.name) && !keep.contains(f.name.as_str())) || is_broken_copy(&f.name))).collect();
    (unused.iter().map(|f| f.name.clone()).collect(), unused.iter().map(|f| f.size).sum())
}

// ── Saves cut short ──────────────────────────────────────────────────────────

/// A save that hadn't ended when the app last stopped: what it was saving,
/// to start again from where it got (the songs already in are only
/// referenced again).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Job {
    pub id: String,
    pub name: String,
    pub tracks: Vec<Track>,
    /// An album's id on YouTube Music, kept on its copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ytm_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Pending {
    pub jobs: Vec<Job>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str) -> Track {
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "320".into(), title: format!("Song {id}"), ..Default::default() }
    }

    fn entry(id: &str, lists: &[&str]) -> Entry {
        let mut e = Entry::new(&t(id), audio_name(id, "mp3", "320"), Some(cover_name(id)), 1000, lists[0]);
        e.playlist_ids = lists.iter().map(|s| s.to_string()).collect();
        e
    }

    fn with(lists: &[(&str, &[&str])], tracks: Vec<Entry>) -> Manifest {
        let mut m = Manifest { tracks, ..Default::default() };
        for (id, order) in lists {
            m.playlists.insert(id.to_string(), Collection { name: id.to_uppercase(), id: Some(id.to_string()), order: Some(order.iter().map(|v| track_key(v, "mp3", "320")).collect()), ..Default::default() });
        }
        m
    }

    fn ids(es: &[&Entry]) -> Vec<String> {
        es.iter().map(|e| e.video_id.clone()).collect()
    }

    #[test]
    fn reads_the_phones_shape_and_skips_what_it_cant_play() {
        let text = br#"{
            "tracks": [
                {"video_id": "a", "codec": "mp3", "bitrate": "320", "title": "A", "artist": null, "duration_sec": 200,
                 "thumbnail_url": null, "source_url": "https://youtu.be/a", "audioFile": "a__mp3__320.mp3",
                 "coverFile": null, "bytes": 5, "playlistIds": ["p1"], "later": true},
                {"video_id": "b", "playlistIds": ["p1"]},
                {"audioFile": "c.mp3", "playlistIds": []},
                "junk"
            ],
            "playlists": {"p1": {"name": "Tren", "id": "p1", "order": ["a|mp3|320"]}, "bad": 3}
        }"#;
        let m = parse(text).unwrap();
        assert_eq!(m.tracks.len(), 1);
        assert_eq!(m.tracks[0].audio_file, "a__mp3__320.mp3");
        assert_eq!(m.tracks[0].track().title, "A");
        assert_eq!(m.tracks[0].track().artist, "");
        assert_eq!(m.playlists.len(), 1);
        assert!(parse(b"{ half").is_none());
        assert!(parse(b"[1, 2]").is_none());
        // what's written reads back the same, field names and all
        let out = serde_json::to_string(&m).unwrap();
        assert!(out.contains("\"audioFile\"") && out.contains("\"playlistIds\""));
        assert_eq!(parse(out.as_bytes()).unwrap(), m);
        // written by an older version, with a field no longer kept
        let older = br#"{"tracks": [{"video_id": "a", "codec": "mp3", "bitrate": "320", "audioFile": "a.mp3", "coverChecked": true, "playlistIds": ["p1"]}], "playlists": {}}"#;
        let m = parse(older).unwrap();
        assert_eq!(m.tracks.len(), 1);
        assert!(!serde_json::to_string(&m).unwrap().contains("coverChecked"));
    }

    #[test]
    fn a_copy_set_aside_merges_in_once() {
        let mut into = with(&[("p1", &["a"])], vec![entry("a", &["p1"])]);
        let from = with(&[("p2", &["a", "b"])], vec![entry("a", &["p2"]), entry("b", &["p2"])]);
        merge(&mut into, from.clone());
        merge(&mut into, from);
        assert_eq!(into.tracks.len(), 2);
        assert_eq!(into.tracks[0].playlist_ids, ["p1", "p2"]);
        assert_eq!(into.playlists.len(), 2);
    }

    #[test]
    fn names_are_safe_on_every_system() {
        assert_eq!(audio_name("dQw4w9WgXcQ", "mp3", "320"), "dQw4w9WgXcQ__mp3__320.mp3");
        assert_eq!(audio_name("a/b:c", "m4a", "128k"), "a_b_c__m4a__128k.m4a");
        assert_eq!(audio_name("x", "flac", "lossless"), "x__flac__lossless.flac");
        // nothing a Windows path would read as a folder, a drive or a device
        let n = audio_name("..\\CON:<>|?*\"", "mp3", "1");
        assert!(n.chars().all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c)));
        assert!(!n.contains(".."));
        assert_eq!(cover_name("a.b"), "a_b.jpg");
        assert_eq!(cover_name("CON"), "_CON.jpg");
        assert_eq!(safe_name("lpt1"), "_lpt1");
        assert_eq!(safe_name(""), "_");
        assert_eq!(safe_name("5f0c-77_ab"), "5f0c-77_ab");
        assert!(is_own_file("a__mp3__320.mp3") && is_own_file("a.jpg"));
        assert!(!is_own_file("manifest.json") && !is_own_file("a.mp3.part") && !is_own_file(".jpg") && !is_own_file("pending.json"));
        assert!(is_broken_copy("manifest.json.1766000000000.broken") && is_broken_copy("manifest.json.broken"));
        assert!(!is_broken_copy("manifest.json.next") && !is_broken_copy("manifest.json.x.broken"));
    }

    #[test]
    fn a_collection_plays_in_its_lists_order() {
        // b landed first, a was saved for another list before
        let mut m = with(&[("p1", &["a", "b", "c"]), ("p0", &["a"])], vec![entry("b", &["p1"]), entry("a", &["p0", "p1"]), entry("c", &["p1"])]);
        assert_eq!(ids(&collection_tracks(&m, "p1")), ["a", "b", "c"]);
        assert_eq!(ids(&collection_tracks(&m, "p0")), ["a"]);
        m.playlists.get_mut("p1").unwrap().order = None;
        assert_eq!(ids(&collection_tracks(&m, "p1")), ["b", "a", "c"]);
    }

    #[test]
    fn one_save_lands_in_its_lists_order() {
        let mut m = Manifest { tracks: vec![entry("c", &["p1"]), entry("x", &["p0"]), entry("a", &["p1"]), entry("b", &["p1"])], ..Default::default() };
        let order: Vec<String> = ["a", "b", "c"].iter().map(|v| track_key(v, "mp3", "320")).collect();
        let added: HashSet<String> = order.iter().cloned().collect();
        list_order(&mut m, &added, &order);
        assert_eq!(m.tracks.iter().map(|e| e.video_id.as_str()).collect::<Vec<_>>(), ["x", "a", "b", "c"]);
        list_order(&mut m, &HashSet::new(), &order);
        assert_eq!(m.tracks.len(), 4);
    }

    #[test]
    fn only_catalog_songs_are_saved_each_once() {
        let preview = Track { video_id: "p".into(), ..Default::default() };
        let twin = Track { video_id: "y".into(), catalog: Some(Box::new(t("c"))), ..Default::default() };
        let got = saveable(&[t("a"), preview, t("a"), twin, t("b")]);
        assert_eq!(got.iter().map(|x| x.video_id.as_str()).collect::<Vec<_>>(), ["a", "c", "b"]);
    }

    #[test]
    fn collections_count_their_own_and_sort_by_name() {
        let mut m = with(&[("p1", &[]), ("liked", &[]), ("empty", &[])], vec![entry("a", &["p1", "liked"]), entry("b", &["p1"])]);
        m.playlists.get_mut("p1").unwrap().name = "beta".into();
        m.playlists.get_mut("liked").unwrap().name = "Alfa".into();
        let got = collections(&m);
        assert_eq!(got, [Saved { id: "liked".into(), name: "Alfa".into(), count: 1 }, Saved { id: "p1".into(), name: "beta".into(), count: 2 }]);
        assert_eq!(saved_keys(&m, "liked").unwrap().len(), 1);
        assert!(saved_keys(&m, "nope").is_none());
        assert_eq!(Kind::of("liked"), Kind::Liked);
        assert_eq!(Kind::of(&album_id(" Abbey Road ", "The Beatles")), Kind::Album);
        assert_eq!(album_id(" Abbey Road ", "The Beatles"), "album:abbey road|the beatles");
        assert_eq!(Kind::of("songs"), Kind::Songs);
        assert_eq!(Kind::of("5f0c"), Kind::Playlist);
    }

    #[test]
    fn dropping_a_collection_keeps_what_another_holds() {
        let mut a = entry("a", &["p1", "p2"]);
        // a second copy of video b, in another quality, shares its cover
        let b2 = Entry { codec: "flac".into(), audio_file: audio_name("b", "flac", "x"), ..entry("b", &["p2"]) };
        a.cover_file = Some(cover_name("a"));
        let mut m = with(&[("p1", &[]), ("p2", &[])], vec![a, entry("b", &["p1"]), b2, entry("c", &["p1"])]);
        let (gone, files) = drop_collections(&mut m, &["p1".to_string()]);
        assert_eq!(gone.iter().map(|e| e.video_id.as_str()).collect::<Vec<_>>(), ["b", "c"]);
        assert_eq!(files, ["b__mp3__320.mp3", "c__mp3__320.mp3", "c.jpg"]);
        assert_eq!(m.tracks.len(), 2);
        assert_eq!(m.tracks[0].playlist_ids, ["p2"]);
        assert!(!m.playlists.contains_key("p1"));
    }

    #[test]
    fn a_song_taken_off_goes_from_every_collection() {
        let mut m = with(&[("p1", &[]), ("songs", &[])], vec![entry("a", &["p1", "songs"]), entry("b", &["p1"])]);
        let files = remove_track(&mut m, &track_key("a", "mp3", "320"));
        assert_eq!(files, ["a__mp3__320.mp3", "a.jpg"]);
        assert_eq!(m.tracks.len(), 1);
        assert!(m.playlists.contains_key("p1"));
        // the only song saved one by one: that collection goes with it
        assert!(!m.playlists.contains_key("songs"));
        assert!(remove_track(&mut m, "nope|mp3|1").is_empty());
    }

    #[test]
    fn a_saved_copy_follows_its_list() {
        let mut m = with(&[("p1", &["a", "b", "c"]), ("p2", &["b"])], vec![entry("a", &["p1"]), entry("b", &["p1", "p2"]), entry("c", &["p1"])]);
        let keys = |v: &[&str]| v.iter().map(|x| track_key(x, "mp3", "320")).collect::<Vec<_>>();
        // same list: nothing
        assert_eq!(mirror(&mut m, "p1", "P1", &keys(&["a", "b", "c"])), (false, vec![]));
        // renamed and reordered
        let (changed, files) = mirror(&mut m, "p1", "Tren", &keys(&["c", "a", "b"]));
        assert!(changed && files.is_empty());
        assert_eq!(m.playlists["p1"].name, "Tren");
        assert_eq!(ids(&collection_tracks(&m, "p1")), ["c", "a", "b"]);
        // b and c taken out of the list: c goes, b stays for p2; a new song
        // isn't fetched here
        let (changed, files) = mirror(&mut m, "p1", "Tren", &keys(&["new", "a"]));
        assert!(changed);
        assert_eq!(files, ["c__mp3__320.mp3", "c.jpg"]);
        assert_eq!(ids(&collection_tracks(&m, "p1")), ["a"]);
        assert_eq!(ids(&collection_tracks(&m, "p2")), ["b"]);
        // emptied: the collection goes
        let (_, files) = mirror(&mut m, "p1", "Tren", &[]);
        assert_eq!(files, ["a__mp3__320.mp3", "a.jpg"]);
        assert!(!m.playlists.contains_key("p1"));
        // never saved: left alone
        assert_eq!(mirror(&mut m, "p9", "X", &keys(&["a"])), (false, vec![]));
    }

    fn stat(name: &str, mtime: i64) -> FileStat {
        FileStat { name: name.into(), mtime: Some(mtime), size: 10 }
    }

    #[test]
    fn the_disk_has_the_last_word() {
        let mut m = with(&[("p1", &[]), ("p2", &[])], vec![entry("a", &["p1"]), entry("b", &["p2"])]);
        let files = [stat("a__mp3__320.mp3", 0), stat("b.jpg", 0)];
        assert!(prune_missing(&mut m, &files));
        assert_eq!(m.tracks.len(), 1);
        assert_eq!(m.tracks[0].cover_file, None);
        // nothing left of p2 to show; its save can still fetch it again
        assert!(collections(&m).iter().all(|c| c.id != "p2"));
        assert!(!prune_missing(&mut m, &files));
    }

    #[test]
    fn only_files_newer_than_the_manifest_are_leftovers() {
        let m = with(&[("p1", &[])], vec![entry("a", &["p1"])]);
        let saved = 1_000_000;
        let files = [
            stat("a__mp3__320.mp3", saved + 5),
            stat("a.jpg", saved + 5),
            stat("new__mp3__320.mp3", saved + 5),
            stat("old__mp3__320.mp3", saved - 120_000),
            stat("manifest.json", saved + 5),
            stat("pending.json", saved + 5),
            FileStat { name: "nomtime.jpg".into(), mtime: None, size: 1 },
        ];
        assert_eq!(leftovers(&files, &m, saved), ["new__mp3__320.mp3"]);
        let (unused, bytes) = unused_files(&files, &m, None);
        assert_eq!(unused, ["new__mp3__320.mp3", "old__mp3__320.mp3", "nomtime.jpg"]);
        assert_eq!(bytes, 21);
        // written since this run began: may be on its way in
        let (unused, _) = unused_files(&files, &m, Some(saved));
        assert_eq!(unused, ["old__mp3__320.mp3", "nomtime.jpg"]);
        let with_broken = [stat("manifest.json.17.broken", 0)];
        assert_eq!(unused_files(&with_broken, &m, None).0, ["manifest.json.17.broken"]);
    }

    #[test]
    fn a_song_saved_keeps_what_it_plays_with() {
        let mut src = t("a");
        src.artist = "Artist".into();
        src.album = "Album".into();
        src.album_artist = "AA".into();
        src.release_year = Some(2019);
        src.duration_sec = Some(201.5);
        src.thumbnail_url = "https://i.ytimg.com/vi/a/maxresdefault.jpg".into();
        let mut e = Entry::new(&src, "f.mp3".into(), Some("a.jpg".into()), 9, "p1");
        let back = e.track();
        assert_eq!((back.album.as_str(), back.album_artist.as_str(), back.release_year, back.duration_sec), ("Album", "AA", Some(2019), Some(201.5)));
        // saved for a playlist: not a liked song for that
        assert!(back.playable() && !back.is_owned);
        assert_eq!(crate::lists::key(&back), crate::lists::key(&src));
        e.playlist_ids.push(LIKED.into());
        assert!(e.track().is_owned);
    }

    #[test]
    fn saved_songs_take_the_details_the_server_has_now() {
        let mut m = with(&[("p1", &["a", "b"])], vec![entry("a", &["p1"]), entry("b", &["p1"])]);
        m.tracks[0].album = Some("Old".into());
        m.tracks[0].release_year = Some(2001);
        let mut a = t("a");
        a.artist = "Fixed".into();
        a.album_artist = "Fixed".into();
        a.release_year = Some(2019);
        // a row without an album doesn't blank the one saved
        assert!(refresh(&mut m, &[a.clone(), t("c")]));
        let e = &m.tracks[0];
        assert_eq!((e.artist.as_deref(), e.album_artist.as_deref(), e.album.as_deref(), e.release_year), (Some("Fixed"), Some("Fixed"), Some("Old"), Some(2019)));
        assert_eq!(m.tracks[1], entry("b", &["p1"]));
        assert!(!refresh(&mut m, &[a]));
    }

    #[test]
    fn only_a_whole_copy_takes_the_new_songs() {
        let keys = |v: &[&str]| v.iter().map(|x| track_key(x, "mp3", "320")).collect::<Vec<_>>();
        let m = with(&[("p1", &["a", "b"]), (LIKED, &["a"]), ("album:x|y", &["a"])], vec![entry("a", &["p1", LIKED, "album:x|y"]), entry("b", &["p1"])]);
        // a song added on the server
        assert!(grown(&m, "p1", &keys(&["a", "b", "c"])));
        assert!(grown(&m, LIKED, &keys(&["c", "a"])));
        // nothing new, only taken out or reordered
        assert!(!grown(&m, "p1", &keys(&["b", "a"])));
        assert!(!grown(&m, "p1", &keys(&["a"])));
        // albums don't follow their list; a list not saved here has nothing
        assert!(!grown(&m, "album:x|y", &keys(&["a", "c"])));
        assert!(!grown(&m, "p9", &keys(&["c"])));
        // b taken off by hand, or never saved: the copy is partial on purpose
        let mut part = m.clone();
        remove_track(&mut part, &track_key("b", "mp3", "320"));
        assert!(!grown(&part, "p1", &keys(&["a", "b", "c"])));
        let mut part = m.clone();
        part.playlists.get_mut("p1").unwrap().order = Some(keys(&["a", "b", "z"]));
        assert!(!grown(&part, "p1", &keys(&["a", "b", "z", "c"])));
    }

    #[test]
    fn an_album_is_found_whichever_way_in() {
        let mut m = Manifest::default();
        let saved = |m: &mut Manifest, id: &str, ytm: Option<&str>| {
            m.playlists.insert(id.into(), Collection { name: "X".into(), id: Some(id.into()), ytm_id: ytm.map(str::to_string), ..Default::default() });
        };
        // YouTube Music names one artist, the songs every one on them
        assert_eq!(album_id(" Un Verano Sin Ti ", "Bad Bunny"), album_id("un verano sin ti", "Bad Bunny, Chencho Corleone"));
        assert_ne!(album_id("Greatest Hits", "Queen"), album_id("Greatest Hits", "ABBA"));
        saved(&mut m, &album_id("Uno", "A"), Some("MPREb_1"));
        assert_eq!(find_album(&m, &[("uno", "a, b")], None).as_deref(), Some("album:uno|a"));
        // by its YouTube Music id, with no names to go by
        assert_eq!(find_album(&m, &[], Some("MPREb_1")).as_deref(), Some("album:uno|a"));
        assert_eq!(find_album(&m, &[("", "")], Some("MPREb_2")), None);
        // saved under the old key, with every artist in it
        saved(&mut m, "album:dos|b, c", None);
        assert_eq!(find_album(&m, &[("Dos", "B")], None).as_deref(), Some("album:dos|b, c"));
        assert_eq!(find_album(&m, &[("Tres", "B")], None), None);
        // the names go first: the second pair is the other way in
        assert_eq!(find_album(&m, &[("Tres", "B"), ("Dos", "B, D")], None).as_deref(), Some("album:dos|b, c"));
        // a playlist is never taken for one
        m.playlists.insert("p1".into(), Collection { name: "X".into(), ytm_id: Some("MPREb_3".into()), ..Default::default() });
        assert_eq!(find_album(&m, &[], Some("MPREb_3")), None);
    }

    const UP: &str = "/api/playlist-covers/0123456789abcdef0123456789abcdef.jpg";
    const UP2: &str = "/api/playlist-covers/fedcba9876543210fedcba9876543210.jpg";

    fn up_file(url: &str) -> String {
        list_cover_name(url).unwrap()
    }

    /// p1 saved with its own cover.
    fn covered(url: &str) -> Manifest {
        let mut m = with(&[("p1", &["a"])], vec![entry("a", &["p1"])]);
        set_cover(&mut m, "p1", Some((url.into(), up_file(url))));
        m
    }

    #[test]
    fn a_playlists_cover_is_written_and_older_manifests_still_load() {
        // written before covers were kept
        let old = br#"{"tracks": [], "playlists": {"p1": {"name": "Tren", "id": "p1", "order": []}}}"#;
        let m = parse(old).unwrap();
        assert_eq!((m.playlists["p1"].cover_url.as_ref(), m.playlists["p1"].cover_file.as_ref()), (None, None));
        // nothing written for a collection without one
        assert!(!serde_json::to_string(&m).unwrap().contains("cover"));
        let m = covered(UP);
        let out = serde_json::to_string(&m).unwrap();
        assert!(out.contains(r#""coverUrl":"/api/playlist-covers/0123456789abcdef0123456789abcdef.jpg""#));
        assert!(out.contains(r#""coverFile":"list__0123456789abcdef0123456789abcdef.jpg""#));
        assert_eq!(parse(out.as_bytes()).unwrap(), m);
    }

    #[test]
    fn only_an_uploaded_cover_gets_a_file_named_after_it() {
        assert_eq!(up_file(UP), "list__0123456789abcdef0123456789abcdef.jpg");
        assert!(is_own_file(&up_file(UP)));
        assert_eq!(list_cover_name("https://musa.example/api/playlist-covers/abc.jpg?v=2").as_deref(), Some("list__abc.jpg"));
        for not in ["", "https://i.ytimg.com/vi/x/hqdefault.jpg", "/api/playlist-covers/", "/api/playlist-covers/../x.jpg", "/api/playlist-covers/a/b.jpg", "/api/playlist-covers/con.jpg\\x"] {
            assert_eq!(list_cover_name(not), None, "{not}");
        }
    }

    #[test]
    fn a_saved_cover_follows_the_lists() {
        let fetch = |url: &str| CoverPlan::Fetch { url: url.into(), file: up_file(url) };
        // saved before covers were kept: fetched once seen
        let mut m = with(&[("p1", &["a"]), ("liked", &["a"]), ("album:x|y", &["a"])], vec![entry("a", &["p1", "liked", "album:x|y"])]);
        assert_eq!(cover_plan(&m, "p1", UP), fetch(UP));
        assert_eq!(cover_plan(&m, "p1", ""), CoverPlan::Keep);
        // not saved here, or not a playlist: nothing to do
        assert_eq!(cover_plan(&m, "p9", UP), CoverPlan::Keep);
        assert_eq!(cover_plan(&m, "liked", UP), CoverPlan::Keep);
        assert_eq!(cover_plan(&m, "album:x|y", UP), CoverPlan::Keep);
        assert_eq!(set_cover(&mut m, "p1", Some((UP.into(), up_file(UP)))), (true, vec![]));
        assert_eq!(cover_plan(&m, "p1", UP), CoverPlan::Keep);
        // a new upload: the new one, and the old file goes
        assert_eq!(cover_plan(&m, "p1", UP2), fetch(UP2));
        assert_eq!(set_cover(&mut m, "p1", Some((UP2.into(), up_file(UP2)))), (true, vec![up_file(UP)]));
        assert_eq!(set_cover(&mut m, "p1", Some((UP2.into(), up_file(UP2)))), (false, vec![]));
        // removed, or swapped for a YouTube thumbnail: the file goes
        assert_eq!(cover_plan(&m, "p1", ""), CoverPlan::Drop);
        assert_eq!(cover_plan(&m, "p1", "https://i.ytimg.com/vi/a/hqdefault.jpg"), CoverPlan::Drop);
        assert_eq!(set_cover(&mut m, "p1", None), (true, vec![up_file(UP2)]));
        assert_eq!(m.playlists["p1"], Collection { name: "P1".into(), id: Some("p1".into()), order: Some(vec![track_key("a", "mp3", "320")]), ..Default::default() });
        assert_eq!(cover_plan(&m, "p1", ""), CoverPlan::Keep);
        // the collection went while its cover was on the way: so does the file
        assert_eq!(set_cover(&mut m, "p9", Some((UP.into(), up_file(UP)))), (false, vec![up_file(UP)]));
    }

    #[test]
    fn removing_a_playlist_takes_its_cover() {
        let mut m = covered(UP);
        let (_, files) = drop_collections(&mut m, &["p1".to_string()]);
        assert_eq!(files, ["a__mp3__320.mp3".to_string(), "a.jpg".into(), up_file(UP)]);
        // its last song taken off
        let mut m = covered(UP);
        assert_eq!(remove_track(&mut m, &track_key("a", "mp3", "320")), ["a__mp3__320.mp3".to_string(), "a.jpg".into(), up_file(UP)]);
        // emptied on the server
        let mut m = covered(UP);
        assert_eq!(mirror(&mut m, "p1", "P1", &[]).1, ["a__mp3__320.mp3".to_string(), "a.jpg".into(), up_file(UP)]);
        // still holding songs: the cover stays
        let mut m = covered(UP);
        assert!(mirror(&mut m, "p1", "Tren", &[track_key("a", "mp3", "320")]).1.is_empty());
        assert_eq!(m.playlists["p1"].cover_file, Some(up_file(UP)));
        // a file two collections point at stays for the other
        let mut m = covered(UP);
        m.playlists.insert("p2".into(), m.playlists["p1"].clone());
        assert!(remove_collection(&mut m, "p1").is_empty());
        assert_eq!(remove_collection(&mut m, "p2"), [up_file(UP)]);
    }

    #[test]
    fn the_sweep_keeps_a_playlists_cover() {
        let m = covered(UP);
        let saved = 1_000_000;
        let files = [stat("a__mp3__320.mp3", saved + 5), stat("a.jpg", saved + 5), stat(&up_file(UP), saved + 5), stat(&up_file(UP2), saved - 120_000)];
        assert!(leftovers(&files, &m, saved).is_empty());
        // the one it replaced, left behind by a stop, is unused
        assert_eq!(unused_files(&files, &m, None).0, [up_file(UP2)]);
        // its file gone: forgotten, to be fetched again
        let mut m = covered(UP);
        assert!(prune_missing(&mut m, &files[..2]));
        assert_eq!((m.playlists["p1"].cover_url.as_ref(), m.playlists["p1"].cover_file.as_ref()), (None, None));
        assert_eq!(cover_plan(&m, "p1", UP), CoverPlan::Fetch { url: UP.into(), file: up_file(UP) });
        let mut m = covered(UP);
        assert!(!prune_missing(&mut m, &files));
    }

    #[test]
    fn a_copy_set_aside_brings_its_cover_back() {
        let mut into = with(&[("p1", &["a"])], vec![entry("a", &["p1"])]);
        merge(&mut into, covered(UP));
        assert_eq!(into.playlists["p1"].cover_file, Some(up_file(UP)));
        // one it has already isn't replaced
        merge(&mut into, covered(UP2));
        assert_eq!(into.playlists["p1"].cover_url.as_deref(), Some(UP));
    }
}
