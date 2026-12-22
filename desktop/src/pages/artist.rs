//! An artist as on the web (ArtistPage.tsx): their most played songs on
//! YouTube Music, from the catalog when it has them and as previews when it
//! doesn't, the rest of what the catalog has by them, their releases and the
//! artists their fans also like. Play queues the popular songs, then the
//! rest; once it runs out the player keeps to the artist.

use crate::app::{App, Route};
use crate::lists::{MenuOpts, Plays, Target};
use crate::menu::split_artists;
use crate::model::{ArtistRelease, ArtistView, Items, Track};
use crate::pages::collection::fold;
use crate::*;
use slint::{ComponentHandle, ModelRc, SharedString};
use std::collections::HashSet;
use std::rc::Rc;

/// Popular songs shown before "See more"; the server sends up to 10.
const POPULAR: usize = 5;
/// Catalog songs shown before "See all".
const CATALOG: usize = 10;

pub const POP_LIST: &str = "artist-popular";
pub const CAT_LIST: &str = "artist-catalog";
const DISC_LIST: &str = "artist-releases";
const REL_LIST: &str = "artist-related";
const KINDS: [&str; 2] = ["albums", "singles"];

/// The whole list behind a release shelf, asked for on "See all".
#[derive(Clone, Default)]
pub enum Full {
    #[default]
    Unasked,
    Loading,
    Failed,
    Got(Vec<ArtistRelease>),
}

#[derive(Default, Clone)]
pub struct ArtistState {
    /// As the route names them, and their channel when it says it.
    pub name: String,
    pub id: Option<String>,
    pub page: Option<ArtistView>,
    pub failed: bool,
    /// It failed for want of a connection.
    pub offline: bool,
    pub more_popular: bool,
    pub all_catalog: bool,
    /// The discography tab picked (an index of KINDS), and "See all" on each.
    pub kind: usize,
    pub see_all: [bool; 2],
    pub full: [Full; 2],
}

impl ArtistState {
    /// The channel the page found them under, or the route's.
    pub fn channel(&self) -> Option<String> {
        self.page.as_ref().and_then(|p| p.id.clone()).or_else(|| self.id.clone())
    }
}

/// An artist's route argument: the name, and after a line break their
/// YouTube Music channel when it's known (a related artist).
pub fn artist_arg(name: &str, id: Option<&str>) -> String {
    match id.filter(|i| !i.is_empty()) {
        Some(id) => format!("{name}\n{id}"),
        None => name.to_string(),
    }
}

fn parse_arg(arg: &str) -> (String, Option<String>) {
    match arg.split_once('\n') {
        Some((name, id)) if !id.is_empty() => (name.to_string(), Some(id.to_string())),
        Some((name, _)) => (name.to_string(), None),
        None => (arg.to_string(), None),
    }
}

/// What the page lays out, from the server's answer (or, without one, the
/// liked songs by them; with no connection, those saved here).
struct Laid {
    title: String,
    popular: Vec<Track>,
    rest: Vec<Track>,
    queue: Vec<Track>,
    /// popular songs not downloaded yet
    missing: Vec<Track>,
}

fn lay(st: &ArtistState, lib: Option<&Vec<Track>>, saved: &[Track]) -> Laid {
    let popular: Vec<Track> = st.page.iter().flat_map(|p| &p.top).map(|s| s.db.clone().unwrap_or_else(|| s.song.clone())).collect();
    let missing: Vec<Track> = st.page.iter().flat_map(|p| &p.top).filter(|s| s.db.is_none()).map(|s| s.song.clone()).collect();
    let rest: Vec<Track> = match &st.page {
        Some(p) => p.catalog.clone(),
        None if st.failed => {
            let key = fold(&st.name).trim().to_string();
            let mut seen = HashSet::new();
            let from: &[Track] = match lib {
                Some(l) if !st.offline => l,
                _ => saved,
            };
            from.iter()
                .filter(|t| split_artists(&t.artist).iter().any(|a| fold(a).trim() == key) && seen.insert(t.video_id.clone()))
                .cloned()
                .collect()
        }
        None => vec![],
    };
    let queue = popular.iter().chain(&rest).cloned().collect();
    let title = st.page.as_ref().map(|p| p.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| st.name.clone());
    Laid { title, popular, rest, queue, missing }
}

