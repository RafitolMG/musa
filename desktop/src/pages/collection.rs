//! Collection pages: liked songs, a playlist, an album, a mix, a radio. One
//! Slint page (`CollectionPage`) fed through the `Coll` global.

use crate::app::{App, Route};
use crate::lists::MenuOpts;
use crate::model::{PlaylistDetail, Track};
use crate::player::cmd::{Load, PlayerCmd};
use crate::*;
use slint::{ComponentHandle, ModelRc, SharedString};
use std::rc::Rc;

pub const LIST: &str = "coll";
pub const REMOTE: &str = "coll-remote";

#[derive(Default)]
pub struct CollState {
    pub route: Option<Route>,
    /// Downloaded songs in their own order, and those still on YouTube Music.
    pub tracks: Vec<Track>,
    pub remote: Vec<Track>,
    /// What "download the rest" fetches, and its label when not the usual.
    pub rest: Vec<Track>,
    pub rest_label: Option<String>,
    /// What the big play key plays, when it isn't the rows (an album).
    pub queue: Option<Vec<Track>>,
    pub artist: Option<crate::pages::artist::ArtistState>,
    /// The album as YouTube Music answered (by id?, title, artist), to
    /// draw it again when the library changes.
    pub album: Option<(bool, String, String, crate::model::AlbumDetail)>,
    pub explore: Option<crate::pages::explore::ExploreState>,
    /// A radio's re-rolls.
    pub roll: u32,
    /// A YouTube Music playlist: its url and title, to import it.
    pub ytm: Option<(String, String)>,
    /// What's on screen after the filter and the sort.
    pub shown: Vec<Track>,
    pub filter: String,
    pub sort: usize,
    pub label: String,
    pub menu: MenuOpts,
    pub playlist: Option<PlaylistDetail>,
    /// Bumped per load, so a late answer for another page is dropped.
    pub gen: u64,
    /// Your playlist's recommendations: the songs, which re-roll they come
    /// from, the newest request, and the catalog ones on their way in.
    pub recs: Vec<Track>,
    pub recs_roll: u32,
    pub recs_gen: u64,
    pub recs_adding: std::collections::HashSet<String>,
    /// The newest quiet reload of the playlist (`playlist_refresh`).
    pub refresh_gen: u64,
    /// What its copy on this computer is (id, name), for the save key, and
    /// an album's YouTube Music id to keep on it.
    pub offline: Option<(String, String)>,
    pub offline_ytm: Option<String>,
}

impl CollState {
    /// `tracks` as the page lists them, before its filter.
    pub fn sorted(&self) -> Vec<Track> {
        let mut out = self.tracks.clone();
        self.sort_shown(&mut out);
        out
    }

    fn sort_shown(&self, tracks: &mut [Track]) {
        if self.route.as_ref().is_some_and(|r| r.page == "liked") {
            match self.sort {
                1 => tracks.sort_by_key(|t| fold(&t.title)),
                2 => tracks.sort_by_key(|t| fold(&t.artist)),
                _ => tracks.sort_by(|a, b| b.added_at.cmp(&a.added_at)),
            }
        }
    }
}

/// Where an imported playlist came from, as the web's SourceLink names it:
/// the service for the ones it knows, the host otherwise; None for a url
/// that isn't a web page.
pub fn source_name(url: &str) -> Option<String> {
    let u = reqwest::Url::parse(url.trim()).ok()?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return None;
    }
    let host = u.host_str()?.to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host).to_string();
    let under = |d: &str| host == d || host.ends_with(&format!(".{d}"));
    Some(if host == "music.youtube.com" {
        "YouTube Music".into()
    } else if under("youtube.com") || host == "youtu.be" {
        "YouTube".into()
    } else if under("spotify.com") {
        "Spotify".into()
    } else {
        host
    })
}

/// Lowercase without accents, for the filter.
pub fn fold(s: &str) -> String {
    s.chars()
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            'á' | 'à' | 'ä' | 'â' | 'ã' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' | 'õ' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            c => c,
        })
        .collect()
}

