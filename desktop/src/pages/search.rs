//! Search: your songs and the catalog first, then YouTube Music (songs,
//! albums, artists) and plain YouTube videos. A pasted link opens the link
//! panel instead. A video opens its page (pages/watch.rs), and downloads as
//! a file to the computer, not into the library.

use crate::app::{App, Route};
use crate::downloads::SOCKET_LOST;
use crate::lists::Target;
use crate::menu::split_artists;
use crate::model::{AlbumCard, Discover, SearchResult, Track};
use crate::pages::collection::fold;
use crate::pages::videos::VideoMeta;
use crate::watching::VideoCard;
use crate::player::cmd::PlayerCmd;
use crate::*;
use serde::Deserialize;
use serde_json::{json, Value};
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

pub const SONGS: &str = "search.songs";
pub const REMOTE: &str = "search.remote";
const ARTISTS: &str = "search.artists";
const ALBUMS: &str = "search.albums";
/// Times in a row a video's job is followed again after its socket drops
/// with nothing new heard, and the wait before each.
const FOLLOW_RETRIES: u32 = 3;
const FOLLOW_RETRY_MS: u64 = 2000;

#[derive(Default)]
pub struct SearchState {
    pub text: String,
    pub q: String,
    pub tab: String,
    gen: u64,
    local: Option<Vec<Track>>,
    external: Option<Discover>,
    ext_failed: bool,
    albums: Option<Vec<AlbumCard>>,
    videos: Option<Vec<SearchResult>>,
    videos_failed: bool,
    videos_next: Option<u32>,
    suggest: Option<Vec<String>>,
    debounce: Option<slint::Timer>,
    /// The songs the rows play, and the videos as tracks.
    songs: Vec<Track>,
    video_tracks: Vec<Track>,
    /// Videos saved as files, by id, whatever the search: a row found
    /// again shows how its download goes.
    files: HashMap<String, VideoFile>,
    /// And what they are, for the list of saved videos once they land.
    file_meta: HashMap<String, Track>,
}

/// A video on its way to the computer. Not one of `Downloads`: those make
/// it a song in the library.
#[derive(Clone, Default)]
struct VideoFile {
    /// 1 running (the server's job, then the save), 2 saved, 3 failed
    phase: i32,
    pct: i32,
    error: String,
    job: String,
    /// Done on the server, but the save dialog was closed: the next click
    /// asks again for the same file.
    unsaved: Option<String>,
}

/// What an event of a video's job means for its row.
#[derive(Debug, PartialEq)]
enum FileEv {
    Pct(i32),
    /// Over on the server, with the file's name (none if it made no file).
    Done(Option<String>),
    Failed(String),
    Cancelled,
    /// The socket dropped.
    Lost,
    Other,
}

