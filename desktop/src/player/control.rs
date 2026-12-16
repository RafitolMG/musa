//! The player as the app runs it: loads the current track into the audio
//! output, follows the queue, reports plays and listens, continues with the
//! engine's picks at the tail, and keeps the queue across restarts.

use super::stream;
use super::{classify, Advance, Queue, Repeat, Session};
use crate::app::{App, Route};
use crate::model::Track;
use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
use slint::{ComponentHandle, SharedString};
use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::{Rc, Weak};
use std::sync::Arc;
use std::time::Duration;

const TICK_MS: u64 = 500;
const MAX_FAILURES: u32 = 3;

thread_local! {
    static APP: RefCell<Weak<App>> = RefCell::new(Weak::new());
}

pub fn with_app(f: impl FnOnce(Rc<App>)) {
    if let Some(app) = APP.with(|a| a.borrow().upgrade()) {
        f(app);
    }
}

struct Output {
    _device: rodio::MixerDeviceSink,
    out: Arc<rodio::Player>,
}

#[derive(Default)]
pub struct PlayerState {
    pub queue: Queue,
    output: Option<Output>,
    /// Bumped per load: late results of an older load are dropped.
    gen: u64,
    loaded: bool,
    playing: bool,
    duration: f64,
    listened_ms: u64,
    play_recorded: bool,
    prev: Option<(Track, f64, f64)>,
    ended_naturally: bool,
    failures: u32,
    pending_seek: Option<f64>,
    session: Option<Session>,
    radio_busy: bool,
    dry_at: Option<usize>,
    seen: HashSet<String>,
    pub label: String,
    pub from: Option<Route>,
    volume: f32,
    muted: bool,
    /// The volume to go back to when unmuting from 0.
    loud: f32,
    since_save: u64,
    timer: Option<slint::Timer>,
    save_timer: Option<slint::Timer>,
    pub sleep: super::view::Sleep,
}

impl PlayerState {
    pub fn is_playing(&self) -> bool {
        self.playing && self.loaded
    }