impl App {
    pub fn wire_artist(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Art>();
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
        on!(on_more_popular, |app| app.artist_toggle(|a| a.more_popular = !a.more_popular));
        on!(on_more_catalog, |app| app.artist_toggle(|a| a.all_catalog = !a.all_catalog));
        on!(on_pick_kind, |app, i| app.artist_pick_kind(i as usize));
        on!(on_see_all, |app| app.artist_see_all());
        on!(on_retry, |app| app.reload_page());
        on!(on_retry_all, |app| app.artist_retry_all());
    }

    pub fn load_artist(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        let (name, id) = parse_arg(&route.arg);
        self.coll.borrow_mut().artist = Some(ArtistState { name: name.clone(), id: id.clone(), ..Default::default() });
        {
            let ui = self.ui();
            let g = ui.global::<Coll>();
            g.set_kicker(self.t("entity.artist").into());
            g.set_accent("hot".into());
            let a = ui.global::<Art>();
            a.set_popular(ModelRc::default());
            a.set_catalog(ModelRc::default());
            a.set_cat_count(0);
            a.set_releases(ModelRc::default());
            a.set_related(ModelRc::default());
            a.set_kinds(ModelRc::default());
            a.set_note(SharedString::default());
        }
        self.artist_render();
        let api = self.api();
        let need_lib = self.library.borrow().is_none();
        let path = format!("/api/artists/page?name={}{}", api::enc(&name), id.as_deref().map(|i| format!("&id={}", api::enc(i))).unwrap_or_default());
        self.fetch(
            async move {
                let lib = async {
                    if need_lib {
                        api.library().await.ok().map(|l: Items<Track>| l.items)
                    } else {
                        None
                    }
                };
                let (page, lib) = tokio::join!(api.get::<ArtistView>(&path), lib);
                Ok((page, lib))
            },
            move |app, r: api::Result<_>| {
                if !app.coll_current(gen) {
                    return;
                }
                let Ok((page, lib)) = r else { return };
                if let Some(items) = lib {
                    *app.liked.borrow_mut() = items.iter().map(crate::lists::key).collect();
                    *app.library.borrow_mut() = Some(items);
                }
                if let Err(e) = &page {
                    if e.status == 401 {
                        app.api_error(e);
                    }
                }
                let failed = page.is_err();
                let offline = page.as_ref().err().is_some_and(|e| e.offline() || e.unavailable());
                if let Some(a) = app.coll.borrow_mut().artist.as_mut() {
                    a.failed = failed;
                    a.offline = offline;
                    a.page = page.ok();
                }
                // the page brings the photo; without it, the name looks it up
                let have = app.artist_photos.borrow().get(&name).is_some_and(|p| p.is_some());
                if failed && !have {
                    app.want_artist_photos(vec![name]);
                }
                app.artist_render();
            },
        );
    }

    fn artist_toggle(self: &Rc<Self>, f: impl FnOnce(&mut ArtistState)) {
        if let Some(a) = self.coll.borrow_mut().artist.as_mut() {
            f(a);
        }
        self.artist_render();
    }

    fn artist_pick_kind(self: &Rc<Self>, i: usize) {
        // the tabs list only the kinds there are
        let kinds = self.coll.borrow().artist.as_ref().map(|a| shelf_kinds(a.page.as_ref())).unwrap_or_default();
        if let Some(k) = kinds.get(i).copied() {
            self.artist_toggle(|a| a.kind = k);
        }
    }

    fn artist_see_all(self: &Rc<Self>) {
        let Some(shelf) = self.coll.borrow().artist.as_ref().and_then(shelf_of) else { return };
        self.artist_toggle(|a| a.see_all[shelf] = !a.see_all[shelf]);
    }

    fn artist_retry_all(self: &Rc<Self>) {
        let Some(shelf) = self.coll.borrow().artist.as_ref().and_then(shelf_of) else { return };
        self.artist_toggle(|a| a.full[shelf] = Full::Unasked);
    }

    /// Ask for every release of a kind, once "See all" wants it.
    fn artist_fetch_all(self: &Rc<Self>, id: String, shelf: usize) {
        let gen = self.coll.borrow().gen;
        if let Some(a) = self.coll.borrow_mut().artist.as_mut() {
            a.full[shelf] = Full::Loading;
        }
        let api = self.api();
        let path = format!("/api/artists/discography?id={}&kind={}", api::enc(&id), KINDS[shelf]);
        self.fetch(async move { api.get::<Items<ArtistRelease>>(&path).await }, move |app, r| {
            if !app.coll_current(gen) {
                return;
            }
            if let Some(a) = app.coll.borrow_mut().artist.as_mut() {
                a.full[shelf] = match r {
                    Ok(d) => Full::Got(d.items),
                    Err(_) => Full::Failed,
                };
            }
            app.artist_render();
        });
    }

