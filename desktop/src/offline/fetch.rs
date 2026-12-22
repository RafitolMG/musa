//! One save: a collection's songs onto the disk, three transfers at once
//! (the phone's downloadPlaylist). A song already saved for another
//! collection is only referenced; the others stream to `<name>.part`, are
//! renamed when whole, and get their cover (see cover.rs). The manifest is
//! saved every few songs, so a stop halfway keeps what's done.
//!
//! It stops at once on a full disk, and after three transfers in a row that
//! couldn't reach the server: the rest would only fail the same way.

use super::manifest::{self, Entry, Job, PART, SONGS};
use super::{cover, index_add, store, Store};
use crate::api::{self, Api};
use crate::model::Track;
use std::collections::HashSet;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

pub const PARALLEL: usize = 3;
/// New songs between two saves of the manifest.
const SAVE_EVERY: usize = 5;
/// How long the server has to start answering, and to send the next bytes.
const ANSWER: Duration = Duration::from_secs(60);
const STALL: Duration = Duration::from_secs(30);
/// Failed transfers in a row that stop the save.
const STREAK: usize = 3;

/// Why songs weren't saved, when it's something the person can act on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    Space,
    Network,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Outcome {
    /// Songs not saved, the ones never tried included.
    pub failed: usize,
    pub why: Option<Why>,
    /// Stopped by a removal or a sign-out: nothing to say.
    pub cancelled: bool,
    /// The session went: saving again needs the login first.
    pub signed_out: bool,
}

#[derive(Debug)]
enum Fail {
    Space,
    Network,
    /// The server answered and refused that one: the next ones can still work.
    Refused(u16),
    Disk,
    Cancelled,
}

fn on_disk(e: io::Error) -> Fail {
    if store::disk_full(&e) {
        Fail::Space
    } else {
        eprintln!("offline: {e}");
        Fail::Disk
    }
}

/// What all the transfers of a save share.
struct Ctx {
    store: Arc<Store>,
    api: Api,
    id: String,
    cancel: Arc<AtomicBool>,
    stop: AtomicBool,
    /// The server's cover lookup said no (it counts against a budget): the
    /// frames from then on.
    lookups: AtomicBool,
    unsaved: AtomicUsize,
    /// Songs this save put in, to order at the end.
    added: Mutex<HashSet<String>>,
}

impl Ctx {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(f).await.ok()
}

async fn remove(path: &Path) {
    let _ = tokio::fs::remove_file(path).await;
}

/// The song's audio into the directory as `name`; its size.
async fn transfer(ctx: &Ctx, t: &Track, name: &str) -> Result<u64, Fail> {
    let dir = &ctx.store.dir;
    let part = dir.join(format!("{name}{PART}"));
    let url = ctx.api.url(&crate::player::control::track_url(t));
    let mut res = match tokio::time::timeout(ANSWER, ctx.api.http.get(&url).send()).await {
        Ok(Ok(r)) => r,
        _ => return Err(Fail::Network),
    };
    if !res.status().is_success() {
        let status = res.status();
        let body = tokio::time::timeout(Duration::from_secs(10), res.text()).await.ok().and_then(Result::ok).unwrap_or_default();
        let e = api::answer_error(status, &body);
        return Err(if e.offline() || e.unavailable() { Fail::Network } else { Fail::Refused(e.status) });
    }
    let len = res.content_length();
    let mut file = tokio::fs::File::create(&part).await.map_err(on_disk)?;
    let mut written: u64 = 0;
    let got: Result<(), Fail> = async {
        loop {
            if ctx.cancelled() {
                return Err(Fail::Cancelled);
            }
            let chunk = match tokio::time::timeout(STALL, res.chunk()).await {
                Ok(Ok(c)) => c,
                _ => return Err(Fail::Network),
            };
            let Some(bytes) = chunk else { break };
            file.write_all(&bytes).await.map_err(on_disk)?;
            written += bytes.len() as u64;
        }
        file.flush().await.map_err(on_disk)?;
        // cut off with its length known: not the whole song
        if len.is_some_and(|l| l != written) {
            return Err(Fail::Network);
        }
        Ok(())
    }
    .await;
    drop(file);
    if let Err(e) = got {
        // A transfer cut short leaves what it got; with the disk full that's
        // the space the manifest needs to be saved.
        remove(&part).await;
        return Err(e);
    }
    let to = dir.join(name);
    let renamed = blocking(move || store::rename_over(&part, &to, |a, b| std::fs::rename(a, b))).await;
    match renamed {
        Some(Ok(())) => Ok(written),
        Some(Err(e)) => {
            remove(&dir.join(format!("{name}{PART}"))).await;
            Err(on_disk(e))
        }
        None => Err(Fail::Disk),
    }
}

