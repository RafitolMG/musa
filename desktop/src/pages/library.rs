//! The library: your playlists (and the public ones), albums and artists
//! grouped from your songs, and the whole catalog.

use crate::app::{App, Route};
use crate::lists::Target;
use crate::menu::split_artists;
use crate::model::{PlaylistSummary, PlaylistsResponse, Track};
use crate::pages::collection::fold;
use crate::*;
use serde::Deserialize;
use serde_json::json;
use slint::{ComponentHandle, ModelRc, SharedString};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

const CARDS: &str = "lib.cards";
const OTHERS: &str = "lib.others";
pub const CATALOG: &str = "lib.catalog";
const PAGE: usize = 200;
const CAT_SORTS: [&str; 4] = ["newest", "popular", "title", "artist"];

#[derive(Default)]
pub struct LibState {
    pub gen: u64,
    pub tab: String,
    pub filter: String,
    pub mine: Option<PlaylistsResponse>,
    pub all: Option<Vec<PlaylistSummary>>,
    pub catalog: Vec<Track>,
    pub cat_sort: usize,
    debounce: Option<slint::Timer>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Catalog {
    items: Vec<Track>,
}

struct Group {
    title: String,
    artist: String,
    cover: String,
    latest: String,
    tracks: Vec<Track>,
}

fn album_groups(items: &[Track]) -> Vec<Group> {
    let mut order: Vec<String> = vec![];
    let mut by: HashMap<String, Group> = HashMap::new();
    for it in items {
        let album = it.album.trim();
        if album.is_empty() {
            continue;
        }
        let key = album.to_lowercase();
        let g = by.entry(key.clone()).or_insert_with(|| {
            order.push(key.clone());
            Group {
                title: album.to_string(),
                artist: if it.album_artist.is_empty() { it.artist.clone() } else { it.album_artist.clone() },
                cover: it.thumbnail_url.clone(),
                latest: it.added_at.clone(),
                tracks: vec![],
            }
        });
        if g.cover.is_empty() && !it.thumbnail_url.is_empty() {
            g.cover = it.thumbnail_url.clone();
        }
        if it.added_at > g.latest {
            g.latest = it.added_at.clone();
        }
        g.tracks.push(it.clone());
    }
    let mut out: Vec<Group> = order.into_iter().filter_map(|k| by.remove(&k)).collect();
    out.sort_by(|a, b| b.tracks.len().cmp(&a.tracks.len()));
    out
}

/// (name, count, latest)
fn artist_groups(items: &[Track]) -> Vec<(String, usize, String)> {
    let mut order: Vec<String> = vec![];
    let mut by: HashMap<String, (String, usize, String)> = HashMap::new();
    for it in items {
        for name in split_artists(&it.artist) {
            let k = name.to_lowercase();
            match by.get_mut(&k) {
                Some(g) => {
                    g.1 += 1;
                    if it.added_at > g.2 {
                        g.2 = it.added_at.clone();
                    }
                }
                None => {
                    order.push(k.clone());
                    by.insert(k, (name, 1, it.added_at.clone()));
                }
            }
        }
    }
    let mut out: Vec<_> = order.into_iter().filter_map(|k| by.remove(&k)).collect();
    out.sort_by(|a, b| b.1.cmp(&a.1));
    out
}

/// Your library after a like or an unlike, as the web patches it: a like
/// goes first (the newest), an unlike leaves.
fn patch_liked(items: &mut Vec<Track>, t: &Track, like: bool, now: &str) -> LikeUndo {
    let key = crate::lists::key(t);
    let at = items.iter().position(|x| crate::lists::key(x) == key);
    let was = at.map(|i| items[i].clone());
    let next = at.and_then(|i| items.get(i + 1)).map(crate::lists::key);
    items.retain(|x| crate::lists::key(x) != key);
    if like {
        let mut t = t.clone();
        t.is_owned = true;
        t.added_at = now.to_string();
        items.insert(0, t);
    }
    LikeUndo { key, at: at.unwrap_or(0), next, was }
}

/// One like or unlike, to take back by itself: the others since stay.
pub struct LikeUndo {
    key: String,
    /// Where it was, and the song that came after it then.
    at: usize,
    next: Option<String>,
    was: Option<Track>,
}

fn unpatch_liked(items: &mut Vec<Track>, undo: LikeUndo) {
    items.retain(|x| crate::lists::key(x) != undo.key);
    if let Some(t) = undo.was {
        let before = undo.next.and_then(|k| items.iter().position(|x| crate::lists::key(x) == k));
        items.insert(before.unwrap_or(undo.at.min(items.len())), t);
    }
}

/// `patch_liked` for many: liked, they go first in their order. Returns the
/// ones that were in, with where, for `unpatch_many`.
fn patch_many(items: &mut Vec<Track>, songs: &[Track], like: bool, now: &str) -> Vec<(usize, Track)> {
    let keys: HashSet<String> = songs.iter().map(crate::lists::key).collect();
    let was = std::mem::take(items);
    if like {
        items.extend(songs.iter().map(|t| Track { is_owned: true, added_at: now.to_string(), ..t.clone() }));
    }
    let mut had = vec![];
    for (i, x) in was.into_iter().enumerate() {
        if keys.contains(&crate::lists::key(&x)) { had.push((i, x)) } else { items.push(x) }
    }
    had
}

fn unpatch_many(items: &mut Vec<Track>, songs: &[Track], had: Vec<(usize, Track)>) {
    let keys: HashSet<String> = songs.iter().map(crate::lists::key).collect();
    items.retain(|x| !keys.contains(&crate::lists::key(x)));
    for (i, x) in had {
        items.insert(i.min(items.len()), x);
    }
}

/// The backend's format, so "recent" sorts a new like first.
fn liked_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
}