    /// A preview of theirs was kept: its row plays it from the catalog now.
    pub fn artist_landed(self: &Rc<Self>, video_id: &str, track: &Track) {
        let shown = {
            let mut c = self.coll.borrow_mut();
            let here = c.route.as_ref() == Some(&self.current());
            let Some(page) = c.artist.as_mut().and_then(|a| a.page.as_mut()) else { return };
            let mut hit = false;
            for s in page.top.iter_mut().filter(|s| s.db.is_none() && s.song.video_id == video_id) {
                s.db = Some(track.clone());
                hit = true;
            }
            hit && here
        };
        if shown {
            self.artist_render();
        }
    }

    fn release_card(&self, r: &ArtistRelease) -> (CardItem, Target) {
        let sub: Vec<String> = [r.year.clone(), if r.kind == "ep" { self.t("artist.ep") } else { String::new() }].into_iter().filter(|s| !s.is_empty()).collect();
        (
            CardItem {
                kind: "album".into(),
                id: r.album_id.clone().into(),
                title: if r.title.is_empty() { "—".into() } else { r.title.clone().into() },
                sub: sub.join(" · ").into(),
                cover: r.thumbnail.clone().into(),
                ..Default::default()
            },
            Target::Album(r.album_id.clone()),
        )
    }

    pub fn artist_render(self: &Rc<Self>) {
        let Some(st) = self.coll.borrow().artist.clone() else { return };
        let lib = self.library.borrow().clone();
        let saved = if st.failed { self.offline_saved_tracks() } else { vec![] };
        let laid = lay(&st, lib.as_ref(), &saved);
        let loading = st.page.is_none() && !st.failed;
        let channel = st.channel();
        let owned: HashSet<&str> = lib.iter().flatten().map(|x| x.video_id.as_str()).collect();
        let locals: Vec<&Track> = laid.queue.iter().filter(|t| t.playable()).collect();
        let liked = locals.iter().filter(|x| owned.contains(x.video_id.as_str())).count();
        let ytm = st.page.as_ref().map(|p| p.ytm.as_str()).unwrap_or("");
        let ytm_failed = st.failed || ytm == "failed";
        let kinds = shelf_kinds(st.page.as_ref());
        let photo = self.artist_photos.borrow().get(&st.name).cloned().flatten().unwrap_or_default();
        let image = st.page.as_ref().map(|p| p.image.clone()).filter(|i| !i.is_empty()).unwrap_or(photo);

        let ui = self.ui();
        let g = ui.global::<Coll>();
        let a = ui.global::<Art>();
        g.set_title(laid.title.clone().into());
        g.set_art(CardItem { kind: "artist".into(), cover: image.into(), label: laid.title.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default().into(), ..Default::default() });
        g.set_loading(false);
        a.set_loading(loading);
        let mut meta = vec![];
        if !locals.is_empty() {
            meta.push(self.tp("common.tracks", &[("n", &locals.len().to_string())]));
        }
        if liked > 0 {
            meta.push(self.tp("artist.liked", &[("n", &liked.to_string())]));
        }
        g.set_meta(crate::lists::strings(&meta));
        g.set_can_play(!laid.queue.is_empty());
        g.set_preview(locals.is_empty());
        g.set_count((laid.queue.len()) as i32);
        g.set_radio_seed(locals.first().map(|t| t.video_id.clone()).or_else(|| laid.queue.first().map(|t| t.video_id.clone())).unwrap_or_default().into());
        a.set_note(if ytm_failed { self.t("search.ytmFailed") } else if ytm == "unknown" { self.t("artist.notOnYtm") } else { String::new() }.into());
        a.set_note_retry(ytm_failed);
        let empty = !loading && laid.queue.is_empty() && kinds.is_empty();
        a.set_empty(empty);
        a.set_empty_error(empty && ytm_failed);
        a.set_empty_title(if ytm_failed { self.t("common.loadError") } else { self.tp("artist.notFound", &[("name", &laid.title)]) }.into());
        a.set_empty_hint(self.t(if ytm_failed { "search.ytmFailed" } else { "artist.notFoundHint" }).into());

        let menu = MenuOpts { hide_artist: Some(laid.title.clone()), ..Default::default() };
        let from = self.coll.borrow().route.clone();
        {
            let mut c = self.coll.borrow_mut();
            c.label = laid.title.clone();
            c.queue = Some(laid.queue.clone());
            c.tracks = vec![];
            c.shown = laid.queue.clone();
            c.menu = menu.clone();
            c.rest = laid.missing.clone();
        }
        let plays = |offset| Plays { queue: laid.queue.clone(), offset, artist_id: channel.clone(), ..Default::default() };

        let pop: Vec<Track> = if st.more_popular { laid.popular.clone() } else { laid.popular.iter().take(POPULAR).cloned().collect() };
        let items = self.coll_items(&pop, true);
        a.set_pop_list(POP_LIST.into());
        a.set_popular(self.set_rows(POP_LIST, pop, items, laid.title.clone(), from.clone()));
        self.set_menu(POP_LIST, menu.clone());
        self.set_plays(POP_LIST, plays(0));
        a.set_pop_more(if laid.popular.len() > POPULAR { self.t(if st.more_popular { "common.showLess" } else { "common.showMore" }) } else { String::new() }.into());

        let rest: Vec<Track> = if st.all_catalog { laid.rest.clone() } else { laid.rest.iter().take(CATALOG).cloned().collect() };
        let items = self.coll_items(&rest, true);
        a.set_cat_list(CAT_LIST.into());
        a.set_cat_count(items.len() as i32);
        a.set_catalog(self.set_long_rows(CAT_LIST, rest, items, laid.title.clone(), from.clone(), menu.clone()));
        self.set_plays(CAT_LIST, plays(laid.popular.len()));
        a.set_cat_more(if laid.rest.len() > CATALOG {
            if st.all_catalog { self.t("common.showLess") } else { self.tp("explore.seeAll", &[("n", &laid.rest.len().to_string())]) }
        } else {
            String::new()
        }
        .into());

        // Discography: a shelf of the kind picked, the whole list on "See all".
        let shelf = shelf_of(&st);
        a.set_kinds(crate::lists::strings(&if kinds.len() > 1 {
            kinds.iter().map(|k| self.t(if *k == 0 { "artist.albums" } else { "artist.singles" })).collect::<Vec<_>>()
        } else {
            vec![]
        }));
        a.set_kind(shelf.and_then(|s| kinds.iter().position(|k| *k == s)).unwrap_or(0) as i32);
        a.set_disc(shelf.is_some());
        let has_more = shelf.is_some_and(|s| channel.is_some() && st.page.as_ref().is_some_and(|p| if s == 0 { p.more.albums } else { p.more.singles }));
        let show_all = has_more && shelf.is_some_and(|s| st.see_all[s]);
        a.set_disc_more(if has_more { self.t(if show_all { "common.showLess" } else { "common.seeAll" }) } else { String::new() }.into());
        let full = shelf.map(|s| st.full[s].clone()).unwrap_or_default();
        if let (true, Some(s), Full::Unasked, Some(id)) = (show_all, shelf, &full, channel.clone()) {
            self.artist_fetch_all(id, s);
            return self.artist_render();
        }
        a.set_disc_loading(show_all && matches!(full, Full::Loading));
        a.set_disc_failed(show_all && matches!(full, Full::Failed));
        let grid = show_all && matches!(full, Full::Got(_));
        a.set_disc_grid(grid);
        let releases: Vec<ArtistRelease> = match (&full, shelf, &st.page) {
            (Full::Got(all), Some(_), _) if grid => all.clone(),
            (_, Some(s), Some(p)) => if s == 0 { p.albums.clone() } else { p.singles.clone() },
            _ => vec![],
        };
        let cards: Vec<(CardItem, Target)> = releases.iter().map(|r| self.release_card(r)).collect();
        a.set_disc_list(DISC_LIST.into());
        a.set_releases(self.set_cards(DISC_LIST, vec![], cards, laid.title.clone(), from.clone()));

        let related: Vec<(CardItem, Target)> = st
            .page
            .iter()
            .flat_map(|p| &p.related)
            .map(|r| {
                let mut card = self.artist_card(&r.name, String::new());
                if !r.image.is_empty() {
                    card.cover = r.image.clone().into();
                }
                (card, Target::Artist(artist_arg(&r.name, Some(&r.id))))
            })
            .collect();
        a.set_rel_list(REL_LIST.into());
        a.set_related(self.set_cards(REL_LIST, vec![], related, laid.title.clone(), from));

        self.coll_rest_text();
        self.coll_sync_playing();
    }
}

