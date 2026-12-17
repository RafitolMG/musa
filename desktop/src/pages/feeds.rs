//! A daily mix and a song's radio: songs here first, then the ones still on
//! YouTube Music, which download into the catalog rather than your library.

use crate::app::{App, Route};
use crate::lists::Plays;
use crate::model::{DailyMix, Discover, Track, YtmPlaylistDetail};
use serde_json::json;
use crate::pages::collection::{LIST, REMOTE};
use crate::*;
use slint::{ComponentHandle, SharedString};
use std::rc::Rc;

impl App {
    pub fn load_mix(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        let id = route.arg.clone();
        let cached = self.mixes.borrow().iter().find(|m| m.id == id).cloned();
        if let Some(m) = cached {
            return self.mix_shown(m);
        }
        let api = self.api();
        self.fetch(async move { api.daily_mixes(0).await }, move |app, r| {
            if !app.coll_current(gen) {
                return;
            }
            let found = r.ok().and_then(|d| {
                let m = d.mixes.iter().find(|m| m.id == id).cloned();
                *app.mixes.borrow_mut() = d.mixes;
                m
            });
            match found {
                Some(m) => app.mix_shown(m),
                // mixes change every day: an old one is gone, not broken
                None => {
                    let ui = app.ui();
                    let g = ui.global::<Coll>();
                    g.set_loading(false);
                    g.set_error(app.t("mix.notFound").into());
                    g.set_error_hint(app.t("mix.notFoundHint").into());
                    g.set_error_neutral(true);
                }
            }
        });
    }

    fn mix_shown(self: &Rc<Self>, m: DailyMix) {
        let (title, sub) = self.mix_text(&m);
        let covers: Vec<String> = if m.cover_urls.is_empty() { m.tracks.iter().map(|t| t.thumbnail_url.clone()).collect() } else { m.cover_urls.clone() };
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_accent(m.accent.clone().into());
        g.set_art(CardItem { kind: "playlist".into(), covers: crate::lists::strings(&covers), ..Default::default() });
        g.set_title(title.clone().into());
        g.set_description(sub.into());
        let mut meta = vec![];
        if !m.tracks.is_empty() {
            meta.push(self.tp("common.tracks", &[("n", &m.tracks.len().to_string())]));
        }
        meta.push(self.total_duration(&m.tracks).unwrap_or_default());
        self.feed_shown(title, meta, m.tracks, m.external, true, |_| None);
    }

    pub fn load_radio(self: &Rc<Self>, route: &Route, roll: u32) {
        let gen = if roll == 0 { self.coll_begin(route) } else { self.coll.borrow().gen };
        let id = route.arg.clone();
        if roll == 0 {
            let seed = self.radio_seed.borrow().clone().filter(|s| s.video_id == id).or_else(|| self.library.borrow().iter().flatten().find(|x| x.video_id == id).cloned());
            let ui = self.ui();
            let g = ui.global::<Coll>();
            g.set_accent("cool".into());
            // the badge on the cover says it; no kicker over the title
            g.set_badge(self.t("entity.radio").into());
            g.set_title(seed.as_ref().map(|s| s.title.clone()).unwrap_or_else(|| self.t("entity.radio")).into());
            if let Some(s) = &seed {
                self.radio_header(s, None);
            }
            g.set_art(CardItem { kind: "album".into(), cover: seed.map(|s| s.thumbnail_url).unwrap_or_default().into(), ..Default::default() });
        } else {
            self.ui().global::<Coll>().set_rerolling(true);
        }
        let api = self.api();
        let path = format!("/api/catalog/radio/{}?external_limit=20{}", api::enc(&id), if roll > 0 { format!("&refresh={roll}") } else { String::new() });
        self.fetch(async move { api.get::<Discover>(&path).await }, move |app, r| {
            if !app.coll_current(gen) {
                return;
            }
            app.ui().global::<Coll>().set_rerolling(false);
            match r {
                Ok(feed) => app.radio_shown(&id, feed),
                Err(e) => app.coll_failed(&e),
            }
        });
    }

