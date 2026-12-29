//! The songs saved on this computer as the app runs them (offline/ keeps
//! them): the account's directory, opened at sign-in; the saves, one after
//! another; the save key on a collection and in the track menu; the
//! Library's «Sin conexión» tab and the saved copies' own page.

use crate::api::ApiError;
use crate::app::{App, Route};
use crate::lists::Target;
use crate::model::{PlaylistDetail, Track};
use crate::offline::fetch::{self, Outcome, Why};
use crate::offline::manifest::{self, CoverPlan, Entry, Job, Kind, Manifest, Pending, LIKED, SONGS};
use crate::offline::{store, Store};
use crate::player::cmd::PlayerCmd;
use crate::*;
use slint::{ComponentHandle, ModelRc, SharedString};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const CARDS: &str = "off.cards";
const ALBUMS: &str = "off.albums";
pub const SONG_ROWS: &str = "off.songs";
/// A saved copy follows its list after this long without changes, so a
/// quick undo isn't followed half-way (the phone's MIRROR_DELAY_MS).
const MIRROR_WAIT: Duration = Duration::from_secs(2);
/// Progress redraws the rows and keys at most this often.
const REDRAW: Duration = Duration::from_millis(300);
/// Between two requests made on their own (a playlist's cover, a saved
/// playlist asked about): the first sight of the lists after an update can
/// find several saved without theirs, and every start asks about them all.
const COVER_GAP: Duration = Duration::from_secs(1);
/// A saved playlist asked about isn't asked about again before this long,
/// however many times the lists load.
const CHECK_AGAIN: Duration = Duration::from_secs(600);

#[derive(Default)]
pub struct OfflineState {
    pub store: Option<Arc<Store>>,
    /// Bumped per account opened or closed: a late answer for another is dropped.
    gen: u64,
    /// Saves waiting their turn; the one running isn't here.
    queue: VecDeque<Queued>,
    running: Option<Running>,
    /// Saves the connection cut short: again once the server is back.
    waiting: Vec<Job>,
    unused: u64,
    others: u64,
    redraw: Option<slint::Timer>,
    mirrors: HashMap<String, slint::Timer>,
    /// Each playlist's cover_url as the server last gave it, for the saved
    /// copies' own covers.
    seen: HashMap<String, String>,
    /// Saved playlists whose cover is to follow `seen`, one at a time.
    covers: VecDeque<String>,
    cover_busy: bool,
    /// Covers that didn't come: not asked for again until the server is back.
    cover_failed: HashSet<String>,
    /// A list seen while a save of it was under way (name, songs): its copy
    /// follows it once the save ends.
    later: HashMap<String, (String, Vec<Track>)>,
    /// Saved playlists to ask the server about, one at a time, and when each
    /// was last asked.
    sync: VecDeque<String>,
    sync_busy: bool,
    checked: HashMap<String, Instant>,
}

struct Queued {
    job: Job,
    /// Started again by itself: a failure for want of a connection says nothing.
    quiet: bool,
}

struct Running {
    job: Job,
    cancel: Arc<AtomicBool>,
    done: usize,
    total: usize,
}

/// Up to four covers from different albums, for a playlist's collage, as
/// the web and the server pick them (collageCovers, collage_covers): by the
/// album's title trimmed and lowercase, a song without one on its own. The
/// cover shown is the one saved here when there is one.
pub fn collage(tracks: &[Track]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = vec![];
    for t in tracks {
        let cover = crate::offline::cover_for(t);
        let url = if t.thumbnail_url.is_empty() { &cover } else { &t.thumbnail_url };
        if url.is_empty() {
            continue;
        }
        let album = t.album.trim().to_lowercase();
        let by_url = format!("url:{url}");
        let key = if album.is_empty() { by_url.clone() } else { format!("album:{album}") };
        if seen.contains(&key) || seen.contains(&by_url) {
            continue;
        }
        seen.insert(key);
        seen.insert(by_url);
        out.push(cover);
        if out.len() == 4 {
            break;
        }
    }
    out
}

/// The server's own word that a playlist is gone or private now. Not a
/// network failure, nor a page from a proxy in front: those say nothing of
/// the list.
pub fn playlist_gone(e: &ApiError) -> bool {
    matches!(e.status, 403 | 404) && e.detail().starts_with("playlist")
}

/// A saved playlist's own cover, as a URL the covers cache reads from the
/// disk; empty when it has none saved (the collage stands in).
fn own_cover(dir: &Path, m: &Manifest, id: &str) -> String {
    m.playlists.get(id).and_then(|c| c.cover_file.as_ref()).and_then(|f| crate::offline::file_url(&dir.join(f))).unwrap_or_default()
}

/// The saved playlists whose own cover isn't the one the server last gave
/// (`seen`: id → cover_url), leaving out a picture that already failed.
fn covers_to_follow(m: &Manifest, seen: &HashMap<String, String>, failed: &HashSet<String>) -> Vec<String> {
    let mut ids: Vec<String> = seen
        .iter()
        .filter(|(id, url)| match manifest::cover_plan(m, id, url) {
            CoverPlan::Keep => false,
            CoverPlan::Fetch { url, .. } => !failed.contains(&url),
            CoverPlan::Drop => true,
        })
        .map(|(id, _)| id.clone())
        .collect();
    ids.sort();
    ids
}

/// A saved collection's songs, as the rows and the player take them.
fn tracks_of(m: &Manifest, id: &str) -> Vec<Track> {
    manifest::collection_tracks(m, id).into_iter().map(Entry::track).collect()
}

/// The saved copies the library lists as cards: playlists (Me gusta first)
/// and albums. The songs saved one by one are in the song list only.
fn sorted_collections(m: &Manifest) -> (Vec<manifest::Saved>, Vec<manifest::Saved>) {
    let all = manifest::collections(m);
    let mut lists: Vec<_> = all.iter().filter(|c| matches!(Kind::of(&c.id), Kind::Liked | Kind::Playlist)).cloned().collect();
    lists.sort_by_key(|c| c.id != LIKED);
    let albums = all.into_iter().filter(|c| Kind::of(&c.id) == Kind::Album).collect();
    (lists, albums)
}

/// The saves to start again next time: the one running, those waiting.
fn pending_of(o: &OfflineState) -> Pending {
    let mut jobs: Vec<Job> = o.running.iter().map(|r| r.job.clone()).collect();
    jobs.extend(o.queue.iter().map(|q| q.job.clone()));
    jobs.extend(o.waiting.iter().cloned());
    Pending { jobs }
}

