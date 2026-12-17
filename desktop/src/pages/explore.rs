//! A YouTube Music genre or mood: your songs in it, what's popular now, and
//! YouTube Music's playlists and albums.

use crate::app::{App, Route};
use crate::lists::Target;
use crate::model::{ExploreCard, ExploreDetail, Track};
use crate::pages::collection::{LIST, REMOTE};
use crate::*;
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};
use std::collections::HashSet;
use std::rc::Rc;

const FOLDED: usize = 8;

#[derive(Clone, Default)]
pub struct ExploreState {
    pub detail: ExploreDetail,
    pub open_lib: bool,
    pub open_now: bool,
}

impl App {
    /// YouTube Music names genres in the region's language; English is the fallback.
    pub fn explore_title(&self, c: &ExploreCard) -> String {
        if self.lang() == "en" && !c.title_en.is_empty() { c.title_en.clone() } else { c.title.clone() }
    }

    pub fn load_explore(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        self.ui().global::<Coll>().set_head_skeleton(2);
        let api = self.api();
        let path = format!("/api/explore/{}", api::enc(&route.arg));
        self.fetch(async move { api.get::<ExploreDetail>(&path).await }, move |app, r| {
            if !app.coll_current(gen) {
                return;
            }
            match r {
                Ok(d) => {
                    app.coll.borrow_mut().explore = Some(ExploreState { detail: d, ..Default::default() });
                    app.explore_render();
                }
                Err(e) if e.status == 404 => {
                    let ui = app.ui();
                    let g = ui.global::<Coll>();
                    g.set_loading(false);
                    g.set_error(app.t("common.notFound").into());
                }
                Err(e) => app.coll_failed(&e),
            }
        });
    }

    pub fn explore_expand(self: &Rc<Self>, now: bool) {
        if let Some(x) = self.coll.borrow_mut().explore.as_mut() {
            if now {
                x.open_now = !x.open_now;
            } else {
                x.open_lib = !x.open_lib;
            }
        }
        self.explore_render();
    }

    fn fold_text(&self, open: bool, shown: usize, total: usize) -> SharedString {
        if shown <= FOLDED {
            SharedString::default()
        } else if open {
            self.t("explore.showLess").into()
        } else if shown < total {
            self.t("common.seeAll").into()
        } else {
            self.tp("explore.seeAll", &[("n", &total.to_string())]).into()
        }
    }