    pub fn radio_reroll(self: &Rc<Self>) {
        let Some(route) = self.coll.borrow().route.clone().filter(|r| r.page == "radio") else { return };
        let roll = {
            let mut c = self.coll.borrow_mut();
            c.roll += 1;
            c.roll
        };
        self.load_radio(&route, roll);
    }

    fn radio_header(&self, seed: &Track, first: Option<&Track>) {
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_title(if seed.title.is_empty() { self.t("entity.radio") } else { seed.title.clone() }.into());
        g.set_description(if seed.artist.is_empty() { String::new() } else { self.tp("radio.basedOn", &[("artist", &seed.artist)]) }.into());
        let cover = if seed.thumbnail_url.is_empty() { first.map(|t| t.thumbnail_url.clone()).unwrap_or_default() } else { seed.thumbnail_url.clone() };
        g.set_art(CardItem { kind: "album".into(), cover: cover.into(), ..Default::default() });
    }

    fn radio_shown(self: &Rc<Self>, id: &str, feed: Discover) {
        let seed = self
            .radio_seed
            .borrow()
            .clone()
            .filter(|s| s.video_id == id)
            .or_else(|| self.library.borrow().iter().flatten().find(|x| x.video_id == id).cloned())
            .or_else(|| feed.db.iter().find(|d| d.video_id == id).cloned());
        let title = seed.as_ref().map(|s| s.title.clone()).filter(|t| !t.is_empty()).unwrap_or_else(|| self.t("entity.radio"));
        match &seed {
            Some(s) => self.radio_header(s, feed.db.first()),
            None => self.ui().global::<Coll>().set_art(CardItem { kind: "album".into(), cover: feed.db.first().map(|t| t.thumbnail_url.clone()).unwrap_or_default().into(), ..Default::default() }),
        }
        self.ui().global::<Coll>().set_can_reroll(true);
        let meta = vec![self.tp("common.tracks", &[("n", &feed.db.len().to_string())])];
        let label = self.tp("radio.title", &[("title", &title)]);
        // Every song here is radio: only the other reasons are news.
        self.feed_shown(label, meta, feed.db, feed.external, false, |t| {
            (!t.reason.is_empty() && t.reason != "radio").then(|| t.reason.clone())
        });
    }

    /// Songs here, songs to discover: the shared half of a mix and a radio.
    /// A mix's rows say the album too; a radio's have the reason instead.
    fn feed_shown(self: &Rc<Self>, label: String, meta: Vec<String>, local: Vec<Track>, external: Vec<Track>, show_album: bool, reason: impl Fn(&Track) -> Option<String>) {
        let ui = self.ui();
        let g = ui.global::<Coll>();
        let meta: Vec<String> = meta.into_iter().filter(|m| !m.is_empty()).collect();
        g.set_meta(crate::lists::strings(&meta));
        g.set_meta_cool(if external.is_empty() { SharedString::default() } else { self.tp("mix.toDiscover", &[("n", &external.len().to_string())]).into() });
        // the songs here and those to discover are one list, numbered on
        let queue: Vec<Track> = local.iter().chain(&external).cloned().collect();
        {
            let mut c = self.coll.borrow_mut();
            c.label = label.clone();
            c.queue = Some(queue.clone());
            c.tracks = local.clone();
            c.shown = local.clone();
        }
        let from = self.coll.borrow().route.clone();
        let items: Vec<TrackItem> = local
            .iter()
            .map(|t| {
                let mut it = self.track_item(t, show_album);
                if let Some(r) = reason(t) {
                    it.tag = self.t(&format!("radio.reason.{r}")).into();
                    it.tag_kind = r.into();
                }
                it
            })
            .collect();
        let count = items.len();
        let model = self.set_long_rows(LIST, local.clone(), items, label.clone(), from, Default::default());
        g.set_rows(model);
        g.set_count(count as i32);
        g.set_total(count as i32);
        g.set_list(LIST.into());
        g.set_can_play(!queue.is_empty());
        g.set_preview(local.is_empty());
        g.set_loading(false);
        let n = local.len();
        self.coll_remote(external, self.t("radio.toDownload"), self.t("search.onYtmNote"));
        self.set_plays(LIST, Plays { queue: queue.clone(), ..Default::default() });
        self.set_plays(REMOTE, Plays { queue, offset: n, ..Default::default() });
        self.coll_sync_playing();
    }

