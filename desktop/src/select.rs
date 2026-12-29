//! Selecting many songs (docs/SELECTION.md): one selection at a time, of the
//! page on screen, and the bar that acts on it. Which songs are in lives
//! here, not in the rows: a long list only has a window of them, and picking
//! one must redraw that one only.

use crate::app::App;
use crate::lists::{key, List};
use crate::menu::Adding;
use crate::model::{PlaylistDetail, Track};
use crate::pages::{artist, collection, library, offline, search};
use crate::*;
use serde_json::{json, Value};
use slint::{ComponentHandle, Model, ModelRc, VecModel};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// Songs one request takes; more go in several.
const PER_REQUEST: usize = 2000;

#[derive(Default)]
pub struct Selection {
    pub on: bool,
    /// Which selection it is, for an action that ends after it does.
    id: u64,
    /// The songs in, by key, with when each went in.
    picked: HashMap<String, (u64, Track)>,
    count: u64,
    /// The last row touched, where a range starts: its list and its key.
    last: Option<(String, String)>,
    /// An action is on its way: what it takes out of the list stays in until
    /// it's known to have gone well.
    busy: bool,
    /// The lists changed: `select_settle` is due.
    due: bool,
    /// The bar's keys, kept so they change in place under the pointer.
    actions: Rc<VecModel<MenuEntry>>,
}

impl Selection {
    fn begin(&mut self) {
        self.on = true;
        self.id += 1;
        self.picked.clear();
        self.last = None;
        self.busy = false;
    }

    pub fn has(&self, key: &str) -> bool {
        self.on && self.picked.contains_key(key)
    }

    fn add(&mut self, t: &Track) {
        self.count += 1;
        let n = self.count;
        self.picked.entry(key(t)).or_insert_with(|| (n, t.clone()));
    }

    fn toggle(&mut self, list: &str, t: &Track) {
        let k = key(t);
        if self.picked.remove(&k).is_none() {
            self.add(t);
        }
        self.last = Some((list.to_string(), k));
    }

    /// Everything from the last row touched to the `i`th, both in. Only that
    /// one when the last was in another list, or isn't there any more.
    fn reach(&mut self, list: &str, rows: &[Track], i: usize) {
        let Some(t) = rows.get(i) else { return };
        let from = self.last.as_ref().filter(|(l, _)| l == list).and_then(|(_, k)| rows.iter().position(|x| key(x) == *k)).unwrap_or(i);
        for x in &rows[from.min(i)..=from.max(i)] {
            self.add(x);
        }
        self.last = Some((list.to_string(), key(t)));
    }

    /// The page has `pool` now: a song that left it leaves the selection,
    /// and one downloaded meanwhile stays as the song it is.
    fn keep(&mut self, pool: &[Track]) {
        let have: HashSet<String> = pool.iter().map(key).collect();
        let lost: Vec<String> = self.picked.keys().filter(|k| !have.contains(*k)).cloned().collect();
        for k in lost {
            let Some((n, was)) = self.picked.remove(&k) else { continue };
            let now = if was.playable() { None } else { pool.iter().find(|x| x.playable() && x.video_id == was.video_id) };
            if let Some(now) = now {
                self.picked.insert(key(now), (n, now.clone()));
            }
        }
    }

    /// The preview of `t` is that song from now on.
    pub fn land(&mut self, t: &Track) {
        let was = format!("{}/preview", t.video_id);
        if !self.picked.get(&was).is_some_and(|(_, x)| x.keepable()) {
            return;
        }
        if let Some((n, _)) = self.picked.remove(&was) {
            self.picked.insert(key(t), (n, t.clone()));
        }
        if let Some((_, k)) = self.last.as_mut().filter(|(_, k)| *k == was) {
            *k = key(t);
        }
    }

