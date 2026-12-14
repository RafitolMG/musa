//! What the queue panel and the now-playing view show, and their actions:
//! jump, remove, save the queue as a playlist, the sleep timer and the
//! "playing from" link.

use crate::app::App;
use crate::*;
use serde_json::json;
use slint::{ComponentHandle, Model, ModelRc, VecModel};
use std::rc::Rc;
use std::time::{Duration, Instant};

#[derive(Default)]
pub enum Sleep {
    #[default]
    Off,
    /// The timer is only held so it keeps running
    At(Instant, #[allow(dead_code)] slint::Timer),
    SongEnd,
}

impl App {
    pub fn wire_queue(self: &Rc<Self>) {
        let ui = self.ui();
        let q = ui.global::<QueueState>();
        let app = Rc::downgrade(self);
        q.on_jump(move |at| {
            if let Some(app) = app.upgrade() {
                let ok = (at as usize) < app.player.borrow().queue.order.len();
                if ok {
                    app.player.borrow_mut().queue.pos = Some(at as usize);
                    app.load_current(true);
                }
            }
        });
        let app = Rc::downgrade(self);
        q.on_remove(move |at| {
            if let Some(app) = app.upgrade() {
                app.player.borrow_mut().queue.remove_at(at as usize);
                app.player_changed();
            }
        });
        let app = Rc::downgrade(self);
        q.on_save(move |name| {
            if let Some(app) = app.upgrade() {
                app.save_queue(name.trim());
            }
        });
        let g = ui.global::<Player>();
        let app = Rc::downgrade(self);
        g.on_sleep(move |m| {
            if let Some(app) = app.upgrade() {
                app.set_sleep(m);
            }
        });
        let app = Rc::downgrade(self);
        g.on_go_album(move || {
            if let Some(app) = app.upgrade() {
                let t = app.player.borrow().queue.current().cloned();
                if let Some(t) = t.filter(|t| !t.album.is_empty()) {
                    app.ui().global::<Player>().set_now_open(false);
                    let artist = if t.album_artist.is_empty() { &t.artist } else { &t.album_artist };
                    app.go("album", &format!("find\n{}\n{}", t.album, artist));
                }
            }
        });
        let app = Rc::downgrade(self);
        g.on_menu(move |x, y| {
            if let Some(app) = app.upgrade() {
                let t = app.player.borrow().queue.current().cloned();
                if let Some(t) = t.filter(|t| t.playable()) {
                    app.open_menu(t, Default::default(), x, y);
                }
            }
        });
        let app = Rc::downgrade(self);
        g.on_go_context(move || {
            if let Some(app) = app.upgrade() {
                let from = app.player.borrow().from.clone();
                if let Some(r) = from {
                    app.ui().global::<Player>().set_now_open(false);
                    app.go(&r.page, &r.arg);
                }
            }
        });
    }

    pub fn sync_queue(&self) {
        let ui = self.ui();
        let q = ui.global::<QueueState>();
        let p = self.player.borrow();
        let row = |op: usize, t: &model::Track| QueueRow {
            pos: op as i32,
            title: if t.title.is_empty() { t.video_id.clone() } else { t.title.clone() }.into(),
            artist: if t.artist.is_empty() { self.t("common.unknownArtist") } else { t.artist.clone() }.into(),
            cover: t.thumbnail_url.clone().into(),
        };
        let cur = p.queue.pos;
        let mut upcoming = vec![];
        let mut current = None;
        for (op, t) in p.queue.upcoming() {
            match cur {
                Some(c) if op == c => current = Some(row(op, t)),
                Some(c) if op > c => upcoming.push(row(op, t)),
                _ => {}
            }
        }
        q.set_has_current(current.is_some());
        q.set_current(current.unwrap_or_default());
        // Same length: update in place so the list keeps its scroll.
        let model = q.get_upcoming();
        match model.as_any().downcast_ref::<VecModel<QueueRow>>() {
            Some(vm) if vm.row_count() == upcoming.len() => {
                for (i, r) in upcoming.into_iter().enumerate() {
                    if vm.row_data(i).as_ref() != Some(&r) {
                        vm.set_row_data(i, r);
                    }
                }
            }
            _ => q.set_upcoming(ModelRc::new(VecModel::from(upcoming))),
        }
        q.set_can_save(p.queue.tracks.iter().filter(|t| t.playable()).count() >= 2);
    }