impl App {
    pub fn wire_offline(self: &Rc<Self>, ui: &AppWindow) {
        let app = Rc::downgrade(self);
        ui.global::<Coll>().on_off_toggle(move || {
            if let Some(app) = app.upgrade() {
                app.coll_offline_toggle();
            }
        });
        let g = ui.global::<Lib>();
        let app = Rc::downgrade(self);
        g.on_off_remove_all(move || {
            if let Some(app) = app.upgrade() {
                app.toast_confirm(&app.t("offline.removeAllConfirm"), &app.t("common.delete"), |app| app.offline_remove_all());
            }
        });
        let app = Rc::downgrade(self);
        g.on_off_remove_unused(move || {
            if let Some(app) = app.upgrade() {
                app.toast_confirm(&app.t("offline.removeUnusedConfirm"), &app.t("common.delete"), |app| app.offline_remove_unused());
            }
        });
        let app = Rc::downgrade(self);
        g.on_off_remove_others(move || {
            if let Some(app) = app.upgrade() {
                app.toast_confirm(&app.t("offline.removeOthersConfirm"), &app.t("common.delete"), |app| app.offline_remove_others());
            }
        });
    }

    fn offline_store(&self) -> Option<Arc<Store>> {
        self.offline.borrow().store.clone()
    }

    /// An account's directory is open: songs can be saved.
    pub fn offline_ready(&self) -> bool {
        self.offline.borrow().store.is_some()
    }