impl App {
    pub fn wire_coll(self: &Rc<Self>, ui: &AppWindow) {
        let c = ui.global::<Coll>();
        macro_rules! on {
            ($set:ident, |$app:ident $(, $arg:ident)*| $body:expr) => {{
                let weak = Rc::downgrade(self);
                c.$set(move |$($arg),*| {
                    if let Some($app) = weak.upgrade() {
                        $body;
                    }
                });
            }};
        }
        on!(on_play, |app| app.coll_play(false));
        on!(on_shuffle, |app| app.coll_play(true));
        on!(on_radio, |app| {
            let seed = app.ui().global::<Coll>().get_radio_seed();
            app.go("radio", &seed);
        });
        on!(on_filtered, |app, text| {
            app.coll.borrow_mut().filter = text.to_string();
            app.coll_render();
        });
        on!(on_sorted, |app, i| {
            app.coll.borrow_mut().sort = i as usize;
            let liked = app.coll.borrow().route.as_ref().map(|r| r.page == "liked").unwrap_or(false);
            if liked {
                let mut s = app.settings.borrow_mut();
                s.liked_sort = i as usize;
                s.save();
            }
            app.coll_render();
        });
        on!(on_download_rest, |app| app.coll_download_rest());
        on!(on_more, |app, x, y| app.playlist_menu(x, y));
        on!(on_artist, |app, name| app.go("artist", &name));
        on!(on_retry, |app| app.reload_page());
        on!(on_expand, |app| {
            if app.coll.borrow().explore.is_some() {
                app.explore_expand(false)
            }
        });
        on!(on_expand_remote, |app| app.explore_expand(true));
        on!(on_reroll, |app| app.radio_reroll());
        on!(on_extra, |app| app.ytm_import());
        let weak = Rc::downgrade(self);
        ui.global::<Rows>().on_window(move |list, first| {
            if let Some(app) = weak.upgrade() {
                app.row_window(&list, first.max(0) as usize);
            }
        });
    }

    /// Start a fresh collection page: clears the last one's rows.
    pub fn coll_begin(self: &Rc<Self>, route: &Route) -> u64 {
        self.select_end();
        // the last page's: this one may not have both
        for l in [LIST, REMOTE] {
            self.lists.borrow_mut().remove(l);
        }
        let gen = {
            let mut c = self.coll.borrow_mut();
            let gen = c.gen + 1;
            *c = CollState { route: Some(route.clone()), gen, ..Default::default() };
            gen
        };
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_loading(true);
        g.set_head_skeleton(0);
        g.set_error(SharedString::default());
        g.set_error_hint(SharedString::default());
        g.set_error_neutral(false);
        g.set_kind(route.page.clone().into());
        // not the last page's colour while this one loads
        g.set_accent("violet".into());
        g.set_current(false);
        g.set_playing(false);
        g.set_source_name(SharedString::default());
        g.set_source_url(SharedString::default());
        g.set_empty_search(true);
        g.set_title(SharedString::default());
        g.set_description(SharedString::default());
        g.set_kicker(SharedString::default());
        g.set_meta(ModelRc::default());
        g.set_rows(ModelRc::default());
        g.set_count(0);
        g.set_total(0);
        g.set_remote_rows(ModelRc::default());
        g.set_rest(0);
        g.set_filter(SharedString::default());
        g.set_filterable(false);
        g.set_sorts(ModelRc::default());
        g.set_has_menu(false);
        g.set_radio_seed(SharedString::default());
        g.set_empty_title(SharedString::default());
        g.set_empty_hint(SharedString::default());
        g.set_empty_liked(false);
        g.set_numbered(true);
        g.set_art(CardItem::default());
        g.set_artists(ModelRc::default());
        g.set_rows_title(SharedString::default());
        g.set_rows_more(SharedString::default());
        g.set_cards(ModelRc::default());
        g.set_cards_title(SharedString::default());
        g.set_cards_loading(false);
        g.set_remote_loading(false);
        g.set_empty_artist(false);
        g.set_badge(SharedString::default());
        g.set_meta_lead(SharedString::default());
        g.set_extra_text(SharedString::default());
        g.set_extra_busy(false);
        g.set_extra_done(false);
        g.set_can_reroll(false);
        g.set_rerolling(false);
        g.set_description(SharedString::default());
        g.set_meta_cool(SharedString::default());
        g.set_warn(SharedString::default());
        g.set_note(SharedString::default());
        g.set_remote_title(SharedString::default());
        g.set_remote_note(SharedString::default());
        g.set_reordering(false);
        g.set_remote_numbered(true);
        g.set_rest_done(false);
        g.set_preview(false);
        g.set_can_play(false);
        g.set_rows_more_top(false);
        g.set_remote_from(-1);
        g.set_remote_more(SharedString::default());
        g.set_shelves(ModelRc::default());
        g.set_empty_plain(false);
        g.set_recs(ModelRc::default());
        g.set_recs_loading(false);
        g.set_recs_busy(false);
        g.set_off_state(0);
        g.set_off_text(SharedString::default());
        gen
    }