impl App {
    /// A like or an unlike shows now in the library and the pages built
    /// from it. Returns how to take it back if the server says no.
    pub fn library_like(self: &Rc<Self>, t: &Track, like: bool) -> Option<LikeUndo> {
        let undo = {
            let mut lib = self.library.borrow_mut();
            let items = lib.as_mut()?;
            patch_liked(items, t, like, &liked_now())
        };
        self.library_changed();
        Some(undo)
    }

    /// `library_like` for many, and `library_unlike_many` takes it back.
    pub fn library_like_many(self: &Rc<Self>, songs: &[Track], like: bool) -> Vec<(usize, Track)> {
        let had = match self.library.borrow_mut().as_mut() {
            Some(items) => patch_many(items, songs, like, &liked_now()),
            None => return vec![],
        };
        self.library_changed();
        had
    }

    pub fn library_unlike_many(self: &Rc<Self>, songs: &[Track], had: Vec<(usize, Track)>) {
        match self.library.borrow_mut().as_mut() {
            Some(items) => unpatch_many(items, songs, had),
            None => return,
        }
        self.library_changed();
    }

    pub fn library_restore(self: &Rc<Self>, undo: Option<LikeUndo>) {
        let Some(undo) = undo else { return };
        if let Some(items) = self.library.borrow_mut().as_mut() {
            unpatch_liked(items, undo);
        }
        self.library_changed();
    }

    /// The library changed: the page on screen redraws what it built from
    /// it, keeping its filter, sort and scroll; and the player's ♥.
    pub fn library_changed(self: &Rc<Self>) {
        // Me gusta saved here follows it
        self.offline_mirror_liked();
        let now = self.player.borrow().queue.current().cloned();
        if let Some(t) = now {
            self.player_liked(&crate::lists::key(&t), t.playable() && self.is_liked(&t));
        }
        let route = self.current();
        let shown = self.coll.borrow().route.as_ref() == Some(&route) && self.ui().global::<Coll>().get_error().is_empty();
        match route.page.as_str() {
            "liked" if shown => {
                let items = self.library.borrow().clone();
                if let Some(items) = items {
                    let gen = self.coll.borrow().gen;
                    self.liked_loaded(gen, items);
                }
            }
            "album" if shown => self.album_refresh(),
            "artist" if shown => self.artist_render(),
            "library" if matches!(self.lib_tab().as_str(), "albums" | "artists") && self.library.borrow().is_some() => {
                self.ui().global::<Lib>().set_error(SharedString::default());
                self.lib_render();
            }
            _ => {}
        }
    }