    fn save_queue(self: &Rc<Self>, name: &str) {
        let (tracks, first) = {
            let p = self.player.borrow();
            let real: Vec<model::Track> = p.queue.order.iter().filter_map(|i| p.queue.tracks.get(*i)).filter(|t| t.playable()).cloned().collect();
            let first = real.first().map(|t| t.title.clone()).unwrap_or_default();
            (real, first)
        };
        if tracks.len() < 2 {
            return;
        }
        let queue = self.t("player.queue");
        let name = if !name.is_empty() {
            name.to_string()
        } else if !first.is_empty() {
            format!("{queue} · {first}")
        } else {
            queue
        };
        self.ui().global::<QueueState>().set_saving(true);
        let api = self.api();
        let items: Vec<_> = tracks.iter().map(|t| json!({ "video_id": t.video_id, "codec": t.codec, "bitrate": t.bitrate })).collect();
        self.fetch(
            async move {
                let made = api.call(reqwest::Method::POST, "/api/playlists", Some(json!({ "name": name, "visibility": "private" }))).await?;
                let id = made.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                api.call(reqwest::Method::POST, &format!("/api/playlists/{}/tracks/bulk", api::enc(&id)), Some(json!({ "tracks": items }))).await?;
                Ok(id)
            },
            |app, r| {
                app.ui().global::<QueueState>().set_saving(false);
                match r {
                    Ok(id) => {
                        app.toast(&app.t("player.queueSaved"));
                        app.refresh_lists();
                        let ui = app.ui();
                        let g = ui.global::<Player>();
                        g.set_now_open(false);
                        g.set_queue_open(false);
                        app.go("playlist", &id);
                    }
                    Err(e) => app.api_error(&e),
                }
            },
        );
    }

    /// Minutes, 0 for when the song ends, -1 off.
    fn set_sleep(self: &Rc<Self>, m: i32) {
        let label = match m {
            -1 => String::new(),
            0 => self.t("player.sleepEnd"),
            m => format!("{m} min"),
        };
        let next = match m {
            -1 => Sleep::Off,
            0 => Sleep::SongEnd,
            m => {
                let timer = slint::Timer::default();
                let app = Rc::downgrade(self);
                timer.start(slint::TimerMode::SingleShot, Duration::from_secs(m as u64 * 60), move || {
                    if let Some(app) = app.upgrade() {
                        app.sleep_now();
                    }
                });
                // a minute ticker for the "pauses in N min" label
                Sleep::At(Instant::now() + Duration::from_secs(m as u64 * 60), timer)
            }
        };
        self.player.borrow_mut().sleep = next;
        self.sync_sleep();
        // as the web: information, gone in 1.8 s
        let text = if m == -1 { self.t("player.sleepCleared") } else { self.tp("player.sleepSet", &[("label", &label)]) };
        self.toast_for(&text, ToastKind::Info, 1800);
    }

    pub fn sleep_now(self: &Rc<Self>) {
        self.player.borrow_mut().sleep = Sleep::Off;
        self.pause_player();
        self.sync_sleep();
    }

    /// True (and clears it) when the timer is set to the end of the song.
    pub fn sleep_at_song_end(&self) -> bool {
        let mut p = self.player.borrow_mut();
        if matches!(p.sleep, Sleep::SongEnd) {
            p.sleep = Sleep::Off;
            return true;
        }
        false
    }

    pub fn sync_sleep(&self) {
        let ui = self.ui();
        let g = ui.global::<Player>();
        let p = self.player.borrow();
        let (on, text) = match &p.sleep {
            Sleep::Off => (false, String::new()),
            Sleep::SongEnd => (true, self.t("player.sleepEnd")),
            Sleep::At(until, _) => {
                let left = until.saturating_duration_since(Instant::now()).as_secs_f64() / 60.0;
                (true, self.tp("player.sleepIn", &[("n", &(left.round() as i64).max(1).to_string())]))
            }
        };
        g.set_sleep_on(on);
        g.set_sleep_text(text.into());
    }
}
