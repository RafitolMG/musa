//! The songs saved on this computer as the app runs them (offline/ keeps
//! them): the account's directory, opened at sign-in; the saves, one after
//! another; the save key on a collection and in the track menu; the
//! Library's «Sin conexión» tab and the saved copies' own page.

use crate::api::ApiError;
use crate::app::{App, Route};
use crate::lists::Target;
use crate::model::Track;
use crate::offline::fetch::{self, Outcome, Why};
use crate::offline::manifest::{self, Entry, Job, Kind, Manifest, Pending, LIKED, SONGS};
use crate::offline::{store, Store};
use crate::player::cmd::PlayerCmd;
use crate::*;
use slint::{ComponentHandle, ModelRc, SharedString};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

const CARDS: &str = "off.cards";
const ALBUMS: &str = "off.albums";
const SONG_ROWS: &str = "off.songs";
/// A saved copy follows its list after this long without changes, so a
/// quick undo isn't followed half-way (the phone's MIRROR_DELAY_MS).
const MIRROR_WAIT: Duration = Duration::from_secs(2);
/// Progress redraws the rows and keys at most this often.
const REDRAW: Duration = Duration::from_millis(300);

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

/// Up to four covers from different albums, for a playlist's collage.
fn collage(tracks: &[Track]) -> Vec<String> {
    let mut seen = HashSet::new();
    tracks
        .iter()
        .filter(|t| seen.insert(if t.album.is_empty() { t.video_id.clone() } else { t.album.to_lowercase() }))
        .map(crate::offline::cover_for)
        .filter(|c| !c.is_empty())
        .take(4)
        .collect()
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
        self.offline_pump();
    }

    /// The saves the connection cut short, again (the server is back).
    pub fn offline_resume(self: &Rc<Self>) {
        let jobs = std::mem::take(&mut self.offline.borrow_mut().waiting);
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
        let job = Job { id: SONGS.into(), name: String::new(), tracks: vec![t.clone()] };
        self.offline_save(job, false);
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

    /// The list as the server has it now: a saved copy of it takes its name
    /// and order and lets go of the songs taken out (unliked, removed from
    /// the playlist). Songs added to it aren't fetched: that's saving again.
    pub fn offline_mirror(self: &Rc<Self>, id: &str, name: &str, tracks: &[Track]) {
        let Some(store) = self.offline_store() else { return };
        if !store.read(|m| m.playlists.contains_key(id)) {
            return;
        }
        // a save under way follows the list it was given
        let busy = {
            let o = self.offline.borrow();
            o.running.as_ref().is_some_and(|r| r.job.id == id) || o.queue.iter().any(|q| q.job.id == id)
        };
        if busy {
            return;
        }
        let keys: Vec<String> = manifest::saveable(tracks).iter().map(manifest::key_of).collect();
        let (id, name) = (id.to_string(), name.to_string());
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        let key = id.clone();
        timer.start(slint::TimerMode::SingleShot, MIRROR_WAIT, move || {
            let Some(app) = app.upgrade() else { return };
            app.offline.borrow_mut().mirrors.remove(&id);
            let (store, id, name, keys) = (store.clone(), id.clone(), name.clone(), keys.clone());
            app.offline_blocking(
                move || {
                    store.change_and_delete(|m| {
                        let (changed, files) = manifest::mirror(m, &id, &name, &keys);
                        changed.then_some(files)
                    })
                },
                |app, r| {
                    if matches!(r, Ok(true)) {
                        app.offline_sizes();
                        app.offline_redraw();
                    }
                },
            );
        });
        self.offline.borrow_mut().mirrors.insert(key, timer);
    }

    /// Me gusta as the library has it now, for its saved copy.
    pub fn offline_mirror_liked(self: &Rc<Self>) {
        let items = self.library.borrow().clone();
        if let Some(items) = items {
            self.offline_mirror(LIKED, &self.t("playlist.liked"), &items);
        }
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
        let (target, tracks) = {
            let c = self.coll.borrow();
            (c.offline.clone(), manifest::saveable(c.queue.as_ref().unwrap_or(&c.tracks)))
        };
        let Some((id, name)) = target else { return };
        match state {
            1 => self.offline_save(Job { id, name, tracks }, false),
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
                _ => CardItem { kind: "playlist".into(), title: c.name.clone().into(), covers: crate::lists::strings(&collage(&tracks)), ..Default::default() },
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
            _ => g.set_art(CardItem { kind: "playlist".into(), covers: crate::lists::strings(&collage(&tracks)), ..Default::default() }),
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
            "liked" => LIKED.to_string(),
            "playlist" => route.arg.clone(),
            _ => return false,
        };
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
        let tracks = [t("a", "Uno"), t("b", "uno"), t("c", ""), t("d", "Dos"), t("e", "Tres"), t("f", "Cuatro")];
        let covers = collage(&tracks);
        assert_eq!(covers.len(), 4);
        assert!(covers[0].contains("/a/") && covers[1].contains("/c/") && covers[2].contains("/d/"));
    }

    #[test]
    fn the_tab_lists_me_gusta_first_and_albums_apart() {
        let mut m = Manifest::default();
        for (id, name) in [("p1", "Andando"), (LIKED, ""), ("album:x|y", "X"), (SONGS, ""), ("p2", "Bici")] {
            m.playlists.insert(id.into(), manifest::Collection { name: name.into(), id: Some(id.into()), order: None });
            m.tracks.push(Entry::new(&t(&format!("v{}", m.tracks.len()), ""), format!("{}.mp3", m.tracks.len()), None, 1, id));
        }
        let (lists, albums) = sorted_collections(&m);
        assert_eq!(lists.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), [LIKED, "p1", "p2"]);
        assert_eq!(albums.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["album:x|y"]);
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