/// The server's word on the song's square art (YouTube Music), when it has
/// one to give.
async fn lookup(ctx: &Ctx, video_id: &str) -> Option<String> {
    if !ctx.lookups.load(Ordering::Relaxed) {
        return None;
    }
    match ctx.api.get::<serde_json::Value>(&format!("/api/track/{}/cover", api::enc(video_id))).await {
        Ok(v) => v.get("cover_url").and_then(|u| u.as_str()).filter(|u| !u.is_empty()).map(str::to_string),
        Err(e) => {
            if e.status == 429 || e.offline() {
                ctx.lookups.store(false, Ordering::Relaxed);
            }
            None
        }
    }
}

/// A cover for the song: the one another copy of the video has, or a new
/// one. Best effort: the audio is what matters.
async fn cover_for(ctx: &Ctx, t: &Track) -> Option<String> {
    let have = ctx.store.read(|m| m.tracks.iter().find(|e| e.video_id == t.video_id).and_then(|e| e.cover_file.clone()));
    if have.is_some() {
        return have;
    }
    let ytm = lookup(ctx, &t.video_id).await;
    let jpeg = cover::fetch(&ctx.api.http, &t.video_id, ytm.as_deref(), &t.thumbnail_url).await?;
    let name = manifest::cover_name(&t.video_id);
    let dir = ctx.store.dir.clone();
    let n = name.clone();
    let saved = blocking(move || store::write_file(&dir, &n, &jpeg)).await;
    matches!(saved, Some(Ok(()))).then_some(name)
}

async fn one(ctx: &Ctx, t: &Track) -> Result<(), Fail> {
    let key = manifest::key_of(t);
    // Already on disk (another collection pulled it in): just reference it,
    // with the details this row has.
    let existing = ctx.store.change(|m| {
        if ctx.cancelled() {
            return Some(Err(Fail::Cancelled));
        }
        let e = m.tracks.iter_mut().find(|e| e.key() == key)?;
        if !e.playlist_ids.contains(&ctx.id) {
            e.playlist_ids.push(ctx.id.clone());
        }
        e.refresh(t);
        Some(Ok(e.clone()))
    });
    match existing {
        Some(Ok(e)) => {
            index_add(&ctx.store.dir, &e);
            return Ok(());
        }
        Some(Err(f)) => return Err(f),
        None => {}
    }
    let name = manifest::audio_name(&t.video_id, &t.codec, &t.bitrate);
    let bytes = transfer(ctx, t, &name).await?;
    let cover = cover_for(ctx, t).await;
    let pushed = ctx.store.change(|m| {
        if ctx.cancelled() {
            return false;
        }
        let e = Entry::new(t, name.clone(), cover.clone(), bytes, &ctx.id);
        index_add(&ctx.store.dir, &e);
        m.tracks.push(e);
        true
    });
    if !pushed {
        // removed meanwhile: what this wrote is nobody's
        let used = ctx.store.read(|m| m.tracks.iter().any(|e| Some(&e.video_id) == Some(&t.video_id) && e.cover_file.is_some()));
        let mut files = vec![name];
        if let Some(c) = cover.filter(|_| !used) {
            files.push(c);
        }
        let dir = ctx.store.dir.clone();
        blocking(move || store::delete(&dir, &files)).await;
        return Err(Fail::Cancelled);
    }
    ctx.added.lock().unwrap_or_else(|e| e.into_inner()).insert(key);
    if ctx.unsaved.fetch_add(1, Ordering::Relaxed) + 1 >= SAVE_EVERY {
        ctx.unsaved.store(0, Ordering::Relaxed);
        let s = ctx.store.clone();
        let _ = blocking(move || s.persist()).await;
    }
    Ok(())
}

/// The order a collection keeps: its list's, or for the songs saved one by
/// one, the ones before with the new ones after.
fn order_for(id: &str, before: Option<&Vec<String>>, keys: &[String]) -> Vec<String> {
    if id != SONGS {
        return keys.to_vec();
    }
    let mut order: Vec<String> = before.cloned().unwrap_or_default();
    for k in keys {
        if !order.contains(k) {
            order.push(k.clone());
        }
    }
    order
}