    pub fn coll_current(&self, gen: u64) -> bool {
        self.coll.borrow().gen == gen
    }

    /// "1 h 12 min" / "47 min" for a list of songs.
    pub fn total_duration(&self, tracks: &[Track]) -> Option<String> {
        let total: f64 = tracks.iter().filter_map(|t| t.duration_sec).sum();
        if total <= 0.0 {
            return None;
        }
        let h = (total / 3600.0).floor() as i64;
        let m = ((total % 3600.0) / 60.0).round() as i64;
        Some(if h > 0 {
            self.tp("common.hoursMinutes", &[("h", &h.to_string()), ("m", &m.to_string())])
        } else {
            self.tp("common.minutes", &[("n", &m.to_string())])
        })
    }

    fn coll_meta(&self, parts: Vec<String>) {
        let parts: Vec<String> = parts.into_iter().filter(|p| !p.is_empty()).collect();
        self.ui().global::<Coll>().set_meta(crate::lists::strings(&parts));
    }

    /// Apply filter and sort, and hand the rows to the page.
    pub fn coll_render(self: &Rc<Self>) {
        let (shown, label, from, menu, total) = {
            let mut c = self.coll.borrow_mut();
            let f = fold(c.filter.trim());
            let mut shown: Vec<Track> = if f.is_empty() {
                c.tracks.clone()
            } else {
                c.tracks.iter().filter(|t| fold(&format!("{} {} {}", t.title, t.artist, t.album)).contains(&f)).cloned().collect()
            };
            c.sort_shown(&mut shown);
            c.shown = shown.clone();
            (shown, c.label.clone(), c.route.clone(), c.menu.clone(), c.tracks.len())
        };
        let all = self.coll.borrow().tracks.clone();
        self.coll_meta(vec![self.tp("common.tracks", &[("n", &total.to_string())]), self.total_duration(&all).unwrap_or_default()]);
        // the web leaves the album out only on an album's own page
        let show_album = from.as_ref().map(|r| r.page != "album").unwrap_or(true);
        let items: Vec<TrackItem> = shown.iter().map(|t| self.track_item(t, show_album)).collect();
        let count = items.len();
        let model = self.set_long_rows(LIST, shown, items, label, from, menu);
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_rows(model);
        g.set_count(count as i32);
        g.set_total(total as i32);
        g.set_list(LIST.into());
        self.coll_sync_playing();
        self.coll_offline_sync();
    }

    /// The page's songs after some went or came back.
    pub fn coll_retrack(self: &Rc<Self>, tracks: Vec<Track>) {
        self.ui().global::<Coll>().set_can_play(!tracks.is_empty());
        self.coll.borrow_mut().tracks = tracks;
        self.coll_render();
    }