    /// A YouTube Music playlist from Explore: what's here plays, the rest
    /// previews; "import" downloads it all as a playlist of yours.
    pub fn load_ytm_playlist(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        {
            let ui = self.ui();
            let g = ui.global::<Coll>();
            g.set_accent("cool".into());
            g.set_kicker(self.t("entity.playlist").into());
            g.set_art(CardItem { kind: "album".into(), ..Default::default() });
            g.set_head_skeleton(2);
        }
        let api = self.api();
        let path = format!("/api/explore/playlists/{}", api::enc(&route.arg));
        self.fetch(async move { api.get::<YtmPlaylistDetail>(&path).await }, move |app, r| {
            if !app.coll_current(gen) {
                return;
            }
            let d = match r {
                Ok(d) => d,
                Err(e) => {
                    let ui = app.ui();
                    let g = ui.global::<Coll>();
                    let missing = e.status == 404;
                    g.set_loading(false);
                    g.set_error(app.t(if missing { "common.notFound" } else { "common.loadError" }).into());
                    g.set_error_hint(if missing { String::new() } else { e.message }.into());
                    return;
                }
            };
            let tracks: Vec<Track> = d.tracks.iter().map(crate::lists::resolved).collect();
            let have = tracks.iter().filter(|t| t.playable()).count();
            let ui = app.ui();
            let g = ui.global::<Coll>();
            let cover = if d.playlist.thumbnail_url.is_empty() { tracks.first().map(|t| t.thumbnail_url.clone()).unwrap_or_default() } else { d.playlist.thumbnail_url.clone() };
            g.set_art(CardItem { kind: "album".into(), cover: cover.into(), ..Default::default() });
            g.set_title(d.playlist.title.clone().into());
            g.set_description(d.playlist.description.clone().into());
            g.set_meta_lead(d.playlist.author.clone().into());
            let meta: Vec<String> = [app.tp("entity.ofTotal", &[("have", &have.to_string()), ("total", &tracks.len().to_string())]), app.total_duration(&tracks).unwrap_or_default()]
                .into_iter()
                .filter(|m| !m.is_empty())
                .collect();
            g.set_meta(crate::lists::strings(&meta));
            let missing = tracks.len() - have;
            g.set_meta_cool(if missing > 0 { app.tp("entity.missing", &[("n", &missing.to_string())]) } else { String::new() }.into());
            g.set_extra_text(app.t("explore.import").into());
            {
                let mut c = app.coll.borrow_mut();
                c.label = d.playlist.title.clone();
                c.queue = Some(tracks.clone());
                c.tracks = tracks.clone();
                c.shown = tracks.clone();
                c.ytm = Some((d.playlist.url.clone(), d.playlist.title.clone()));
            }
            let from = app.coll.borrow().route.clone();
            let items = app.coll_items(&tracks, true);
            let count = items.len();
            let model = app.set_long_rows(LIST, tracks.clone(), items, d.playlist.title.clone(), from, Default::default());
            g.set_rows(model);
            g.set_count(count as i32);
            g.set_total(count as i32);
            g.set_list(LIST.into());
            g.set_can_play(!tracks.is_empty());
            g.set_preview(have == 0);
            g.set_loading(false);
            app.coll_sync_playing();
        });
    }

    pub fn ytm_import(self: &Rc<Self>) {
        let Some((url, title)) = self.coll.borrow().ytm.clone() else { return };
        self.ui().global::<Coll>().set_extra_busy(true);
        let api = self.api();
        self.fetch(
            async move { api.call(reqwest::Method::POST, "/api/download-playlist", Some(json!({ "url": url, "quality": "mp3-320", "as_file": false }))).await },
            move |app, r| {
                let ui = app.ui();
                let g = ui.global::<Coll>();
                g.set_extra_busy(false);
                match r {
                    Ok(_) => {
                        g.set_extra_done(true);
                        app.poll_jobs();
                        app.toast_action(&app.tp("explore.importing", &[("title", &title)]), &app.t("nav.downloads"), |app| app.go("downloads", ""));
                    }
                    Err(e) => app.toast_error(&if e.message.is_empty() { app.t("common.error") } else { e.message }),
                }
            },
        );
    }
}