/// The release kinds the artist has any of (indices of KINDS).
fn shelf_kinds(page: Option<&ArtistView>) -> Vec<usize> {
    let Some(p) = page else { return vec![] };
    [(0, !p.albums.is_empty()), (1, !p.singles.is_empty())].into_iter().filter(|(_, any)| *any).map(|(k, _)| k).collect()
}

/// The shelf on screen: the tab picked, or the first kind there is.
fn shelf_of(st: &ArtistState) -> Option<usize> {
    let kinds = shelf_kinds(st.page.as_ref());
    if kinds.contains(&st.kind) { Some(st.kind) } else { kinds.first().copied() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ArtistSong;

    fn track(id: &str, playable: bool) -> Track {
        Track { video_id: id.into(), codec: if playable { "mp3".into() } else { String::new() }, bitrate: if playable { "320".into() } else { String::new() }, ..Default::default() }
    }

    #[test]
    fn the_route_carries_the_channel_when_known() {
        assert_eq!(artist_arg("Rels B", None), "Rels B");
        assert_eq!(artist_arg("Rels B", Some("")), "Rels B");
        assert_eq!(parse_arg(&artist_arg("Rels B", Some("UC1"))), ("Rels B".into(), Some("UC1".into())));
        assert_eq!(parse_arg("Rels B"), ("Rels B".into(), None));
    }

    #[test]
    fn popular_songs_play_from_the_catalog_or_as_previews_then_the_rest() {
        let page = ArtistView {
            name: "Glass Harbor".into(),
            top: vec![
                ArtistSong { song: track("a", false), db: Some(track("a", true)) },
                ArtistSong { song: track("b", false), db: None },
            ],
            catalog: vec![track("c", true)],
            ..Default::default()
        };
        let st = ArtistState { name: "glass harbor".into(), page: Some(page), ..Default::default() };
        let laid = lay(&st, None, &[]);
        assert_eq!(laid.title, "Glass Harbor");
        let ids: Vec<(&str, bool)> = laid.queue.iter().map(|t| (t.video_id.as_str(), t.playable())).collect();
        assert_eq!(ids, [("a", true), ("b", false), ("c", true)]);
        assert_eq!(laid.missing.iter().map(|t| t.video_id.as_str()).collect::<Vec<_>>(), ["b"]);
    }

    #[test]
    fn without_an_answer_the_liked_songs_by_them_play() {
        let mut mine = track("x", true);
        mine.artist = "Glass Harbor, Someone".into();
        let mut other = track("y", true);
        other.artist = "Someone".into();
        let lib = vec![mine, other];
        let st = ArtistState { name: "Glass Harbor".into(), failed: true, ..Default::default() };
        assert_eq!(lay(&st, Some(&lib), &[]).queue.iter().map(|t| t.video_id.as_str()).collect::<Vec<_>>(), ["x"]);
        // still asking: nothing yet
        let st = ArtistState { name: "Glass Harbor".into(), ..Default::default() };
        assert!(lay(&st, Some(&lib), &[]).queue.is_empty());
    }

    #[test]
    fn with_no_connection_the_songs_saved_here_by_them_play() {
        let mut liked = track("x", true);
        liked.artist = "Glass Harbor".into();
        let mut saved = track("s", true);
        saved.artist = "Someone, glass harbor".into();
        let mut other = track("o", true);
        other.artist = "Someone".into();
        let saved = vec![saved, other];
        let offline = ArtistState { name: "Glass Harbor".into(), failed: true, offline: true, ..Default::default() };
        let ids = |l: Laid| l.queue.iter().map(|t| t.video_id.clone()).collect::<Vec<_>>();
        // the library may be known from before: what plays now is what's saved
        assert_eq!(ids(lay(&offline, Some(&vec![liked.clone()]), &saved)), ["s"]);
        assert_eq!(ids(lay(&offline, None, &saved)), ["s"]);
        // the server failed, the library is there: as before
        let failed = ArtistState { offline: false, ..offline };
        assert_eq!(ids(lay(&failed, Some(&vec![liked]), &saved)), ["x"]);
    }

    #[test]
    fn the_shelf_is_the_tab_picked_or_the_first_kind_there_is() {
        let rel = ArtistRelease { album_id: "MPREb_1".into(), ..Default::default() };
        let page = ArtistView { singles: vec![rel.clone()], ..Default::default() };
        let mut st = ArtistState { page: Some(page), ..Default::default() };
        assert_eq!(shelf_of(&st), Some(1));
        st.page.as_mut().unwrap().albums = vec![rel];
        assert_eq!(shelf_of(&st), Some(0));
        st.kind = 1;
        assert_eq!(shelf_of(&st), Some(1));
        assert_eq!(shelf_of(&ArtistState::default()), None);
    }
}