    /// The songs in, each once and in the page's order; the ones it isn't
    /// showing (a filter of the server's) after them, as they were picked.
    fn ordered(&self, pool: &[Track]) -> Vec<Track> {
        let mut seen = HashSet::new();
        let mut out: Vec<Track> = pool
            .iter()
            .filter(|x| {
                let k = key(x);
                self.picked.contains_key(&k) && seen.insert(k)
            })
            .cloned()
            .collect();
        let mut rest: Vec<&(u64, Track)> = self.picked.iter().filter(|(k, _)| !seen.contains(*k)).map(|(_, x)| x).collect();
        rest.sort_by_key(|(n, _)| *n);
        out.extend(rest.into_iter().map(|(_, t)| t.clone()));
        out
    }
}

/// `before` without the songs `gone` took, which didn't go after all, and
/// with what came in since at the end.
fn put_back(before: &[Track], now: &[Track], gone: &HashSet<String>) -> Vec<Track> {
    let here: HashSet<String> = now.iter().map(key).collect();
    let had: HashSet<String> = before.iter().map(key).collect();
    let back = before.iter().filter(|x| here.contains(&key(x)) || gone.contains(&key(x)));
    back.chain(now.iter().filter(|x| !had.contains(&key(x)))).cloned().collect()
}

pub fn wire_key(t: &Track) -> Value {
    json!({ "video_id": t.video_id, "codec": t.codec, "bitrate": t.bitrate })
}

/// POST `songs` to `path`, and the `count` it answers. `newest_first`: they
/// list by when they came in, the last request on top.
async fn send_songs(api: &api::Api, path: &str, songs: &[Track], to: Option<&str>, count: &str, newest_first: bool) -> api::Result<i64> {
    let mut parts: Vec<&[Track]> = songs.chunks(PER_REQUEST).collect();
    if newest_first {
        parts.reverse();
    }
    let mut n = 0;
    for part in parts {
        let mut body = json!({ "tracks": part.iter().map(wire_key).collect::<Vec<_>>() });
        if let Some(to) = to {
            body["to"] = json!(to);
        }
        let r = api.call(reqwest::Method::POST, path, Some(body)).await?;
        n += r.get(count).and_then(Value::as_i64).unwrap_or(0);
    }
    Ok(n)
}

fn tracks_path(id: &str, what: &str) -> String {
    format!("/api/playlists/{}/tracks/{what}", api::enc(id))
}

impl App {
    pub fn wire_select(self: &Rc<Self>, ui: &AppWindow) {
        let app = Rc::downgrade(self);
        ui.global::<Act>().on_pick(move |list, i, shift| app.upgrade().is_some_and(|app| app.select_pick(&list, i as usize, shift)));
        let g = ui.global::<Sel>();
        macro_rules! on {
            ($set:ident, |$app:ident $(, $arg:ident)*| $body:expr) => {{
                let weak = Rc::downgrade(self);
                g.$set(move |$($arg),*| {
                    if let Some($app) = weak.upgrade() {
                        $body;
                    }
                });
            }};
        }
        on!(on_close, |app| app.select_end());
        on!(on_all, |app| app.select_all());
        on!(on_toggle_all, |app| if app.ui().global::<Sel>().get_all_in() { app.select_none() } else { app.select_all() });
        on!(on_act, |app, id| app.select_act(&id));
        on!(on_more, |app, from, x, y| {
            let rest = app.select.borrow().actions.iter().skip(from as usize).collect();
            app.open_menu_entries(rest, x, y);
        });
    }

