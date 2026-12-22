//! Songs saved on this computer to play with no connection: the account's
//! directory and manifest (`Store`), and the index the player and the lists
//! read to find a song's file and cover without asking anyone.
//! docs/DESKTOP-OFFLINE.md tells the whole of it.

pub mod cover;
pub mod fetch;
pub mod manifest;
pub mod store;

use crate::model::Track;
use manifest::{Entry, Manifest};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, RwLock};

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The account's offline directory under the OS data dir.
pub fn dir_for(uid: &str) -> Option<PathBuf> {
    let dev = std::env::var("YTDL_URL").is_ok();
    Some(store::user_dir(&dirs::data_dir()?, uid, dev))
}

// ── The index ────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Index {
    dir: PathBuf,
    /// track key → audio file, cover file
    by_key: HashMap<String, (String, Option<String>)>,
    /// video → a cover saved for it (the same for each of its copies)
    covers: HashMap<String, String>,
    /// The same songs by the key the rows go by (`lists::key`).
    rows: HashSet<String>,
    /// Those in Me gusta (track keys), when it's saved here.
    liked: Option<HashSet<String>>,
}

static INDEX: RwLock<Option<Index>> = RwLock::new(None);

fn index() -> std::sync::RwLockReadGuard<'static, Option<Index>> {
    INDEX.read().unwrap_or_else(|e| e.into_inner())
}

fn index_mut() -> std::sync::RwLockWriteGuard<'static, Option<Index>> {
    INDEX.write().unwrap_or_else(|e| e.into_inner())
}

/// What's saved, from the manifest, all at once.
pub fn index_reset(dir: &Path, m: &Manifest) {
    let mut ix = Index { dir: dir.to_path_buf(), ..Default::default() };
    if m.playlists.contains_key(manifest::LIKED) {
        ix.liked = Some(HashSet::new());
    }
    for e in &m.tracks {
        index_entry(&mut ix, e);
    }
    *index_mut() = Some(ix);
}

fn index_entry(ix: &mut Index, e: &Entry) {
    ix.by_key.insert(e.key(), (e.audio_file.clone(), e.cover_file.clone()));
    ix.rows.insert(crate::lists::key(&e.track()));
    if e.playlist_ids.iter().any(|p| p == manifest::LIKED) {
        ix.liked.get_or_insert_default().insert(e.key());
    }
    if let Some(c) = &e.cover_file {
        ix.covers.insert(e.video_id.clone(), c.clone());
    }
}

/// One more song in, when its directory is the one indexed (a save for an
/// account that just left adds nothing to the next one's).
pub fn index_add(dir: &Path, e: &Entry) {
    if let Some(ix) = index_mut().as_mut().filter(|ix| ix.dir == dir) {
        index_entry(ix, e);
    }
}

/// Nobody's songs: signed out, or another account in.
pub fn index_clear() {
    *index_mut() = None;
}

/// The file `t` plays from, when it's saved.
pub fn audio(t: &Track) -> Option<PathBuf> {
    let g = index();
    let ix = g.as_ref()?;
    ix.by_key.get(&manifest::key_of(t)).map(|(a, _)| ix.dir.join(a))
}

pub fn is_saved(t: &Track) -> bool {
    t.playable() && index().as_ref().is_some_and(|ix| ix.by_key.contains_key(&manifest::key_of(t)))
}

/// Whether `t` is in Me gusta as saved here; None when Me gusta isn't saved.
/// What the hearts go by with no library loaded (no connection).
pub fn liked(t: &Track) -> Option<bool> {
    let g = index();
    let liked = g.as_ref()?.liked.as_ref()?;
    Some(t.playable() && liked.contains(&manifest::key_of(t)))
}

/// The cover saved for a video, as a `file://` URL the covers cache reads.
pub fn cover_url(video_id: &str) -> Option<String> {
    let g = index();
    let ix = g.as_ref()?;
    let name = ix.covers.get(video_id)?;
    file_url(&ix.dir.join(name))
}

/// The cover a row shows: the saved one, else the song's own.
pub fn cover_for(t: &Track) -> String {
    t.playable().then(|| cover_url(&t.video_id)).flatten().unwrap_or_else(|| t.thumbnail_url.clone())
}

/// Every song saved, by the key the rows go by.
pub fn saved_row_keys() -> HashSet<String> {
    index().as_ref().map(|ix| ix.rows.clone()).unwrap_or_default()
}

pub fn file_url(path: &Path) -> Option<String> {
    url::Url::from_file_path(path).ok().map(String::from)
}

/// The local file a `file://` URL names.
pub fn url_path(url: &str) -> Option<PathBuf> {
    url::Url::parse(url).ok().filter(|u| u.scheme() == "file")?.to_file_path().ok()
}