    /// The big play key: lit while this collection plays, and a pause /
    /// resume key while the player is in it (its song is one of these,
    /// played from here), as the web's useCollectionPlayback.
    pub fn coll_sync_playing(&self) {
        // another device's queue isn't known to have come from here
        let elsewhere = self.elsewhere();
        let current = !elsewhere && {
            let c = self.coll.borrow();
            let p = self.player.borrow();
            match (p.queue.current(), &c.route) {
                (Some(now), Some(here)) if p.from.as_ref() == Some(here) => {
                    let key = crate::lists::key(now);
                    c.tracks
                        .iter()
                        .chain(&c.remote)
                        .chain(c.queue.iter().flatten())
                        .any(|t| self.goes_by(t, &key))
                }
                _ => false,
            }
        };
        let playing = current && self.player.borrow().is_playing();
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_current(current);
        g.set_playing(playing);
    }

    fn coll_play(self: &Rc<Self>, shuffle: bool) {
        let (mut tracks, label, from, artist_id) = {
            let c = self.coll.borrow();
            let t = match &c.queue {
                Some(q) => q.clone(),
                None if c.shown.is_empty() => c.remote.clone(),
                None => c.shown.clone(),
            };
            (t, c.label.clone(), c.route.clone(), c.artist.as_ref().and_then(|a| a.channel()))
        };
        if tracks.is_empty() {
            return;
        }
        if shuffle {
            use rand::seq::SliceRandom;
            tracks.shuffle(&mut rand::rng());
        }
        self.player_cmd(PlayerCmd::Load(Load { tracks, start: 0, label, from, artist_id, playlist_id: None }));
    }

    /// The page's own copy of a preview that got into the catalog.
    pub fn coll_landed(&self, t: &Track) {
        {
            let mut c = self.coll.borrow_mut();
            let c = &mut *c;
            for v in [&mut c.tracks, &mut c.remote, &mut c.shown, &mut c.recs].into_iter().chain(c.queue.as_mut()) {
                crate::lists::land_tracks(v, t);
            }
        }
        self.coll_rest_text();
    }

    /// What's left to download here: not the songs their previews already
    /// brought. The ones downloaded from this page still count, so its key
    /// says how it went.
    fn coll_rest(&self) -> Vec<Track> {
        let landed = self.landed.borrow();
        self.coll.borrow().rest.iter().filter(|t| self.download_state(&t.video_id) != 0 || !landed.contains_key(&t.video_id)).cloned().collect()
    }

    fn coll_download_rest(self: &Rc<Self>) {
        let rest = self.coll_rest();
        let n = rest.iter().filter(|t| matches!(self.download_state(&t.video_id), 0 | 3)).count();
        for t in rest.iter().filter(|t| self.download_state(&t.video_id) == 0 || self.download_state(&t.video_id) == 3) {
            self.download_track(t, self.owns_downloads());
        }
        if n > 0 {
            self.toast_for(&self.tp("entity.queuedCount", &[("n", &n.to_string())]), ToastKind::Success, 2500);
        }
        self.coll_rest_text();
    }

    /// The "download the rest" key: count, progress or done.
    pub fn coll_rest_text(&self) {
        let ui = self.ui();
        let g = ui.global::<Coll>();
        let rest = self.coll_rest();
        let label = self.coll.borrow().rest_label.clone();
        let n = rest.len();
        let done = rest.iter().filter(|t| self.download_state(&t.video_id) == 2).count();
        let failed = rest.iter().filter(|t| self.download_state(&t.video_id) == 3).count();
        let running = rest.iter().filter(|t| self.download_state(&t.video_id) == 1).count();
        let all_done = n > 0 && done + failed >= n && running == 0 && failed == 0;
        g.set_rest(n as i32);
        g.set_rest_busy(running > 0);
        g.set_rest_done(all_done);
        let text = if all_done {
            self.t("entity.allDownloaded")
        } else if running > 0 {
            self.tp("entity.downloadingCount", &[("done", &done.to_string()), ("n", &n.to_string())])
        } else {
            label.unwrap_or_else(|| self.tp("entity.downloadAll", &[("n", &n.to_string())]))
        };
        g.set_rest_text(text.into());
    }