    /// Blocking work on the network runtime's threads, then `done` here.
    fn offline_blocking<T: Send + 'static>(self: &Rc<Self>, f: impl FnOnce() -> T + Send + 'static, done: impl FnOnce(&Rc<App>, T) + 'static) {
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            if let Ok(v) = rt().spawn_blocking(f).await {
                done(&app, v);
            }
        });
    }

    // ── the account's directory ──

    /// The signed-in account's songs (`uid` from the server; empty: an
    /// account remembered from before this was kept, nothing to open).
    pub fn offline_open(self: &Rc<Self>, uid: &str) {
        let Some(dir) = (!uid.is_empty()).then(|| crate::offline::dir_for(uid)).flatten() else { return self.offline_close() };
        if self.offline_store().is_some_and(|s| s.dir == dir) {
            return;
        }
        self.offline_close();
        let gen = self.offline.borrow().gen;
        self.offline_blocking(
            move || {
                let opened = Store::open(dir.clone());
                let others: u64 = store::others(&dir).iter().map(|(_, n)| n).sum();
                (opened, others, store::read_pending(&dir))
            },
            move |app, (opened, others, pending)| {
                if app.offline.borrow().gen != gen {
                    return;
                }
                opened.store.index();
                let any = opened.store.read(|m| !m.tracks.is_empty());
                {
                    let mut o = app.offline.borrow_mut();
                    o.store = Some(opened.store);
                    o.unused = if opened.unreadable { 0 } else { opened.unused };
                    o.others = others;
                    o.waiting = pending.jobs;
                }
                app.offline_redraw();
                app.player_offline_cover();
                let offline = app.ui().global::<Lists>().get_offline();
                // started with no connection: what's saved is what there is to hear
                if any && offline && app.current().page == "home" {
                    app.replace_route(Route { page: "library".into(), arg: "offline".into() });
                }
                if !offline {
                    app.offline_resume();
                }
            },
        );
    }

    /// No account's songs: signed out, or someone else signing in. A save
    /// under way stops (pending.json keeps it for that account's next time).
    pub fn offline_close(self: &Rc<Self>) {
        let had = {
            let mut o = self.offline.borrow_mut();
            o.gen += 1;
            if let Some(r) = o.running.take() {
                r.cancel.store(true, Ordering::Relaxed);
            }
            o.queue.clear();
            o.waiting.clear();
            o.mirrors.clear();
            o.seen.clear();
            o.covers.clear();
            o.cover_busy = false;
            o.cover_failed.clear();
            o.later.clear();
            o.sync.clear();
            o.sync_busy = false;
            o.checked.clear();
            o.redraw = None;
            o.unused = 0;
            o.others = 0;
            o.store.take().is_some()
        };
        crate::offline::index_clear();
        if had {
            self.offline_redraw();
        }
    }

    // ── saving ──

    /// Queue a save; one runs at a time, in order.
    pub fn offline_save(self: &Rc<Self>, job: Job, quiet: bool) {
        if !self.offline_ready() {
            self.toast_error(&self.t("offline.failed"));
            return;
        }
        {
            let mut o = self.offline.borrow_mut();
            o.waiting.retain(|j| j.id != job.id);
            if job.id == SONGS {
                // songs saved one by one join the save of them still waiting
                if let Some(q) = o.queue.iter_mut().find(|q| q.job.id == SONGS) {
                    q.job.tracks.extend(job.tracks);
                    q.quiet &= quiet;
                    drop(o);
                    self.offline_write_pending();
                    return self.offline_changed();
                }
            } else if o.running.as_ref().is_some_and(|r| r.job.id == job.id) || o.queue.iter().any(|q| q.job.id == job.id) {
                return;
            }
            o.queue.push_back(Queued { job, quiet });
        }
        self.offline_write_pending();
        self.offline_pump();
        self.offline_changed_now();
    }

    fn offline_pump(self: &Rc<Self>) {
        let (store, job, quiet, cancel) = {
            let mut o = self.offline.borrow_mut();
            if o.running.is_some() {
                return;
            }
            let Some(store) = o.store.clone() else { return };
            let Some(q) = o.queue.pop_front() else { return };
            let cancel = Arc::new(AtomicBool::new(false));
            let total = manifest::saveable(&q.job.tracks).len();
            o.running = Some(Running { job: q.job.clone(), cancel: cancel.clone(), done: 0, total });
            (store, q.job, q.quiet, cancel)
        };
        let progress: Arc<dyn Fn(usize, usize) + Send + Sync> = {
            let cancel = cancel.clone();
            Arc::new(move |done, total| {
                let cancel = cancel.clone();
                let _ = slint::invoke_from_event_loop(move || crate::player::control::with_app(|app| app.offline_progress(&cancel, done, total)));
            })
        };
        let task = rt().spawn(fetch::run(store, self.api(), job.clone(), cancel.clone(), progress));
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let out = task.await.unwrap_or_else(|_| Outcome { failed: job.tracks.len(), ..Default::default() });
            app.offline_finished(&cancel, job, quiet, out);
        });
    }

    fn offline_progress(self: &Rc<Self>, cancel: &Arc<AtomicBool>, done: usize, total: usize) {
        if let Some(r) = self.offline.borrow_mut().running.as_mut().filter(|r| Arc::ptr_eq(&r.cancel, cancel)) {
            r.done = done;
            r.total = total;
        } else {
            return;
        }
        if done == 0 {
            // the collection is in the manifest now: its cover comes along with the songs
            self.offline_covers_follow();
        }
        self.offline_changed();
    }

    fn offline_finished(self: &Rc<Self>, cancel: &Arc<AtomicBool>, job: Job, quiet: bool, out: Outcome) {
        let mine = {
            let mut o = self.offline.borrow_mut();
            let mine = o.running.as_ref().is_some_and(|r| Arc::ptr_eq(&r.cancel, cancel));
            if mine {
                o.running = None;
            }
            mine
        };
        if !mine {
            return;
        }
        let id = job.id.clone();
        // cut short by the connection or the session: again when they're back
        let again = !out.cancelled && out.failed > 0 && (out.why == Some(Why::Network) || out.signed_out);
        if again {
            self.offline.borrow_mut().waiting.push(job);
        }
        self.offline_write_pending();
        if out.failed > 0 && !out.cancelled && !(quiet && again) {
            let mut text = self.tp("offline.notSaved", &[("n", &out.failed.to_string())]);
            if let Some(why) = out.why {
                let key = if why == Why::Space { "offline.noSpace" } else { "offline.noConnection" };
                text = format!("{text} — {}", self.t(key));
            }
            self.toast_error(&text);
        }
        if out.signed_out {
            self.api_error(&ApiError { status: 401, message: String::new() });
        }
        self.offline_sizes();
        self.offline_redraw();
        self.player_offline_cover();
        self.offline_covers_follow();
        // the list was seen while this ran: its copy follows it now
        let later = self.offline.borrow_mut().later.remove(&id);
        if let Some((name, tracks)) = later {
            self.offline_mirror(&id, &name, &tracks);
        }
        self.offline_pump();
    }

    /// The saves the connection cut short, again (the server is back), the
    /// playlist covers that didn't come, and the saved playlists as the
    /// server has them now. A playlist's save waits for its list: it may have
    /// changed, or gone, meanwhile.
    pub fn offline_resume(self: &Rc<Self>) {
        self.offline.borrow_mut().cover_failed.clear();
        self.offline_covers_follow();
        self.offline_sync_all();
        // the library may have come before this account's directory opened
        self.offline_mirror_liked();
        let jobs = {
            let mut o = self.offline.borrow_mut();
            let (lists, jobs) = std::mem::take(&mut o.waiting).into_iter().partition(|j| Kind::of(&j.id) == Kind::Playlist);
            o.waiting = lists;
            jobs
        };
        if jobs.is_empty() {
            return;
        }
        {
            let mut o = self.offline.borrow_mut();
            for job in jobs {
                if !o.queue.iter().any(|q| q.job.id == job.id) {
                    o.queue.push_back(Queued { job, quiet: true });
                }
            }
        }
        self.offline_pump();
        self.offline_changed_now();
    }

    fn offline_write_pending(self: &Rc<Self>) {
        let Some(store) = self.offline_store() else { return };
        let pending = pending_of(&self.offline.borrow());
        let ticket = store.pending_ticket();
        self.offline_blocking(move || store.write_pending(ticket, &pending), |_, r| {
            if let Err(e) = r {
                eprintln!("offline pending: {e}");
            }
        });
    }

    /// What our files no save uses take, and the other accounts' songs.
    fn offline_sizes(self: &Rc<Self>) {
        let Some(store) = self.offline_store() else { return };
        let gen = self.offline.borrow().gen;
        self.offline_blocking(
            move || (store.unused().1, store::others(&store.dir).iter().map(|(_, n)| n).sum::<u64>()),
            move |app, (unused, others)| {
                {
                    let mut o = app.offline.borrow_mut();
                    if o.gen != gen {
                        return;
                    }
                    o.unused = unused;
                    o.others = others;
                }
                app.lib_offline_shown();
            },
        );
    }

    // ── what shows it ──

    /// Something saved or removed: the pages say so, in a moment (a save
    /// reports each song).
    fn offline_changed(self: &Rc<Self>) {
        if self.offline.borrow().redraw.is_some() {
            return;
        }
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, REDRAW, move || {
            if let Some(app) = app.upgrade() {
                app.offline.borrow_mut().redraw = None;
                app.offline_redraw();
            }
        });
        self.offline.borrow_mut().redraw = Some(timer);
    }

    fn offline_changed_now(self: &Rc<Self>) {
        self.offline.borrow_mut().redraw = None;
        self.offline_redraw();
    }

    fn offline_redraw(self: &Rc<Self>) {
        self.refresh_saved();
        self.coll_offline_sync();
        self.lib_offline_shown();
    }

    /// The Library's tab, when it's on screen.
    fn lib_offline_shown(self: &Rc<Self>) {
        let r = self.current();
        if r.page == "library" && r.arg == "offline" {
            self.lib_offline_render();
        }
    }

    /// The song playing was just saved: its cover from the file, for the
    /// shell and the system's controls.
    fn player_offline_cover(self: &Rc<Self>) {
        let now = self.player.borrow().queue.current().cloned();
        if let Some(t) = now.filter(|t| crate::offline::cover_url(&t.video_id).is_some() && !self.media_cover.borrow().starts_with("file:")) {
            self.find_cover(&t);
            self.player_changed();
        }
    }

    // ── one song, from its menu ──

    pub fn offline_save_song(self: &Rc<Self>, t: &Track) {
        self.offline_save_songs(vec![t.clone()]);
    }

    pub fn offline_save_songs(self: &Rc<Self>, tracks: Vec<Track>) {
        self.offline_save(Job { id: SONGS.into(), tracks, ..Default::default() }, false);
    }

    /// Off the computer, from every collection that has it.
    pub fn offline_remove_song(self: &Rc<Self>, t: &Track) {
        let Some(store) = self.offline_store() else { return };
        let key = manifest::key_of(t);
        self.offline_blocking(
            move || {
                store.change_and_delete(|m| {
                    let before = m.tracks.len();
                    let files = manifest::remove_track(m, &key);
                    (m.tracks.len() != before).then_some(files)
                })
            },
            |app, r| app.offline_removed(r),
        );
    }

    // ── removing ──

    /// Stop the saves of these collections, waiting or running.
    fn offline_stop(&self, ids: &[String]) {
        let mut o = self.offline.borrow_mut();
        o.queue.retain(|q| !ids.contains(&q.job.id));
        o.waiting.retain(|j| !ids.contains(&j.id));
        for id in ids {
            o.mirrors.remove(id);
            o.later.remove(id);
        }
        if let Some(r) = o.running.as_ref().filter(|r| ids.contains(&r.job.id)) {
            r.cancel.store(true, Ordering::Relaxed);
        }
    }

    /// Take these saved collections off the computer (their songs, unless
    /// another one has them too).
    pub fn offline_remove(self: &Rc<Self>, ids: Vec<String>) {
        let Some(store) = self.offline_store() else { return };
        self.offline_stop(&ids);
        self.offline_write_pending();
        self.offline_blocking(
            move || {
                store.change_and_delete(|m| {
                    let known = ids.iter().any(|id| m.playlists.contains_key(id) || m.tracks.iter().any(|e| e.playlist_ids.contains(id)));
                    known.then(|| manifest::drop_collections(m, &ids).1)
                })
            },
            |app, r| app.offline_removed(r),
        );
    }

    fn offline_removed(self: &Rc<Self>, r: std::io::Result<bool>) {
        if let Err(e) = r {
            eprintln!("offline remove: {e}");
            self.toast_error(&self.t("common.error"));
        }
        self.offline_sizes();
        self.offline_redraw();
        // the saved copy on screen is gone: back to what's left
        let route = self.current();
        let gone = route.page == "offline" && self.offline_store().is_none_or(|s| s.read(|m| manifest::collection_tracks(m, &route.arg).is_empty()));
        if gone {
            self.replace_route(Route { page: "library".into(), arg: "offline".into() });
        }
    }

    fn offline_remove_all(self: &Rc<Self>) {
        let Some(store) = self.offline_store() else { return };
        let ids: Vec<String> = {
            let o = self.offline.borrow();
            let mut ids: Vec<String> = store.read(|m| m.playlists.keys().cloned().chain(m.tracks.iter().flat_map(|e| e.playlist_ids.clone())).collect());
            ids.extend(pending_of(&o).jobs.into_iter().map(|j| j.id));
            ids.sort();
            ids.dedup();
            ids
        };
        self.offline_stop(&ids);
        self.offline_write_pending();
        self.offline_blocking(
            move || {
                let r = store.change_and_delete(|m| {
                    let mut files = manifest::drop_collections(m, &ids).1;
                    // anything left without a collection goes too
                    let rest = std::mem::take(&mut m.tracks);
                    files.extend(rest.iter().flat_map(|e| [Some(e.audio_file.clone()), e.cover_file.clone()]).flatten());
                    m.playlists.clear();
                    Some(files)
                });
                let unused = store.unused().0;
                store::delete(&store.dir, &unused);
                r
            },
            |app, r| app.offline_removed(r),
        );
    }

    fn offline_remove_unused(self: &Rc<Self>) {
        let Some(store) = self.offline_store() else { return };
        self.offline_blocking(
            move || {
                let names = store.unused().0;
                store::delete(&store.dir, &names);
            },
            |app, _| app.offline_removed(Ok(true)),
        );
    }

    fn offline_remove_others(self: &Rc<Self>) {
        let Some(store) = self.offline_store() else { return };
        self.offline_blocking(
            move || {
                for (dir, _) in store::others(&store.dir) {
                    if let Err(e) = std::fs::remove_dir_all(&dir) {
                        eprintln!("offline {}: {e}", dir.display());
                    }
                }
            },
            |app, _| app.offline_removed(Ok(true)),
        );
    }

    // ── a saved copy following its list ──

    /// The list as the server has it now: a saved copy of it takes its name,
    /// its order and its songs' details, and lets go of the songs taken out
    /// (unliked, removed from the playlist). A copy that was whole gets the
    /// songs added since, saved in the usual queue.
    pub fn offline_mirror(self: &Rc<Self>, id: &str, name: &str, tracks: &[Track]) {
        let Some(store) = self.offline_store() else { return };
        let tracks = manifest::saveable(tracks);
        let pending = {
            let mut o = self.offline.borrow_mut();
            let o = &mut *o;
            // a save waiting or in the queue starts with the list as it is now
            let mut pending = false;
            for job in o.waiting.iter_mut().chain(o.queue.iter_mut().map(|q| &mut q.job)).filter(|j| j.id == id) {
                job.name = name.to_string();
                job.tracks = tracks.clone();
                pending = true;
            }
            pending
        };
        if pending {
            self.offline_write_pending();
        }
        if self.offline_later(id, name, &tracks) || !store.read(|m| m.playlists.contains_key(id)) {
            return;
        }
        let keys: Vec<String> = tracks.iter().map(manifest::key_of).collect();
        let (id, name) = (id.to_string(), name.to_string());
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        let key = id.clone();
        timer.start(slint::TimerMode::SingleShot, MIRROR_WAIT, move || {
            let Some(app) = app.upgrade() else { return };
            app.offline.borrow_mut().mirrors.remove(&id);
            // a save began meanwhile
            if app.offline_later(&id, &name, &tracks) {
                return;
            }
            let (store, id, name, keys, tracks) = (store.clone(), id.clone(), name.clone(), keys.clone(), tracks.clone());
            let job = Job { id: id.clone(), name: name.clone(), tracks: tracks.clone(), ..Default::default() };
            app.offline_blocking(
                move || {
                    let mut grew = false;
                    let r = store.change_and_delete(|m| {
                        grew = manifest::grown(m, &id, &keys);
                        let fresh = manifest::refresh(m, &tracks);
                        let (changed, files) = manifest::mirror(m, &id, &name, &keys);
                        (changed || fresh).then_some(files)
                    });
                    (r, grew)
                },
                move |app, (r, grew)| {
                    if matches!(r, Ok(true)) {
                        app.offline_sizes();
                        app.offline_redraw();
                    }
                    if grew {
                        app.offline_save(job, true);
                    }
                },
            );
        });
        self.offline.borrow_mut().mirrors.insert(key, timer);
    }

    /// A save of `id` is on: its copy follows the list once it ends, not
    /// halfway (the save follows the list it was given). Whether it is.
    fn offline_later(&self, id: &str, name: &str, tracks: &[Track]) -> bool {
        let mut o = self.offline.borrow_mut();
        let busy = o.running.as_ref().is_some_and(|r| r.job.id == id) || o.queue.iter().any(|q| q.job.id == id);
        if busy {
            o.later.insert(id.to_string(), (name.to_string(), tracks.to_vec()));
        }
        busy
    }

    /// A playlist as the server sent it (its page, or asked about): its
    /// saved copy follows it, and a save of it the connection cut short goes
    /// on, since the server is there.
    pub fn offline_list_seen(self: &Rc<Self>, p: &PlaylistDetail) {
        let cut = {
            let mut o = self.offline.borrow_mut();
            o.checked.insert(p.id.clone(), Instant::now());
            o.waiting.iter().any(|j| j.id == p.id)
        };
        if cut {
            // the list as it is now: its name, its songs
            let job = Job { id: p.id.clone(), name: p.name.clone(), tracks: manifest::saveable(&p.tracks), ..Default::default() };
            self.offline_save(job, true);
        }
        self.offline_mirror(&p.id, &p.name, &p.tracks);
        self.offline_list_covers([(p.id.clone(), p.cover_url.clone())]);
    }

    /// The server says the playlist is gone, or private now: its copy goes
    /// too, and a save of it stops.
    pub fn offline_list_gone(self: &Rc<Self>, id: &str) {
        let Some(store) = self.offline_store().filter(|_| Kind::of(id) == Kind::Playlist) else { return };
        let name = store.read(|m| m.playlists.get(id).map(|c| c.name.clone())).or_else(|| self.offline.borrow().waiting.iter().find(|j| j.id == id).map(|j| j.name.clone()));
        let Some(name) = name else { return };
        self.offline_remove(vec![id.to_string()]);
        self.toast(&self.tp("desktop.offlineListGone", &[("name", &name)]));
    }

    // ── saved playlists asked about ──

    /// Every saved playlist, asked about once the server is there (a start,
    /// the server back), not to wait for its page to be opened.
    fn offline_sync_all(self: &Rc<Self>) {
        self.offline_sync_queue(|_| true);
    }

    /// The playlists loaded (the sidebar's, the library's): a saved one
    /// that isn't among them may be gone. Asking says.
    pub fn offline_lists_loaded(self: &Rc<Self>, ids: HashSet<String>) {
        self.offline_sync_queue(move |id| !ids.contains(id));
    }

    /// A playlist that isn't on screen changed from here: a saved copy of it
    /// follows it now, however lately it was asked about.
    pub fn offline_sync_list(self: &Rc<Self>, id: &str) {
        self.offline.borrow_mut().checked.remove(id);
        self.offline_sync_queue(|x| x == id);
    }

    fn offline_sync_queue(self: &Rc<Self>, pick: impl Fn(&str) -> bool) {
        let Some(store) = self.offline_store() else { return };
        let saved: Vec<String> = store.read(|m| m.playlists.keys().filter(|k| Kind::of(k) == Kind::Playlist).cloned().collect());
        {
            let mut o = self.offline.borrow_mut();
            let o = &mut *o;
            // a save cut short waits on this, however lately it was asked about
            let cut: Vec<String> = o.waiting.iter().filter(|j| Kind::of(&j.id) == Kind::Playlist).map(|j| j.id.clone()).collect();
            for id in cut.iter().chain(&saved) {
                let lately = o.checked.get(id).is_some_and(|at| at.elapsed() < CHECK_AGAIN);
                if pick(id) && !o.sync.contains(id) && (!lately || cut.contains(id)) {
                    o.sync.push_back(id.clone());
                }
            }
        }
        self.offline_bg_next();
    }

    /// The next request of the ones made on their own, unless one is on its
    /// way: covers first, then the playlists asked about.
    fn offline_bg_next(self: &Rc<Self>) {
        self.offline_cover_next();
        self.offline_sync_next();
    }

    fn offline_sync_next(self: &Rc<Self>) {
        let Some(store) = self.offline_store() else { return };
        loop {
            let (id, gen) = {
                let mut o = self.offline.borrow_mut();
                if o.cover_busy || o.sync_busy {
                    return;
                }
                let Some(id) = o.sync.pop_front() else { return };
                (id, o.gen)
            };
            // removed meanwhile: nothing to ask
            let ours = store.read(|m| m.playlists.contains_key(&id)) || self.offline.borrow().waiting.iter().any(|j| j.id == id);
            if !ours {
                continue;
            }
            {
                let mut o = self.offline.borrow_mut();
                o.sync_busy = true;
                o.checked.insert(id.clone(), Instant::now());
            }
            let app = Rc::downgrade(self);
            slint::Timer::single_shot(COVER_GAP, move || {
                if let Some(app) = app.upgrade() {
                    app.offline_sync_fetch(gen, id);
                }
            });
            return;
        }
    }

    fn offline_sync_fetch(self: &Rc<Self>, gen: u64, id: String) {
        if self.offline.borrow().gen != gen {
            return;
        }
        let api = self.api();
        let path = format!("/api/playlists/{}", crate::api::enc(&id));
        self.fetch(async move { api.get::<PlaylistDetail>(&path).await }, move |app, r| app.offline_synced(gen, &id, r));
    }

    fn offline_synced(self: &Rc<Self>, gen: u64, id: &str, r: crate::api::Result<PlaylistDetail>) {
        {
            let mut o = self.offline.borrow_mut();
            if o.gen != gen {
                return;
            }
            o.sync_busy = false;
        }
        match r {
            Ok(p) => self.offline_list_seen(&p),
            Err(e) if playlist_gone(&e) => self.offline_list_gone(id),
            // no answer, or no session: nothing is known of the list; the
            // rest are asked about once the server is back
            Err(e) if e.offline() || e.unavailable() || e.status == 401 => {
                let mut o = self.offline.borrow_mut();
                o.sync.clear();
                o.checked.remove(id);
            }
            Err(e) => {
                eprintln!("offline {id}: {}", e.message);
                // a save cut short goes on with the list it had
                let job = self.offline.borrow().waiting.iter().find(|j| j.id == id).cloned();
                if let Some(job) = job {
                    self.offline_save(job, true);
                }
            }
        }
        self.offline_bg_next();
    }

    /// Me gusta as the library has it now, for its saved copy.
    pub fn offline_mirror_liked(self: &Rc<Self>) {
        let items = self.library.borrow().clone();
        if let Some(items) = items {
            self.offline_mirror(LIKED, &self.t("playlist.liked"), &items);
        }
    }

    // ── a saved playlist's own cover ──

    /// Playlists as the server has them now (id, cover_url): a saved copy of
    /// one gets the same cover, a new one in place of the old, or loses it.
    pub fn offline_list_covers(self: &Rc<Self>, lists: impl IntoIterator<Item = (String, String)>) {
        self.offline.borrow_mut().seen.extend(lists);
        self.offline_covers_follow();
    }

    /// Queue the saved playlists whose cover isn't the one last seen. Also
    /// what fills in those saved before covers were kept, once each.
    fn offline_covers_follow(self: &Rc<Self>) {
        let Some(store) = self.offline_store() else { return };
        {
            let mut o = self.offline.borrow_mut();
            let o = &mut *o;
            for id in store.read(|m| covers_to_follow(m, &o.seen, &o.cover_failed)) {
                if !o.covers.contains(&id) {
                    o.covers.push_back(id);
                }
            }
        }
        self.offline_cover_next();
    }

    /// The next cover in the queue, unless one is on its way. A fetch waits
    /// COVER_GAP first, so several never go out at once.
    fn offline_cover_next(self: &Rc<Self>) {
        loop {
            let (store, id, url, gen) = {
                let mut o = self.offline.borrow_mut();
                if o.cover_busy || o.sync_busy {
                    return;
                }
                let Some(store) = o.store.clone() else { return };
                let Some(id) = o.covers.pop_front() else { return };
                let url = o.seen.get(&id).cloned().unwrap_or_default();
                (store, id, url, o.gen)
            };
            // the manifest may have moved on since it was queued
            match store.read(|m| manifest::cover_plan(m, &id, &url)) {
                CoverPlan::Keep => continue,
                CoverPlan::Fetch { url, .. } if self.offline.borrow().cover_failed.contains(&url) => continue,
                CoverPlan::Drop => {
                    self.offline.borrow_mut().cover_busy = true;
                    self.offline_blocking(
                        move || {
                            store.change_and_delete(|m| {
                                let (changed, files) = manifest::set_cover(m, &id, None);
                                (changed || !files.is_empty()).then_some(files)
                            })
                        },
                        move |app, r| app.offline_cover_done(gen, None, r.ok()),
                    );
                }
                CoverPlan::Fetch { url, file } => {
                    self.offline.borrow_mut().cover_busy = true;
                    let app = Rc::downgrade(self);
                    slint::Timer::single_shot(COVER_GAP, move || {
                        if let Some(app) = app.upgrade() {
                            app.offline_cover_fetch(gen, store, id, url, file);
                        }
                    });
                }
            }
            return;
        }
    }

    fn offline_cover_fetch(self: &Rc<Self>, gen: u64, store: Arc<Store>, id: String, url: String, file: String) {
        if self.offline.borrow().gen != gen {
            return;
        }
        // seen again or removed while it waited: the queue has what's current
        let still = self.offline.borrow().seen.get(&id) == Some(&url) && store.read(|m| manifest::cover_plan(m, &id, &url)) == CoverPlan::Fetch { url: url.clone(), file: file.clone() };
        if !still {
            return self.offline_cover_done(gen, None, Some(false));
        }
        let task = rt().spawn(fetch::list_cover(store, self.api(), id, url.clone(), file));
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let r = task.await.ok().flatten();
            app.offline_cover_done(gen, Some(url), r);
        });
    }

    /// One cover followed (`changed`: None when it failed).
    fn offline_cover_done(self: &Rc<Self>, gen: u64, url: Option<String>, changed: Option<bool>) {
        {
            let mut o = self.offline.borrow_mut();
            if o.gen != gen {
                return;
            }
            o.cover_busy = false;
            if let (None, Some(url)) = (changed, url) {
                o.cover_failed.insert(url);
            }
        }
        if changed == Some(true) {
            self.offline_sizes();
            self.offline_redraw();
            let r = self.current();
            if r.page == "offline" && Kind::of(&r.arg) == Kind::Playlist {
                if let Some((_, tracks)) = self.offline_copy(&r.arg) {
                    self.ui().global::<Coll>().set_art(self.offline_list_art(&r.arg, &tracks));
                }
            }
        }
        self.offline_bg_next();
    }

    // ── the key in a collection's header ──

    /// The save key of the collection on screen: save it, how far its save
    /// got, or saved (to remove).
    pub fn coll_offline_sync(&self) {
        let ui = self.ui();
        let g = ui.global::<Coll>();
        let (route, target, tracks) = {
            let c = self.coll.borrow();
            let tracks = manifest::saveable(c.queue.as_ref().unwrap_or(&c.tracks));
            (c.route.clone(), c.offline.clone(), tracks)
        };
        let o = self.offline.borrow();
        let (Some(route), Some((id, _)), Some(store)) = (route, target, o.store.as_ref()) else {
            g.set_off_state(0);
            return;
        };
        if let Some(r) = o.running.as_ref().filter(|r| r.job.id == id) {
            g.set_off_state(2);
            g.set_off_text(format!("{}/{}", r.done, r.total).into());
            return;
        }
        if o.queue.iter().any(|q| q.job.id == id) {
            g.set_off_state(2);
            g.set_off_text(SharedString::default());
            return;
        }
        let copy = route.page == "offline";
        if tracks.is_empty() && !copy {
            g.set_off_state(0);
            return;
        }
        let saved = store.read(|m| manifest::saved_keys(m, &id));
        let done = saved.as_ref().map(|s| tracks.iter().filter(|t| s.contains(&manifest::key_of(t))).count()).unwrap_or(0);
        if copy || (saved.is_some() && done == tracks.len()) {
            g.set_off_state(3);
            g.set_off_tip(self.t("track.removeOffline").into());
        } else {
            g.set_off_state(1);
            let save = self.t("track.saveOffline");
            g.set_off_tip(if done > 0 { format!("{save} ({done}/{})", tracks.len()) } else { save }.into());
        }
    }

    fn coll_offline_toggle(self: &Rc<Self>) {
        let state = self.ui().global::<Coll>().get_off_state();
        let (target, tracks, ytm_id) = {
            let c = self.coll.borrow();
            (c.offline.clone(), manifest::saveable(c.queue.as_ref().unwrap_or(&c.tracks)), c.offline_ytm.clone())
        };
        let Some((id, name)) = target else { return };
        match state {
            1 => self.offline_save(Job { id, name, tracks, ytm_id }, false),
            3 => {
                let text = self.tp("offline.removeConfirm", &[("name", &name)]);
                self.toast_confirm(&text, &self.t("common.delete"), move |app| app.offline_remove(vec![id.clone()]));
            }
            _ => {}
        }
    }

    // ── the Library's tab ──

    pub fn lib_offline_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Lib>();
        g.set_loading(false);
        g.set_error(SharedString::default());
        g.set_new_tile(false);
        g.set_others(ModelRc::default());
        g.set_has_more(false);
        let (store, unused, others) = {
            let o = self.offline.borrow();
            (o.store.clone(), o.unused, o.others)
        };
        let dir = store.as_ref().map(|s| s.dir.clone()).unwrap_or_default();
        let m = store.map(|s| s.read(Manifest::clone)).unwrap_or_default();
        let lang = self.lang();
        let from = Some(Route { page: "library".into(), arg: "offline".into() });
        let (lists, albums) = sorted_collections(&m);
        let card = |c: &manifest::Saved| {
            let tracks = tracks_of(&m, &c.id);
            let n = self.tp("common.tracks", &[("n", &c.count.to_string())]);
            let item = match Kind::of(&c.id) {
                Kind::Liked => CardItem { kind: "liked".into(), title: self.t("playlist.liked").into(), ..Default::default() },
                Kind::Album => CardItem {
                    kind: "album".into(),
                    title: c.name.clone().into(),
                    cover: tracks.first().map(crate::offline::cover_for).unwrap_or_default().into(),
                    ..Default::default()
                },
                _ => CardItem {
                    kind: "playlist".into(),
                    title: c.name.clone().into(),
                    cover: own_cover(&dir, &m, &c.id).into(),
                    covers: crate::lists::strings(&collage(&tracks)),
                    ..Default::default()
                },
            };
            (CardItem { id: c.id.clone().into(), sub: n.into(), playable: true, ..item }, Target::Offline(c.id.clone()))
        };
        let list_cards: Vec<_> = lists.iter().map(card).collect();
        let album_cards: Vec<_> = albums.iter().map(card).collect();
        g.set_cards(self.set_cards(CARDS, vec![], list_cards, String::new(), from.clone()));
        g.set_cards_list(CARDS.into());
        g.set_off_albums(self.set_cards(ALBUMS, vec![], album_cards, String::new(), from.clone()));
        g.set_off_albums_list(ALBUMS.into());
        let songs: Vec<Track> = m.tracks.iter().map(Entry::track).collect();
        let count = songs.len();
        let rows = self.coll_items(&songs, true);
        let model = self.set_long_rows(SONG_ROWS, songs, rows, self.t("library.offline"), from, Default::default());
        g.set_list(SONG_ROWS.into());
        g.set_rows(model);
        g.set_count(count as i32);
        g.set_off_songs(self.tp("common.tracks", &[("n", &count.to_string())]).into());
        let size = |n: u64| if n > 0 { crate::fmt::size(&lang, n) } else { String::new() };
        let mine = manifest::total_bytes(&m);
        let shown = count > 0 || unused > 0 || others > 0;
        g.set_off_mine(if shown { crate::fmt::size(&lang, mine) } else { String::new() }.into());
        g.set_off_unused(size(unused).into());
        g.set_off_others(size(others).into());
        if count == 0 {
            g.set_notice(self.t("library.emptyOffline").into());
            g.set_notice_hint(self.t("library.emptyOfflineHint").into());
        } else {
            g.set_notice(SharedString::default());
            g.set_notice_hint(SharedString::default());
        }
    }

    /// A saved playlist's art on its page: its own cover, else the collage.
    fn offline_list_art(&self, id: &str, tracks: &[Track]) -> CardItem {
        let cover = self.offline_store().map(|s| s.read(|m| own_cover(&s.dir, m, id))).unwrap_or_default();
        CardItem { kind: "playlist".into(), cover: cover.into(), covers: crate::lists::strings(&collage(tracks)), ..Default::default() }
    }

    /// A saved copy, by its id, and what plays it: its songs in order.
    fn offline_copy(&self, id: &str) -> Option<(String, Vec<Track>)> {
        let store = self.offline_store()?;
        let (name, tracks) = store.read(|m| (m.playlists.get(id).map(|c| c.name.clone()).unwrap_or_default(), tracks_of(m, id)));
        if tracks.is_empty() {
            return None;
        }
        Some((if id == LIKED { self.t("playlist.liked") } else { name }, tracks))
    }

    /// A card of the tab played: its saved copy.
    pub fn play_offline_copy(self: &Rc<Self>, id: &str) {
        if let Some((name, tracks)) = self.offline_copy(id) {
            self.player_cmd(PlayerCmd::load(tracks, 0, name, Some(Route { page: "offline".into(), arg: id.into() })));
        }
    }

    /// The id an album's page saves it under: the one it's saved under
    /// already, whichever page it was saved from and with whatever key the
    /// app gave it then, else the one the first names make.
    pub fn offline_album_key(&self, names: &[(&str, &str)], ytm: Option<&str>) -> String {
        let found = self.offline_store().and_then(|s| s.read(|m| manifest::find_album(m, names, ytm)));
        found.unwrap_or_else(|| names.first().map(|(t, a)| manifest::album_id(t, a)).unwrap_or_default())
    }

    /// An album saved before its YouTube Music id was kept gets it, so the
    /// pages that go by the id find it with no connection.
    pub fn offline_album_ytm(self: &Rc<Self>, key: &str, ytm: &str) {
        let Some(store) = self.offline_store() else { return };
        let missing = store.read(|m| m.playlists.get(key).is_some_and(|c| c.ytm_id.is_none()));
        if !missing || ytm.is_empty() {
            return;
        }
        let (key, ytm) = (key.to_string(), ytm.to_string());
        self.offline_blocking(
            move || {
                store.change(|m| {
                    if let Some(c) = m.playlists.get_mut(&key) {
                        c.ytm_id.get_or_insert(ytm);
                    }
                });
                store.persist()
            },
            |_, r| {
                if let Err(e) = r {
                    eprintln!("offline: {e}");
                }
            },
        );
    }

    /// Every song saved here, as the rows take them.
    pub fn offline_saved_tracks(&self) -> Vec<Track> {
        self.offline_store().map(|s| s.read(|m| m.tracks.iter().map(Entry::track).collect())).unwrap_or_default()
    }

    // ── a saved copy's page ──

    /// A saved playlist, album or Me gusta as it is on the computer, with
    /// or without a connection.
    pub fn load_offline_copy(self: &Rc<Self>, route: &Route) {
        self.coll_begin(route);
        let id = route.arg.clone();
        let ui = self.ui();
        let g = ui.global::<Coll>();
        let Some((name, tracks)) = self.offline_copy(&id) else {
            g.set_loading(false);
            g.set_error(self.t("common.notFound").into());
            return;
        };
        match Kind::of(&id) {
            Kind::Liked => {
                g.set_art(CardItem { kind: "liked".into(), ..Default::default() });
                g.set_accent("voice".into());
            }
            Kind::Album => {
                g.set_art(CardItem { kind: "album".into(), cover: tracks.first().map(crate::offline::cover_for).unwrap_or_default().into(), ..Default::default() });
                let artist = tracks.first().map(|t| if t.album_artist.is_empty() { t.artist.clone() } else { t.album_artist.clone() }).unwrap_or_default();
                g.set_artists(crate::lists::strings(&crate::menu::split_artists(&artist)));
            }
            _ => g.set_art(self.offline_list_art(&id, &tracks)),
        }
        g.set_kicker(self.t("library.offline").into());
        g.set_title(name.clone().into());
        g.set_can_play(true);
        g.set_filterable(tracks.len() > 12);
        g.set_loading(false);
        {
            let mut c = self.coll.borrow_mut();
            c.label = name.clone();
            c.tracks = tracks;
            c.offline = Some((id, name));
        }
        self.coll_render();
    }

    /// A collection page that couldn't load for want of a connection shows
    /// its saved copy, when there is one.
    pub fn offline_fallback(self: &Rc<Self>, e: &ApiError) -> bool {
        if !(e.offline() || e.unavailable()) {
            return false;
        }
        let Some(route) = self.coll.borrow().route.clone() else { return false };
        let id = match route.page.as_str() {
            "liked" => Some(LIKED.to_string()),
            "playlist" => Some(route.arg.clone()),
            // by its names, or by its YouTube Music id
            "album" => self.offline_store().and_then(|s| {
                s.read(|m| match route.arg.strip_prefix("find\n") {
                    Some(rest) => {
                        let (title, artist) = rest.split_once('\n').unwrap_or((rest, ""));
                        manifest::find_album(m, &[(title, artist)], None)
                    }
                    None => manifest::find_album(m, &[], Some(&route.arg)),
                })
            }),
            _ => None,
        };
        let Some(id) = id else { return false };
        if self.current() != route || self.offline_copy(&id).is_none() {
            return false;
        }
        self.api_error(e);
        self.replace_route(Route { page: "offline".into(), arg: id });
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str, album: &str) -> Track {
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "320".into(), album: album.into(), thumbnail_url: format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg"), ..Default::default() }
    }

    #[test]
    fn a_collage_takes_one_cover_per_album() {
        // ids no other test saves a cover for: the index is the program's
        let tracks = [t("ca", "Uno"), t("cb", " uno "), t("cc", ""), t("cd", "Dos"), t("ce", "Tres"), t("cf", "Cuatro")];
        let covers = collage(&tracks);
        assert_eq!(covers.len(), 4);
        assert!(covers[0].contains("/ca/") && covers[1].contains("/cc/") && covers[2].contains("/cd/"));
        // a song with no picture at all is skipped; two with the same one count once
        let bare = Track { thumbnail_url: String::new(), ..t("cx", "") };
        let twin = Track { video_id: "cy".into(), ..t("ca", "") };
        let covers = collage(&[bare, t("ca", ""), twin, t("cd", "Dos")]);
        assert_eq!(covers.len(), 2);
        assert!(covers[0].contains("/ca/") && covers[1].contains("/cd/"));
    }

    #[test]
    fn only_the_servers_word_counts_as_a_list_gone() {
        use reqwest::StatusCode;
        let answer = |code: u16, body: &str| crate::api::answer_error(StatusCode::from_u16(code).unwrap(), body);
        assert!(playlist_gone(&answer(404, r#"{"detail": "playlist not found"}"#)));
        assert!(playlist_gone(&answer(403, r#"{"detail": "playlist is private"}"#)));
        // a proxy's page, the session, the server failing, no connection
        assert!(!playlist_gone(&answer(404, "<html>Not Found</html>")));
        assert!(!playlist_gone(&answer(401, r#"{"detail": "not authenticated"}"#)));
        assert!(!playlist_gone(&answer(500, r#"{"detail": "playlist exploded"}"#)));
        assert!(!playlist_gone(&answer(502, "Bad Gateway")));
        assert!(!playlist_gone(&ApiError { status: 0, message: "error sending request".into() }));
    }

    #[test]
    fn the_tab_lists_me_gusta_first_and_albums_apart() {
        let mut m = Manifest::default();
        for (id, name) in [("p1", "Andando"), (LIKED, ""), ("album:x|y", "X"), (SONGS, ""), ("p2", "Bici")] {
            m.playlists.insert(id.into(), manifest::Collection { name: name.into(), id: Some(id.into()), ..Default::default() });
            m.tracks.push(Entry::new(&t(&format!("v{}", m.tracks.len()), ""), format!("{}.mp3", m.tracks.len()), None, 1, id));
        }
        let (lists, albums) = sorted_collections(&m);
        assert_eq!(lists.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), [LIKED, "p1", "p2"]);
        assert_eq!(albums.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["album:x|y"]);
    }

    #[test]
    fn a_saved_playlist_shows_its_own_cover_from_the_disk() {
        let dir = std::env::temp_dir().join("musa-offline-page");
        let mut m = Manifest::default();
        m.playlists.insert("p1".into(), manifest::Collection { name: "Tren".into(), cover_url: Some("/api/playlist-covers/aa.jpg".into()), cover_file: Some("list__aa.jpg".into()), ..Default::default() });
        m.playlists.insert("p2".into(), manifest::Collection { name: "Bici".into(), ..Default::default() });
        let url = own_cover(&dir, &m, "p1");
        assert_eq!(crate::offline::url_path(&url).unwrap(), dir.join("list__aa.jpg"));
        // none saved: the collage, as before
        assert_eq!(own_cover(&dir, &m, "p2"), "");
        assert_eq!(own_cover(&dir, &m, "p9"), "");
    }

    #[test]
    fn only_the_covers_that_differ_are_followed() {
        let mut m = Manifest::default();
        let up = |n: &str| format!("/api/playlist-covers/{n}.jpg");
        let col = |cover: Option<&str>| manifest::Collection {
            name: "x".into(),
            cover_url: cover.map(up),
            cover_file: cover.map(|n| format!("list__{n}.jpg")),
            ..Default::default()
        };
        // same, new upload, removed, never fetched, failed before, none either side
        for (id, cover) in [("same", Some("a")), ("new", Some("a")), ("gone", Some("a")), ("old", None), ("failed", None), ("bare", None)] {
            m.playlists.insert(id.into(), col(cover));
        }
        let seen: HashMap<String, String> = [("same", up("a")), ("new", up("b")), ("gone", String::new()), ("old", up("c")), ("failed", up("d")), ("bare", String::new()), ("unsaved", up("e")), (LIKED, up("f"))]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();
        let failed: HashSet<String> = [up("d")].into();
        assert_eq!(covers_to_follow(&m, &seen, &failed), ["gone", "new", "old"]);
        // the server back: the failed one too
        assert_eq!(covers_to_follow(&m, &seen, &HashSet::new()), ["failed", "gone", "new", "old"]);
    }

    #[test]
    fn what_is_left_to_save_counts_every_save() {
        let job = |id: &str| Job { id: id.into(), ..Default::default() };
        let mut o = OfflineState::default();
        o.running = Some(Running { job: job("a"), cancel: Arc::default(), done: 0, total: 0 });
        o.queue.push_back(Queued { job: job("b"), quiet: false });
        o.waiting.push(job("c"));
        assert_eq!(pending_of(&o).jobs.iter().map(|j| j.id.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
    }
}