    pub fn duration(&self) -> f64 {
        self.duration
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Snapshot {
    queue: Vec<Track>,
    // "Playing from" and where it links
    label: String,
    from: Option<Route>,
    order: Vec<usize>,
    pos: usize,
    shuffle: bool,
    repeat: u8,
    position: f64,
}

fn snapshot_path() -> Option<std::path::PathBuf> {
    let name = if std::env::var("YTDL_URL").is_ok() { "player.dev.json" } else { "player.json" };
    Some(dirs::data_dir()?.join("ytdl").join(name))
}

pub fn track_url(t: &Track) -> String {
    if t.playable() {
        format!("/api/track/{}/stream?codec={}&bitrate={}", api::enc(&t.video_id), api::enc(&t.codec), api::enc(&t.bitrate))
    } else {
        // AAC: the decoder here has no Opus, YouTube's default for audio.
        format!("/api/preview/{}?format=m4a", api::enc(&t.video_id))
    }
}

/// Each artist of a song with the text before it in "A, B, C", so the line
/// can show as one text with a link over each name, like the web's.
fn artist_links(artist: &str) -> Vec<ArtistLink> {
    let mut before = String::new();
    crate::menu::split_artists(artist)
        .into_iter()
        .map(|name| {
            let link = ArtistLink { name: name.clone().into(), before: before.clone().into() };
            before.push_str(&name);
            before.push_str(", ");
            link
        })
        .collect()
}

impl App {
    pub fn player_init(self: &Rc<Self>) {
        APP.with(|a| *a.borrow_mut() = Rc::downgrade(self));
        {
            let mut p = self.player.borrow_mut();
            let s = self.settings.borrow();
            p.volume = s.volume;
            p.muted = s.muted;
            p.loud = if s.volume > 0.0 { s.volume } else { 1.0 };
            p.session = Some(Session::new());
        }
        let ui = self.ui();
        let g = ui.global::<Player>();
        macro_rules! on {
            ($set:ident, $body:expr) => {{
                let app = Rc::downgrade(self);
                g.$set(move || {
                    if let Some(app) = app.upgrade() {
                        $body(&app);
                    }
                });
            }};
        }
        on!(on_toggle, |a: &Rc<App>| a.toggle_play());
        on!(on_stop, |a: &Rc<App>| a.stop_player());
        on!(on_next, |a: &Rc<App>| a.next_track());
        on!(on_prev, |a: &Rc<App>| a.prev_track());
        on!(on_mute, |a: &Rc<App>| a.toggle_mute());
        on!(on_toggle_shuffle, |a: &Rc<App>| {
            a.player.borrow_mut().queue.toggle_shuffle();
            a.player_changed();
        });
        on!(on_cycle_repeat, |a: &Rc<App>| {
            a.player.borrow_mut().queue.cycle_repeat();
            a.player_changed();
        });
        on!(on_like, |a: &Rc<App>| {
            let t = a.player.borrow().queue.current().cloned();
            if let Some(t) = t.filter(|t| t.playable()) {
                a.toggle_like(&t);
                a.sync_player();
            }
        });
        let app = Rc::downgrade(self);
        g.on_go_artist(move |name| {
            if let Some(a) = app.upgrade() {
                if !name.is_empty() {
                    a.ui().global::<Player>().set_now_open(false);
                    a.go("artist", &name);
                }
            }
        });
        let app = Rc::downgrade(self);
        g.on_seek(move |secs| {
            if let Some(app) = app.upgrade() {
                app.seek(secs as f64);
            }
        });
        let app = Rc::downgrade(self);
        g.on_set_volume(move |v| {
            if let Some(app) = app.upgrade() {
                app.set_volume(v);
            }
        });
        let app = Rc::downgrade(self);
        g.on_open_now(move |open| {
            if let Some(app) = app.upgrade() {
                app.ui().global::<Player>().set_now_open(open);
                if open {
                    app.sync_queue();
                }
            }
        });
        let app = Rc::downgrade(self);
        g.on_open_queue(move |open| {
            if let Some(app) = app.upgrade() {
                app.ui().global::<Player>().set_queue_open(open);
                if open {
                    app.sync_queue();
                }
            }
        });
        self.wire_queue();
        self.apply_volume();
        self.restore_snapshot();
        // Debug builds only: start the restored queue and open a view
        // (YTDL_OPEN=now|queue), to try the player without a mouse.
        #[cfg(debug_assertions)]
        {
            if std::env::var_os("YTDL_AUTOPLAY").is_some() {
                self.toggle_play();
            }
            match std::env::var("YTDL_OPEN").as_deref() {
                Ok("now") => {
                    ui.global::<Player>().set_now_open(true);
                    self.sync_queue();
                }
                Ok("queue") => {
                    ui.global::<Player>().set_queue_open(true);
                    self.sync_queue();
                }
                _ => {}
            }
            // YTDL_ROUTE=page[:arg], once the session is checked.
            if let Ok(route) = std::env::var("YTDL_ROUTE") {
                let weak = Rc::downgrade(self);
                slint::Timer::single_shot(Duration::from_millis(1500), move || {
                    if let Some(app) = weak.upgrade() {
                        let (page, arg) = route.split_once(':').unwrap_or((&route, ""));
                        app.go(page, arg);
                    }
                });
            }
            // YTDL_DO=menu|addto|plmenu|edit|sort:N|filter:text, after the route.
            if let Ok(what) = std::env::var("YTDL_DO") {
                let weak = Rc::downgrade(self);
                for (i, step) in what.split(';').map(str::to_string).enumerate() {
                    let weak = weak.clone();
                    slint::Timer::single_shot(Duration::from_millis(3000 + 800 * i as u64), move || {
                        if let Some(app) = weak.upgrade() {
                            app.debug_do(&step);
                        }
                    });
                }
            }
        }
    }

    #[cfg(debug_assertions)]
    fn debug_do(self: &Rc<Self>, what: &str) {
        let (cmd, arg) = what.split_once(':').unwrap_or((what, ""));
        let first = self.coll.borrow().shown.first().cloned();
        let opts = self.coll.borrow().menu.clone();
        match cmd {
            "menu" => {
                if let Some(t) = first {
                    self.open_menu(t, opts, 900.0, 440.0);
                }
            }
            "addto" => {
                if let Some(t) = first {
                    self.open_add_to(vec![t]);
                }
            }
            "plmenu" => self.playlist_menu(500.0, 330.0),
            "nowmenu" => self.ui().global::<Player>().invoke_menu(990.0, 62.0),
            "now" => {
                self.ui().global::<Player>().set_now_open(true);
                self.sync_queue();
            }
            "pick" => self.ui().global::<Menu>().invoke_pick(arg.into()),
            "edit" => {
                let p = self.coll.borrow().playlist.clone();
                self.open_edit(p.as_ref());
            }
            "new" => self.open_edit(None),
            "sort" => self.ui().global::<Coll>().invoke_sorted(arg.parse().unwrap_or(0)),
            "move" => {
                let (a, b) = arg.split_once(',').unwrap_or(("0", "1"));
                self.ui().global::<Coll>().invoke_move(a.parse().unwrap_or(0), b.parse().unwrap_or(1));
            }
            "undo" => {
                let id = slint::Model::iter(&*self.toasts).last().map(|t| t.id);
                if let Some(id) = id {
                    self.ui().global::<Toasts>().invoke_act(id);
                }
            }
            "filter" => {
                self.ui().global::<Coll>().set_filter(arg.into());
                self.ui().global::<Coll>().invoke_filtered(arg.into());
            }
            "tab" => self.ui().global::<Srch>().invoke_pick_tab(arg.into()),
            "scroll" => self.ui().global::<Nav>().set_debug_scroll(arg.parse::<f32>().unwrap_or(0.0)),
            "capfile" => self.ui().global::<Cap>().invoke_set_target("file".into()),
            "capvideo" => self.ui().global::<Cap>().invoke_pick_video(arg.parse::<i32>().unwrap_or(0)),
            "capstart" => self.ui().global::<Cap>().invoke_start(),
            "go" => self.go(arg, ""),
            // shot:/path.png, the window as it renders now (works with the
            // monitors off, unlike grim)
            "shot" => match self.ui().window().take_snapshot() {
                Ok(px) => {
                    let saved = image::save_buffer(
                        arg,
                        px.as_bytes(),
                        px.width(),
                        px.height(),
                        image::ExtendedColorType::Rgba8,
                    );
                    eprintln!("shot {arg}: {saved:?}");
                }
                Err(e) => eprintln!("shot {arg}: {e}"),
            },
            // size:WxH in logical pixels (the compositor may say no to a tiled window)
            "size" => {
                let (w, h) = arg.split_once('x').unwrap_or(("800", "600"));
                self.ui().window().set_size(slint::LogicalSize::new(
                    w.parse().unwrap_or(800.0),
                    h.parse().unwrap_or(600.0),
                ));
            }
            // mouse:back|forward, a click of the side button through winit
            "mouse" => {
                use slint::winit_030::winit::event::{DeviceId, ElementState, MouseButton, WindowEvent};
                use slint::winit_030::WinitWindowAccessor;
                let button = if arg == "forward" { MouseButton::Forward } else { MouseButton::Back };
                let w = self.ui.clone();
                let _ = slint::winit_030::invoke_from_active_event_loop(move |el| {
                    let Some(ui) = w.upgrade() else { return };
                    for state in [ElementState::Pressed, ElementState::Released] {
                        let ev = WindowEvent::MouseInput { device_id: DeviceId::dummy(), state, button };
                        let _ = ui.window().dispatch_winit_window_event(el, &ev);
                    }
                });
            }
            // hover:X,Y, the pointer to logical X,Y
            "hover" => {
                let (x, y) = arg.split_once(',').unwrap_or(("0", "0"));
                let at = slint::LogicalPosition::new(x.parse().unwrap_or(0.0), y.parse().unwrap_or(0.0));
                self.ui().window().dispatch_event(slint::platform::WindowEvent::PointerMoved { position: at });
            }
            // click:X,Y, a left click at logical X,Y (opens popups no step reaches)
            "click" => {
                let (x, y) = arg.split_once(',').unwrap_or(("0", "0"));
                let at = slint::LogicalPosition::new(x.parse().unwrap_or(0.0), y.parse().unwrap_or(0.0));
                let ui = self.ui();
                let w = ui.window();
                w.dispatch_event(slint::platform::WindowEvent::PointerMoved { position: at });
                w.dispatch_event(slint::platform::WindowEvent::PointerPressed { position: at, button: slint::platform::PointerEventButton::Left });
                w.dispatch_event(slint::platform::WindowEvent::PointerReleased { position: at, button: slint::platform::PointerEventButton::Left });
            }
            "admtab" => self.ui().global::<Adm>().invoke_pick_tab(arg.into()),
            "admrun" => self.ui().global::<Adm>().invoke_run(arg.parse::<i32>().unwrap_or(0)),
            "period" => self.ui().global::<St>().invoke_pick_period(arg.into()),
            "keys" => self.ui().global::<Nav>().set_shortcuts_open(true),
            "ytm" => self.ui().global::<Prefs>().invoke_set_ytm(arg == "on"),
            "impsrc" => self.ui().global::<Imp>().set_source(arg.replace('|', "\n").into()),
            "impstart" => self.ui().global::<Imp>().invoke_start(),
            "impytm" => self.ui().global::<Imp>().invoke_ytm_import(arg.parse::<i32>().unwrap_or(0)),
            "dlcancel" => self.ui().global::<Dls>().invoke_cancel(arg.parse::<i32>().unwrap_or(0)),
            // recadd:N adds a playlist's Nth recommendation; recroll asks for others
            "recadd" => self.ui().global::<Coll>().invoke_recs_add(arg.parse::<i32>().unwrap_or(0)),
            "recroll" => self.ui().global::<Coll>().invoke_recs_reroll(),
            // type:text into the focused field; key:tab|enter presses that key
            "type" | "key" => {
                use slint::platform::{Key, WindowEvent};
                let keys: Vec<SharedString> = match (cmd, arg) {
                    ("key", "tab") => vec![Key::Tab.into()],
                    ("key", "enter") => vec![Key::Return.into()],
                    ("key", "esc") => vec![Key::Escape.into()],
                    ("key", _) => vec![],
                    _ => arg.chars().map(|c| SharedString::from(c.to_string())).collect(),
                };
                let ui = self.ui();
                let w = ui.window();
                for text in keys {
                    w.dispatch_event(WindowEvent::KeyPressed { text: text.clone() });
                    w.dispatch_event(WindowEvent::KeyReleased { text });
                }
            }
            _ => {}
        }
    }

    fn output(&self) -> Option<Arc<rodio::Player>> {
        let mut p = self.player.borrow_mut();
        if p.output.is_none() {
            // ~90 ms of buffer: fewer wake-ups than rodio's 50 ms, still a
            // pause that feels instant.
            let opened = rodio::DeviceSinkBuilder::from_default_device()
                .map(|b| b.with_buffer_size(rodio::cpal::BufferSize::Fixed(4096)))
                .and_then(|b| b.open_stream())
                .or_else(|_| rodio::DeviceSinkBuilder::open_default_sink());
            match opened {
                Ok(mut device) => {
                    device.log_on_drop(false);
                    let out = Arc::new(rodio::Player::connect_new(device.mixer()));
                    p.output = Some(Output { _device: device, out });
                }
                Err(e) => {
                    drop(p);
                    eprintln!("audio output: {e}");
                    return None;
                }
            }
        }
        let out = p.output.as_ref().map(|o| o.out.clone());
        drop(p);
        self.apply_volume();
        out
    }

    pub fn position(&self) -> f64 {
        let p = self.player.borrow();
        if !p.loaded {
            return p.pending_seek.unwrap_or(0.0);
        }
        p.output.as_ref().map(|o| o.out.get_pos().as_secs_f64()).unwrap_or(0.0)
    }

    /// Replace the queue and play from `i`; the playing track toggles instead.
    pub fn play_tracks(self: &Rc<Self>, tracks: Vec<Track>, i: usize, label: String, from: Option<Route>) {
        let tracks: Vec<Track> = tracks.iter().map(crate::lists::resolved).collect();
        if tracks.is_empty() {
            return;
        }
        let i = i.min(tracks.len() - 1);
        let same = self.player.borrow().queue.current().map(crate::lists::key) == Some(crate::lists::key(&tracks[i]));
        {
            let mut p = self.player.borrow_mut();
            p.seen.clear();
            p.dry_at = None;
            p.queue.play(tracks, i);
            p.label = label;
            p.from = from;
        }
        if same && self.player.borrow().loaded {
            if !self.player.borrow().playing {
                self.toggle_play();
            }
            self.player_changed();
        } else {
            self.load_current(true);
        }
    }

    pub fn enqueue(self: &Rc<Self>, t: &Track, next: bool) {
        if self.player.borrow().queue.pos.is_none() {
            self.play_tracks(vec![t.clone()], 0, String::new(), None);
            return;
        }
        self.player.borrow_mut().queue.insert(crate::lists::resolved(t), next);
        self.player_changed();
        self.toast_for(&self.t(if next { "track.playingNext" } else { "track.queued" }), ToastKind::Success, crate::app::TOAST_QUICK_MS);
    }

    fn report_previous(self: &Rc<Self>) {
        let prev = self.player.borrow_mut().prev.take();
        let Some((t, listened, dur)) = prev else { return };
        let ended = self.player.borrow().ended_naturally;
        let outcome = classify(listened, if dur > 0.0 { Some(dur) } else { t.duration_sec }, ended);
        let session_id = {
            let mut p = self.player.borrow_mut();
            let s = p.session.get_or_insert_with(Session::new);
            s.record(&t.video_id, outcome);
            s.id.clone()
        };
        if t.playable() {
            let api = self.api();
            let body = json!({
                "video_id": t.video_id,
                "listened_sec": listened.round() as i64,
                "duration_sec": if dur > 0.0 { Some(dur) } else { t.duration_sec },
                "outcome": outcome,
                "session_id": session_id,
            });
            rt().spawn(async move { api.call(reqwest::Method::POST, "/api/track/listen", Some(body)).await });
        }
    }

    /// Load the queue's current track; `autoplay` false resumes paused.
    pub fn load_current(self: &Rc<Self>, autoplay: bool) {
        // How far the outgoing track got, before its source is dropped.
        let outgoing = {
            let p = self.player.borrow();
            if p.loaded { p.prev.as_ref().map(|(t, _, d)| (t.clone(), *d)) } else { None }
        };
        if let Some((t, d)) = outgoing {
            let pos = self.position();
            self.player.borrow_mut().prev = Some((t, pos, d));
        }
        self.report_previous();
        let Some(track) = self.player.borrow().queue.current().cloned() else {
            self.stop_player();
            return;
        };
        let gen = {
            let mut p = self.player.borrow_mut();
            p.gen += 1;
            p.loaded = false;
            p.playing = autoplay;
            p.duration = track.duration_sec.unwrap_or(0.0);
            p.listened_ms = 0;
            p.play_recorded = false;
            p.ended_naturally = false;
            if autoplay {
                p.pending_seek = None;
            }
            if let Some(o) = &p.output {
                o.out.clear();
            }
            p.gen
        };
        self.player_changed();
        let ui = self.ui();
        ui.global::<Player>().set_loading(true);
        self.find_cover(&track);

        let api = self.api();
        let url = api.url(&track_url(&track));
        let hint = if track.playable() { track.codec.clone() } else { "m4a".into() };
        let job = rt().spawn(async move {
            let opened = stream::open(api, url).await?;
            tokio::task::spawn_blocking(move || {
                let mut b = rodio::Decoder::builder().with_data(opened.stream).with_seekable(true).with_hint(&hint).with_gapless(true);
                if let Some(len) = opened.len {
                    b = b.with_byte_len(len);
                }
                if !opened.mime.is_empty() {
                    b = b.with_mime_type(&opened.mime);
                }
                b.build().map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())?
        });
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let res = job.await.map_err(|e| e.to_string()).and_then(|r| r);
            if app.player.borrow().gen != gen {
                return;
            }
            match res {
                Ok(decoder) => app.loaded(gen, decoder, track),
                Err(e) => {
                    eprintln!("load {}: {e}", track.video_id);
                    app.give_up(&track);
                }
            }
        });
    }

    fn loaded(self: &Rc<Self>, gen: u64, decoder: rodio::Decoder<stream::HttpStream>, track: Track) {
        use rodio::Source;
        let Some(out) = self.output() else {
            self.ui().global::<Player>().set_loading(false);
            self.toast_error(&self.t("player.noOutput"));
            return;
        };
        let total = decoder.total_duration().map(|d| d.as_secs_f64());
        out.clear();
        out.append(decoder);
        out.append(rodio::source::EmptyCallback::new(Box::new(move || {
            let _ = slint::invoke_from_event_loop(move || with_app(|app| app.ended(gen)));
        })));
        let (autoplay, seek) = {
            let mut p = self.player.borrow_mut();
            p.loaded = true;
            p.failures = 0;
            if let Some(d) = total.filter(|d| *d > 0.0) {
                p.duration = d;
            }
            p.prev = Some((track.clone(), 0.0, p.duration));
            (p.playing, p.pending_seek.take())
        };
        if let Some(s) = seek {
            let _ = out.try_seek(Duration::from_secs_f64(s));
        }
        if autoplay {
            out.play();
        } else {
            out.pause();
        }
        self.ui().global::<Player>().set_loading(false);
        self.player_changed();
        self.tick();
    }

    fn give_up(self: &Rc<Self>, t: &Track) {
        let title = if t.title.is_empty() { self.t("player.thisTrack") } else { t.title.clone() };
        let stop = {
            let mut p = self.player.borrow_mut();
            p.prev = None;
            p.failures += 1;
            if p.failures >= MAX_FAILURES {
                p.failures = 0;
                p.playing = false;
                true
            } else {
                false
            }
        };
        self.ui().global::<Player>().set_loading(false);
        if stop {
            self.toast_error(&self.tp("player.stoppedLoad", &[("title", &title)]));
            self.player_changed();
            return;
        }
        self.toast_error(&self.tp("player.skipFailed", &[("title", &title)]));
        self.advance();
    }

    fn ended(self: &Rc<Self>, gen: u64) {
        if self.player.borrow().gen != gen {
            return;
        }
        if self.sleep_at_song_end() {
            // Stop on this one: next time play starts it over.
            {
                let mut p = self.player.borrow_mut();
                p.playing = false;
                p.loaded = false;
                p.ended_naturally = true;
                let d = p.duration;
                if let Some(prev) = p.prev.as_mut() {
                    prev.1 = d;
                }
                p.pending_seek = None;
            }
            self.report_previous();
            self.sync_sleep();
            self.player_changed();
            self.tick();
            return;
        }
        if self.player.borrow().queue.repeat == Repeat::One {
            self.load_current(true);
            return;
        }
        {
            let mut p = self.player.borrow_mut();
            p.ended_naturally = true;
            let d = p.duration;
            if let Some(prev) = p.prev.as_mut() {
                prev.1 = d;
            }
            p.loaded = false;
        }
        self.advance();
    }

    fn advance(self: &Rc<Self>) {
        let step = self.player.borrow_mut().queue.advance();
        match step {
            Advance::Moved => self.load_current(true),
            Advance::Tail => self.continue_at_tail(),
        }
    }

    pub fn next_track(self: &Rc<Self>) {
        if self.player.borrow().queue.pos.is_none() {
            return;
        }
        self.advance();
    }

    pub fn prev_track(self: &Rc<Self>) {
        if self.position() > 3.0 {
            self.seek(0.0);
            return;
        }
        self.player.borrow_mut().queue.back();
        self.load_current(true);
    }

    pub fn toggle_play(self: &Rc<Self>) {
        let (loaded, playing, has) = {
            let p = self.player.borrow();
            (p.loaded, p.playing, p.queue.current().is_some())
        };
        if !has {
            return;
        }
        if !loaded {
            // Restored or ended: (re)load it, keeping the resume point.
            let seek = self.player.borrow().pending_seek;
            self.load_current(true);
            self.player.borrow_mut().pending_seek = seek;
            return;
        }
        let out = self.player.borrow().output.as_ref().map(|o| o.out.clone());
        if let Some(out) = out {
            if playing {
                out.pause();
                self.save_snapshot();
            } else {
                out.play();
            }
            self.player.borrow_mut().playing = !playing;
        }
        self.player_changed();
        self.tick();
    }

    pub fn pause_player(self: &Rc<Self>) {
        if self.player.borrow().playing {
            self.toggle_play();
        }
    }

    pub fn seek(self: &Rc<Self>, secs: f64) {
        let (loaded, dur) = {
            let p = self.player.borrow();
            (p.loaded, p.duration)
        };
        let to = secs.clamp(0.0, if dur > 0.0 { dur } else { f64::MAX });
        if !loaded {
            self.player.borrow_mut().pending_seek = Some(to);
            self.sync_position();
            return;
        }
        let out = self.player.borrow().output.as_ref().map(|o| o.out.clone());
        if let Some(out) = out {
            let _ = out.try_seek(Duration::from_secs_f64(to));
        }
        self.sync_position();
        self.media_sync();
    }

    pub fn seek_by(self: &Rc<Self>, delta: f64) {
        let at = self.position() + delta;
        self.seek(at.max(0.0));
    }

    /// A track deleted from disk leaves the queue; if it was playing, the
    /// next one takes over (paused if the player was).
    pub fn drop_track(self: &Rc<Self>, video_id: &str, codec: &str, bitrate: &str) {
        let key = format!("{video_id}/{codec}/{bitrate}");
        let playing = self.player.borrow().is_playing();
        let r = self.player.borrow_mut().queue.drop_key(&key);
        match r {
            None => self.stop_player(),
            Some(true) => self.load_current(playing),
            Some(false) => self.player_changed(),
        }
    }

    pub fn stop_player(self: &Rc<Self>) {
        self.report_previous();
        {
            let mut p = self.player.borrow_mut();
            p.gen += 1;
            if let Some(o) = &p.output {
                o.out.clear();
            }
            // The device goes too: an idle output still wakes the sound server.
            p.output = None;
            p.queue.clear();
            p.loaded = false;
            p.playing = false;
            p.timer = None;
        }
        let ui = self.ui();
        let g = ui.global::<Player>();
        g.set_active(false);
        g.set_now_open(false);
        g.set_queue_open(false);
        self.player_changed();
    }

    fn apply_volume(&self) {
        let p = self.player.borrow();
        if let Some(o) = &p.output {
            o.out.set_volume(if p.muted { 0.0 } else { p.volume });
        }
    }

    pub fn set_volume(self: &Rc<Self>, v: f32) {
        let v = v.clamp(0.0, 1.0);
        {
            let mut p = self.player.borrow_mut();
            p.volume = v;
            p.muted = v == 0.0;
            if v > 0.0 {
                p.loud = v;
            }
        }
        self.volume_changed();
    }

    /// Mute keeps the volume, and unmuting goes back to it.
    fn toggle_mute(self: &Rc<Self>) {
        {
            let mut p = self.player.borrow_mut();
            if p.muted || p.volume == 0.0 {
                p.muted = false;
                if p.volume == 0.0 {
                    p.volume = if p.loud > 0.0 { p.loud } else { 1.0 };
                }
            } else {
                p.muted = true;
            }
        }
        self.volume_changed();
    }

    fn volume_changed(self: &Rc<Self>) {
        self.apply_volume();
        let (v, muted) = {
            let p = self.player.borrow();
            (p.volume, p.muted)
        };
        let ui = self.ui();
        ui.global::<Player>().set_volume(v);
        ui.global::<Player>().set_muted(muted || v == 0.0);
        let mut s = self.settings.borrow_mut();
        s.volume = v;
        s.muted = muted;
        s.save();
    }

    /// Ask the engine to continue from this session; appends what it picks.
    fn auto_radio(self: &Rc<Self>, then_play: bool) {
        let (cur, exclude, context) = {
            let mut p = self.player.borrow_mut();
            if p.radio_busy {
                return;
            }
            let Some(cur) = p.queue.current().cloned() else { return };
            p.radio_busy = true;
            let mut ex: HashSet<String> = p.queue.tracks.iter().map(|t| t.video_id.clone()).collect();
            ex.extend(p.seen.iter().cloned());
            let ctx = p.session.get_or_insert_with(Session::new).context(&cur.video_id);
            (cur, ex.into_iter().collect::<Vec<_>>(), ctx)
        };
        let _ = cur;
        let api = self.api();
        let body = json!({ "context": context, "exclude": exclude, "count": 15 });
        let tail = self.player.borrow().queue.order.len();
        self.fetch(
            async move {
                let v = api.call(reqwest::Method::POST, "/api/queue/next", Some(body)).await?;
                Ok(serde_json::from_value::<model::QueueNext>(v).unwrap_or_default())
            },
            move |app, r| {
                let added = {
                    let mut p = app.player.borrow_mut();
                    p.radio_busy = false;
                    let existing: HashSet<String> = p.queue.tracks.iter().map(crate::lists::key).collect();
                    let fresh: Vec<Track> = match &r {
                        Ok(feed) => feed
                            .items
                            .iter()
                            .filter(|t| t.playable() && !existing.contains(&crate::lists::key(t)) && !p.seen.contains(&t.video_id))
                            .cloned()
                            .collect(),
                        Err(_) => vec![],
                    };
                    if fresh.is_empty() {
                        p.dry_at = Some(p.queue.order.len());
                    }
                    for t in &fresh {
                        p.seen.insert(t.video_id.clone());
                    }
                    let n = fresh.len();
                    p.queue.append(fresh);
                    n
                };
                if then_play {
                    app.ui().global::<Player>().set_loading(false);
                    if added > 0 {
                        app.player.borrow_mut().queue.pos = Some(tail);
                        app.load_current(true);
                    } else {
                        app.player.borrow_mut().playing = false;
                        app.toast_info(&app.t("player.queueEnd"));
                        app.player_changed();
                    }
                } else if added > 0 {
                    app.player_changed();
                }
            },
        );
    }

    fn continue_at_tail(self: &Rc<Self>) {
        self.ui().global::<Player>().set_loading(true);
        self.auto_radio(true);
    }

    /// Square YT Music art for the playing track; the thumbnail until then.
    fn find_cover(self: &Rc<Self>, t: &Track) {
        let ui = self.ui();
        ui.global::<Player>().set_cover(t.thumbnail_url.clone().into());
        *self.media_cover.borrow_mut() = t.thumbnail_url.clone();
        let api = self.api();
        let id = t.video_id.clone();
        let key = crate::lists::key(t);
        self.fetch(
            async move { api.get::<serde_json::Value>(&format!("/api/track/{}/cover", api::enc(&id))).await },
            move |app, r| {
                let cur = app.player.borrow().queue.current().map(crate::lists::key);
                if cur.as_deref() != Some(key.as_str()) {
                    return;
                }
                if let Some(url) = r.ok().and_then(|v| v.get("cover_url").and_then(|u| u.as_str()).map(str::to_string)) {
                    app.ui().global::<Player>().set_cover(url.clone().into());
                    *app.media_cover.borrow_mut() = url;
                    app.media_sync();
                }
            },
        );
    }

    /// The 2 Hz clock while playing: position, the equalizer beat, the
    /// 20-second play report, the engine prefetch and the resume point.
    fn tick(self: &Rc<Self>) {
        let playing = self.player.borrow().playing && self.player.borrow().loaded;
        if !playing {
            self.player.borrow_mut().timer = None;
            self.sync_position();
            return;
        }
        if self.player.borrow().timer.is_some() {
            return;
        }
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::Repeated, Duration::from_millis(TICK_MS), move || {
            if let Some(app) = app.upgrade() {
                app.on_tick();
            }
        });
        self.player.borrow_mut().timer = Some(timer);
        self.sync_position();
    }

