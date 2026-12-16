//! An artist, built here as on the web: the catalog's songs credited to
//! them, their YouTube Music results not here yet, and their albums.

use crate::app::{App, Route};
use crate::lists::{MenuOpts, Target};
use crate::menu::split_artists;
use crate::model::{AlbumCard, Discover, Track};
use crate::pages::collection::{fold, LIST, REMOTE};
use crate::*;
use serde::Deserialize;
use slint::{ComponentHandle, SharedString};
use std::collections::HashSet;
use std::rc::Rc;

pub const CARDS: &str = "coll-cards";

#[derive(Default, Clone)]
pub struct ArtistState {
    pub name: String,
    pub local: Option<Vec<Track>>,
    pub external: Option<Vec<Track>>,
    pub albums: Option<Vec<AlbumCard>>,
    pub expanded: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Albums {
    albums: Vec<AlbumCard>,
}

impl App {
    pub fn load_artist(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        let name = route.arg.clone();
        self.coll.borrow_mut().artist = Some(ArtistState { name: name.clone(), ..Default::default() });
        let photo = self.artist_photos.borrow().get(&name).cloned().flatten().unwrap_or_default();
        {
            let ui = self.ui();
            let g = ui.global::<Coll>();
            g.set_kicker(self.t("entity.artist").into());
            g.set_title(name.clone().into());
            g.set_accent("hot".into());
            g.set_art(CardItem { kind: "artist".into(), cover: photo.clone().into(), ..Default::default() });
            g.set_rows_title(self.t("artist.popular").into());
            g.set_cards_title(self.t("artist.albums").into());
            g.set_cards_list(CARDS.into());
            g.set_cards_loading(true);
            g.set_remote_loading(true);
            g.set_remote_title(self.t("artist.more").into());
            g.set_remote_note(self.t("search.searchingYtm").into());
            g.set_empty_artist(true);
        }
        let q = api::enc(&name);
        // Songs here: the library and the catalog.
        let api = self.api();
        let need_lib = self.library.borrow().is_none();
        let path = format!("/api/catalog/discover?q={q}&scope=local&limit=100");
        self.fetch(
            async move {
                let lib = if need_lib { api.library().await.ok().map(|l| l.items) } else { None };
                let d = api.get::<Discover>(&path).await.map(|d| d.db).unwrap_or_default();
                Ok((lib, d))
            },
            move |app, r: Result<_, api::ApiError>| {
                if !app.coll_current(gen) {
                    return;
                }
                let Ok((lib, db)) = r else { return };
                if let Some(items) = lib {
                    *app.liked.borrow_mut() = items.iter().map(crate::lists::key).collect();
                    *app.library.borrow_mut() = Some(items);
                }
                if let Some(a) = app.coll.borrow_mut().artist.as_mut() {
                    a.local = Some(db);
                }
                app.artist_render();
            },
        );
        let api = self.api();
        let path = format!("/api/catalog/discover?q={q}&scope=external&external_limit=25");
        self.fetch(async move { api.get::<Discover>(&path).await }, move |app, r| {
            if !app.coll_current(gen) {
                return;
            }
            if let Some(a) = app.coll.borrow_mut().artist.as_mut() {
                a.external = Some(r.map(|d| d.external).unwrap_or_default());
            }
            app.artist_render();
        });
        let api = self.api();
        let path = format!("/api/albums/search?q={q}&limit=12");
        self.fetch(async move { api.get::<Albums>(&path).await }, move |app, r| {
            if !app.coll_current(gen) {
                return;
            }
            if let Some(a) = app.coll.borrow_mut().artist.as_mut() {
                a.albums = Some(r.map(|d| d.albums).unwrap_or_default());
            }
            app.artist_render();
        });
        if photo.is_empty() {
            self.want_artist_photos(vec![name]);
        }
    }

    pub fn artist_expand(self: &Rc<Self>) {
        if let Some(a) = self.coll.borrow_mut().artist.as_mut() {
            a.expanded = !a.expanded;
        }
        self.artist_render();
    }