    /// The player's ♥, when `key` is the song playing.
    pub fn player_liked(&self, key: &str, liked: bool) {
        let playing = self.player.borrow().queue.current().map(crate::lists::key);
        if playing.as_deref() == Some(key) {
            self.ui().global::<Player>().set_liked(liked);
        }
    }

    pub fn wire_library(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Lib>();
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
        on!(on_pick_tab, |app, tab| app.replace_route(Route { page: "library".into(), arg: tab.to_string() }));
        on!(on_filtered, |app, text| app.lib_filter(text.to_string()));
        on!(on_sort_menu, |app, x, y| app.lib_sort_menu(x, y));
        on!(on_cat_sorted, |app, i| {
            app.lib.borrow_mut().cat_sort = i as usize;
            app.ui().global::<Lib>().set_cat_sort(i);
            app.lib_catalog(false);
        });
        on!(on_more, |app| app.lib_catalog(true));
        on!(on_import, |app| app.lib_import());
        on!(on_new_playlist, |app| app.open_edit(None));
    }

    fn lib_tab(&self) -> String {
        let t = self.lib.borrow().tab.clone();
        if t.is_empty() { "playlists".into() } else { t }
    }

    pub fn load_library(self: &Rc<Self>, route: &Route) {
        let tab = if ["playlists", "albums", "artists", "catalog", "offline"].contains(&route.arg.as_str()) { route.arg.clone() } else { "playlists".into() };
        let gen = {
            let mut l = self.lib.borrow_mut();
            l.gen += 1;
            l.tab = tab.clone();
            l.filter.clear();
            l.gen
        };
        let ui = self.ui();
        let g = ui.global::<Lib>();
        g.set_tab(tab.clone().into());
        g.set_filter(SharedString::default());
        g.set_error(SharedString::default());
        g.set_notice(SharedString::default());
        g.set_cards(ModelRc::default());
        g.set_others(ModelRc::default());
        g.set_new_tile(false);
        g.set_cards_list(CARDS.into());
        g.set_others_list(OTHERS.into());
        g.set_has_more(false);
        self.lib_sort_text();
        match tab.as_str() {
            "playlists" => {
                g.set_loading(self.lib.borrow().mine.is_none());
                if self.lib.borrow().mine.is_some() {
                    self.lib_render();
                }
                let api = self.api();
                self.fetch(
                    async move {
                        let mine = api.my_playlists().await?;
                        let all = api.get::<PlaylistsResponse>("/api/playlists").await.map(|r| r.items).unwrap_or_default();
                        Ok((mine, all))
                    },
                    move |app, r| {
                        if app.lib.borrow().gen != gen {
                            return;
                        }
                        match r {
                            Ok((mine, all)) => {
                                app.offline_list_covers(mine.items.iter().chain(&all).map(|p| (p.id.clone(), p.cover_url.clone())));
                                app.offline_lists_loaded(mine.items.iter().chain(&all).map(|p| p.id.clone()).collect());
                                {
                                    let mut l = app.lib.borrow_mut();
                                    l.mine = Some(mine);
                                    l.all = Some(all);
                                }
                                app.lib_render();
                            }
                            Err(e) => {
                                let ui = app.ui();
                                let g = ui.global::<Lib>();
                                g.set_loading(false);
                                g.set_error(app.t("common.loadError").into());
                                app.api_error(&e);
                            }
                        }
                    },
                );
            }
            "catalog" => self.lib_catalog(false),
            // on the computer: there with no connection, no waiting
            "offline" => self.lib_offline_render(),
            _ => {
                if self.library.borrow().is_some() {
                    self.lib_render();
                } else {
                    g.set_loading(true);
                    let api = self.api();
                    self.fetch(async move { api.library().await }, move |app, r| {
                        let here = app.lib.borrow().gen == gen;
                        match r {
                            Ok(lib) => {
                                *app.liked.borrow_mut() = lib.items.iter().map(crate::lists::key).collect();
                                *app.library.borrow_mut() = Some(lib.items);
                                app.refresh_all_liked();
                                if here {
                                    app.lib_render();
                                }
                            }
                            // not "no albums yet": it didn't load
                            Err(e) => {
                                if here {
                                    let ui = app.ui();
                                    let g = ui.global::<Lib>();
                                    g.set_loading(false);
                                    g.set_error(app.t("common.loadError").into());
                                }
                                app.api_error(&e);
                            }
                        }
                    });
                }
            }
        }
    }