/// Save `job` into `store`. `progress` hears of each song tried (done,
/// total); `cancel` stops it between songs.
pub async fn run(store: Arc<Store>, api: Api, job: Job, cancel: Arc<AtomicBool>, progress: Arc<dyn Fn(usize, usize) + Send + Sync>) -> Outcome {
    let tracks = manifest::saveable(&job.tracks);
    let keys: Vec<String> = tracks.iter().map(manifest::key_of).collect();
    let total = tracks.len();
    if let Err(e) = tokio::fs::create_dir_all(&store.dir).await {
        let why = store::disk_full(&e).then_some(Why::Space);
        return Outcome { failed: total, why, ..Default::default() };
    }
    store.change(|m| {
        let meta = m.playlists.entry(job.id.clone()).or_default();
        meta.order = Some(order_for(&job.id, meta.order.as_ref(), &keys));
        meta.name = job.name.clone();
        meta.id = Some(job.id.clone());
        if job.ytm_id.is_some() {
            meta.ytm_id = job.ytm_id.clone();
        }
    });
    {
        let s = store.clone();
        let _ = blocking(move || s.persist()).await;
    }
    let ctx = Arc::new(Ctx {
        store: store.clone(),
        api,
        id: job.id.clone(),
        cancel,
        stop: AtomicBool::new(false),
        lookups: AtomicBool::new(true),
        unsaved: AtomicUsize::new(0),
        added: Mutex::default(),
    });
    let tracks = Arc::new(tracks);
    let next = Arc::new(AtomicUsize::new(0));
    let done = Arc::new(AtomicUsize::new(0));
    let failed = Arc::new(AtomicUsize::new(0));
    let streak = Arc::new(AtomicUsize::new(0));
    let why: Arc<Mutex<Option<Why>>> = Arc::default();
    let signed_out = Arc::new(AtomicBool::new(false));
    progress(0, total);
    let workers: Vec<_> = (0..PARALLEL.min(total))
        .map(|_| {
            let (ctx, tracks, next, done, failed, streak, why, signed_out, progress) =
                (ctx.clone(), tracks.clone(), next.clone(), done.clone(), failed.clone(), streak.clone(), why.clone(), signed_out.clone(), progress.clone());
            tokio::spawn(async move {
                loop {
                    if ctx.stop.load(Ordering::Relaxed) || ctx.cancelled() {
                        return;
                    }
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(t) = tracks.get(i) else { return };
                    let r = one(&ctx, t).await;
                    let set_why = |w: Why| {
                        let mut g = why.lock().unwrap_or_else(|e| e.into_inner());
                        if w == Why::Space || g.is_none() {
                            *g = Some(w);
                        }
                    };
                    match r {
                        Ok(()) => streak.store(0, Ordering::Relaxed),
                        Err(Fail::Cancelled) => return,
                        Err(Fail::Space) => {
                            failed.fetch_add(1, Ordering::Relaxed);
                            // the rest would fail the same way, each after filling the disk again
                            set_why(Why::Space);
                            ctx.stop.store(true, Ordering::Relaxed);
                        }
                        Err(Fail::Refused(401)) => {
                            failed.fetch_add(1, Ordering::Relaxed);
                            signed_out.store(true, Ordering::Relaxed);
                            ctx.stop.store(true, Ordering::Relaxed);
                        }
                        Err(Fail::Refused(status)) => {
                            eprintln!("offline {}: {status}", t.video_id);
                            failed.fetch_add(1, Ordering::Relaxed);
                        }
                        Err(f) => {
                            failed.fetch_add(1, Ordering::Relaxed);
                            if matches!(f, Fail::Network) {
                                set_why(Why::Network);
                            }
                            // the connection went, or something else breaks every
                            // transfer: the rest would only spend data before failing too
                            if streak.fetch_add(1, Ordering::Relaxed) + 1 >= STREAK {
                                ctx.stop.store(true, Ordering::Relaxed);
                            }
                        }
                    }
                    let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                    progress(d, total);
                }
            })
        })
        .collect();
    for w in workers {
        let _ = w.await;
    }
    let cancelled = ctx.cancelled();
    if !cancelled {
        let added = std::mem::take(&mut *ctx.added.lock().unwrap_or_else(|e| e.into_inner()));
        let id = job.id.clone();
        let gone = store.change(|m| {
            let order = m.playlists.get(&id).and_then(|c| c.order.clone()).unwrap_or_default();
            manifest::list_order(m, &added, &order);
            // nothing of it made it: no empty collection left behind
            if m.tracks.iter().any(|e| e.playlist_ids.contains(&id)) { vec![] } else { manifest::remove_collection(m, &id) }
        });
        if !gone.is_empty() {
            let dir = store.dir.clone();
            blocking(move || store::delete(&dir, &gone)).await;
        }
    }
    let s = store.clone();
    let _ = blocking(move || s.persist()).await;
    let d = done.load(Ordering::Relaxed);
    let why = *why.lock().unwrap_or_else(|e| e.into_inner());
    Outcome { failed: failed.load(Ordering::Relaxed) + total.saturating_sub(d), why, cancelled, signed_out: signed_out.load(Ordering::Relaxed) }
}