    fn on_tick(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Player>();
        g.set_beat(g.get_beat().wrapping_add(1));
        self.sync_position();
        if g.get_sleep_on() && g.get_beat() % 20 == 0 {
            self.sync_sleep();
        }
        let (record, cur, radio, save) = {
            let mut p = self.player.borrow_mut();
            p.listened_ms += TICK_MS;
            p.since_save += TICK_MS;
            let cur = p.queue.current().cloned();
            let record = !p.play_recorded && p.listened_ms >= 20_000 && cur.as_ref().map(|t| t.playable()).unwrap_or(false);
            if record {
                p.play_recorded = true;
            }
            let left = p.queue.pos.map(|x| p.queue.order.len() - x).unwrap_or(0);
            let radio = p.queue.repeat == Repeat::Off && left <= 3 && p.dry_at != Some(p.queue.order.len()) && !p.radio_busy;
            let save = p.since_save >= 15_000;
            if save {
                p.since_save = 0;
            }
            (record, cur, radio, save)
        };
        if let (true, Some(t)) = (record, cur) {
            let api = self.api();
            let body = json!({ "video_id": t.video_id, "codec": t.codec, "bitrate": t.bitrate });
            rt().spawn(async move { api.call(reqwest::Method::POST, "/api/track/play", Some(body)).await });
        }
        if radio {
            self.auto_radio(false);
        }
        if save {
            self.save_snapshot();
        }
    }