/// What the system's media controls take for a picture on disk (souvlaki):
/// a URL on Linux (MPRIS's `mpris:artUrl`) and macOS (NSURL, so
/// "Application Support" goes as `%20`); on Windows `file://` and then the
/// path as Windows writes it, which it hands to `StorageFile` as it is.
pub fn media_art(file_url: &str, windows: bool) -> String {
    if !windows {
        return file_url.to_string();
    }
    match url_path_any(file_url) {
        Some(p) => format!("file://{p}"),
        None => file_url.to_string(),
    }
}

/// The path in a `file://` URL in Windows' own writing, whatever this
/// system is: `file:///C:/Users/a%20b/x.jpg` is `C:\Users\a b\x.jpg`.
fn url_path_any(file_url: &str) -> Option<String> {
    let u = url::Url::parse(file_url).ok().filter(|u| u.scheme() == "file")?;
    let path = unescape(u.path());
    let path = path.strip_prefix('/').unwrap_or(&path).replace('/', "\\");
    match u.host_str().filter(|h| !h.is_empty()) {
        // a share: \\server\share\…
        Some(host) => Some(format!("\\\\{host}\\{path}")),
        None => Some(path),
    }
}

/// `%20` and the like back to what they stand for.
fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
        match (b[i], b.get(i + 1).copied().and_then(hex), b.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(h), Some(l)) => {
                out.push(h * 16 + l);
                i += 3;
            }
            (c, _, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ── The store ────────────────────────────────────────────────────────────────

struct State {
    m: Manifest,
    version: u64,
}

/// One account's directory, shared by the UI and the saves running. Every
/// change to the manifest goes through `change` (in memory, under a lock held
/// briefly) and reaches the disk with `persist`, in order.
pub struct Store {
    pub dir: PathBuf,
    state: Mutex<State>,
    /// The version last on disk; held while writing.
    written: Mutex<u64>,
    pending_asked: std::sync::atomic::AtomicU64,
    pending_written: Mutex<u64>,
    /// When this run began: files written since may be on their way into the
    /// manifest (see `manifest::unused_files`).
    pub started_at: i64,
}

/// What opening the directory found.
pub struct Opened {
    pub store: std::sync::Arc<Store>,
    pub unused: u64,
    /// A copy of the manifest couldn't be read: nothing counts as unused.
    pub unreadable: bool,
}

impl Store {
    /// Read the account's directory and tidy it after a stop halfway: the
    /// transfers it cut short, entries whose file is gone, files a save wrote
    /// and never recorded. Blocking.
    pub fn open(dir: PathBuf) -> Opened {
        let started_at = now_ms();
        store::clean_parts(&dir);
        let read = store::read(&dir, started_at);
        let mut m = read.manifest;
        let mut changed = !read.recovered.is_empty();
        if let Some(files) = &read.files {
            changed |= manifest::prune_missing(&mut m, files);
        }
        let mut gone: Vec<String> = vec![];
        if changed && store::write(&dir, &m).is_ok() {
            // only once what they listed is in the manifest
            gone.extend(read.recovered.iter().cloned());
        }
        if let (Some(files), Some(saved)) = (&read.files, read.saved_at) {
            gone.extend(manifest::leftovers(files, &m, saved));
        }
        store::delete(&dir, &gone);
        let unused = match (&read.files, read.unreadable) {
            (Some(files), false) => {
                let files: Vec<_> = files.iter().filter(|f| !gone.contains(&f.name)).cloned().collect();
                manifest::unused_files(&files, &m, None).1
            }
            _ => 0,
        };
        let store = Store {
            dir,
            state: Mutex::new(State { m, version: 1 }),
            written: Mutex::new(1),
            pending_asked: Default::default(),
            pending_written: Mutex::new(0),
            started_at,
        };
        Opened { store: std::sync::Arc::new(store), unused, unreadable: read.unreadable }
    }

    /// What the player and the rows go by is this directory's songs.
    pub fn index(&self) {
        index_reset(&self.dir, &self.lock().m);
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn read<R>(&self, f: impl FnOnce(&Manifest) -> R) -> R {
        f(&self.lock().m)
    }

    /// Change the manifest in memory; `persist` puts it on disk.
    pub fn change<R>(&self, f: impl FnOnce(&mut Manifest) -> R) -> R {
        let mut s = self.lock();
        s.version += 1;
        f(&mut s.m)
    }

    /// Change the manifest and delete the files the change returns, both
    /// under the lock: a save can't write one of those names meanwhile and
    /// lose it. The files go before the manifest is saved: a stop in between
    /// leaves entries without a file, which the next start drops, and never
    /// files nothing points at. `f` gives None when it changed nothing (then
    /// nothing is written). Blocking.
    pub fn change_and_delete(&self, f: impl FnOnce(&mut Manifest) -> Option<Vec<String>>) -> io::Result<bool> {
        {
            let mut s = self.lock();
            let Some(files) = f(&mut s.m) else { return Ok(false) };
            s.version += 1;
            store::delete(&self.dir, &files);
            if index().as_ref().is_some_and(|ix| ix.dir == self.dir) {
                index_reset(&self.dir, &s.m);
            }
        }
        self.persist().map(|_| true)
    }

    /// A number for the next pending.json, so writes that finish out of
    /// order don't put an older one back.
    pub fn pending_ticket(&self) -> u64 {
        self.pending_asked.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
    }

    /// The saves still to finish, for the next start. Blocking.
    pub fn write_pending(&self, ticket: u64, p: &manifest::Pending) -> io::Result<()> {
        let mut written = self.pending_written.lock().unwrap_or_else(|e| e.into_inner());
        if ticket <= *written {
            return Ok(());
        }
        store::write_pending(&self.dir, p)?;
        *written = ticket;
        Ok(())
    }

    /// The manifest on disk as it is now in memory, unless a newer one is
    /// there already. Blocking.
    pub fn persist(&self) -> io::Result<()> {
        let mut written = self.written.lock().unwrap_or_else(|e| e.into_inner());
        let (version, bytes) = {
            let s = self.lock();
            (s.version, serde_json::to_vec(&s.m).map_err(io::Error::other)?)
        };
        if version <= *written {
            return Ok(());
        }
        store::write_atomic(&self.dir, manifest::MANIFEST, &bytes)?;
        *written = version;
        Ok(())
    }

    /// What our files no save refers to take, and their names. Blocking.
    pub fn unused(&self) -> (Vec<String>, u64) {
        let files = store::list(&self.dir).unwrap_or_default();
        self.read(|m| manifest::unused_files(&files, m, Some(self.started_at)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use manifest::{audio_name, cover_name, Collection};

    /// The index is one for the whole program: the tests that fill it take
    /// turns.
    static SERIAL: Mutex<()> = Mutex::new(());

    pub(crate) fn serial() -> MutexGuard<'static, ()> {
        SERIAL.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("musa-offline-mod-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn track(id: &str) -> Track {
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "320".into(), ..Default::default() }
    }

    #[test]
    fn media_controls_get_the_picture_each_system_reads() {
        // Linux and macOS: the URL, spaces encoded (NSURL refuses them raw)
        let p = std::env::temp_dir().join("Application Support").join("a.jpg");
        let url = file_url(&p).unwrap();
        assert!(url.starts_with("file:///") && url.contains("Application%20Support"));
        assert_eq!(url_path(&url).unwrap(), p);
        assert_eq!(media_art(&url, false), url);
        // Windows: file:// and the path as Windows writes it
        assert_eq!(media_art("file:///C:/Users/Rafa%20M/AppData/Roaming/ytdl/offline/7/a.jpg", true), "file://C:\\Users\\Rafa M\\AppData\\Roaming\\ytdl\\offline\\7\\a.jpg");
        assert_eq!(media_art("file://server/share/a%2Bb.jpg", true), "file://\\\\server\\share\\a+b.jpg");
        assert_eq!(media_art("https://lh3.googleusercontent.com/x=w544-h544", true), "https://lh3.googleusercontent.com/x=w544-h544");
        assert!(url_path("https://example.com/a.jpg").is_none());
    }

    #[test]
    fn opening_tidies_up_after_a_stop() {
        let _turn = serial();
        let dir = scratch("open");
        let mut m = Manifest::default();
        m.playlists.insert("p1".into(), Collection { name: "Tren".into(), id: Some("p1".into()), ..Default::default() });
        for id in ["a", "b"] {
            m.tracks.push(Entry::new(&track(id), audio_name(id, "mp3", "320"), Some(cover_name(id)), 4, "p1"));
        }
        store::write(&dir, &m).unwrap();
        // a's files are there; b's audio went; a transfer cut short; a song
        // written after the manifest and never recorded
        for f in ["a__mp3__320.mp3", "a.jpg", "b.jpg", "c__mp3__320.mp3.part", "d__mp3__320.mp3"] {
            std::fs::write(dir.join(f), b"data").unwrap();
        }
        // b's cover is from long before the manifest was saved
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
        std::fs::File::options().write(true).open(dir.join("b.jpg")).unwrap().set_modified(old).unwrap();
        let opened = Store::open(dir.clone());
        opened.store.index();
        let names: HashSet<String> = store::list(&dir).unwrap().into_iter().map(|f| f.name).collect();
        assert!(!names.contains("c__mp3__320.mp3.part"));
        assert!(!names.contains("d__mp3__320.mp3"));
        // b's cover is nobody's now: unused, for «Liberar espacio» to take
        assert!(names.contains("b.jpg"));
        assert_eq!(opened.unused, 4);
        let s = &opened.store;
        assert_eq!(s.read(|m| m.tracks.len()), 1);
        assert!(is_saved(&track("a")) && !is_saved(&track("b")));
        assert_eq!(audio(&track("a")).unwrap(), dir.join("a__mp3__320.mp3"));
        assert_eq!(url_path(&cover_url("a").unwrap()).unwrap(), dir.join("a.jpg"));
        // Me gusta isn't saved here: nothing to say about hearts
        assert_eq!(liked(&track("a")), None);
        // what's on disk says so too
        assert_eq!(store::read(&dir, 0).manifest.tracks.len(), 1);
        index_clear();
        assert!(!is_saved(&track("a")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_hearts_follow_the_saved_me_gusta() {
        let _turn = serial();
        let dir = scratch("liked");
        let mut m = Manifest::default();
        m.playlists.insert(manifest::LIKED.into(), Collection { name: String::new(), ..Default::default() });
        m.playlists.insert("p1".into(), Collection { name: "Tren".into(), ..Default::default() });
        let mut a = Entry::new(&track("a"), audio_name("a", "mp3", "320"), None, 4, "p1");
        a.playlist_ids.push(manifest::LIKED.into());
        m.tracks.push(a);
        m.tracks.push(Entry::new(&track("b"), audio_name("b", "mp3", "320"), None, 4, "p1"));
        index_reset(&dir, &m);
        assert_eq!(liked(&track("a")), Some(true));
        // saved for a playlist only, or not saved at all
        assert_eq!(liked(&track("b")), Some(false));
        assert_eq!(liked(&track("z")), Some(false));
        // one more liked song saved
        let c = Entry::new(&track("c"), audio_name("c", "mp3", "320"), None, 4, manifest::LIKED);
        index_add(&dir, &c);
        assert_eq!(liked(&track("c")), Some(true));
        index_clear();
        assert_eq!(liked(&track("a")), None);
    }

    #[test]
    fn opening_keeps_a_playlists_own_cover() {
        let _turn = serial();
        let dir = scratch("listcover");
        let mut m = Manifest::default();
        let saved = |f: &str| Collection { name: f.into(), cover_url: Some(format!("/api/playlist-covers/{f}.jpg")), cover_file: Some(format!("list__{f}.jpg")), ..Default::default() };
        m.playlists.insert("p1".into(), saved("aa"));
        m.playlists.insert("p2".into(), saved("bb"));
        let mut e = Entry::new(&track("a"), audio_name("a", "mp3", "320"), None, 4, "p1");
        e.playlist_ids.push("p2".into());
        m.tracks.push(e);
        store::write(&dir, &m).unwrap();
        // written after the manifest, as a stop right after a save leaves it; p2's is gone
        for f in ["a__mp3__320.mp3", "list__aa.jpg"] {
            std::fs::write(dir.join(f), b"data").unwrap();
        }
        let opened = Store::open(dir.clone());
        assert_eq!(opened.unused, 0);
        assert!(dir.join("list__aa.jpg").exists());
        let m = store::read(&dir, 0).manifest;
        assert_eq!(m.playlists["p1"].cover_file.as_deref(), Some("list__aa.jpg"));
        assert_eq!((m.playlists["p2"].cover_url.as_ref(), m.playlists["p2"].cover_file.as_ref()), (None, None));
        index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changes_reach_the_disk_in_order() {
        let _turn = serial();
        let dir = scratch("persist");
        let opened = Store::open(dir.clone());
        let s = opened.store;
        s.change(|m| m.playlists.insert("p1".into(), Collection { name: "Uno".into(), ..Default::default() }));
        s.persist().unwrap();
        // nothing new: not written again
        let before = std::fs::metadata(dir.join("manifest.json")).unwrap().modified().unwrap();
        s.persist().unwrap();
        assert_eq!(std::fs::metadata(dir.join("manifest.json")).unwrap().modified().unwrap(), before);
        std::fs::write(dir.join("x__mp3__320.mp3"), b"1").unwrap();
        s.change(|m| m.tracks.push(Entry::new(&track("x"), audio_name("x", "mp3", "320"), None, 1, "p1")));
        assert!(s.change_and_delete(|m| Some(manifest::drop_collections(m, &["p1".to_string()]).1)).unwrap());
        assert!(!s.change_and_delete(|_| None).unwrap());
        assert!(!dir.join("x__mp3__320.mp3").exists());
        assert_eq!(store::read(&dir, 0).manifest, Manifest::default());
        index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
