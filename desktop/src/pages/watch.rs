//! A video's page (route "video", its id): the poster, what it is, the keys
//! to watch it and to save it, and what to watch next. The player is in it
//! (pages/film.rs), or the system's (pages/videos.rs).

use crate::app::{App, Route};
use crate::model::Track;
use crate::pages::videos::{length, thumb_of, VideoInfo};
use crate::video;
use crate::watching::{self, CardList, VideoCard};
use crate::*;
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel};
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Default)]
pub struct WatchState {
    id: String,
    gen: u64,
    /// Up next, as shown.
    related: Vec<VideoCard>,
    /// Up next by video, as the server gave it.
    cache: HashMap<String, Vec<VideoCard>>,
}

/// A video as the downloads take it.
fn video_track(c: &VideoCard) -> Track {
    Track {
        video_id: c.video_id.clone(),
        title: c.title.clone(),
        artist: c.channel.clone(),
        thumbnail_url: c.thumbnail.clone(),
        duration_sec: c.duration_sec,
        source_url: format!("https://www.youtube.com/watch?v={}", c.video_id),
        no_keep: true,
        ..Default::default()
    }
}

impl App {
    pub fn wire_watch(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Watch>();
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
        on!(on_watch, |app| {
            let card = app.video_card(&app.watch.borrow().id.clone());
            app.watch_video(card);
        });
        on!(on_download, |app| {
            let card = app.video_card(&app.watch.borrow().id.clone());
            app.download_video(&video_track(&card));
        });
        on!(on_quality_menu, |app, x, y| app.quality_menu(x, y));
        on!(on_reveal, |app| {
            if let Some(v) = app.saved_video(&app.watch.borrow().id.clone()) {
                app.reveal_saved(v);
            }
        });
        on!(on_open, |app, i| app.watch_open(i));
        on!(on_download_related, |app, i| {
            let card = app.watch.borrow().related.get(i as usize).cloned();
            if let Some(card) = card {
                app.download_video(&video_track(&card));
            }
        });
    }

    pub fn load_watch(self: &Rc<Self>, route: &Route) {
        let id = route.arg.clone();
        let gen = {
            let mut w = self.watch.borrow_mut();
            w.gen += 1;
            w.id = id.clone();
            w.related.clear();
            w.gen
        };
        let ui = self.ui();
        let g = ui.global::<Watch>();
        g.set_related(ModelRc::default());
        g.set_related_loading(false);
        self.watch_sync();
        if !watching::is_video_id(&id) {
            return self.toast_error(&self.t("video.unavailable"));
        }
        let here = move |app: &Rc<App>| app.watch.borrow().gen == gen && app.current().page == "video";

        // How far it was watched, if it was; and what it is, when no list
        // said and the history doesn't know (asking the player for it
        // spends the server's budget with YouTube).
        let api = self.api();
        let (vid, page_id) = (id.clone(), id.clone());
        let unknown = self.video_card(&id).title.is_empty();
        self.fetch(
            async move {
                let left = crate::pages::videos::lookup(&api, &vid).await;
                let info = match &left {
                    Some(w) if !w.title.is_empty() => None,
                    _ if unknown => api.get::<VideoInfo>(&format!("/api/video/{}", api::enc(&vid))).await.ok(),
                    _ => None,
                };
                Ok((left, info))
            },
            move |app, r| {
                let Ok((left, info)) = r else { return };
                if let Some(w) = left {
                    app.videos.borrow_mut().heard(w);
                }
                if let Some(i) = info {
                    let card = VideoCard { video_id: page_id.clone(), title: i.title, channel: i.channel, duration_sec: i.duration_sec, thumbnail: i.thumbnail };
                    app.videos.borrow_mut().known.entry(page_id).or_insert(card);
                }
                if here(app) {
                    app.watch_sync();
                }
            },
        );

        // up next
        let cached = self.watch.borrow().cache.get(&id).cloned();
        if let Some(list) = cached {
            return self.watch_related(list);
        }
        g.set_related_loading(true);
        let api = self.api();
        let path = format!("/api/video/{}/related?limit=20", api::enc(&id));
        self.fetch(async move { api.get::<CardList>(&path).await }, move |app, r| {
            if !here(app) {
                return;
            }
            app.ui().global::<Watch>().set_related_loading(false);
            // the section stays hidden when there's nothing, whatever the reason
            let list = r.map(watching::cards).unwrap_or_default();
            {
                let mut w = app.watch.borrow_mut();
                if w.cache.len() > 32 {
                    w.cache.clear();
                }
                w.cache.insert(id, list.clone());
            }
            app.watch_related(list);
        });
    }