    fn lib_sort(&self) -> usize {
        let tab = self.lib_tab();
        let s = self.settings.borrow().library_sort.min(2);
        if tab == "playlists" && s == 2 { 0 } else { s }
    }

    fn lib_sort_text(&self) {
        let key = ["library.sort.recent", "library.sort.name", "library.sort.count"][self.lib_sort()];
        self.ui().global::<Lib>().set_sort_text(self.t(key).into());
    }

    fn lib_sort_menu(self: &Rc<Self>, x: f32, y: f32) {
        let current = self.lib_sort();
        let mut keys = vec!["library.sort.recent", "library.sort.name"];
        if self.lib_tab() != "playlists" {
            keys.push("library.sort.count");
        }
        let entries = keys
            .iter()
            .enumerate()
            .map(|(i, k)| MenuEntry {
                id: format!("lib-sort-{i}").into(),
                icon: if i == current { "check" } else { "" }.into(),
                text: self.t(k).into(),
                enabled: true,
                ..Default::default()
            })
            .collect();
        self.open_menu_entries(entries, x, y);
    }

    pub fn library_action(self: &Rc<Self>, id: &str) {
        if let Some(i) = id.strip_prefix("lib-sort-").and_then(|i| i.parse::<usize>().ok()) {
            {
                let mut s = self.settings.borrow_mut();
                s.library_sort = i;
                s.save();
            }
            self.lib_sort_text();
            self.lib_render();
        }
    }