fn file_event(ev: &Value) -> FileEv {
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let pct = |v: Option<&Value>| FileEv::Pct(v.and_then(Value::as_f64).unwrap_or(0.0).round() as i32);
    match ev.get("type").and_then(Value::as_str).unwrap_or_default() {
        SOCKET_LOST => FileEv::Lost,
        "snapshot" => {
            let j = &ev["job"];
            match j.get("status").and_then(Value::as_str).unwrap_or_default() {
                "error" | "interrupted" => FileEv::Failed(s(j, "error_message").unwrap_or_default()),
                "cancelled" => FileEv::Cancelled,
                // a finished one's `done` comes next, with the file's name
                _ => pct(j.get("progress_pct")),
            }
        }
        "progress" => pct(ev.get("value")),
        "done" => FileEv::Done(s(ev, "filename").filter(|n| !n.is_empty())),
        "error" => FileEv::Failed(s(ev, "message").unwrap_or_default()),
        "cancelled" => FileEv::Cancelled,
        _ => FileEv::Other,
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Albums {
    albums: Vec<AlbumCard>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Videos {
    results: Vec<SearchResult>,
    /// The next page's offset; none at the end.
    next_offset: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Suggest {
    suggestions: Vec<String>,
}

/// A link pasted in the box: the link panel takes over.
pub fn is_link(s: &str) -> bool {
    let v = s.trim();
    if v.contains(char::is_whitespace) || v.is_empty() {
        return false;
    }
    let lower = v.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return true;
    }
    let host = lower.trim_start_matches("www.").trim_start_matches("m.").trim_start_matches("music.");
    (host.starts_with("youtube.com/") || host.starts_with("youtu.be/")) && host.len() > 12
}

fn norm(s: &str) -> String {
    fold(s).trim().to_string()
}

impl App {
    pub fn wire_search(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Srch>();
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
        on!(on_edited, |app, text| app.search_edited(text.to_string()));
        on!(on_submit, |app| {
            let text = app.search.borrow().text.clone();
            app.remember_search(&text);
        });
        on!(on_pick, |app, text| {
            app.ui().global::<Srch>().set_text(text.clone());
            app.remember_search(&text);
            app.search_edited(text.to_string());
            app.search_now();
        });
        on!(on_forget, |app, text| {
            {
                let mut s = app.settings.borrow_mut();
                s.mine_mut().recent_searches.retain(|r| r != text.as_str());
                s.save();
            }
            app.sync_recent();
        });
        on!(on_clear_recent, |app| {
            {
                let mut s = app.settings.borrow_mut();
                s.mine_mut().recent_searches.clear();
                s.save();
            }
            app.sync_recent();
        });
        on!(on_pick_tab, |app, tab| {
            app.select_end();
            app.search.borrow_mut().tab = tab.to_string();
            app.ui().global::<Srch>().set_tab(tab);
            app.search_fetch();
            app.search_render();
        });
        on!(on_top_open, |app| app.search_top_open());
        on!(on_top_play, |app| app.search_top_play());
        on!(on_watch_video, |app, i| {
            let t = app.search.borrow().video_tracks.get(i as usize).cloned();
            // with no length, it's live or a premiere: the server won't play it
            if t.as_ref().is_some_and(|t| t.duration_sec.is_none()) {
                return app.toast_info(&app.t("desktop.video.live"));
            }
            if let Some(t) = t {
                let card = VideoCard { video_id: t.video_id, title: t.title, channel: t.artist, duration_sec: t.duration_sec, thumbnail: t.thumbnail_url };
                app.open_video(card);
            }
        });
        on!(on_download_video, |app, i| {
            let t = app.search.borrow().video_tracks.get(i as usize).cloned();
            if let Some(t) = t {
                app.download_video(&t);
            }
        });
        on!(on_more_videos, |app| app.search_more_videos());
        on!(on_video_options, |app, i| {
            let url = app.search.borrow().videos.as_ref().and_then(|v| v.get(i as usize)).map(|v| v.url.clone());
            if let Some(url) = url {
                app.open_link_panel(&url);
            }
        });
    }

    pub fn load_search(self: &Rc<Self>, route: &Route) {
        self.sync_recent();
        self.search_browse();
        if !route.arg.is_empty() && route.arg != self.search.borrow().text {
            self.ui().global::<Srch>().set_text(route.arg.clone().into());
            self.search_edited(route.arg.clone());
            self.search_now();
        }
    }

    /// Search with nothing typed: your genres, then every other genre and mood.
    pub fn search_browse(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Srch>();
        let Some(x) = self.explore.borrow().clone() else {
            g.set_browse_loading(true);
            let api = self.api();
            self.fetch(async move { api.explore().await }, |app, r| {
                app.ui().global::<Srch>().set_browse_loading(false);
                if let Ok(x) = r {
                    app.set_explore(x);
                }
            });
            return;
        };
        g.set_browse_loading(false);
        // set_explore keeps your genres as Home's shelf
        g.set_genres_list("home.genres".into());
        g.set_genres(ui.global::<HomeState>().get_genres());
        let yours: HashSet<&str> = x.yours.iter().map(String::as_str).collect();
        let tiles = |cards: Vec<&crate::model::ExploreCard>, list: &str| {
            let items: Vec<(CardItem, Target)> = cards
                .into_iter()
                .map(|c| {
                    (
                        CardItem { kind: "tile".into(), id: c.slug.clone().into(), title: self.explore_title(c).into(), cover: c.covers.first().cloned().unwrap_or_default().into(), ..Default::default() },
                        Target::Genre(c.slug.clone()),
                    )
                })
                .collect();
            self.set_cards(list, vec![], items, String::new(), None)
        };
        g.set_tiles_title(self.t(if yours.is_empty() { "explore.genres" } else { "explore.moreGenres" }).into());
        g.set_genre_tiles(tiles(x.genres.iter().filter(|c| !yours.contains(c.slug.as_str())).collect(), "search.genres"));
        g.set_mood_tiles(tiles(x.moods.iter().collect(), "search.moods"));
    }

    pub fn sync_recent(&self) {
        let recent: Vec<String> = self.settings.borrow().mine().recent_searches.into_iter().take(8).collect();
        self.ui().global::<Srch>().set_recent(crate::lists::strings(&recent));
    }

    fn remember_search(&self, term: &str) {
        let v = term.trim();
        if v.chars().count() < 2 || is_link(v) {
            return;
        }
        let mut s = self.settings.borrow_mut();
        let n = norm(v);
        let recent = &mut s.mine_mut().recent_searches;
        recent.retain(|r| norm(r) != n);
        recent.insert(0, v.to_string());
        recent.truncate(12);
        s.save();
        drop(s);
        self.sync_recent();
    }

    pub fn search_edited(self: &Rc<Self>, text: String) {
        self.search.borrow_mut().text = text.clone();
        let ui = self.ui();
        let g = ui.global::<Srch>();
        if is_link(&text) {
            g.set_searching(false);
            self.open_link_panel(text.trim());
            return;
        }
        self.close_link_panel();
        let timer = slint::Timer::default();
        let weak = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, Duration::from_millis(280), move || {
            if let Some(app) = weak.upgrade() {
                app.search_now();
            }
        });
        self.search.borrow_mut().debounce = Some(timer);
    }

    /// Search what's typed, now.
    fn search_now(self: &Rc<Self>) {
        let q = self.search.borrow().text.trim().to_string();
        let changed = {
            let mut s = self.search.borrow_mut();
            s.debounce = None;
            if s.q == q {
                false
            } else {
                s.q = q.clone();
                s.gen += 1;
                s.local = None;
                s.external = None;
                s.ext_failed = false;
                s.albums = None;
                s.videos = None;
                s.videos_failed = false;
                s.videos_next = None;
                s.suggest = None;
                true
            }
        };
        if changed {
            self.select_end();
        }
        let searching = q.chars().count() >= 2 && !is_link(&q);
        self.ui().global::<Srch>().set_searching(searching);
        if searching && changed {
            self.search_fetch();
        }
        self.search_render();
    }

    /// Ask for what the tab on screen needs and isn't here yet.
    fn search_fetch(self: &Rc<Self>) {
        let (gen, q, tab, need_local, need_ext, need_albums, need_videos, need_suggest) = {
            let s = self.search.borrow();
            let tab = if s.tab.is_empty() { "all".to_string() } else { s.tab.clone() };
            (
                s.gen,
                s.q.clone(),
                tab.clone(),
                s.local.is_none(),
                s.external.is_none() && !s.ext_failed && tab != "videos",
                s.albums.is_none() && (tab == "all" || tab == "albums"),
                s.videos.is_none() && tab == "videos",
                s.suggest.is_none() && tab == "all",
            )
        };
        if q.chars().count() < 2 {
            return;
        }
        let qe = api::enc(&q);
        macro_rules! get {
            ($ty:ty, $path:expr, |$app:ident, $r:ident| $body:expr) => {{
                let api = self.api();
                let path = $path;
                self.fetch(async move { api.get::<$ty>(&path).await }, move |$app, $r| {
                    if $app.search.borrow().gen != gen {
                        return;
                    }
                    $body;
                    $app.search_render();
                });
            }};
        }
        if need_local {
            get!(Discover, format!("/api/catalog/discover?q={qe}&scope=local&limit=40"), |app, r| {
                app.search.borrow_mut().local = Some(r.map(|d| d.db).unwrap_or_default());
            });
        }
        if need_ext {
            get!(Discover, format!("/api/catalog/discover?q={qe}&scope=external&external_limit=20"), |app, r| {
                let mut s = app.search.borrow_mut();
                match r {
                    Ok(d) => s.external = Some(d),
                    Err(_) => s.ext_failed = true,
                }
            });
        }
        if need_albums {
            get!(Albums, format!("/api/albums/search?q={qe}&limit=12"), |app, r| {
                app.search.borrow_mut().albums = Some(r.map(|a| a.albums).unwrap_or_default());
            });
        }
        if need_videos {
            // asked again each time the tab is picked after a failure
            self.search.borrow_mut().videos_failed = false;
            get!(Videos, format!("/api/search?q={qe}&limit=20"), |app, r| {
                let mut s = app.search.borrow_mut();
                match r {
                    Ok(v) => {
                        s.videos = Some(v.results);
                        s.videos_next = v.next_offset;
                    }
                    Err(_) => s.videos_failed = true,
                }
            });
        }
        if need_suggest {
            let hl = self.lang();
            get!(Suggest, format!("/api/search/suggest?q={qe}&hl={hl}"), |app, r| {
                app.search.borrow_mut().suggest = Some(r.map(|s| s.suggestions).unwrap_or_default());
            });
        }
        let _ = tab;
    }

    /// The Videos tab's next page, after what's shown.
    fn search_more_videos(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Srch>();
        let (gen, q, offset) = {
            let s = self.search.borrow();
            (s.gen, s.q.clone(), s.videos_next)
        };
        let Some(offset) = offset else { return };
        if g.get_videos_more_busy() {
            return;
        }
        g.set_videos_more_busy(true);
        let api = self.api();
        let path = format!("/api/search?q={}&limit=20&offset={offset}", api::enc(&q));
        self.fetch(async move { api.get::<Videos>(&path).await }, move |app, r| {
            app.ui().global::<Srch>().set_videos_more_busy(false);
            if app.search.borrow().gen != gen {
                return;
            }
            match r {
                Ok(v) => {
                    let mut s = app.search.borrow_mut();
                    let list = s.videos.get_or_insert_with(Vec::new);
                    for r in v.results {
                        if !list.iter().any(|x| x.id == r.id) {
                            list.push(r);
                        }
                    }
                    s.videos_next = v.next_offset;
                }
                Err(e) => app.api_error(&e),
            }
            app.search_render();
        });
    }

    fn search_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Srch>();
        let (q, tab, local, external, ext_failed, albums, suggest) = {
            let s = self.search.borrow();
            (
                s.q.clone(),
                if s.tab.is_empty() { "all".to_string() } else { s.tab.clone() },
                s.local.clone(),
                s.external.clone(),
                s.ext_failed,
                s.albums.clone(),
                s.suggest.clone(),
            )
        };
        g.set_tab(tab.clone().into());
        if !g.get_searching() {
            return;
        }
        if tab == "videos" {
            return self.search_render_videos();
        }
        let from = Some(Route { page: "search".into(), arg: q.clone() });
        let label = format!("«{q}»");
        // Songs here: the library's hits, then the catalog's from YouTube Music.
        let mut seen = HashSet::new();
        let mut songs: Vec<Track> = vec![];
        for t in local.iter().flatten().chain(external.iter().flat_map(|d| d.db.iter())) {
            if seen.insert(t.video_id.clone()) {
                songs.push(t.clone());
            }
        }
        let remote: Vec<Track> = external.iter().flat_map(|d| d.external.iter()).filter(|e| !seen.contains(&e.video_id)).cloned().collect();
        // Artists: weighted by songs here (2) and on YouTube Music (1); the
        // ones named like the search first.
        let mut by: HashMap<String, (String, usize)> = HashMap::new();
        let mut order = vec![];
        for (t, w) in songs.iter().map(|t| (t, 2)).chain(remote.iter().map(|t| (t, 1))) {
            for name in split_artists(&t.artist) {
                let k = norm(&name);
                match by.get_mut(&k) {
                    Some(h) => h.1 += w,
                    None => {
                        order.push(k.clone());
                        by.insert(k, (name, w));
                    }
                }
            }
        }
        let nq = norm(&q);
        let mut artists: Vec<(String, usize)> = order.into_iter().filter_map(|k| by.remove(&k)).collect();
        artists.sort_by(|a, b| {
            let am = norm(&a.0).contains(&nq);
            let bm = norm(&b.0).contains(&nq);
            bm.cmp(&am).then(b.1.cmp(&a.1))
        });
        let loading = local.is_none() && external.is_none() && !ext_failed;
        g.set_loading(loading);
        let albums_list = albums.clone().unwrap_or_default();
        let empty = local.is_some() && (external.is_some() || ext_failed) && songs.is_empty() && remote.is_empty() && albums_list.is_empty();
        g.set_notice(SharedString::default());
        g.set_notice_hint(SharedString::default());
        g.set_notice_error(false);
        if empty && tab == "all" {
            g.set_notice(self.tp("search.noResults", &[("q", &q)]).into());
            g.set_notice_hint(self.t("search.noResultsHint").into());
        }
        if tab == "songs" && local.is_some() && external.is_some() && songs.is_empty() && remote.is_empty() {
            g.set_notice(self.tp("search.noResults", &[("q", &q)]).into());
        }
        self.search.borrow_mut().songs = songs.clone();

        // top result
        let top_artist = artists.first().filter(|a| norm(&a.0) == nq).cloned();
        g.set_has_top(top_artist.is_some() || !songs.is_empty() || !remote.is_empty());
        if let Some((name, _)) = &top_artist {
            g.set_top(self.artist_card(name, String::new()));
            g.set_top_tag(self.t("search.artistLabel").into());
            self.want_artist_photos(vec![name.clone()]);
        } else if let Some(t) = songs.first().or(remote.first()) {
            let mut c = self.track_card(t, None);
            c.kind = "album".into();
            g.set_top(c);
            g.set_top_tag(self.t(if self.here(t).playable() { "search.song" } else { "track.preview" }).into());
        }
        self.search_sync_playing();

        let card_albums: Vec<(CardItem, Target)> = albums_list
            .iter()
            .map(|a| {
                let sub = if a.artist.is_empty() { self.t("entity.album") } else { a.artist.clone() };
                (
                    CardItem { kind: "album".into(), id: a.album_id.clone().into(), title: if a.title.is_empty() { "—".into() } else { a.title.clone().into() }, sub: sub.into(), cover: a.thumbnail.clone().into(), ..Default::default() },
                    Target::Album(a.album_id.clone()),
                )
            })
            .collect();
        g.set_albums_loading(albums.is_none());
        g.set_albums_list(ALBUMS.into());
        g.set_albums(self.set_cards(ALBUMS, vec![], card_albums, String::new(), from.clone()));
        if albums.is_some() && albums_list.is_empty() && tab == "albums" {
            g.set_notice(self.tp("search.noResults", &[("q", &q)]).into());
        }
        let limit = if tab == "artists" { 24 } else { 12 };
        let card_artists: Vec<(CardItem, Target)> = artists.iter().take(limit).map(|(n, _)| (self.artist_card(n, String::new()), Target::Artist(n.clone()))).collect();
        if tab == "artists" && artists.is_empty() && !loading {
            g.set_notice(self.tp("search.noResults", &[("q", &q)]).into());
        }
        self.want_artist_photos(artists.iter().take(limit).map(|a| a.0.clone()).collect());
        g.set_artists_list(ARTISTS.into());
        g.set_artists(self.set_cards(ARTISTS, vec![], card_artists, String::new(), from.clone()));

        // songs next to the top result: four, topped up from YouTube Music
        let (shown, remote_rest): (Vec<Track>, Vec<Track>) = if tab == "all" {
            let mut top: Vec<Track> = songs.iter().take(4).cloned().collect();
            let fill = 4usize.saturating_sub(songs.len().min(4));
            top.extend(remote.iter().take(fill).cloned());
            (top, remote.iter().skip(fill).take(8).cloned().collect())
        } else {
            (songs.clone(), remote.clone())
        };
        let items = self.coll_items(&shown, true);
        g.set_songs_count(items.len() as i32);
        g.set_songs_list(SONGS.into());
        // Results aren't one list: a YouTube Music one previews by itself,
        // and the queue goes on from it.
        let model = self.set_rows(SONGS, shown.clone(), items, label.clone(), from.clone());
        self.set_alone(SONGS);
        g.set_songs(model);
        let items = self.coll_items(&remote_rest, false);
        g.set_remote_list(REMOTE.into());
        g.set_remote(self.set_rows(REMOTE, remote_rest, items, label, from));
        self.set_alone(REMOTE);
        g.set_remote_loading(external.is_none() && !ext_failed);
        g.set_remote_failed(ext_failed);
        let alt: Vec<String> = suggest.unwrap_or_default().into_iter().filter(|s| norm(s) != nq).take(6).collect();
        g.set_suggestions(crate::lists::strings(&alt));
    }

    fn search_render_videos(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Srch>();
        let (q, videos, failed, more) = {
            let s = self.search.borrow();
            (s.q.clone(), s.videos.clone(), s.videos_failed, s.videos_next.is_some())
        };
        g.set_videos_more(more);
        g.set_loading(videos.is_none() && !failed);
        g.set_notice_hint(SharedString::default());
        g.set_notice_error(failed);
        let videos = videos.unwrap_or_default();
        g.set_notice(
            if failed {
                self.t("common.loadError")
            } else if videos.is_empty() {
                self.tp("search.noResults", &[("q", &q)])
            } else {
                String::new()
            }
            .into(),
        );
        let lang = self.lang();
        let tracks: Vec<Track> = videos
            .iter()
            .map(|v| Track {
                video_id: v.id.clone(),
                title: v.title.clone(),
                artist: v.channel.clone(),
                thumbnail_url: v.thumbnail.clone(),
                duration_sec: v.duration_seconds,
                source_url: v.url.clone(),
                no_keep: true,
                ..Default::default()
            })
            .collect();
        let items: Vec<VideoItem> = videos
            .iter()
            .map(|v| {
                let views = v.view_count.map(|n| self.tp("search.views", &[("n", &n.to_string()), ("count", &fmt::number(&lang, n))]));
                let sub = [Some(v.channel.clone()).filter(|c| !c.is_empty()), views].into_iter().flatten().collect::<Vec<_>>().join(" · ");
                let f = self.search.borrow().files.get(&v.id).cloned().unwrap_or_default();
                // left halfway: as on the videos zone
                let progress = self.videos.borrow().entry(&v.id).map_or(0.0, crate::watching::progress);
                VideoItem {
                    id: v.id.clone().into(),
                    title: v.title.clone().into(),
                    sub: sub.into(),
                    thumb: v.thumbnail.clone().into(),
                    duration: v.duration_seconds.map(fmt::duration).unwrap_or_default().into(),
                    progress,
                    dl: f.phase,
                    pct: f.pct,
                    dl_error: f.error.into(),
                }
            })
            .collect();
        self.search.borrow_mut().video_tracks = tracks;
        g.set_videos(ModelRc::new(VecModel::from(items)));
    }

    /// The top result's play key follows the player.
    pub fn search_sync_playing(&self) {
        let (key, playing) = match self.remote_state() {
            Some(st) => (st.track.map(|t| t.video_id), st.playing),
            None => {
                let p = self.player.borrow();
                (p.queue.current().map(|t| t.video_id.clone()), p.is_playing())
            }
        };
        let ui = self.ui();
        let g = ui.global::<Srch>();
        let top = g.get_top();
        g.set_top_playing(playing && key.as_deref() == Some(top.id.as_str()) && top.kind != "artist");
    }

    /// A preview got into the catalog: the top result says so if it's that one.
    pub fn search_landed(&self, video_id: &str) {
        let ui = self.ui();
        let g = ui.global::<Srch>();
        let top = g.get_top();
        if top.id == video_id && top.kind != "artist" {
            g.set_top_tag(self.t("search.song").into());
        }
    }

    /// The top result's card: an artist opens; a song doesn't (its button plays it).
    fn search_top_open(self: &Rc<Self>) {
        let top = self.ui().global::<Srch>().get_top();
        if top.kind == "artist" {
            self.go("artist", &top.id);
        }
    }

    fn search_top_play(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Srch>();
        let top = g.get_top();
        if top.kind == "artist" {
            return;
        }
        if g.get_top_playing() {
            return self.player_cmd(PlayerCmd::Toggle);
        }
        let (q, songs) = {
            let s = self.search.borrow();
            (s.q.clone(), s.songs.clone())
        };
        self.remember_search(&q);
        let from = Some(Route { page: "search".into(), arg: q.clone() });
        if songs.first().map(|t| t.video_id.as_str()) == Some(top.id.as_str()) {
            self.player_cmd(PlayerCmd::load(songs, 0, format!("«{q}»"), from));
        } else {
            let t = self.search.borrow().external.as_ref().and_then(|d| d.external.iter().find(|e| e.video_id == top.id.as_str()).cloned());
            if let Some(t) = t {
                self.player_cmd(PlayerCmd::load(vec![t], 0, String::new(), None));
            }
        }
    }

    /// The video as a file on the computer: the server downloads it (its
    /// "video" preset, an MP4) and it's saved where the person picks, as
    /// from the link panel.
    pub(crate) fn download_video(self: &Rc<Self>, t: &Track) {
        let id = t.video_id.clone();
        let f = self.search.borrow().files.get(&id).cloned().unwrap_or_default();
        if matches!(f.phase, 1 | 2) {
            return;
        }
        if let Some(name) = f.unsaved {
            return self.video_save(id, f.job, name);
        }
        self.set_video_file(&id, VideoFile { phase: 1, ..Default::default() });
        self.search.borrow_mut().file_meta.insert(id.clone(), t.clone());
        let url = if t.source_url.is_empty() { format!("https://www.youtube.com/watch?v={id}") } else { t.source_url.clone() };
        let api = self.api();
        // ext and resolution are what the Downloads page shows for it
        let body = json!({ "url": url, "format_code": "video", "ext": "mp4", "resolution": "MP4" });
        self.fetch(async move { api.post::<Value>("/api/download", body).await }, move |app, r| {
            match r.map(|v| v.get("job_id").and_then(Value::as_str).unwrap_or_default().to_string()) {
                Ok(job) if !job.is_empty() => {
                    app.set_video_file(&id, VideoFile { phase: 1, job: job.clone(), ..Default::default() });
                    app.video_follow(id, job, 0);
                    // the count of running downloads in the nav
                    app.poll_jobs();
                }
                Ok(_) => app.video_failed(&id, String::new()),
                Err(e) => {
                    let error = e.words(&app.lang(), app.t("track.downloadFailed"));
                    app.video_failed(&id, error.clone());
                    app.toast_error(&error);
                    if e.offline() || e.unavailable() {
                        app.set_offline(true);
                    }
                }
            }
        });
    }

    /// Follow the video's job on its progress socket until the server has
    /// the file, then save it.
    fn video_follow(self: &Rc<Self>, id: String, job: String, attempt: u32) {
        let (task, mut rx) = self.job_socket(&job);
        let weak = Rc::downgrade(self);
        let _ = slint::spawn_local(async move {
            let mut end = FileEv::Lost;
            // live progress came: a drop after it starts the count over
            let mut live = false;
            while let Some(ev) = rx.recv().await {
                let Some(app) = weak.upgrade() else { break };
                match file_event(&ev) {
                    FileEv::Pct(pct) => {
                        live |= ev.get("type").and_then(Value::as_str) == Some("progress");
                        app.video_progress(&id, pct);
                    }
                    FileEv::Other => {}
                    e => {
                        end = e;
                        break;
                    }
                }
            }
            task.abort();
            let Some(app) = weak.upgrade() else { return };
            match end {
                FileEv::Done(Some(name)) => app.video_save(id, job, name),
                FileEv::Done(None) => app.video_failed(&id, String::new()),
                FileEv::Failed(msg) => app.video_failed(&id, msg),
                // from the Downloads page
                FileEv::Cancelled => app.set_video_file(&id, VideoFile::default()),
                _ => {
                    let attempt = if live { 0 } else { attempt + 1 };
                    if attempt > FOLLOW_RETRIES {
                        let msg = app.t("capture.lostConnection");
                        return app.video_failed(&id, msg);
                    }
                    let weak = Rc::downgrade(&app);
                    slint::Timer::single_shot(Duration::from_millis(FOLLOW_RETRY_MS), move || {
                        if let Some(app) = weak.upgrade() {
                            app.video_follow(id, job, attempt);
                        }
                    });
                }
            }
        });
    }

    fn video_progress(self: &Rc<Self>, id: &str, pct: i32) {
        let f = self.search.borrow().files.get(id).cloned();
        if let Some(f) = f.filter(|f| f.phase == 1 && f.pct != pct) {
            self.set_video_file(id, VideoFile { pct, ..f });
        }
    }

    /// The server has the file: where to keep it, then fetch it there.
    fn video_save(self: &Rc<Self>, id: String, job: String, name: String) {
        self.set_video_file(&id, VideoFile { phase: 1, pct: 100, job: job.clone(), ..Default::default() });
        self.fetch(crate::pages::capture::save_job_file(self.api(), job.clone(), name.clone()), move |app, r| match r {
            Ok(Some(path)) => {
                app.set_video_file(&id, VideoFile { phase: 2, pct: 100, job, ..Default::default() });
                let t = app.search.borrow().file_meta.get(&id).cloned().unwrap_or_default();
                let meta = VideoMeta { video_id: id, title: t.title, channel: t.artist, thumbnail: t.thumbnail_url, duration_sec: t.duration_sec };
                app.video_saved(meta, &path);
            }
            Ok(None) => app.set_video_file(&id, VideoFile { job, unsaved: Some(name), ..Default::default() }),
            Err(e) => {
                let msg = format!("{}: {}", app.t("capture.saveFailed"), e.message);
                app.video_failed(&id, msg);
            }
        });
    }

    fn video_failed(self: &Rc<Self>, id: &str, msg: String) {
        let error = if msg.is_empty() { self.t("track.downloadFailed") } else { msg };
        self.set_video_file(id, VideoFile { phase: 3, error, ..Default::default() });
    }

    /// Keep how the video's download goes, and show it on its row if the
    /// row is on screen (here, or on a video's page).
    fn set_video_file(self: &Rc<Self>, id: &str, f: VideoFile) {
        let (phase, pct, error) = (f.phase, f.pct, SharedString::from(f.error.as_str()));
        self.search.borrow_mut().files.insert(id.to_string(), f);
        let rows = self.ui().global::<Srch>().get_videos();
        for i in 0..rows.row_count() {
            if let Some(mut v) = rows.row_data(i).filter(|v| v.id == id) {
                v.dl = phase;
                v.pct = pct;
                v.dl_error = error.clone();
                rows.set_row_data(i, v);
            }
        }
        self.watch_file_changed(id, phase, pct, &error);
    }

    /// How a video's file goes: its phase (0 idle, 1 working, 2 saved, 3
    /// failed), percent and error.
    pub(crate) fn video_file(&self, id: &str) -> (i32, i32, String) {
        let f = self.search.borrow().files.get(id).cloned().unwrap_or_default();
        (f.phase, f.pct, f.error)
    }
}

#[cfg(test)]
mod tests {
    use super::{file_event, FileEv};
    use serde_json::json;

    #[test]
    fn a_video_jobs_events_read_for_its_row() {
        let snap = |status: &str, pct: f64| json!({ "type": "snapshot", "job": { "id": "j", "status": status, "progress_pct": pct, "error_message": "gone" } });
        assert_eq!(file_event(&snap("downloading", 41.6)), FileEv::Pct(42));
        // the name comes in the `done` right after
        assert_eq!(file_event(&snap("done", 100.0)), FileEv::Pct(100));
        assert_eq!(file_event(&snap("interrupted", 10.0)), FileEv::Failed("gone".into()));
        assert_eq!(file_event(&snap("cancelled", 10.0)), FileEv::Cancelled);
        assert_eq!(file_event(&json!({ "type": "progress", "value": 7.2 })), FileEv::Pct(7));
        assert_eq!(file_event(&json!({ "type": "status", "value": "merging" })), FileEv::Other);
        assert_eq!(file_event(&json!({ "type": "done", "filename": "A video.mp4" })), FileEv::Done(Some("A video.mp4".into())));
        assert_eq!(file_event(&json!({ "type": "done", "filename": null, "imported": 1 })), FileEv::Done(None));
        assert_eq!(file_event(&json!({ "type": "error", "message": "nope" })), FileEv::Failed("nope".into()));
        assert_eq!(file_event(&json!({ "type": crate::downloads::SOCKET_LOST })), FileEv::Lost);
    }
}