    /// Rows for songs, with the download state of the ones not here yet.
    pub fn coll_items(&self, tracks: &[Track], show_album: bool) -> Vec<TrackItem> {
        tracks
            .iter()
            .map(|t| {
                let mut it = self.track_item(t, show_album);
                if it.remote {
                    let st = self.downloads.borrow().by_video.get(&t.video_id).cloned();
                    if let Some(d) = st {
                        it.dl = d.phase;
                        it.pct = d.pct;
                        it.dl_error = d.error.into();
                    }
                }
                it
            })
            .collect()
    }

    pub fn coll_remote(&self, remote: Vec<Track>, title: String, note: String) {
        let items = self.coll_items(&remote, false);
        let (label, from) = {
            let c = self.coll.borrow();
            (c.label.clone(), c.route.clone())
        };
        let model = self.set_rows(REMOTE, remote.clone(), items, label, from);
        {
            let mut c = self.coll.borrow_mut();
            c.rest = remote.clone();
            c.remote = remote;
        }
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_remote_list(REMOTE.into());
        g.set_remote_rows(model);
        g.set_remote_title(title.into());
        g.set_remote_note(note.into());
        self.coll_rest_text();
    }

    // ── liked songs ──
    pub fn load_liked(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        let sort = self.settings.borrow().liked_sort.min(2);
        {
            let mut c = self.coll.borrow_mut();
            c.label = self.t("playlist.liked");
            c.sort = sort;
            c.offline = Some((crate::offline::manifest::LIKED.into(), self.t("playlist.liked")));
        }
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_art(CardItem { kind: "liked".into(), ..Default::default() });
        // its tile and hearts are in the voice
        g.set_accent("voice".into());
        g.set_kicker(self.t("entity.playlist").into());
        g.set_title(self.t("playlist.liked").into());
        g.set_sort(sort as i32);
        g.set_sorts(crate::lists::strings(&[self.t("library.sort.recent"), self.t("library.sort.title"), self.t("library.sort.artist")]));
        g.set_empty_title(self.t("playlist.likedEmpty").into());
        g.set_empty_hint(self.t("playlist.emptyHint").into());
        g.set_empty_liked(true);
        let lib = self.library.borrow().clone();
        match lib {
            Some(items) => self.liked_loaded(gen, items),
            None => {
                let api = self.api();
                self.fetch(async move { api.library().await }, move |app, r| {
                    if !app.coll_current(gen) {
                        return;
                    }
                    match r {
                        Ok(lib) => {
                            *app.liked.borrow_mut() = lib.items.iter().map(crate::lists::key).collect();
                            *app.library.borrow_mut() = Some(lib.items.clone());
                            app.liked_loaded(gen, lib.items);
                        }
                        Err(e) => app.coll_failed(&e),
                    }
                });
            }
        }
    }

    pub fn liked_loaded(self: &Rc<Self>, gen: u64, items: Vec<Track>) {
        if !self.coll_current(gen) {
            return;
        }
        self.coll.borrow_mut().tracks = items.clone();
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_can_play(!items.is_empty());
        g.set_has_menu(!items.is_empty());
        g.set_filterable(true);
        g.set_loading(false);
        self.coll_render();
    }

    /// Songs landed (downloads finished): the page on screen shows them
    /// without going back to its skeletons. Liked songs, the library, an
    /// album and an artist follow `refresh_library` (`library_changed`).
    pub fn refresh_page(self: &Rc<Self>) {
        let route = self.current();
        match route.page.as_str() {
            "playlist" if self.playlist_shown(&route.arg) => self.playlist_refresh(&route.arg),
            "home" => self.load_home(false, false),
            _ => {}
        }
    }

    /// The page didn't load: the web's error notice, with the server's
    /// message under it (liked songs show none).
    pub fn coll_failed(self: &Rc<Self>, e: &api::ApiError) {
        if self.offline_fallback(e) {
            return;
        }
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_loading(false);
        g.set_error(self.t("common.loadError").into());
        let liked = self.coll.borrow().route.as_ref().map(|r| r.page == "liked").unwrap_or(false);
        g.set_error_hint(if liked { String::new() } else { self.error_hint(e) }.into());
        if e.status == 401 {
            self.api_error(e);
        }
    }