    fn lib_filter(self: &Rc<Self>, text: String) {
        self.lib.borrow_mut().filter = text;
        let wait = match self.lib_tab().as_str() {
            "playlists" => return self.lib_render(),
            // The catalog filters on the server: wait for a pause in typing.
            "catalog" => 250,
            // albums and artists rebuild every card: not on every key
            _ => 120,
        };
        let timer = slint::Timer::default();
        let weak = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, Duration::from_millis(wait), move || {
            if let Some(app) = weak.upgrade() {
                if app.lib_tab() == "catalog" {
                    app.lib_catalog(false);
                } else {
                    app.lib_render();
                }
            }
        });
        self.lib.borrow_mut().debounce = Some(timer);
    }

    fn lib_card(&self, p: &PlaylistSummary) -> (CardItem, Target) {
        (
            CardItem {
                kind: "playlist".into(),
                id: p.id.clone().into(),
                title: p.name.clone().into(),
                sub: self.tp("common.tracks", &[("n", &p.track_count.to_string())]).into(),
                cover: p.cover_url.clone().into(),
                covers: crate::lists::strings(&p.cover_urls),
                private: p.visibility == "private" && p.is_owner,
                ..Default::default()
            },
            Target::Playlist(p.id.clone()),
        )
    }

    /// Cards for the tab on screen, filtered and sorted.
    pub(crate) fn lib_render(self: &Rc<Self>) {
        let tab = self.lib_tab();
        let f = fold(self.lib.borrow().filter.trim());
        let q = self.lib.borrow().filter.trim().to_string();
        let sort = self.lib_sort();
        let ui = self.ui();
        let g = ui.global::<Lib>();
        g.set_loading(false);
        g.set_notice(SharedString::default());
        g.set_notice_hint(SharedString::default());
        g.set_new_tile(false);
        g.set_others(ModelRc::default());
        let from = Some(Route { page: "library".into(), arg: tab.clone() });
        let no_results = || self.tp("search.noResults", &[("q", &q)]);
        match tab.as_str() {
            "playlists" => {
                let (mine, all) = {
                    let l = self.lib.borrow();
                    (l.mine.clone(), l.all.clone().unwrap_or_default())
                };
                let Some(mine) = mine else { return };
                let order = |list: Vec<PlaylistSummary>| -> Vec<PlaylistSummary> {
                    let mut list: Vec<_> = list.into_iter().filter(|p| f.is_empty() || fold(&p.name).contains(&f) || fold(&p.description).contains(&f)).collect();
                    if sort == 1 {
                        list.sort_by_key(|p| fold(&p.name));
                    } else {
                        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                    }
                    list
                };
                let own = order(mine.items.iter().filter(|p| p.is_owner).cloned().collect());
                let others = order(all.into_iter().filter(|p| !p.is_owner && p.visibility == "public").collect());
                let show_liked = f.is_empty() || fold(&self.t("playlist.liked")).contains(&f);
                if !f.is_empty() && !show_liked && own.is_empty() && others.is_empty() {
                    g.set_cards(ModelRc::default());
                    g.set_notice(no_results().into());
                    return;
                }
                let mut cards = vec![];
                if show_liked {
                    let n = mine.liked_count.unwrap_or(0);
                    cards.push((
                        CardItem {
                            kind: "liked".into(),
                            title: self.t("playlist.liked").into(),
                            sub: self.tp("common.tracks", &[("n", &n.to_string())]).into(),
                            ..Default::default()
                        },
                        Target::Liked,
                    ));
                }
                cards.extend(own.iter().map(|p| self.lib_card(p)));
                g.set_cards(self.set_cards(CARDS, vec![], cards, String::new(), from.clone()));
                g.set_new_tile(f.is_empty() && own.is_empty());
                if !others.is_empty() {
                    let cards = others.iter().map(|p| self.lib_card(p)).collect();
                    g.set_others(self.set_cards(OTHERS, vec![], cards, String::new(), from));
                }
            }
            "albums" => {
                let lib = self.library.borrow().clone().unwrap_or_default();
                let all = album_groups(&lib);
                if all.is_empty() {
                    g.set_cards(ModelRc::default());
                    g.set_notice(self.t("library.emptyAlbums").into());
                    g.set_notice_hint(self.t("library.emptyAlbumsHint").into());
                    return;
                }
                let mut shown: Vec<Group> = all.into_iter().filter(|a| f.is_empty() || fold(&a.title).contains(&f) || fold(&a.artist).contains(&f)).collect();
                match sort {
                    1 => shown.sort_by_key(|a| fold(&a.title)),
                    0 => shown.sort_by(|a, b| b.latest.cmp(&a.latest)),
                    _ => {}
                }
                if shown.is_empty() {
                    g.set_cards(ModelRc::default());
                    g.set_notice(no_results().into());
                    return;
                }
                let mut tracks = vec![];
                let cards = shown
                    .iter()
                    .map(|a| {
                        let n = self.tp("common.tracks", &[("n", &a.tracks.len().to_string())]);
                        let first = tracks.len();
                        tracks.extend(a.tracks.iter().cloned());
                        (
                            CardItem {
                                kind: "album".into(),
                                id: format!("find\n{}\n{}", a.title, a.artist).into(),
                                title: a.title.clone().into(),
                                sub: if a.artist.is_empty() { n } else { format!("{} · {n}", a.artist) }.into(),
                                cover: a.cover.clone().into(),
                                playable: true,
                                ..Default::default()
                            },
                            Target::LocalAlbum { title: a.title.clone(), artist: a.artist.clone(), first, len: a.tracks.len() },
                        )
                    })
                    .collect();
                g.set_cards(self.set_cards(CARDS, tracks, cards, String::new(), from));
            }
            "artists" => {
                let lib = self.library.borrow().clone().unwrap_or_default();
                let all = artist_groups(&lib);
                if all.is_empty() {
                    g.set_cards(ModelRc::default());
                    g.set_notice(self.t("library.emptyArtists").into());
                    return;
                }
                let mut shown: Vec<_> = all.into_iter().filter(|a| f.is_empty() || fold(&a.0).contains(&f)).collect();
                match sort {
                    1 => shown.sort_by_key(|a| fold(&a.0)),
                    0 => shown.sort_by(|a, b| b.2.cmp(&a.2)),
                    _ => {}
                }
                if shown.is_empty() {
                    g.set_cards(ModelRc::default());
                    g.set_notice(no_results().into());
                    return;
                }
                let names: Vec<String> = shown.iter().map(|a| a.0.clone()).collect();
                let cards = shown
                    .iter()
                    .map(|(name, n, _)| (self.artist_card(name, self.tp("common.tracks", &[("n", &n.to_string())])), Target::Artist(name.clone())))
                    .collect();
                g.set_cards(self.set_cards(CARDS, vec![], cards, String::new(), from));
                self.want_artist_photos(names);
            }
            _ => {}
        }
    }

    fn lib_catalog(self: &Rc<Self>, more: bool) {
        let (gen, sort, q, offset) = {
            let l = self.lib.borrow();
            (l.gen, l.cat_sort, l.filter.trim().to_string(), if more { l.catalog.len() } else { 0 })
        };
        let ui = self.ui();
        let g = ui.global::<Lib>();
        if more {
            g.set_more_busy(true);
        } else {
            g.set_loading(true);
        }
        g.set_cat_sort(sort as i32);
        let mut path = format!("/api/catalog/tracks?sort={}&limit={PAGE}&offset={offset}", CAT_SORTS[sort.min(3)]);
        if !q.is_empty() {
            path.push_str(&format!("&q={}", api::enc(&q)));
        }
        let api = self.api();
        self.fetch(async move { api.get::<Catalog>(&path).await }, move |app, r| {
            if app.lib.borrow().gen != gen || app.lib_tab() != "catalog" {
                return;
            }
            let ui = app.ui();
            let g = ui.global::<Lib>();
            g.set_loading(false);
            g.set_more_busy(false);
            let items = match r {
                Ok(c) => c.items,
                Err(e) => {
                    g.set_error(app.t("common.loadError").into());
                    return app.api_error(&e);
                }
            };
            let has_more = items.len() >= PAGE;
            let all = {
                let mut l = app.lib.borrow_mut();
                if !more {
                    l.catalog.clear();
                }
                l.catalog.extend(items);
                l.catalog.clone()
            };
            g.set_has_more(has_more);
            g.set_notice(if all.is_empty() { app.tp("search.noResults", &[("q", &q)]) } else { String::new() }.into());
            let rows = app.coll_items(&all, true);
            let count = rows.len();
            let from = Some(Route { page: "library".into(), arg: "catalog".into() });
            let model = app.set_long_rows(CATALOG, all, rows, app.t("library.catalog"), from, Default::default());
            g.set_list(CATALOG.into());
            g.set_rows(model);
            g.set_count(count as i32);
        });
    }

    /// Recreate a playlist from an exported JSON file; songs already on the
    /// server are linked, the rest are reported as skipped.
    fn lib_import(self: &Rc<Self>) {
        self.ui().global::<Lib>().set_importing(true);
        let api = self.api();
        let title = self.t("library.importJson");
        self.fetch(
            async move {
                let Some(file) = rfd::AsyncFileDialog::new().set_title(&title).add_filter("JSON", &["json"]).pick_file().await else { return Ok(None) };
                let fallback = file.file_name().trim_end_matches(".json").to_string();
                let bytes = file.read().await;
                let bad = || api::ApiError { status: 0, message: String::new() };
                let data: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
                let mut name = data.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(fallback);
                if name.is_empty() {
                    name = "Playlist".into();
                }
                let name: String = name.chars().take(100).collect();
                let tracks = data.get("tracks").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let keys: Vec<serde_json::Value> = tracks
                    .iter()
                    .filter_map(|x| {
                        let s = |k: &str| x.get(k).and_then(|v| v.as_str()).filter(|v| !v.is_empty()).map(str::to_string);
                        Some(json!({ "video_id": s("video_id")?, "codec": s("codec")?, "bitrate": s("bitrate")? }))
                    })
                    .collect();
                let description = data.get("description").and_then(|v| v.as_str()).map(str::to_string);
                let r = api.call(reqwest::Method::POST, "/api/playlists", Some(json!({ "name": name, "description": description, "visibility": "private" }))).await?;
                let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let mut added = 0;
                for chunk in keys.chunks(500) {
                    let r = api.call(reqwest::Method::POST, &format!("/api/playlists/{}/tracks/bulk", api::enc(&id)), Some(json!({ "tracks": chunk }))).await?;
                    added += r.get("added").and_then(|v| v.as_i64()).unwrap_or(0) as usize;
                }
                Ok(Some((id, name, added, tracks.len().saturating_sub(added))))
            },
            |app, r| {
                app.ui().global::<Lib>().set_importing(false);
                match r {
                    Ok(Some((id, name, added, missing))) => {
                        app.refresh_lists();
                        app.lib.borrow_mut().mine = None;
                        if app.current().page == "library" {
                            app.reload_page();
                        }
                        let text = app.tp("library.imported", &[("name", &name), ("n", &added.to_string()), ("missing", &missing.to_string())]);
                        app.toast_action(&text, &app.t("common.open"), move |app| app.go("playlist", &id));
                    }
                    Ok(None) => {}
                    Err(_) => app.toast_error(&app.t("library.importFailed")),
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{patch_liked, patch_many, unpatch_liked, unpatch_many};
    use crate::model::Track;

    fn t(id: &str, added: &str) -> Track {
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "320".into(), added_at: added.into(), is_owned: true, ..Default::default() }
    }

    #[test]
    fn a_like_goes_first_and_an_unlike_leaves() {
        let mut items = vec![t("a", "2026-01-02T00:00:00+00:00"), t("b", "2026-01-01T00:00:00+00:00")];
        let mut c = t("c", "");
        c.is_owned = false;
        patch_liked(&mut items, &c, true, "2026-12-16T10:00:00+00:00");
        assert_eq!(items.iter().map(|x| x.video_id.as_str()).collect::<Vec<_>>(), ["c", "a", "b"]);
        assert!(items[0].is_owned);
        assert_eq!(items[0].added_at, "2026-12-16T10:00:00+00:00");
        // liked twice: still once
        patch_liked(&mut items, &c, true, "2026-12-16T10:00:01+00:00");
        assert_eq!(items.len(), 3);
        patch_liked(&mut items, &t("a", ""), false, "");
        assert_eq!(items.iter().map(|x| x.video_id.as_str()).collect::<Vec<_>>(), ["c", "b"]);
    }

    #[test]
    fn many_liked_go_first_in_their_order_and_back_out() {
        let ids = |items: &[Track]| items.iter().map(|x| x.video_id.as_str()).collect::<String>();
        let mut items = vec![t("a", "4"), t("b", "3"), t("c", "2"), t("d", "1")];
        // c was in already: once, with the new ones
        let had = patch_many(&mut items, &[t("x", ""), t("c", ""), t("y", "")], true, "9");
        assert_eq!(ids(&items), "xcyabd");
        assert!(items[..3].iter().all(|x| x.is_owned && x.added_at == "9"));
        unpatch_many(&mut items, &[t("x", ""), t("c", ""), t("y", "")], had);
        assert_eq!(ids(&items), "abcd");
        assert_eq!(items[2].added_at, "2");
        // taken off, and the server says no with another like in between
        let gone = [t("b", ""), t("d", "")];
        let had = patch_many(&mut items, &gone, false, "");
        assert_eq!(ids(&items), "ac");
        unpatch_many(&mut items, &gone, had);
        assert_eq!(ids(&items), "abcd");
    }

    #[test]
    fn a_failed_like_takes_back_only_itself() {
        let ids = |items: &[Track]| items.iter().map(|x| x.video_id.clone()).collect::<Vec<_>>();
        let mut items = vec![t("a", "1"), t("b", "2"), t("c", "3")];
        // like x, like y; x fails
        let x = patch_liked(&mut items, &t("x", ""), true, "4");
        patch_liked(&mut items, &t("y", ""), true, "5");
        unpatch_liked(&mut items, x);
        assert_eq!(ids(&items), ["y", "a", "b", "c"]);
        // unlike b, unlike y; b fails: back where it was, as it was
        let b = patch_liked(&mut items, &t("b", ""), false, "");
        patch_liked(&mut items, &t("y", ""), false, "");
        unpatch_liked(&mut items, b);
        assert_eq!(ids(&items), ["a", "b", "c"]);
        assert_eq!(items[1].added_at, "2");
    }
}