    pub fn artist_render(self: &Rc<Self>) {
        let Some(st) = self.coll.borrow().artist.clone() else { return };
        let key = fold(&st.name).trim().to_string();
        let credits = |artist: &str| split_artists(artist).iter().any(|a| fold(a).trim() == key);
        let lib = self.library.borrow().clone();
        let mut seen = HashSet::new();
        let mut tracks: Vec<Track> = vec![];
        for t in lib.iter().flatten().chain(st.local.iter().flatten()) {
            if credits(&t.artist) && seen.insert(t.video_id.clone()) {
                tracks.push(t.clone());
            }
        }
        let remote: Vec<Track> = st.external.iter().flatten().filter(|e| credits(&e.artist) && !seen.contains(&e.video_id)).cloned().collect();
        let albums: Vec<AlbumCard> = st.albums.iter().flatten().filter(|a| credits(&a.artist)).cloned().collect();
        let owned: HashSet<&str> = lib.iter().flatten().map(|x| x.video_id.as_str()).collect();
        let liked = tracks.iter().filter(|x| owned.contains(x.video_id.as_str())).count();

        let ui = self.ui();
        let g = ui.global::<Coll>();
        let loading = st.local.is_none() && lib.is_none();
        g.set_loading(loading);
        let mut meta = vec![];
        if !tracks.is_empty() {
            meta.push(self.tp("common.tracks", &[("n", &tracks.len().to_string())]));
        }
        if liked > 0 {
            meta.push(self.tp("artist.liked", &[("n", &liked.to_string())]));
        }
        g.set_meta(crate::lists::strings(&meta));
        g.set_meta_cool(if remote.is_empty() { SharedString::default() } else { self.tp("entity.missing", &[("n", &remote.len().to_string())]).into() });
        g.set_radio_seed(tracks.first().or(remote.first()).map(|t| t.video_id.clone()).unwrap_or_default().into());
        g.set_empty_title(self.tp("artist.notFound", &[("name", &st.name)]).into());
        g.set_empty_hint(self.t("artist.notFoundHint").into());

        let queue = if tracks.is_empty() { remote.clone() } else { tracks.clone() };
        let menu = MenuOpts { hide_artist: Some(st.name.clone()), ..Default::default() };
        let shown: Vec<Track> = if st.expanded { tracks.clone() } else { tracks.iter().take(10).cloned().collect() };
        {
            let mut c = self.coll.borrow_mut();
            c.label = st.name.clone();
            c.queue = Some(queue.clone());
            c.tracks = tracks.clone();
            c.shown = shown.clone();
            c.menu = menu.clone();
        }
        let from = self.coll.borrow().route.clone();
        let items = self.coll_items(&shown, true);
        let count = items.len();
        let model = self.set_long_rows(LIST, tracks.clone(), items, st.name.clone(), from.clone(), menu.clone());
        g.set_rows(model);
        g.set_count(count as i32);
        g.set_total(tracks.len() as i32);
        g.set_list(LIST.into());
        g.set_can_play(!queue.is_empty());
        g.set_preview(tracks.is_empty());
        g.set_rows_more(if tracks.len() > 10 {
            if st.expanded { self.t("common.showLess") } else { format!("{} ({})", self.t("common.seeAll"), tracks.len()) }
        } else {
            String::new()
        }
        .into());

        if st.albums.is_some() {
            let cards: Vec<(CardItem, Target)> = albums
                .iter()
                .map(|a| {
                    (
                        CardItem {
                            kind: "album".into(),
                            id: a.album_id.clone().into(),
                            title: if a.title.is_empty() { "—".into() } else { a.title.clone().into() },
                            sub: self.tp("common.tracks", &[("n", &a.track_count.to_string())]).into(),
                            cover: a.thumbnail.clone().into(),
                            ..Default::default()
                        },
                        Target::Album(a.album_id.clone()),
                    )
                })
                .collect();
            g.set_cards(self.set_cards(CARDS, vec![], cards, st.name.clone(), from.clone()));
            g.set_cards_loading(false);
        }
        if st.external.is_some() {
            g.set_remote_loading(false);
            self.coll_remote(remote, self.t("artist.more"), self.t("search.onYtmNote"));
            self.set_menu(REMOTE, menu);
            g.set_remote_numbered(false);
        }
        self.coll_rest_text();
        self.coll_sync_playing();
    }
}