    // ── a playlist ──
    pub fn load_playlist(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        let id = route.arg.clone();
        let path = format!("/api/playlists/{}", api::enc(&id));
        let api = self.api();
        self.fetch(
            async move { api.get::<PlaylistDetail>(&path).await },
            move |app, r| {
                if !app.coll_current(gen) {
                    return;
                }
                match r {
                    Ok(p) => {
                        app.playlist_loaded(p);
                        app.load_recs(false);
                    }
                    Err(e) => {
                        // deleted or made private: its copy here goes too
                        if crate::pages::offline::playlist_gone(&e) {
                            app.offline_list_gone(&id);
                        }
                        app.coll_failed(&e);
                    }
                }
            },
        );
    }

    /// The playlist on screen again without clearing the page first (no
    /// skeletons, the scroll and the recommendations stay): a song went in.
    pub fn playlist_refresh(self: &Rc<Self>, id: &str) {
        if !self.playlist_shown(id) {
            return;
        }
        let (gen, n) = {
            let mut c = self.coll.borrow_mut();
            c.refresh_gen += 1;
            (c.gen, c.refresh_gen)
        };
        let api = self.api();
        let path = format!("/api/playlists/{}", api::enc(id));
        self.fetch(async move { api.get::<PlaylistDetail>(&path).await }, move |app, r| {
            if !app.coll_current(gen) || app.coll.borrow().refresh_gen != n {
                return;
            }
            if let Ok(p) = r {
                app.playlist_loaded(p);
                app.recs_trim(true);
            }
        });
    }

    /// Songs went in or out of a playlist by themselves: the page follows if
    /// it's on screen, its copy on this computer if not.
    pub fn playlist_followed(self: &Rc<Self>, id: &str) {
        if self.playlist_shown(id) {
            self.playlist_refresh(id);
        } else {
            self.offline_sync_list(id);
        }
    }

    /// This playlist is on screen, loaded.
    pub fn playlist_shown(&self, id: &str) -> bool {
        let r = self.current();
        r.page == "playlist" && r.arg == id && self.coll.borrow().playlist.as_ref().map(|p| p.id == id).unwrap_or(false)
    }

    fn playlist_loaded(self: &Rc<Self>, p: PlaylistDetail) {
        let covers = crate::pages::offline::collage(&p.tracks);
        let visibility = self.t(if p.visibility == "public" { "common.public" } else { "common.private" });
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_art(CardItem {
            kind: "playlist".into(),
            cover: p.cover_url.clone().into(),
            covers: crate::lists::strings(&covers),
            ..Default::default()
        });
        g.set_accent("violet".into());
        g.set_kicker(format!("{} · {visibility}", self.t("entity.playlist")).into());
        g.set_title(p.name.clone().into());
        g.set_description(p.description.clone().into());
        g.set_can_play(!p.tracks.is_empty());
        g.set_filterable(p.tracks.len() > 12);
        g.set_has_menu(true); // copy link and export are for everyone
        g.set_empty_title(self.t("playlist.empty").into());
        g.set_empty_hint(if p.is_owner { self.t("playlist.emptyHint") } else { String::new() }.into());
        g.set_empty_search(p.is_owner);
        let source = if p.source_url.is_empty() { None } else { source_name(&p.source_url) };
        g.set_source_name(source.clone().unwrap_or_default().into());
        g.set_source_url(if source.is_some() { p.source_url.clone() } else { String::new() }.into());
        g.set_loading(false);
        {
            let mut c = self.coll.borrow_mut();
            c.label = p.name.clone();
            c.tracks = p.tracks.clone();
            c.menu = MenuOpts { remove_from: p.is_owner.then(|| p.id.clone()), ..Default::default() };
            c.offline = Some((p.id.clone(), p.name.clone()));
        }
        // a saved copy of it follows it
        self.offline_list_seen(&p);
        self.coll.borrow_mut().playlist = Some(p);
        self.coll_render();
    }