    fn explore_render(self: &Rc<Self>) {
        let Some(st) = self.coll.borrow().explore.clone() else { return };
        let d = &st.detail;
        let cat = &d.category;
        let title = self.explore_title(cat);
        let mood = cat.kind == "mood";
        let lib: Vec<Track> = d.library.clone();
        let now: Vec<Track> = d.songs.iter().map(|s| s.catalog.as_deref().cloned().unwrap_or_else(|| s.clone())).collect();
        let queue = if lib.is_empty() { now.clone() } else { lib.clone() };

        // Your songs' covers, one per artist; YouTube Music's when you have few.
        let mut covers = vec![];
        let mut artists = HashSet::new();
        for x in &lib {
            if !x.thumbnail_url.is_empty() && artists.insert(x.artist.clone()) {
                covers.push(x.thumbnail_url.clone());
            }
        }
        if covers.len() < 4 {
            covers = d
                .albums
                .iter()
                .map(|a| a.thumbnail.clone())
                .chain(d.shelves.iter().flat_map(|s| s.playlists.iter().map(|p| p.thumbnail_url.clone())))
                .chain(d.songs.iter().map(|s| s.thumbnail_url.clone()))
                .filter(|u| !u.is_empty())
                .collect();
        }
        covers.truncate(4);

        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_loading(false);
        g.set_accent(if mood { "cool" } else { "violet" }.into());
        g.set_art(CardItem { kind: "playlist".into(), covers: crate::lists::strings(&covers), ..Default::default() });
        g.set_kicker(self.t(if mood { "entity.mood" } else { "entity.genre" }).into());
        g.set_title(title.clone().into());
        let meta = if d.library_total > 0 { vec![self.tp("explore.mine", &[("n", &d.library_total.to_string())])] } else { vec![] };
        g.set_meta(crate::lists::strings(&meta));
        g.set_can_play(!queue.is_empty());
        g.set_preview(lib.is_empty());
        g.set_empty_title(self.t("explore.empty").into());
        g.set_empty_plain(true);

        let from = self.coll.borrow().route.clone();
        {
            let mut c = self.coll.borrow_mut();
            c.label = title.clone();
            c.queue = Some(queue);
            c.tracks = lib.clone();
        }

        // your songs, folded
        let shown: Vec<Track> = if st.open_lib { lib.clone() } else { lib.iter().take(FOLDED).cloned().collect() };
        self.coll.borrow_mut().shown = shown.clone();
        let items = self.coll_items(&shown, true);
        let count = items.len();
        let model = self.set_long_rows(LIST, lib.clone(), items, title.clone(), from.clone(), Default::default());
        g.set_rows(model);
        g.set_count(count as i32);
        g.set_total(lib.len() as i32);
        g.set_list(LIST.into());
        g.set_numbered(false);
        g.set_rows_title(self.t("explore.fromLibrary").into());
        g.set_rows_more_top(true);
        g.set_rows_more(self.fold_text(st.open_lib, lib.len(), d.library_total.max(0) as usize));

        // popular now, numbered from one; a row plays it all, folded or not
        let now_shown: Vec<Track> = if st.open_now { now.clone() } else { now.iter().take(FOLDED).cloned().collect() };
        let items = self.coll_items(&now_shown, true);
        let model = self.set_rows(REMOTE, now.clone(), items, title.clone(), from.clone());
        self.coll.borrow_mut().remote = now.clone();
        g.set_remote_list(REMOTE.into());
        g.set_remote_rows(model);
        g.set_remote_title(self.t("explore.now").into());
        g.set_remote_note(self.t("explore.nowNote").into());
        g.set_remote_numbered(true);
        g.set_remote_from(0);
        g.set_remote_more(self.fold_text(st.open_now, now.len(), now.len()));

        // YouTube Music's playlists, then its albums
        let mut shelves = vec![];
        for (i, sh) in d.shelves.iter().enumerate() {
            let list = format!("explore.shelf{i}");
            let cards: Vec<(CardItem, Target)> = sh
                .playlists
                .iter()
                .map(|p| {
                    (
                        CardItem { kind: "album".into(), id: p.id.clone().into(), title: p.title.clone().into(), sub: p.subtitle.clone().into(), cover: p.thumbnail_url.clone().into(), ..Default::default() },
                        Target::YtmPlaylist(p.id.clone()),
                    )
                })
                .collect();
            let title = if !mood && i == 0 { self.t("explore.playlists") } else { sh.title.clone() };
            shelves.push(ShelfData { title: title.into(), list: list.clone().into(), cards: self.set_cards(&list, vec![], cards, String::new(), from.clone()) });
        }
        if !d.albums.is_empty() {
            let cards: Vec<(CardItem, Target)> = d
                .albums
                .iter()
                .map(|a| {
                    (
                        CardItem { kind: "album".into(), id: a.album_id.clone().into(), title: a.title.clone().into(), sub: a.artist.clone().into(), cover: a.thumbnail.clone().into(), ..Default::default() },
                        Target::Album(a.album_id.clone()),
                    )
                })
                .collect();
            let list = "explore.albums";
            shelves.push(ShelfData { title: self.t("explore.albums").into(), list: list.into(), cards: self.set_cards(list, vec![], cards, String::new(), from.clone()) });
        }
        g.set_shelves(ModelRc::new(VecModel::from(shelves)));
        self.coll_sync_playing();
    }
}