/// A saved playlist's own cover (`url` on the server) onto the disk as
/// `file`, in place of the one it had. Whether that changed anything; None
/// when the picture didn't come or couldn't be written.
pub async fn list_cover(store: Arc<Store>, api: Api, id: String, url: String, file: String) -> Option<bool> {
    let jpeg = cover::list_cover(&api.http, &api.url(&url)).await?;
    blocking(move || {
        store::write_file(&store.dir, &file, &jpeg).inspect_err(|e| eprintln!("offline cover: {e}")).ok()?;
        // under the lock: the collection may have gone meanwhile, and then so does the file
        store
            .change_and_delete(|m| {
                let (changed, files) = manifest::set_cover(m, &id, Some((url, file)));
                (changed || !files.is_empty()).then_some(files)
            })
            .ok()
    })
    .await
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::offline::manifest::collection_tracks;
    use std::collections::HashMap;
    use tokio::io::AsyncReadExt;

    /// A server that answers each path with what `routes` says (404 for the
    /// rest), counting the requests.
    async fn server(routes: HashMap<String, (u16, Vec<u8>)>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let log = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let routes = routes.clone();
                let log = log.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let bare = path.split('?').next().unwrap_or("").to_string();
                    log.lock().unwrap().push(bare.clone());
                    let (status, body) = routes.get(&bare).cloned().unwrap_or((404, b"{\"detail\": \"track not found\"}".to_vec()));
                    let head = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                });
            }
        });
        (format!("http://{addr}"), seen)
    }

    fn t(id: &str) -> Track {
        // ids too short for i.ytimg.com and no thumbnail: no cover asked
        // from the internet in a test
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "320".into(), title: format!("Song {id}"), ..Default::default() }
    }

    fn song(id: &str) -> (String, (u16, Vec<u8>)) {
        (format!("/api/track/{id}/stream"), (200, format!("audio of {id}").into_bytes()))
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("musa-offline-fetch-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn quiet() -> Arc<dyn Fn(usize, usize) + Send + Sync> {
        Arc::new(|_, _| {})
    }

    async fn save(store: &Arc<Store>, base: &str, id: &str, tracks: Vec<Track>) -> Outcome {
        let job = Job { id: id.into(), name: id.to_uppercase(), tracks, ..Default::default() };
        run(store.clone(), Api::new(base, None), job, Arc::default(), quiet()).await
    }

    fn open(dir: &Path) -> Arc<Store> {
        let s = Store::open(dir.to_path_buf()).store;
        s.index();
        s
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_list_lands_whole_in_its_order_each_song_once() {
        let _turn = crate::offline::tests::serial();
        let (base, seen) = server([song("a"), song("b"), song("c")].into_iter().collect()).await;
        let dir = scratch("whole");
        let store = open(&dir);
        let preview = Track { video_id: "p".into(), ..Default::default() };
        let heard: Arc<Mutex<Vec<(usize, usize)>>> = Arc::default();
        let h = heard.clone();
        let job = Job { id: "p1".into(), name: "Tren".into(), tracks: vec![t("c"), t("a"), preview, t("c"), t("b")], ..Default::default() };
        let out = run(store.clone(), Api::new(&base, None), job, Arc::default(), Arc::new(move |d, n| h.lock().unwrap().push((d, n)))).await;
        assert_eq!(out, Outcome::default());
        assert_eq!(heard.lock().unwrap().last(), Some(&(3, 3)));
        let m = store::read(&dir, 0).manifest;
        assert_eq!(collection_tracks(&m, "p1").iter().map(|e| e.video_id.as_str()).collect::<Vec<_>>(), ["c", "a", "b"]);
        assert_eq!(m.tracks.iter().map(|e| e.video_id.as_str()).collect::<Vec<_>>(), ["c", "a", "b"]);
        assert_eq!(std::fs::read(dir.join("a__mp3__320.mp3")).unwrap(), b"audio of a");
        assert_eq!(m.tracks[1].bytes, 10);
        assert_eq!(m.playlists["p1"].name, "Tren");
        assert!(crate::offline::is_saved(&t("b")));
        // nothing half-written left
        assert!(store::list(&dir).unwrap().iter().all(|f| !f.name.ends_with(PART)));
        // another list with one of them: only referenced, not fetched again
        let streams = |s: &Arc<Mutex<Vec<String>>>| s.lock().unwrap().iter().filter(|p| p.ends_with("/stream")).count();
        assert_eq!(streams(&seen), 3);
        assert_eq!(save(&store, &base, "p2", vec![t("a")]).await, Outcome::default());
        assert_eq!(streams(&seen), 3);
        let m = store::read(&dir, 0).manifest;
        assert_eq!(m.tracks.iter().find(|e| e.video_id == "a").unwrap().playlist_ids, ["p1", "p2"]);
        // the same song from a row the server corrected since: its details follow
        let mut fixed = t("b");
        fixed.artist = "Fixed".into();
        let album = Job { id: "album:x|y".into(), name: "X".into(), tracks: vec![fixed], ytm_id: Some("MPREb_1".into()) };
        assert_eq!(run(store.clone(), Api::new(&base, None), album, Arc::default(), quiet()).await, Outcome::default());
        assert_eq!(streams(&seen), 3);
        let m = store::read(&dir, 0).manifest;
        assert_eq!(m.tracks.iter().find(|e| e.video_id == "b").unwrap().artist.as_deref(), Some("Fixed"));
        assert_eq!(m.playlists["album:x|y"].ytm_id.as_deref(), Some("MPREb_1"));
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_song_the_server_refuses_doesnt_stop_the_rest() {
        let _turn = crate::offline::tests::serial();
        let (base, _) = server([song("a"), song("c")].into_iter().collect()).await;
        let dir = scratch("refused");
        let store = open(&dir);
        let out = save(&store, &base, "p1", vec![t("a"), t("gone"), t("c")]).await;
        assert_eq!(out, Outcome { failed: 1, ..Default::default() });
        assert_eq!(store.read(|m| m.tracks.len()), 2);
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_server_stops_after_three_and_says_why() {
        let _turn = crate::offline::tests::serial();
        // a port nobody listens on
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", free.local_addr().unwrap());
        drop(free);
        let dir = scratch("down");
        let store = open(&dir);
        let tracks: Vec<Track> = (0..10).map(|i| t(&format!("s{i}"))).collect();
        let out = save(&store, &base, "p1", tracks).await;
        assert_eq!(out.why, Some(Why::Network));
        assert_eq!(out.failed, 10);
        // nothing saved: no empty collection either
        let m = store::read(&dir, 0).manifest;
        assert!(m.tracks.is_empty() && m.playlists.is_empty());
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cut_short_transfer_leaves_nothing() {
        let _turn = crate::offline::tests::serial();
        let dir = scratch("short");
        let store = open(&dir);
        // says 100 bytes, sends 5
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0; 2048];
                let _ = sock.read(&mut buf).await;
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\nconnection: close\r\n\r\nhello").await;
            }
        });
        let out = save(&store, &base, "p1", vec![t("a")]).await;
        assert_eq!((out.failed, out.why), (1, Some(Why::Network)));
        assert!(store::list(&dir).unwrap().iter().all(|f| !f.name.ends_with(".mp3") && !f.name.ends_with(PART)));
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cancelled_save_adds_nothing_more() {
        let _turn = crate::offline::tests::serial();
        let (base, _) = server([song("a"), song("b")].into_iter().collect()).await;
        let dir = scratch("cancel");
        let store = open(&dir);
        let cancel = Arc::new(AtomicBool::new(true));
        let job = Job { id: "p1".into(), name: "x".into(), tracks: vec![t("a"), t("b")], ..Default::default() };
        let out = run(store.clone(), Api::new(&base, None), job, cancel, quiet()).await;
        assert!(out.cancelled);
        assert!(store.read(|m| m.tracks.is_empty()));
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn songs_saved_one_by_one_keep_adding_up() {
        let _turn = crate::offline::tests::serial();
        let (base, _) = server([song("a"), song("b")].into_iter().collect()).await;
        let dir = scratch("songs");
        let store = open(&dir);
        save(&store, &base, SONGS, vec![t("a")]).await;
        save(&store, &base, SONGS, vec![t("b")]).await;
        let m = store.read(|m| m.clone());
        assert_eq!(collection_tracks(&m, SONGS).iter().map(|e| e.video_id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!(m.playlists[SONGS].order.as_ref().unwrap().len(), 2);
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_full_disk_is_told_apart() {
        assert!(matches!(on_disk(io::Error::from(io::ErrorKind::StorageFull)), Fail::Space));
        assert!(matches!(on_disk(io::Error::from(io::ErrorKind::PermissionDenied)), Fail::Disk));
        assert_eq!(order_for("p1", Some(&vec!["x".into()]), &["a".into()]), ["a"]);
        assert_eq!(order_for(SONGS, Some(&vec!["x".into()]), &["a".into(), "x".into()]), ["x", "a"]);
    }

    fn jpeg() -> Vec<u8> {
        let img = image::RgbImage::from_pixel(8, 8, image::Rgb([200, 40, 90]));
        let mut out = vec![];
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90).encode_image(&img).unwrap();
        out
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_playlists_own_cover_is_saved_swapped_and_never_left_behind() {
        let _turn = crate::offline::tests::serial();
        let (one, two) = ("/api/playlist-covers/aaaa.jpg", "/api/playlist-covers/bbbb.jpg");
        let routes = [song("a"), (one.into(), (200, jpeg())), (two.into(), (200, jpeg())), ("/api/playlist-covers/html.jpg".into(), (200, b"<html>".to_vec()))];
        let (base, _) = server(routes.into_iter().collect()).await;
        let dir = scratch("listcover");
        let store = open(&dir);
        save(&store, &base, "p1", vec![t("a")]).await;
        let api = || Api::new(&base, None);
        let cover = |url: &str| list_cover(store.clone(), api(), "p1".into(), url.into(), manifest::list_cover_name(url).unwrap());
        assert_eq!(cover(one).await, Some(true));
        let on_disk = store::read(&dir, 0).manifest;
        assert_eq!(on_disk.playlists["p1"].cover_url.as_deref(), Some(one));
        assert_eq!(std::fs::read(dir.join("list__aaaa.jpg")).unwrap(), jpeg());
        // a new upload takes the old one's place
        assert_eq!(cover(two).await, Some(true));
        assert!(dir.join("list__bbbb.jpg").exists() && !dir.join("list__aaaa.jpg").exists());
        // not there, or not a picture: nothing changes
        assert_eq!(cover("/api/playlist-covers/gone.jpg").await, None);
        assert_eq!(cover("/api/playlist-covers/html.jpg").await, None);
        assert!(!dir.join("list__gone.jpg").exists() && !dir.join("list__html.jpg").exists());
        assert_eq!(store.read(|m| m.playlists["p1"].cover_file.clone()).as_deref(), Some("list__bbbb.jpg"));
        // the sweep leaves it alone
        assert!(!store.unused().0.contains(&"list__bbbb.jpg".to_string()));
        // a collection that went while it was on the way doesn't keep it
        assert_eq!(list_cover(store.clone(), api(), "p9".into(), one.into(), "list__aaaa.jpg".into()).await, Some(true));
        assert!(!dir.join("list__aaaa.jpg").exists());
        // removing the playlist takes it
        assert!(store.change_and_delete(|m| Some(manifest::drop_collections(m, &["p1".to_string()]).1)).unwrap());
        assert!(!dir.join("list__bbbb.jpg").exists());
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_save_that_brings_nothing_takes_the_cover_with_the_collection() {
        let _turn = crate::offline::tests::serial();
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", free.local_addr().unwrap());
        drop(free);
        let dir = scratch("emptycover");
        std::fs::create_dir_all(&dir).unwrap();
        // its songs' files went; its cover is still there
        let mut m = manifest::Manifest::default();
        m.playlists.insert("p1".into(), manifest::Collection { name: "Tren".into(), cover_url: Some("/api/playlist-covers/cc.jpg".into()), cover_file: Some("list__cc.jpg".into()), ..Default::default() });
        store::write(&dir, &m).unwrap();
        std::fs::write(dir.join("list__cc.jpg"), jpeg()).unwrap();
        let store = open(&dir);
        let out = save(&store, &base, "p1", vec![t("a")]).await;
        assert_eq!(out.failed, 1);
        assert!(store::read(&dir, 0).manifest.playlists.is_empty());
        assert!(!dir.join("list__cc.jpg").exists());
        crate::offline::index_clear();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