    fn sync_position(&self) {
        let pos = self.position();
        let dur = self.player.borrow().duration;
        let ui = self.ui();
        let g = ui.global::<Player>();
        g.set_position(pos as f32);
        g.set_duration(dur as f32);
        g.set_position_text(fmt::duration(pos.floor()).into());
        g.set_duration_text(fmt::duration(dur).into());
        g.set_has_prev(self.player.borrow().queue.can_prev() || pos >= 3.0);
    }

    /// Everything the bar shows, after any change to the queue or state.
    pub fn sync_player(&self) {
        let ui = self.ui();
        let g = ui.global::<Player>();
        let p = self.player.borrow();
        match p.queue.current() {
            Some(t) => {
                g.set_active(true);
                g.set_key(crate::lists::key(t).into());
                g.set_title(if t.title.is_empty() { t.video_id.clone() } else { t.title.clone() }.into());
                // the names as the links read them: "A, B"
                let artists = artist_links(&t.artist);
                let line = artists.last().map(|a| format!("{}{}", a.before, a.name)).unwrap_or_else(|| self.t("common.unknownArtist"));
                g.set_artist(line.into());
                g.set_artists(slint::ModelRc::new(slint::VecModel::from(artists)));
                g.set_album(t.album.clone().into());
                g.set_year(t.release_year.map(|y| y.to_string()).unwrap_or_default().into());
                g.set_remote(!t.playable());
                g.set_liked(t.playable() && self.is_liked(t));
            }
            None => {
                g.set_active(false);
                g.set_key(SharedString::default());
            }
        }
        g.set_playing(p.playing);
        g.set_context(p.label.clone().into());
        g.set_context_link(p.from.is_some());
        g.set_shuffle(p.queue.shuffle);
        g.set_repeat(match p.queue.repeat {
            Repeat::Off => 0,
            Repeat::All => 1,
            Repeat::One => 2,
        });
        g.set_has_next(p.queue.can_next());
        g.set_volume(p.volume);
        g.set_muted(p.muted || p.volume == 0.0);
        let total = p.queue.tracks.len();
        g.set_counter(if total > 1 { format!("{}/{}", p.queue.pos.map(|x| x + 1).unwrap_or(0), total) } else { String::new() }.into());
        drop(p);
        self.sync_position();
    }