    fn watch_related(self: &Rc<Self>, list: Vec<VideoCard>) {
        let items: Vec<VideoItem> = list
            .iter()
            .map(|c| {
                let (dl, pct, dl_error) = self.video_file(&c.video_id);
                VideoItem {
                    id: c.video_id.clone().into(),
                    title: c.title.clone().into(),
                    sub: c.channel.clone().into(),
                    thumb: thumb_of(c).into(),
                    duration: length(c.duration_sec).into(),
                    dl,
                    pct,
                    dl_error: dl_error.into(),
                    ..Default::default()
                }
            })
            .collect();
        {
            let mut s = self.videos.borrow_mut();
            for c in &list {
                s.known.entry(c.video_id.clone()).or_insert_with(|| c.clone());
            }
        }
        self.watch.borrow_mut().related = list;
        self.ui().global::<Watch>().set_related(ModelRc::new(VecModel::from(items)));
    }

    /// The qualities the page's video can be watched in.
    pub(crate) fn quality_menu(self: &Rc<Self>, x: f32, y: f32) {
        let known = self.film_qualities(&self.watch.borrow().id);
        let offered = video::offered(&known);
        let current = video::seen_in(self.video_quality(), &offered);
        let entries = offered
            .iter()
            .map(|q| MenuEntry {
                id: format!("vz-quality:{q}").into(),
                icon: if *q == current { "check" } else { "" }.into(),
                text: video::quality_name(*q).into(),
                enabled: true,
                ..Default::default()
            })
            .collect();
        self.open_menu_entries(entries, x, y);
    }

    /// What the quality menu picked.
    pub(crate) fn watch_quality(self: &Rc<Self>, quality: u32) {
        let id = self.watch.borrow().id.clone();
        self.set_video_quality(&id, quality);
    }

    /// The page shows what's known of its video now.
    pub(crate) fn watch_sync(self: &Rc<Self>) {
        if self.current().page != "video" {
            return;
        }
        let id = self.watch.borrow().id.clone();
        let card = self.video_card(&id);
        let entry = self.videos.borrow().entry(&id).cloned();
        let (dl, pct, dl_error) = self.video_file(&id);
        let opening = self.videos.borrow().opening.as_deref() == Some(id.as_str());
        let ui = self.ui();
        let g = ui.global::<Watch>();
        g.set_id(id.clone().into());
        g.set_title(card.title.clone().into());
        g.set_channel(card.channel.clone().into());
        g.set_thumb(thumb_of(&card).into());
        g.set_duration(length(card.duration_sec.filter(|d| *d > 0.0).or(entry.as_ref().and_then(|w| w.duration_sec))).into());
        g.set_progress(entry.as_ref().map_or(0.0, watching::progress));
        g.set_saved(self.saved_video(&id).is_some());
        g.set_dl(dl);
        g.set_pct(pct);
        g.set_dl_error(dl_error.into());
        g.set_opening(opening);
        g.set_quality(video::quality_name(self.video_quality()).into());
        let size = self.film_size(&id).or_else(|| self.videos.borrow().playing_size(&id));
        g.set_playing_at(size.map(|(w, h)| format!("{w} × {h}")).unwrap_or_default().into());
    }

    /// A video's file is on its way (or there): its key on this page.
    pub(crate) fn watch_file_changed(self: &Rc<Self>, id: &str, dl: i32, pct: i32, error: &SharedString) {
        if self.current().page != "video" {
            return;
        }
        if self.watch.borrow().id == id {
            self.watch_sync();
        }
        let rows = self.ui().global::<Watch>().get_related();
        for i in 0..rows.row_count() {
            if let Some(mut v) = rows.row_data(i).filter(|v| v.id == id) {
                v.dl = dl;
                v.pct = pct;
                v.dl_error = error.clone();
                rows.set_row_data(i, v);
            }
        }
    }

    /// One of up next takes this page's place: back still leaves the video.
    /// With one playing in it, the next one plays.
    fn watch_open(self: &Rc<Self>, i: i32) {
        let Some(card) = self.watch.borrow().related.get(i as usize).cloned() else { return };
        let id = card.video_id.clone();
        let playing = self.film_on();
        self.videos.borrow_mut().known.insert(id.clone(), card);
        self.replace_route(Route { page: "video".into(), arg: id.clone() });
        if playing {
            self.watch_video(self.video_card(&id));
        }
    }
}