    /// The lists of the page on screen that can be selected from. Not a
    /// playlist's recommendations, which it doesn't have yet.
    fn select_lists(&self) -> &'static [&'static str] {
        let route = self.current();
        match (route.page.as_str(), route.arg.as_str()) {
            ("liked" | "playlist" | "offline" | "explore-playlist", _) => &[collection::LIST],
            ("album" | "mix" | "radio" | "explore", _) => &[collection::LIST, collection::REMOTE],
            ("artist", _) => &[artist::POP_LIST, artist::CAT_LIST],
            ("search", _) => &[search::SONGS, search::REMOTE],
            ("library", "catalog") => &[library::CATALOG],
            ("library", "offline") => &[offline::SONG_ROWS],
            _ => &[],
        }
    }

    pub fn selectable(&self, list: &str) -> bool {
        self.select_lists().contains(&list)
    }

    /// Whether a new row of `list` comes in with its box checked.
    pub fn select_marks(&self, list: &str) -> impl Fn(&str) -> bool + '_ {
        let sel = self.select.borrow();
        let here = sel.on && self.selectable(list);
        move |k| here && sel.has(k)
    }

    /// Every song of the page in its order, the ones a filter or a fold
    /// hides too.
    fn select_pool(&self) -> Vec<Track> {
        let pool = match self.current().page.as_str() {
            "liked" | "playlist" | "offline" => self.coll.borrow().sorted(),
            "artist" => self.coll.borrow().queue.clone().unwrap_or_default(),
            _ => {
                let lists = self.lists.borrow();
                self.select_lists().iter().filter_map(|l| lists.get(*l)).flat_map(|l| l.tracks.iter().cloned()).collect()
            }
        };
        // as the rows have them
        self.land_new(pool)
    }

    /// The songs in, in the page's order, as they play now.
    fn select_songs(&self) -> Vec<Track> {
        let songs = self.select.borrow().ordered(&self.select_pool());
        let mut seen = HashSet::new();
        songs.iter().map(|t| self.here(t)).filter(|t| seen.insert(key(t))).collect()
    }

    /// Yours, and on screen: songs can be taken out of it.
    fn select_playlist(&self) -> Option<PlaylistDetail> {
        if self.current().page != "playlist" {
            return None;
        }
        self.coll.borrow().playlist.clone().filter(|p| p.is_owner)
    }

    // ── what's in ──

    /// Start selecting, with none.
    pub fn select_start(&self) {
        if !self.select.borrow().on && !self.select_lists().is_empty() {
            self.select.borrow_mut().begin();
            self.select_show();
        }
    }

    /// Start with a song of `list` (its menu), by its key there.
    pub fn select_from(&self, list: &str, k: &str) {
        let t = self.lists.borrow().get(list).and_then(|l| l.tracks.iter().find(|t| key(t) == k).cloned());
        let Some(t) = t.filter(|_| self.selectable(list)) else { return };
        self.select.borrow_mut().begin();
        self.select.borrow_mut().toggle(list, &t);
        self.select_show();
    }

    /// A row clicked for the selection. False when it isn't one that can be
    /// selected, and the click plays it as ever.
    fn select_pick(&self, list: &str, i: usize, shift: bool) -> bool {
        if !self.selectable(list) {
            return false;
        }
        {
            let lists = self.lists.borrow();
            let rows = lists.get(list).map(List::shown).unwrap_or_default();
            let Some(t) = rows.get(i) else { return false };
            let mut sel = self.select.borrow_mut();
            if sel.busy {
                return true;
            }
            if !sel.on {
                sel.begin();
            }
            if shift {
                sel.reach(list, rows, i);
            } else {
                sel.toggle(list, t);
            }
        }
        self.select_show();
        true
    }

    /// What "all" is: the page's songs, the ones past a "See more" too, or
    /// only what its filter shows.
    fn select_whole(&self) -> Vec<Track> {
        if matches!(self.current().page.as_str(), "artist" | "explore") {
            return self.select_pool();
        }
        let lists = self.lists.borrow();
        self.select_lists().iter().filter_map(|l| lists.get(*l)).flat_map(|l| l.shown().iter().cloned()).collect()
    }

    /// All of it, on top of what was in.
    fn select_all(&self) {
        let whole = self.select_whole();
        {
            let mut sel = self.select.borrow_mut();
            if !sel.on || sel.busy {
                return;
            }
            whole.iter().for_each(|t| sel.add(t));
        }
        self.select_show();
    }

    fn select_none(&self) {
        {
            let mut sel = self.select.borrow_mut();
            if sel.busy {
                return;
            }
            sel.picked.clear();
        }
        self.select_show();
    }

    pub fn select_end(&self) {
        {
            let mut sel = self.select.borrow_mut();
            if !sel.on {
                return;
            }
            sel.on = false;
            sel.busy = false;
            sel.picked.clear();
        }
        // on every list: a page left can come back with the rows it had
        for l in self.lists.borrow_mut().values_mut() {
            l.mark(&|_| false);
        }
        // the count and the keys stay as they were while the bar goes
        self.ui().global::<Sel>().set_active(false);
    }

    /// The page's lists changed, or what the bar offers for a song did: the
    /// selection follows once they're all in.
    pub fn select_due(&self) {
        {
            let mut sel = self.select.borrow_mut();
            if !sel.on || sel.due {
                return;
            }
            sel.due = true;
        }
        slint::Timer::single_shot(std::time::Duration::ZERO, || crate::player::control::with_app(|app| app.select_settle()));
    }

    fn select_settle(&self) {
        {
            let mut sel = self.select.borrow_mut();
            sel.due = false;
            if !sel.on {
                return;
            }
        }
        // of the catalog there's only what the server has sent, filtered by
        // it: a song missing from that hasn't left
        if !self.select.borrow().busy && !self.selectable(library::CATALOG) {
            let pool = self.select_pool();
            if pool.is_empty() {
                return self.select_end();
            }
            self.select.borrow_mut().keep(&pool);
        }
        self.select_show();
    }

    /// The boxes of the rows and the bar, as the selection is now.
    fn select_show(&self) {
        let sel = self.select.borrow();
        let mut shown: Vec<Track> = vec![];
        let all = self.select_whole().iter().all(|t| sel.has(&key(t)));
        {
            let mut lists = self.lists.borrow_mut();
            for name in self.select_lists() {
                let Some(l) = lists.get_mut(*name) else { continue };
                l.mark(&|k| sel.has(k));
                if sel.picked.is_empty() {
                    shown.extend(l.shown().iter().map(|t| self.here(t)));
                }
            }
        }
        // with none in yet, the keys are the ones the page's songs would get
        let of: Vec<Track> = if sel.picked.is_empty() { shown } else { sel.picked.values().map(|(_, t)| self.here(t)).collect() };
        let entries = self.select_entries(&of, sel.picked.is_empty());
        if entries.len() == sel.actions.row_count() {
            for (i, e) in entries.into_iter().enumerate() {
                if sel.actions.row_data(i).as_ref() != Some(&e) {
                    sel.actions.set_row_data(i, e);
                }
            }
        } else {
            sel.actions.set_vec(entries);
        }
        let ui = self.ui();
        let g = ui.global::<Sel>();
        g.set_actions(ModelRc::from(sel.actions.clone()));
        g.set_count(sel.picked.len() as i32);
        g.set_all_in(all && !sel.picked.is_empty());
        g.set_busy(sel.busy);
        g.set_active(sel.on);
    }

    fn select_entries(&self, of: &[Track], none: bool) -> Vec<MenuEntry> {
        let mut out = vec![];
        let mut add = |id: &str, icon: &str, text: &str| {
            out.push(MenuEntry { id: id.into(), icon: icon.into(), text: self.t(text).into(), enabled: true, danger: id == "sel-remove", ..Default::default() });
        };
        let own = self.select_playlist().is_some();
        let here = || of.iter().filter(|t| t.playable());
        add("sel-next", "list-start", "track.playNext");
        add("sel-queue", "list-end", "track.addToQueue");
        add("sel-add", "list-plus", "track.addToPlaylist");
        if own {
            add("sel-move", "folder-input", "select.move");
        }
        if here().any(|t| !self.is_liked(t)) {
            add("sel-like", "heart", "track.like");
        } else if here().next().is_some() {
            add("sel-unlike", "heart-off", "track.unlike");
        }
        if !none && of.iter().any(|t| !t.playable()) {
            add("sel-download", "cloud-download", "track.download");
        }
        if self.offline_ready() && here().any(|t| !crate::offline::is_saved(t)) {
            add("sel-offline", "arrow-down-to-line", "track.saveOffline");
        }
        if own {
            add("sel-remove", "trash-2", "track.removeFromPlaylist");
        }
        out
    }

    // ── what's done with them ──

    /// An action begins: the selection waits for how it goes, as it is.
    fn select_hold(&self) -> Option<u64> {
        let mut sel = self.select.borrow_mut();
        sel.busy = sel.on;
        self.ui().global::<Sel>().set_busy(sel.busy);
        sel.on.then_some(sel.id)
    }

    /// How it went: well, and it ends; or it stays to try again. One that
    /// was closed meanwhile isn't brought back.
    pub fn select_done(&self, held: Option<u64>, ok: bool) {
        {
            let mut sel = self.select.borrow_mut();
            if !sel.on || !sel.busy || held != Some(sel.id) {
                return;
            }
            sel.busy = false;
        }
        if ok { self.select_end() } else { self.select_settle() }
    }

    pub fn select_act(self: &Rc<Self>, id: &str) {
        let songs = self.select_songs();
        {
            let sel = self.select.borrow();
            if songs.is_empty() || !sel.on || sel.busy {
                return;
            }
        }
        match id {
            "sel-next" => self.select_queue(songs, true),
            "sel-queue" => self.select_queue(songs, false),
            "sel-add" => self.open_add_to_for(songs, Adding::Selection),
            "sel-move" => {
                if let Some(p) = self.select_playlist() {
                    self.open_add_to_for(songs, Adding::Move(p.id));
                }
            }
            "sel-like" | "sel-unlike" => {
                let held = self.select_hold();
                self.like_many(songs, id == "sel-like", held);
            }
            "sel-download" => {
                let songs: Vec<Track> = songs.into_iter().filter(|t| !t.playable()).collect();
                let own = self.owns_downloads();
                let n = songs.iter().filter(|t| self.download_into(t, own, None)).count();
                // already on their way, all of them
                let n = if n > 0 { n } else { songs.len() };
                self.toast(&self.tp("select.downloading", &[("n", &n.to_string())]));
                self.select_end();
            }
            "sel-offline" => {
                let songs = songs.into_iter().filter(|t| t.playable() && !crate::offline::is_saved(t)).collect();
                self.offline_save_songs(songs);
                self.select_end();
            }
            "sel-remove" => {
                if let Some(p) = self.select_playlist() {
                    self.take_out(p, songs, None);
                }
            }
            _ => {}
        }
    }

    fn select_queue(self: &Rc<Self>, songs: Vec<Track>, next: bool) {
        let held = self.select_hold();
        // another device says whether it took them (connect's `on_ack`)
        if !self.connect_queue(&songs, next, held) {
            let n = songs.len();
            self.enqueue_many(songs, next);
            self.select_queued(held, n);
        }
    }

    pub fn select_queued(self: &Rc<Self>, held: Option<u64>, n: usize) {
        self.toast_for(&self.tp("select.queued", &[("n", &n.to_string())]), ToastKind::Success, crate::app::TOAST_QUICK_MS);
        self.select_done(held, true);
    }

    /// Into one of your playlists: the songs here at once, the ones on
    /// YouTube Music as they download.
    pub fn select_add_to(self: &Rc<Self>, id: String, name: String, songs: Vec<Track>) {
        let (here, remote): (Vec<Track>, Vec<Track>) = songs.into_iter().partition(Track::playable);
        self.ui().global::<AddTo>().set_busy(true);
        let held = self.select_hold();
        let api = self.api();
        let path = tracks_path(&id, "bulk");
        self.fetch(async move { send_songs(&api, &path, &here, None, "added", false).await }, move |app, r| {
            let ui = app.ui();
            let a = ui.global::<AddTo>();
            a.set_busy(false);
            let added = match r {
                Ok(n) => n,
                Err(e) => {
                    app.select_done(held, false);
                    return app.api_error(&e);
                }
            };
            a.set_open(false);
            let coming = remote.iter().filter(|t| app.download_into(t, false, Some(id.clone()))).count();
            if added > 0 {
                app.playlist_lit(&id, added);
                app.toast(&app.tp("select.added", &[("n", &added.to_string()), ("name", &name)]));
                app.refresh_lists();
                app.playlist_followed(&id);
            }
            if coming > 0 {
                app.toast(&app.tp("select.downloading", &[("n", &coming.to_string())]));
            }
            if added == 0 && coming == 0 {
                app.toast_info(&app.tp("select.allIn", &[("name", &name)]));
            }
            app.select_done(held, true);
        });
    }

    pub fn select_move_to(self: &Rc<Self>, from: &str, to: String, name: String, songs: Vec<Track>) {
        self.ui().global::<AddTo>().set_open(false);
        if let Some(p) = self.select_playlist().filter(|p| p.id == from) {
            self.take_out(p, songs, Some((to, name)));
        }
    }

    /// Out of your playlist, and into another one of yours with `to`: gone
    /// from the page now, back if the server says no, or with the undo.
    fn take_out(self: &Rc<Self>, p: PlaylistDetail, songs: Vec<Track>, to: Option<(String, String)>) {
        let gone: HashSet<String> = songs.iter().map(key).collect();
        let before = self.coll.borrow().tracks.clone();
        let left: Vec<Track> = before.iter().filter(|x| !gone.contains(&key(x))).cloned().collect();
        let held = self.select_hold();
        self.coll_retrack(left.clone());
        let api = self.api();
        let (path, count) = if to.is_some() { (tracks_path(&p.id, "move"), "added") } else { (tracks_path(&p.id, "remove"), "removed") };
        let (sent, target) = (songs.clone(), to.as_ref().map(|t| t.0.clone()));
        self.fetch(async move { send_songs(&api, &path, &sent, target.as_deref(), count, false).await }, move |app, r| {
            let shown = app.playlist_shown(&p.id);
            let n = match r {
                Ok(n) => n,
                Err(e) => {
                    if shown {
                        let now = app.coll.borrow().tracks.clone();
                        app.coll_retrack(put_back(&before, &now, &gone));
                    }
                    app.select_done(held, false);
                    return app.playlist_error(&e);
                }
            };
            app.select_done(held, true);
            // a saved copy lets go of them too
            let now = if shown { app.coll.borrow().tracks.clone() } else { left };
            app.offline_mirror(&p.id, &p.name, &now);
            if let Some((to, _)) = &to {
                app.playlist_lit(to, n);
                app.offline_sync_list(to);
            }
            app.refresh_lists();
            let count = songs.len().to_string();
            let text = match &to {
                Some((_, name)) => app.tp("select.moved", &[("n", &count), ("name", name)]),
                None => app.tp("select.removed", &[("n", &count)]),
            };
            let moved = to.map(|(to, _)| (to, n));
            app.toast_action(&text, &app.t("playlist.undo"), move |app| app.undo_take_out(&p.id, songs.clone(), before.clone(), moved.clone()));
        });
    }

    /// `songs` back in playlist `id`, where they were, and out of the one
    /// they moved to: only the ones it got (`moved`), not what it had.
    fn undo_take_out(self: &Rc<Self>, id: &str, songs: Vec<Track>, before: Vec<Track>, moved: Option<(String, i64)>) {
        let api = self.api();
        let id = id.to_string();
        let (pid, into) = (id.clone(), moved.clone());
        self.fetch(
            async move {
                send_songs(&api, &tracks_path(&pid, "bulk"), &songs, None, "added", false).await?;
                let order: Vec<Value> = before.iter().map(wire_key).collect();
                api.call(reqwest::Method::PATCH, &format!("/api/playlists/{}/order", api::enc(&pid)), Some(json!({ "order": order }))).await?;
                let Some((to, added)) = into.filter(|(_, n)| *n > 0) else { return Ok(()) };
                let theirs = if added as usize >= songs.len() {
                    songs
                } else {
                    // what it got went in last
                    let ours: HashSet<String> = songs.iter().map(key).collect();
                    let mut there = api.get::<PlaylistDetail>(&format!("/api/playlists/{}", api::enc(&to))).await?.tracks;
                    there.retain(|x| ours.contains(&key(x)));
                    there.split_off(there.len().saturating_sub(added as usize))
                };
                send_songs(&api, &tracks_path(&to, "remove"), &theirs, None, "removed", false).await?;
                Ok(())
            },
            move |app, r| {
                if let Err(e) = r {
                    app.playlist_error(&e);
                }
                // what did go through shows too
                app.refresh_lists();
                for list in [Some(id), moved.map(|m| m.0)].into_iter().flatten() {
                    app.playlist_followed(&list);
                }
            },
        );
    }

    /// `set_like` for many: the hearts now, back if the server says no, and
    /// an undo for taking them off. `held`: the selection they come from.
    fn like_many(self: &Rc<Self>, songs: Vec<Track>, like: bool, held: Option<u64>) {
        let songs: Vec<Track> = songs.into_iter().filter(|t| t.playable() && self.is_liked(t) != like).collect();
        if songs.is_empty() {
            return self.select_done(held, true);
        }
        self.light_many(&songs, like);
        let had = self.library_like_many(&songs, like);
        let api = self.api();
        let sent = songs.clone();
        let path = if like { "/api/catalog/own" } else { "/api/catalog/unown" };
        self.fetch(async move { send_songs(&api, path, &sent, None, "changed", like).await }, move |app, r| {
            if r.is_err() {
                app.light_many(&songs, !like);
                app.library_unlike_many(&songs, had);
                app.select_done(held, false);
                return app.toast_error(&app.t("track.likeFailed"));
            }
            app.select_done(held, true);
            let text = app.tp(if like { "select.liked" } else { "select.unliked" }, &[("n", &songs.len().to_string())]);
            if like {
                app.toast_for(&text, ToastKind::Success, 1800);
            } else {
                app.toast_action(&text, &app.t("playlist.undo"), move |app| app.like_many(songs.clone(), true, None));
            }
            app.refresh_lists();
            // without it the ♥ goes by each song's own flag
            if app.library.borrow().is_none() {
                app.refresh_library();
            }
        });
    }

    /// Their hearts everywhere, on or off.
    fn light_many(&self, songs: &[Track], like: bool) {
        let keys: HashSet<String> = songs.iter().map(key).collect();
        {
            let mut liked = self.liked.borrow_mut();
            for k in &keys {
                if like { liked.insert(k.clone()) } else { liked.remove(k) };
            }
        }
        self.refresh_liked(|k| keys.contains(k), like);
        let playing = self.player.borrow().queue.current().map(key).filter(|k| keys.contains(k));
        if let Some(k) = playing {
            self.player_liked(&k, like);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str) -> Track {
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "320".into(), ..Default::default() }
    }

    fn preview(id: &str) -> Track {
        Track { video_id: id.into(), ..Default::default() }
    }

    fn list(ids: &str) -> Vec<Track> {
        ids.chars().map(|c| t(&c.to_string())).collect()
    }

    fn ids(tracks: &[Track]) -> String {
        tracks.iter().map(|t| t.video_id.as_str()).collect()
    }

    fn started() -> Selection {
        let mut s = Selection::default();
        s.begin();
        s
    }

    #[test]
    fn a_click_puts_a_song_in_and_another_takes_it_out() {
        let mut s = started();
        s.toggle("l", &t("a"));
        s.toggle("l", &t("b"));
        s.toggle("l", &t("a"));
        assert!(!s.has("a/mp3/320") && s.has("b/mp3/320"));
        s.on = false;
        assert!(!s.has("b/mp3/320"));
    }

    #[test]
    fn a_range_goes_from_the_last_row_touched_either_way() {
        let rows = list("abcdefg");
        let mut s = started();
        s.toggle("l", &rows[3]);
        s.reach("l", &rows, 5);
        assert_eq!(ids(&s.ordered(&rows)), "def");
        // from the end of the last one, back over it
        s.reach("l", &rows, 1);
        assert_eq!(ids(&s.ordered(&rows)), "bcdef");
        // it only adds: from one just taken out, that one's back
        s.toggle("l", &rows[6]);
        s.toggle("l", &rows[6]);
        s.reach("l", &rows, 5);
        assert_eq!(ids(&s.ordered(&rows)), "bcdefg");
    }

    #[test]
    fn a_range_stays_in_its_list() {
        let (one, two) = (list("abc"), list("xyz"));
        let mut s = started();
        s.toggle("one", &one[0]);
        s.reach("two", &two, 2);
        let pool: Vec<Track> = one.iter().chain(&two).cloned().collect();
        assert_eq!(ids(&s.ordered(&pool)), "az");
        s.reach("two", &two, 1);
        assert_eq!(ids(&s.ordered(&pool)), "ayz");
        // with nothing touched before, only the row itself
        let mut s = started();
        s.reach("one", &one, 1);
        assert_eq!(ids(&s.ordered(&pool)), "b");
        // its start filtered out: the same
        s.toggle("one", &one[0]);
        s.reach("one", &one[1..], 1);
        assert_eq!(ids(&s.ordered(&pool)), "abc");
        s.reach("one", &one, 9);
        assert_eq!(s.picked.len(), 3);
    }

    #[test]
    fn they_go_in_the_lists_order_each_once() {
        let mut s = started();
        for id in ["d", "b", "z", "a", "y"] {
            s.toggle("l", &t(id));
        }
        // the album's page has its strays in both lists; z and y aren't
        // among what the server sent
        assert_eq!(ids(&s.ordered(&list("abcdab"))), "abdzy");
    }

    #[test]
    fn filtering_keeps_what_was_in_and_all_adds_what_shows() {
        let pool = list("abcdef");
        let mut s = started();
        s.toggle("l", &pool[0]);
        for x in &list("cd") {
            s.add(x);
        }
        // the filter only narrows the rows, not the page's songs
        s.keep(&pool);
        assert_eq!(ids(&s.ordered(&pool)), "acd");
    }

    #[test]
    fn a_song_that_leaves_the_list_leaves_the_selection() {
        let mut s = started();
        for x in &list("abc") {
            s.add(x);
        }
        s.keep(&list("ac"));
        assert_eq!(ids(&s.ordered(&list("abc"))), "ac");
    }

    #[test]
    fn a_preview_that_lands_stays_in_as_the_song() {
        let mut s = started();
        s.toggle("l", &preview("x"));
        s.land(&t("y"));
        assert!(s.has("x/preview"));
        s.land(&t("x"));
        assert!(s.has("x/mp3/320") && !s.has("x/preview"));
        // and ranges go on from it
        let rows = vec![t("a"), t("x"), t("b")];
        s.reach("l", &rows, 2);
        assert_eq!(ids(&s.ordered(&rows)), "xb");
        // a page redrawn from the server with it already here
        let mut s = started();
        s.toggle("l", &preview("x"));
        s.keep(&rows);
        assert_eq!(s.ordered(&rows).iter().map(key).collect::<Vec<_>>(), ["x/mp3/320"]);
        // a plain video of the same id doesn't become it
        let mut s = started();
        s.toggle("l", &Track { no_keep: true, ..preview("x") });
        s.land(&t("x"));
        assert!(s.has("x/preview"));
    }

    #[test]
    fn a_removal_that_failed_puts_them_back_where_they_were() {
        let gone: HashSet<String> = list("bd").iter().map(key).collect();
        // f came in meanwhile and e was taken out by itself
        assert_eq!(ids(&put_back(&list("abcde"), &list("acf"), &gone)), "abcdf");
    }
}