    pub fn player_changed(self: &Rc<Self>) {
        self.sync_player();
        self.warm_upcoming();
        self.coll_sync_playing();
        self.search_sync_playing();
        let ui = self.ui();
        let g = ui.global::<Player>();
        if g.get_queue_open() || g.get_now_open() {
            self.sync_queue();
        }
        self.media_sync();
        self.schedule_save();
    }

    fn schedule_save(self: &Rc<Self>) {
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, Duration::from_millis(800), move || {
            if let Some(app) = app.upgrade() {
                app.save_snapshot();
            }
        });
        self.player.borrow_mut().save_timer = Some(timer);
    }

    pub fn save_snapshot(&self) {
        let Some(path) = snapshot_path() else { return };
        let position = self.position();
        let p = self.player.borrow();
        // Previews proxy a live YouTube URL: nothing stable to resume.
        let keep: Vec<usize> = (0..p.queue.tracks.len()).filter(|i| p.queue.tracks[*i].playable()).collect();
        if keep.is_empty() || p.queue.pos.is_none() {
            let _ = std::fs::remove_file(&path);
            return;
        }
        let remap = |qi: usize| keep.iter().position(|k| *k == qi);
        let order: Vec<usize> = p.queue.order.iter().filter_map(|qi| remap(*qi)).collect();
        let cur_q = p.queue.pos.map(|x| p.queue.order[x]);
        let pos = cur_q.and_then(|q| remap(q)).and_then(|q| order.iter().position(|o| *o == q)).unwrap_or(0);
        let snap = Snapshot {
            label: p.label.clone(),
            from: p.from.clone(),
            queue: keep.iter().map(|i| p.queue.tracks[*i].clone()).collect(),
            order,
            pos,
            shuffle: p.queue.shuffle,
            repeat: match p.queue.repeat {
                Repeat::Off => 0,
                Repeat::All => 1,
                Repeat::One => 2,
            },
            position: if cur_q.map(|q| p.queue.tracks[q].playable()).unwrap_or(false) { position } else { 0.0 },
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(bytes) = serde_json::to_vec(&snap) {
            let tmp = path.with_extension("tmp");
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(tmp, path);
            }
        }
    }

    /// Last session's queue, paused where it was left.
    fn restore_snapshot(self: &Rc<Self>) {
        let Some(snap) = snapshot_path().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice::<Snapshot>(&b).ok()) else {
            return;
        };
        if snap.queue.is_empty() {
            return;
        }
        let n = snap.queue.len();
        let order_ok = snap.order.len() == n && snap.order.iter().all(|i| *i < n);
        {
            let mut p = self.player.borrow_mut();
            p.queue = Queue {
                tracks: snap.queue,
                order: if order_ok { snap.order } else { (0..n).collect() },
                pos: Some(snap.pos.min(n - 1)),
                shuffle: snap.shuffle,
                repeat: match snap.repeat {
                    1 => Repeat::All,
                    2 => Repeat::One,
                    _ => Repeat::Off,
                },
            };
            p.pending_seek = (snap.position > 1.0).then_some(snap.position);
            p.label = snap.label;
            p.from = snap.from;
            p.duration = p.queue.current().and_then(|t| t.duration_sec).unwrap_or(0.0);
        }
        if let Some(t) = self.player.borrow().queue.current().cloned() {
            self.find_cover(&t);
        }
        self.sync_player();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_artist_knows_what_comes_before_it() {
        let links = artist_links("Dirty Suc,l0rna ,  Rico Rosa");
        let got: Vec<(&str, &str)> = links.iter().map(|a| (a.name.as_str(), a.before.as_str())).collect();
        assert_eq!(got, [("Dirty Suc", ""), ("l0rna", "Dirty Suc, "), ("Rico Rosa", "Dirty Suc, l0rna, ")]);
        assert!(artist_links("").is_empty());
        assert!(artist_links(" , ").is_empty());
    }
}