    /// A playlist changed elsewhere (added to from a menu): reload if shown.
    pub fn playlist_changed(self: &Rc<Self>, id: &str) {
        let here = self.coll.borrow().route.clone();
        if let Some(r) = here.filter(|r| r.page == "playlist" && r.arg == id) {
            if self.current() == r {
                self.load_playlist(&r);
            }
        }
    }

    pub fn remove_from_playlist(self: &Rc<Self>, id: &str, t: &Track) {
        let before: Option<Vec<Track>> = {
            let c = self.coll.borrow();
            c.playlist.as_ref().filter(|p| p.id == id).map(|_| c.tracks.clone())
        };
        let key = crate::lists::key(t);
        if let Some(before) = &before {
            self.coll.borrow_mut().tracks = before.iter().filter(|x| crate::lists::key(x) != key).cloned().collect();
            self.coll_render();
        }
        let api = self.api();
        let path = format!("/api/playlists/{}/tracks/{}/{}/{}", api::enc(id), api::enc(&t.video_id), api::enc(&t.codec), api::enc(&t.bitrate));
        let pid = id.to_string();
        let track = t.clone();
        self.fetch(async move { api.call(reqwest::Method::DELETE, &path, None).await }, move |app, r| match r {
            Ok(_) => {
                app.refresh_lists();
                // a saved copy lets go of it too
                let shown = {
                    let c = app.coll.borrow();
                    c.playlist.as_ref().filter(|p| p.id == pid).map(|p| (p.name.clone(), c.tracks.clone()))
                };
                if let Some((name, tracks)) = shown {
                    app.offline_mirror(&pid, &name, &tracks);
                }
                app.toast_action(&app.t("playlist.removed"), &app.t("playlist.undo"), {
                    let pid = pid.clone();
                    let track = track.clone();
                    let before = before.clone();
                    move |app| app.undo_remove(&pid, &track, before.clone())
                });
            }
            Err(e) => {
                if let Some(before) = before {
                    app.coll.borrow_mut().tracks = before;
                    app.coll_render();
                }
                app.playlist_error(&e);
            }
        });
    }

    fn undo_remove(self: &Rc<Self>, id: &str, t: &Track, before: Option<Vec<Track>>) {
        let api = self.api();
        let pid = id.to_string();
        let key = serde_json::json!({ "video_id": t.video_id, "codec": t.codec, "bitrate": t.bitrate });
        let order: Option<Vec<serde_json::Value>> = before.map(|b| b.iter().map(|x| serde_json::json!({ "video_id": x.video_id, "codec": x.codec, "bitrate": x.bitrate })).collect());
        self.fetch(
            async move {
                api.call(reqwest::Method::POST, &format!("/api/playlists/{}/tracks", api::enc(&pid)), Some(key)).await?;
                if let Some(order) = order {
                    api.call(reqwest::Method::PATCH, &format!("/api/playlists/{}/order", api::enc(&pid)), Some(serde_json::json!({ "order": order }))).await?;
                }
                Ok(pid)
            },
            |app, r| match r {
                Ok(pid) => {
                    app.refresh_lists();
                    app.playlist_changed(&pid);
                }
                Err(e) => app.playlist_error(&e),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::source_name;

    #[test]
    fn imported_from_names_the_service_or_the_host() {
        assert_eq!(source_name("https://music.youtube.com/playlist?list=PL1").as_deref(), Some("YouTube Music"));
        assert_eq!(source_name("https://www.youtube.com/playlist?list=PL1").as_deref(), Some("YouTube"));
        assert_eq!(source_name("https://m.youtube.com/playlist?list=PL1").as_deref(), Some("YouTube"));
        assert_eq!(source_name("https://youtu.be/abc").as_deref(), Some("YouTube"));
        assert_eq!(source_name("https://open.spotify.com/playlist/1").as_deref(), Some("Spotify"));
        assert_eq!(source_name("https://www.Example.org/list").as_deref(), Some("example.org"));
        assert_eq!(source_name("ftp://example.org/list"), None);
        assert_eq!(source_name("not a url"), None);
    }
}
