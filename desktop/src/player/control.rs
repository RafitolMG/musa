//! The player as the app runs it: loads the current track into the audio
//! output, follows the queue, reports plays and listens, continues with the
//! engine's picks at the tail, and keeps the queue across restarts.

use super::cmd::PlayerCmd;
use super::output::{Controlled, Ctl, Device};
use super::owed::{self, Owed};
use super::stream;
use super::{classify, Advance, Queue, Repeat, Session};
use crate::api::ApiError;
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

/// The loaded track: its player, where it is, and its download.
pub(super) struct Loaded {
    pub(super) out: rodio::Player,
    pub(super) ctl: Arc<Ctl>,
    pub(super) stream: stream::Handle,
}

impl Drop for Loaded {
    fn drop(&mut self) {
        // first, so a read waiting on the network lets the audio thread go
        self.stream.cancel();
    }
}

#[derive(Default)]
pub struct PlayerState {
    pub queue: Queue,
    // The track before the device: fields drop in this order, and the
    // device's close waits for an audio thread the track may be holding.
    pub(super) track: Option<Loaded>,
    /// A queue arriving from another device, loaded until it's its turn.
    pub(super) stage: Option<super::handoff::Stage>,
    /// The download of the track being loaded, to stop when another comes.
    pub(super) building: Option<stream::Handle>,
    pub(super) device: Option<Device>,
    devices: u64,
    /// The device's count when paused: still the same on resume, it's gone.
    pub(super) paused_beat: Option<(u64, std::time::Instant)>,
    /// Bumped per load: late results of an older load are dropped.
    pub(super) gen: u64,
    /// Bumped when the queue is replaced: an answer for the old one is dropped.
    pub(super) queue_id: u64,
    pub(super) loaded: bool,
    /// A load (or the engine's picks at the tail) is on its way.
    pub(crate) loading: bool,
    pub(crate) playing: bool,
    pub(super) duration: f64,
    /// Heard of this song, as the 20-second play counts it.
    pub(super) listened_ms: u64,
    pub(super) play_recorded: bool,
    /// What another device taking over is told was heard, on top of where
    /// it got to: what was heard before it came from one, less where it came
    /// in. The listen here goes by `listened_ms`.
    pub(super) heard_adjust: f64,
    /// Its listen was cut by another device taking over: not a skip.
    interrupted: bool,
    pub(super) prev: Option<(Track, f64, f64)>,
    pub(super) ended_naturally: bool,
    pub(super) failures: u32,
    /// Times the playing track was opened again after its download broke.
    pub(super) resumes: u32,
    /// Times in a row it was opened again at the same spot after its output
    /// went, and that spot.
    pub(super) reopens: u32,
    reopened_at: f64,
    pub(super) pending_seek: Option<f64>,
    pub(super) session: Option<Session>,
    pub(super) radio_busy: bool,
    /// The picks on their way go straight to playing: the queue ran out
    /// at `radio_from`.
    pub(super) radio_play: bool,
    radio_from: Option<usize>,
    pub(crate) dry_at: Option<usize>,
    pub(super) seen: HashSet<String>,
    pub label: String,
    pub from: Option<Route>,
    /// The YouTube Music channel of the artist the queue came from.
    pub artist_id: Option<String>,
    /// The playlist whose recommendations the queue came from.
    pub playlist_id: Option<String>,
    pub(crate) volume: f32,
    pub(crate) muted: bool,
    /// The volume to go back to when unmuting from 0.
    loud: f32,
    since_save: u64,
    /// The play of a preview that asked to be kept (keep.rs): its video,
    /// and whether the server took it, once it says.
    pub(super) kept: Option<(String, tokio::sync::watch::Receiver<Option<bool>>)>,
    /// The download followed for each preview being kept.
    pub(super) keeps: std::collections::HashMap<String, String>,
    timer: Option<slint::Timer>,
    save_timer: Option<slint::Timer>,
    pub sleep: super::view::Sleep,
}

impl PlayerState {
    pub fn is_playing(&self) -> bool {
        self.playing && self.loaded
    }

    /// Playing, or to play once it's in.
    pub fn wants_play(&self) -> bool {
        self.playing
    }

    /// The track first: it lets go of the audio thread.
    fn close_device(&mut self) {
        self.track = None;
        self.paused_beat = None;
        if let Some(d) = self.device.take() {
            d.close();
        }
    }

    pub fn duration(&self) -> f64 {
        self.duration
    }

    /// Seconds of this song heard (seeks add nothing), what its listen says.
    pub(super) fn heard(&self) -> f64 {
        self.listened_ms as f64 / 1000.0
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Snapshot {
    queue: Vec<Track>,
    // "Playing from" and where it links
    label: String,
    from: Option<Route>,
    artist_id: Option<String>,
    playlist_id: Option<String>,
    order: Vec<usize>,
    pos: usize,
    shuffle: bool,
    repeat: u8,
    position: f64,
    /// The listen in course when it was saved: if the app closes (or is
    /// closed) before it ends, it's sent at the next start, dated then.
    listen: Option<LeftListen>,
}

#[derive(Serialize, Deserialize, Clone)]
struct LeftListen {
    /// Whose it is.
    uid: String,
    listen: Owed,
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

/// What a saved file holds, by the codec the server keeps it in.
fn local_mime(codec: &str) -> &'static str {
    match codec {
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        _ => "audio/mpeg",
    }
}

type Decoded = (rodio::Decoder<stream::HttpStream>, stream::Handle);

/// Opens a track's stream and builds its decoder, on the network runtime;
/// with `at`, seeks it there too, reading what that takes. The handle comes
/// as soon as the download starts, to stop it.
pub(super) fn open_decoder(api: crate::api::Api, track: &Track, at: Option<f64>) -> (tokio::sync::oneshot::Receiver<stream::Handle>, tokio::task::JoinHandle<Result<Decoded, ApiError>>) {
    let url = api.url(&track_url(track));
    let preview = !track.playable();
    let hint = if preview { "m4a".to_string() } else { track.codec.clone() };
    // saved on this computer: from its file, online too (it saves the data)
    let saved = crate::offline::audio(track);
    let mime = local_mime(&track.codec);
    let (tx, rx) = tokio::sync::oneshot::channel::<stream::Handle>();
    let job = rt().spawn(async move {
        let file = match saved {
            Some(path) => tokio::fs::read(&path).await.inspect_err(|e| eprintln!("load {}: {e}", path.display())).ok(),
            None => None,
        };
        let opened = match file {
            Some(bytes) => stream::local(api, bytes, mime),
            // a file gone from under the app plays from the server
            None => stream::open(api, url, preview).await?,
        };
        let handle = opened.stream.handle();
        let _ = tx.send(handle.clone());
        let spare = preview.then(|| opened.stream.again());
        tokio::task::spawn_blocking(move || {
            let build = |data: stream::HttpStream| {
                let mut b = rodio::Decoder::builder().with_data(data).with_seekable(true).with_coarse_seek(true).with_hint(&hint).with_gapless(true);
                if let Some(len) = opened.len {
                    b = b.with_byte_len(len);
                }
                if !opened.mime.is_empty() {
                    b = b.with_mime_type(&opened.mime);
                }
                b.build()
            };
            let built = build(opened.stream);
            handle.probed();
            let built = match (built, spare) {
                // the shortcut didn't work for this file: the long way
                (Err(e), Some(spare)) => {
                    eprintln!("load: {e}, probing it whole");
                    build(spare)
                }
                (r, _) => r,
            };
            let mut decoder = built.map_err(|e| ApiError { status: crate::api::UNREADABLE, message: e.to_string() })?;
            if let Some(at) = at.filter(|a| *a > 0.0) {
                use rodio::Source;
                if let Err(e) = decoder.try_seek(Duration::from_secs_f64(at)) {
                    eprintln!("seek: {e}");
                }
            }
            Ok((decoder, handle))
        })
        .await
        .map_err(|e| ApiError { status: crate::api::UNREADABLE, message: e.to_string() })?
    });
    (rx, job)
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
        on!(on_like, |a: &Rc<App>| {
            let t = a.shown_track();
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
        self.wire_player_cmds();
        self.wire_queue();
        self.apply_volume();
        self.restore_snapshot();
        // Debug builds only: start the restored queue and open a view
        // (YTDL_OPEN=now|queue), to try the player without a mouse.
        #[cfg(debug_assertions)]
        {
            if std::env::var_os("YTDL_AUTOPLAY").is_some() {
                self.player_cmd(PlayerCmd::Toggle);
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
            "queue" => self.ui().global::<Player>().invoke_open_queue(true),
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
            // route:page:arg, a page with its argument
            "route" => {
                let (page, arg) = arg.split_once(':').unwrap_or((arg, ""));
                self.go(page, arg);
            }
            // the collection's save key (save it on the computer, or remove it)
            "offtoggle" => self.ui().global::<Coll>().invoke_off_toggle(),
            // the toast's key (a removal's "delete")
            "toastact" => {
                let n = slint::Model::row_count(&*self.toasts);
                let id = n.checked_sub(1).and_then(|i| slint::Model::row_data(&*self.toasts, i)).map(|t| t.id);
                if let Some(id) = id {
                    self.ui().global::<Toasts>().invoke_act(id);
                }
            }
            // play:N plays the list on screen from its Nth; next skips
            "play" => {
                let shown = self.coll.borrow().shown.clone();
                self.player_cmd(PlayerCmd::load(shown, arg.parse().unwrap_or(0), String::new(), None));
            }
            "next" => self.player_cmd(PlayerCmd::Next),
            "toggle" => self.player_cmd(PlayerCmd::Toggle),
            "vol" => self.player_cmd(PlayerCmd::Volume(arg.parse().unwrap_or(1.0))),
            // a device of the picker, by its id or how its name starts
            "device" => {
                let ui = self.ui();
                let g = ui.global::<Devices>();
                let row = slint::Model::iter(&g.get_devices()).find(|d| d.id == arg || d.name.starts_with(arg));
                if let Some(d) = row {
                    g.invoke_pick(d.id);
                }
            }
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
            // pad:N,DY,MS,K, two fingers scrolling: N events of DY px, K at a
            // time every MS, and let go
            "pad" => {
                let mut n = arg.split(',').map(|v| v.parse::<f64>().unwrap_or(0.0));
                let mut arg = || n.next().unwrap_or(0.0);
                let (count, dy, ms, k) = (arg() as usize, arg(), arg() as u64, arg().max(1.0) as usize);
                pad(self.ui.clone(), count, 0, dy, Duration::from_millis(ms), k);
            }
            // hover:X,Y, the pointer to logical X,Y
            "hover" => {
                let (x, y) = arg.split_once(',').unwrap_or(("0", "0"));
                let at = slint::LogicalPosition::new(x.parse().unwrap_or(0.0), y.parse().unwrap_or(0.0));
                self.ui().window().dispatch_event(slint::platform::WindowEvent::PointerMoved { position: at });
            }
            // mpv:word|word..., a command for the video in the window
            // (print-text|${frame-drop-count}, with MUSA_MPV_LOG=info)
            "mpv" => {
                if let Some(mpv) = &self.film.borrow().mpv {
                    mpv.command(&arg.split('|').collect::<Vec<_>>());
                }
            }
            // click:X,Y, a left click at logical X,Y (opens popups no step
            // reaches); ctrlclick and shiftclick with the key held, and
            // rclick with the right button
            "click" | "ctrlclick" | "shiftclick" | "rclick" => {
                use slint::platform::{Key, PointerEventButton, WindowEvent};
                let (x, y) = arg.split_once(',').unwrap_or(("0", "0"));
                let at = slint::LogicalPosition::new(x.parse().unwrap_or(0.0), y.parse().unwrap_or(0.0));
                let ui = self.ui();
                let w = ui.window();
                let held: Option<SharedString> = match cmd {
                    "ctrlclick" => Some(Key::Control.into()),
                    "shiftclick" => Some(Key::Shift.into()),
                    _ => None,
                };
                let button = if cmd == "rclick" { PointerEventButton::Right } else { PointerEventButton::Left };
                w.dispatch_event(WindowEvent::PointerMoved { position: at });
                if let Some(text) = held.clone() {
                    w.dispatch_event(WindowEvent::KeyPressed { text });
                }
                w.dispatch_event(WindowEvent::PointerPressed { position: at, button });
                // let go a moment later, as a hand does
                let ui = self.ui.clone();
                slint::Timer::single_shot(Duration::from_millis(60), move || {
                    let Some(ui) = ui.upgrade() else { return };
                    ui.window().dispatch_event(WindowEvent::PointerReleased { position: at, button });
                    if let Some(text) = held {
                        ui.window().dispatch_event(WindowEvent::KeyReleased { text });
                    }
                });
            }
            // the YouTube account: ytconnect, ytsync, ytdisconnect (its sheet)
            // and ytconfirm; focus as the window getting it back
            "ytconnect" => self.ui().global::<YtLink>().invoke_connect(),
            "ytsync" => self.ui().global::<YtLink>().invoke_sync(),
            "ytdisconnect" => self.ui().global::<YtLink>().invoke_ask_disconnect(),
            "ytconfirm" => self.ui().global::<YtLink>().invoke_confirm_disconnect(),
            "focus" => self.yt_focused(),
            "reload" => self.reload_page(),
            // the videos zone's Para ti: vdismiss:N, vmenu:N its menu, and
            // vundismiss
            "vdismiss" => self.ui().global::<Vz>().invoke_dismiss(arg.parse::<i32>().unwrap_or(0)),
            "vmenu" => self.ui().global::<Vz>().invoke_card_menu(arg.parse::<i32>().unwrap_or(0), 700.0, 400.0),
            "vundismiss" => self.ui().global::<Vz>().invoke_undismiss(),
            // the big play key of a collection or an artist
            "playall" => self.ui().global::<Coll>().invoke_play(),
            // an artist's page: artkind:N picks a discography tab, artall
            // is its "See all", artmore the popular songs' "See more"
            "artkind" => self.ui().global::<Art>().invoke_pick_kind(arg.parse::<i32>().unwrap_or(0)),
            "artall" => self.ui().global::<Art>().invoke_see_all(),
            "artmore" => self.ui().global::<Art>().invoke_more_popular(),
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
            // type:text into the focused field; key:tab|enter|ctrl+a presses that key
            "type" | "key" => {
                use slint::platform::{Key, WindowEvent};
                let keys: Vec<SharedString> = match (cmd, arg) {
                    ("key", "tab") => vec![Key::Tab.into()],
                    ("key", "enter") => vec![Key::Return.into()],
                    ("key", "esc") => vec![Key::Escape.into()],
                    ("key", "back") => vec![Key::Backspace.into()],
                    ("key", _) => vec![],
                    _ => arg.chars().map(|c| SharedString::from(c.to_string())).collect(),
                };
                let ui = self.ui();
                let w = ui.window();
                if let ("key", Some(c)) = (cmd, arg.strip_prefix("ctrl+")) {
                    w.dispatch_event(WindowEvent::KeyPressed { text: Key::Control.into() });
                    w.dispatch_event(WindowEvent::KeyPressed { text: c.into() });
                    w.dispatch_event(WindowEvent::KeyReleased { text: c.into() });
                    w.dispatch_event(WindowEvent::KeyReleased { text: Key::Control.into() });
                }
                for text in keys {
                    w.dispatch_event(WindowEvent::KeyPressed { text: text.clone() });
                    w.dispatch_event(WindowEvent::KeyReleased { text });
                }
            }
            _ => {}
        }
    }

    /// The default device, opened if it isn't (or was lost without a word).
    pub(super) fn device(self: &Rc<Self>) -> bool {
        let dead = self.player.borrow().device.as_ref().is_some_and(|d| !d.alive());
        if dead {
            eprintln!("audio output: the device stopped playing");
            self.player.borrow_mut().close_device();
        }
        if self.player.borrow().device.is_some() {
            return true;
        }
        let id = {
            let mut p = self.player.borrow_mut();
            p.devices += 1;
            p.devices
        };
        let lost = move || {
            let _ = slint::invoke_from_event_loop(move || with_app(|app| app.output_lost(id)));
        };
        match Device::open(id, lost) {
            Ok(d) => {
                self.player.borrow_mut().device = Some(d);
                true
            }
            Err(e) => {
                eprintln!("audio output: {e}");
                false
            }
        }
    }

    /// The device went away (unplugged, the sound server restarted): the
    /// track opens again on the default one, from where it was.
    fn output_lost(self: &Rc<Self>, id: u64) {
        if self.player.borrow().device.as_ref().map(|d| d.id) != Some(id) {
            return;
        }
        let at = self.position();
        let (loaded, playing) = {
            let mut p = self.player.borrow_mut();
            p.close_device();
            (p.loaded, p.playing)
        };
        if loaded {
            self.reopen(at, playing);
        }
    }

    /// The song again from `at` on a new output. An output that keeps dying
    /// at the same spot (a decoder panicking there takes the audio thread
    /// down) gets two goes, then the next song.
    fn reopen(self: &Rc<Self>, at: f64, autoplay: bool) {
        let again = {
            let mut p = self.player.borrow_mut();
            p.reopens = if p.reopens > 0 && (at - p.reopened_at).abs() < 5.0 { p.reopens + 1 } else { 1 };
            p.reopened_at = at;
            p.reopens <= 2
        };
        if again {
            self.reload(at, autoplay);
            return;
        }
        {
            let mut p = self.player.borrow_mut();
            p.loaded = false;
            p.track = None;
            p.pending_seek = Some(at);
        }
        let t = self.player.borrow().queue.current().cloned();
        if let Some(t) = t {
            self.give_up(&t);
        }
    }

    pub fn position(&self) -> f64 {
        let p = self.player.borrow();
        if !p.loaded {
            return p.pending_seek.unwrap_or(0.0);
        }
        p.track.as_ref().map(|t| t.ctl.position()).unwrap_or(0.0)
    }

    /// Replace the queue and play from `i`; the playing track toggles
    /// instead. `artist_id`: the queue is an artist's whose YouTube Music
    /// channel is known (their page asks for more of them by it);
    /// `playlist_id`, a playlist's recommendations (it goes on with more of
    /// them).
    pub(super) fn play_tracks_from(self: &Rc<Self>, tracks: Vec<Track>, i: usize, label: String, from: Option<Route>, artist_id: Option<String>, playlist_id: Option<String>) {
        let tracks: Vec<Track> = tracks.iter().map(|t| self.here(t)).collect();
        if tracks.is_empty() {
            return;
        }
        let i = i.min(tracks.len() - 1);
        let same = self.player.borrow().queue.current().map(crate::lists::key) == Some(crate::lists::key(&tracks[i]));
        if !(same && self.player.borrow().loaded) {
            // the song that was playing counts as part of the queue it came from
            self.close_listen();
            self.report_previous();
        }
        {
            let mut p = self.player.borrow_mut();
            p.seen.clear();
            p.dry_at = None;
            p.queue_id += 1;
            p.radio_busy = false;
            p.radio_play = false;
            p.queue.play(tracks, i);
            p.label = label;
            p.from = from;
            p.artist_id = artist_id;
            p.playlist_id = playlist_id;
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

    pub(super) fn enqueue(self: &Rc<Self>, t: &Track, next: bool) {
        if self.player.borrow().queue.pos.is_none() {
            self.play_tracks_from(vec![t.clone()], 0, String::new(), None, None, None);
            return;
        }
        let t = self.here(t);
        self.player.borrow_mut().queue.insert(t, next);
        self.player_changed();
        self.toast_for(&self.t(if next { "track.playingNext" } else { "track.queued" }), ToastKind::Success, crate::app::TOAST_QUICK_MS);
    }

    /// `enqueue` for many, in their order. The caller says it.
    pub fn enqueue_many(self: &Rc<Self>, tracks: Vec<Track>, next: bool) {
        if self.player.borrow().queue.pos.is_none() {
            self.play_tracks_from(tracks, 0, String::new(), None, None, None);
        } else {
            let tracks = tracks.iter().map(|t| self.here(t)).collect();
            self.player.borrow_mut().queue.insert_many(tracks, next);
            self.player_changed();
        }
        self.connect_after_cmd();
    }

    pub(super) fn report_previous(self: &Rc<Self>) {
        drop(self.send_previous());
    }

    /// The playing song's listen, sent now, up to where it is: its request.
    pub fn send_listen(self: &Rc<Self>) -> Option<tokio::task::JoinHandle<crate::api::Result<serde_json::Value>>> {
        self.close_listen();
        self.send_previous()
    }

    /// The listen in course was the last account's: kept for them, to go
    /// when they sign in again, and nothing of it is sent with this one's
    /// session.
    pub fn owe_listen(&self) {
        self.close_listen();
        if let Some(left) = self.open_listen() {
            owed::keep(&left.uid, left.listen);
        }
        self.player.borrow_mut().prev = None;
    }

    /// A new listening session: the engine goes on from what this account
    /// heard, not from the last one's.
    pub fn new_listening_session(&self) {
        self.player.borrow_mut().session = Some(Session::new());
    }

    /// Whether what's saved on this computer may play: signed in, or with
    /// the session run out, the last account's own downloads (they play from
    /// their files). Signed out by hand, or with no account known, nothing.
    pub fn can_play_local(&self) -> bool {
        self.ui().global::<crate::Session>().get_signed_in() || self.settings.borrow().account.is_some()
    }

    /// The song loaded plays from its file here: no session needed.
    pub fn playing_from_disk(&self) -> bool {
        self.player.borrow().queue.current().is_some_and(|t| crate::offline::audio(t).is_some())
    }

    /// The listen ends here because another device took over: as far as it
    /// got, never a skip.
    pub(crate) fn end_listen_interrupted(self: &Rc<Self>) {
        self.player.borrow_mut().interrupted = true;
        self.close_listen();
        self.report_previous();
        self.player.borrow_mut().interrupted = false;
    }

    /// The listen of the loaded song ends here, with what was heard of it.
    pub(super) fn close_listen(&self) {
        let mut p = self.player.borrow_mut();
        if !p.loaded {
            return;
        }
        let heard = p.heard();
        if let Some(prev) = p.prev.as_mut() {
            prev.1 = heard;
        }
    }

    fn send_previous(self: &Rc<Self>) -> Option<tokio::task::JoinHandle<crate::api::Result<serde_json::Value>>> {
        let prev = self.player.borrow_mut().prev.take();
        let (t, heard, dur) = prev?;
        let (ended, interrupted) = {
            let p = self.player.borrow();
            (p.ended_naturally, p.interrupted)
        };
        let duration = if dur > 0.0 { Some(dur) } else { t.duration_sec };
        let outcome = listen_outcome(heard, duration, ended, interrupted);
        let session_id = {
            let mut p = self.player.borrow_mut();
            let s = p.session.get_or_insert_with(Session::new);
            s.record(&t.video_id, outcome);
            s.id.clone()
        };
        let api = self.api();
        let listen = Owed::post("/api/track/listen", self.listen_body(&t, heard, duration, outcome, &session_id), crate::offline::now_ms());
        let uid = self.account_uid();
        if t.playable() {
            return Some(rt().spawn(owed::deliver(api, uid, listen)));
        }
        // A preview's only once the server keeps the song: it logs it when
        // the song is in the catalog, dated when it ended.
        let kept = self.player.borrow().kept.clone().filter(|(v, _)| *v == t.video_id);
        let (_, mut taken) = kept?;
        Some(rt().spawn(async move {
            let ok = taken.wait_for(Option::is_some).await.map(|v| *v == Some(true)).unwrap_or(false);
            if !ok {
                return Ok(serde_json::Value::Null);
            }
            owed::deliver(api, uid, listen).await
        }))
    }

    fn listen_body(&self, t: &Track, heard: f64, duration: Option<f64>, outcome: &str, session_id: &str) -> serde_json::Value {
        let mut body = json!({
            "video_id": t.video_id,
            "listened_sec": heard.round() as i64,
            "duration_sec": duration,
            "outcome": outcome,
            "session_id": session_id,
        });
        if let Some(kind) = self.listen_context() {
            body["context"] = json!(kind);
        }
        body
    }

    /// The listen open now, as it would go if the app closed here: never a
    /// skip, since how it would have ended isn't known (the web's
    /// pickUpListen). None for a preview, whose listen waits on its keep.
    fn open_listen(&self) -> Option<LeftListen> {
        let (t, heard, duration, session_id) = {
            let p = self.player.borrow();
            let (t, closed, dur) = p.prev.as_ref()?;
            let heard = if p.loaded { p.heard() } else { *closed };
            let duration = if *dur > 0.0 { Some(*dur) } else { t.duration_sec };
            (t.clone(), heard, duration, p.session.as_ref().map(|s| s.id.clone()).unwrap_or_default())
        };
        let uid = self.account_uid();
        if heard < 1.0 || !t.playable() || uid.is_empty() {
            return None;
        }
        let outcome = listen_outcome(heard, duration, false, true);
        let body = self.listen_body(&t, heard, duration, outcome, &session_id);
        Some(LeftListen { uid, listen: Owed::post("/api/track/listen", body, crate::offline::now_ms()) })
    }

    /// The window closed: where things were, with the listen in course,
    /// which counts at the next start.
    pub fn save_on_close(&self) {
        self.close_listen();
        self.save_snapshot();
    }

    /// What the queue playing came from, for its listens.
    fn listen_context(&self) -> Option<&'static str> {
        let p = self.player.borrow();
        context_kind(p.from.as_ref(), p.playlist_id.as_deref())
    }

    /// Whose the plays and listens are: the account signed in, or the last
    /// one, whose own songs still play with the session gone.
    pub(crate) fn account_uid(&self) -> String {
        self.settings.borrow().account.as_ref().map(|a| a.user_id.clone()).unwrap_or_default()
    }

    /// The plays and listens that couldn't go before, now that the server
    /// answers (owed.rs).
    pub fn send_owed(&self) {
        let uid = self.account_uid();
        if uid.is_empty() || !self.ui().global::<crate::Session>().get_signed_in() {
            return;
        }
        rt().spawn(owed::send_all(self.api(), uid));
    }

    /// Load the queue's current track; `autoplay` false resumes paused.
    pub fn load_current(self: &Rc<Self>, autoplay: bool) {
        // How far the outgoing track got, before its source is dropped.
        self.close_listen();
        self.report_previous();
        let Some(track) = self.player.borrow().queue.current().cloned() else {
            self.stop_player();
            return;
        };
        {
            let mut p = self.player.borrow_mut();
            p.loaded = false;
            p.playing = autoplay;
            p.duration = track.duration_sec.unwrap_or(0.0);
            p.listened_ms = 0;
            p.play_recorded = false;
            p.heard_adjust = 0.0;
            p.kept = None;
            p.ended_naturally = false;
            p.resumes = 0;
            p.reopens = 0;
            if autoplay {
                p.pending_seek = None;
            }
        }
        self.find_cover(&track);
        self.start_load(track);
    }

    /// The same track again from `at`, after its device or its download
    /// went: not a new play.
    fn reload(self: &Rc<Self>, at: f64, autoplay: bool) {
        let Some(track) = self.player.borrow().queue.current().cloned() else { return };
        {
            let mut p = self.player.borrow_mut();
            p.loaded = false;
            p.playing = autoplay;
            p.pending_seek = (at > 0.5).then_some(at);
        }
        self.start_load(track);
    }

    pub(super) fn start_load(self: &Rc<Self>, track: Track) {
        let gen = {
            let mut p = self.player.borrow_mut();
            p.gen += 1;
            p.loading = true;
            p.track = None;
            if let Some(b) = p.building.take() {
                b.cancel();
            }
            p.gen
        };
        self.player_changed();
        self.ui().global::<Player>().set_loading(true);

        let (rx, job) = open_decoder(self.api(), &track, None);
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            if let Ok(handle) = rx.await {
                let mut p = app.player.borrow_mut();
                if p.gen == gen {
                    p.building = Some(handle);
                } else {
                    handle.cancel();
                }
            }
        });
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let res = job.await.unwrap_or_else(|e| Err(ApiError { status: crate::api::UNREADABLE, message: e.to_string() }));
            if app.player.borrow().gen != gen {
                return;
            }
            app.player.borrow_mut().building = None;
            match res {
                Ok((decoder, handle)) => app.loaded(gen, decoder, handle, track),
                Err(e) if e.status == 401 => app.session_lost(),
                Err(e) if e.offline() || e.unavailable() => {
                    eprintln!("load {}: {e}", track.video_id);
                    app.load_offline();
                }
                Err(e) => {
                    eprintln!("load {}: {e}", track.video_id);
                    app.give_up(&track);
                }
            }
        });
    }

    pub(super) fn loaded(self: &Rc<Self>, gen: u64, decoder: rodio::Decoder<stream::HttpStream>, handle: stream::Handle, track: Track) {
        use rodio::Source;
        if !self.device() {
            {
                let mut p = self.player.borrow_mut();
                p.loading = false;
                p.playing = false;
            }
            self.ui().global::<Player>().set_loading(false);
            self.toast_error(&self.t("player.noOutput"));
            self.player_changed();
            return;
        }
        let total = decoder.total_duration().map(|d| d.as_secs_f64());
        let ctl = Arc::new(Ctl::default());
        let Some(out) = self.player.borrow().device.as_ref().map(Device::player) else { return };
        out.pause();
        out.append(Controlled::new(decoder, ctl.clone()));
        out.append(rodio::source::EmptyCallback::new(Box::new(move || {
            let _ = slint::invoke_from_event_loop(move || with_app(|app| app.ended(gen)));
        })));
        {
            let mut p = self.player.borrow_mut();
            p.loaded = true;
            p.loading = false;
            p.failures = 0;
            if let Some(d) = total.filter(|d| *d > 0.0) {
                p.duration = d;
            }
            p.prev = Some((track.clone(), 0.0, p.duration));
            if let Some(s) = p.pending_seek.take() {
                ctl.seek(Duration::from_secs_f64(s));
            }
            if p.playing {
                out.play();
            }
            p.track = Some(Loaded { out, ctl, stream: handle });
        }
        self.apply_volume();
        self.ui().global::<Player>().set_loading(false);
        self.player_changed();
        self.tick();
    }

    /// The session ran out under the player: it stops where it was, the
    /// queue stays for when you're back, and the login comes up.
    fn session_lost(self: &Rc<Self>) {
        self.close_listen();
        let at = self.position();
        {
            let mut p = self.player.borrow_mut();
            p.track = None;
            p.loaded = false;
            p.loading = false;
            p.playing = false;
            p.pending_seek = (at > 1.0).then_some(at);
        }
        self.ui().global::<Player>().set_loading(false);
        self.player_changed();
        self.tick();
        self.api_error(&ApiError { status: 401, message: String::new() });
    }

    /// The server can't be reached: the song stays, paused where it was,
    /// for when it's back. Not a song that failed.
    fn load_offline(self: &Rc<Self>) {
        {
            let mut p = self.player.borrow_mut();
            p.loading = false;
            p.playing = false;
        }
        self.ui().global::<Player>().set_loading(false);
        self.player_changed();
        self.tick();
        self.save_snapshot();
        self.set_offline(true);
        self.toast_error(&self.t("player.offline"));
    }

    /// Paused, keeping the queue and the place: the session went.
    pub fn pause_for_login(self: &Rc<Self>) {
        let loading = self.player.borrow().loading;
        if loading {
            self.player.borrow_mut().playing = false;
            self.player_changed();
        } else {
            self.pause_player();
        }
        self.save_snapshot();
    }

    fn give_up(self: &Rc<Self>, t: &Track) {
        let title = if t.title.is_empty() { self.t("player.thisTrack") } else { t.title.clone() };
        // a song that broke on reopening: what was heard of it counts
        {
            let mut p = self.player.borrow_mut();
            let heard = p.heard();
            match p.prev.as_mut() {
                Some(prev) if prev.0.video_id == t.video_id => prev.1 = heard,
                _ => p.prev = None,
            }
        }
        self.report_previous();
        let stop = {
            let mut p = self.player.borrow_mut();
            p.loading = false;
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
            self.tick();
            return;
        }
        self.toast_error(&self.tp("player.skipFailed", &[("title", &title)]));
        // paused while it loaded: the next one waits paused too
        let autoplay = self.player.borrow().playing;
        self.advance(autoplay);
    }

    pub(super) fn ended(self: &Rc<Self>, gen: u64) {
        if self.player.borrow().gen != gen {
            return;
        }
        // The decoder stops the same way when the download breaks.
        let broke = self.player.borrow().track.as_ref().and_then(|t| t.stream.failure());
        if let Some(status) = broke {
            self.broke(status);
            return;
        }
        if self.sleep_at_song_end() {
            // Stop on this one: next time play starts it over.
            {
                let mut p = self.player.borrow_mut();
                p.playing = false;
                p.loaded = false;
                p.ended_naturally = true;
                let heard = p.heard();
                if let Some(prev) = p.prev.as_mut() {
                    prev.1 = heard;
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
            let heard = p.heard();
            if let Some(prev) = p.prev.as_mut() {
                prev.1 = heard;
            }
            p.loaded = false;
        }
        self.advance(true);
    }

    /// The download gave up mid-song: once more from there, then the next
    /// one, counting only what was heard.
    fn broke(self: &Rc<Self>, status: u16) {
        let at = self.position();
        if status == 401 {
            self.session_lost();
            return;
        }
        let again = {
            let mut p = self.player.borrow_mut();
            p.resumes += 1;
            p.resumes <= 2
        };
        if again {
            let playing = self.player.borrow().playing;
            self.reload(at, playing);
            return;
        }
        {
            let mut p = self.player.borrow_mut();
            p.loaded = false;
            p.track = None;
            p.ended_naturally = false;
            let heard = p.heard();
            if let Some(prev) = p.prev.as_mut() {
                prev.1 = heard;
            }
        }
        self.report_previous();
        let t = self.player.borrow().queue.current().cloned();
        if let Some(t) = t {
            self.give_up(&t);
        }
    }

    fn advance(self: &Rc<Self>, autoplay: bool) {
        let step = self.player.borrow_mut().queue.advance();
        match step {
            Advance::Moved => {
                // where the last one was is no place in this one
                self.player.borrow_mut().pending_seek = None;
                self.load_current(autoplay)
            }
            Advance::Tail => self.continue_at_tail(),
        }
    }

    pub(super) fn next_track(self: &Rc<Self>) {
        if self.player.borrow().queue.pos.is_none() {
            return;
        }
        self.advance(true);
    }

    pub(super) fn prev_track(self: &Rc<Self>) {
        if self.position() > 3.0 {
            self.seek(0.0);
            return;
        }
        self.player.borrow_mut().queue.back();
        self.load_current(true);
    }

    pub(super) fn toggle_play(self: &Rc<Self>) {
        let (loaded, loading, playing, has) = {
            let p = self.player.borrow();
            (p.loaded, p.loading, p.playing, p.queue.current().is_some())
        };
        if !has {
            return;
        }
        if !loaded && loading {
            // On its way: it starts or stays paused when it's in.
            self.player.borrow_mut().playing = !playing;
            self.player_changed();
            return;
        }
        if !loaded {
            // Unloaded with its listen open (the session or the output went):
            // the same listen goes on. Restored or ended: a new one, keeping
            // the resume point.
            let (same, seek) = {
                let p = self.player.borrow();
                let same = !p.ended_naturally && p.prev.as_ref().zip(p.queue.current()).is_some_and(|(prev, cur)| prev.0.video_id == cur.video_id);
                (same, p.pending_seek)
            };
            if same {
                self.reload(seek.unwrap_or(0.0), true);
            } else {
                self.load_current(true);
                self.player.borrow_mut().pending_seek = seek;
            }
            return;
        }
        if !playing {
            // The device went quietly: the track opens again on the default one.
            let ok = {
                let p = self.player.borrow();
                let alive = p.device.as_ref().is_some_and(|d| match p.paused_beat {
                    // it's asked for samples all along, paused or not
                    Some((beat, at)) if at.elapsed() >= Duration::from_secs(2) => d.beat() != beat || super::stream::waiting(),
                    _ => d.alive(),
                });
                alive && p.track.is_some()
            };
            if !ok {
                let at = self.position();
                self.player.borrow_mut().close_device();
                self.reopen(at, true);
                return;
            }
        }
        // its listen went with another device, or ended when one took
        // over: a new one starts here
        let fresh = !playing && self.player.borrow().prev.is_none();
        if fresh {
            let at = self.position();
            let mut p = self.player.borrow_mut();
            if let Some(cur) = p.queue.current().cloned() {
                p.prev = Some((cur, 0.0, p.duration));
                p.heard_adjust = -at;
                p.listened_ms = 0;
                p.play_recorded = false;
            }
        }
        {
            let mut p = self.player.borrow_mut();
            if let Some(t) = &p.track {
                if playing {
                    t.out.pause();
                } else {
                    t.out.play();
                }
            }
            p.playing = !playing;
            p.paused_beat = if playing { p.device.as_ref().map(|d| (d.beat(), std::time::Instant::now())) } else { None };
        }
        if playing {
            self.save_snapshot();
        }
        self.player_changed();
        self.tick();
    }

    pub(crate) fn pause_player(self: &Rc<Self>) {
        if self.player.borrow().playing {
            self.toggle_play();
        }
    }

    /// Paused, however the track is: unlike a pause, one that isn't in
    /// isn't opened to be paused.
    pub(crate) fn hold(self: &Rc<Self>) {
        let (playing, loaded) = {
            let p = self.player.borrow();
            (p.playing, p.loaded)
        };
        if loaded {
            self.pause_player();
        } else if playing {
            self.player.borrow_mut().playing = false;
            self.player_changed();
        }
    }

    pub(super) fn seek(self: &Rc<Self>, secs: f64) {
        {
            let mut p = self.player.borrow_mut();
            let dur = p.duration;
            let to = secs.clamp(0.0, if dur > 0.0 { dur } else { f64::MAX });
            match &p.track {
                Some(t) if p.loaded => t.ctl.seek(Duration::from_secs_f64(to)),
                _ => p.pending_seek = Some(to),
            }
        }
        self.sync_position();
        self.media_sync();
        self.connect_state(true);
    }

    pub(super) fn seek_by(self: &Rc<Self>, delta: f64) {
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
        self.close_listen();
        self.report_previous();
        {
            let mut p = self.player.borrow_mut();
            p.gen += 1;
            p.queue_id += 1;
            if let Some(b) = p.building.take() {
                b.cancel();
            }
            // The device goes too: an idle output still wakes the sound server.
            p.close_device();
            p.queue.clear();
            p.loaded = false;
            p.loading = false;
            p.playing = false;
            p.pending_seek = None;
            p.radio_busy = false;
            p.radio_play = false;
            p.timer = None;
        }
        self.connect_release();
        let ui = self.ui();
        let g = ui.global::<Player>();
        g.set_active(false);
        g.set_loading(false);
        g.set_now_open(false);
        g.set_queue_open(false);
        self.player_changed();
    }

    pub(super) fn apply_volume(&self) {
        let p = self.player.borrow();
        if let Some(t) = &p.track {
            t.out.set_volume(if p.muted { 0.0 } else { p.volume });
        }
    }

    pub(super) fn set_volume(self: &Rc<Self>, v: f32) {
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

    pub(super) fn set_muted(self: &Rc<Self>, muted: bool) {
        {
            let mut p = self.player.borrow_mut();
            if !muted && p.volume == 0.0 {
                p.volume = if p.loud > 0.0 { p.loud } else { 1.0 };
            }
            p.muted = muted;
        }
        self.volume_changed();
    }

    /// Mute keeps the volume, and unmuting goes back to it.
    pub(super) fn toggle_mute(self: &Rc<Self>) {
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
        {
            let mut s = self.settings.borrow_mut();
            s.volume = v;
            s.muted = muted;
            s.save();
        }
        self.connect_state(false);
    }

    /// Ask the engine to continue from this session; appends what it picks:
    /// catalog songs; for a queue played from an artist, more of theirs
    /// before the radio, those not downloaded as previews; for one played
    /// from a playlist's recommendations, more of them, previews and all;
    /// and for someone with little history of their own, YouTube Music
    /// songs as previews where the catalog has nothing of theirs.
    /// `then_play`: the queue has run out, so what comes plays.
    fn auto_radio(self: &Rc<Self>, then_play: bool) {
        // No server to ask: the queue (saved songs, say) is all there is,
        // and at its end the player stops. Asked again once it's back.
        if self.ui().global::<Lists>().get_offline() {
            let ended = {
                let mut p = self.player.borrow_mut();
                p.dry_at = Some(p.queue.order.len());
                let ended = then_play && !p.loaded;
                if ended {
                    p.playing = false;
                    p.loading = false;
                }
                ended
            };
            if ended {
                self.ui().global::<Player>().set_loading(false);
                self.toast_info(&self.t("desktop.player.offlineStopped"));
                self.player_changed();
                self.tick();
            }
            return;
        }
        let (exclude, context, queue_id, artist, playlist_id) = {
            let mut p = self.player.borrow_mut();
            if then_play {
                p.radio_play = true;
                p.radio_from = p.queue.pos;
            }
            // the ask on its way plays what it brings
            if p.radio_busy {
                return;
            }
            let Some(cur) = p.queue.current().cloned() else { return };
            p.radio_busy = true;
            let mut ex: HashSet<String> = p.queue.tracks.iter().map(|t| t.video_id.clone()).collect();
            ex.extend(p.seen.iter().cloned());
            let ctx = p.session.get_or_insert_with(Session::new).context(&cur.video_id);
            let artist = p.from.as_ref().filter(|r| r.page == "artist").map(|r| {
                let name = if p.label.is_empty() { r.arg.split('\n').next().unwrap_or_default().to_string() } else { p.label.clone() };
                (name, p.artist_id.clone())
            });
            (ex.into_iter().collect::<Vec<_>>(), ctx, p.queue_id, artist, p.playlist_id.clone())
        };
        let api = self.api();
        let mut body = json!({ "context": context, "exclude": exclude, "count": 15, "previews": 15 });
        if let Some((name, id)) = artist {
            body["artist"] = json!(name);
            if let Some(id) = id {
                body["artist_id"] = json!(id);
            }
        }
        if let Some(id) = playlist_id {
            body["playlist_id"] = json!(id);
        }
        self.fetch(
            async move {
                let v = api.call(reqwest::Method::POST, "/api/queue/next", Some(body)).await?;
                Ok(serde_json::from_value::<model::QueueNext>(v).unwrap_or_default())
            },
            move |app, r| {
                if let Some(e) = r.as_ref().err().filter(|e| e.status == 401) {
                    // the session ran out at the end of the queue: the login,
                    // with the queue kept
                    let waiting = {
                        let mut p = app.player.borrow_mut();
                        let waiting = p.queue_id == queue_id && std::mem::take(&mut p.radio_play) && !p.loaded;
                        if p.queue_id == queue_id {
                            p.radio_busy = false;
                        }
                        if waiting {
                            p.loading = false;
                            p.playing = false;
                        }
                        waiting
                    };
                    if waiting {
                        app.ui().global::<Player>().set_loading(false);
                        app.player_changed();
                        app.tick();
                    }
                    app.api_error(e);
                    return;
                }
                let (next, play) = {
                    let mut p = app.player.borrow_mut();
                    // another queue came in meanwhile: these were for the old one
                    if p.queue_id != queue_id {
                        return;
                    }
                    p.radio_busy = false;
                    // still at the end where it ran out, nothing else picked meanwhile
                    let play = std::mem::take(&mut p.radio_play) && p.queue.pos == p.radio_from && !p.loaded;
                    let existing: HashSet<String> = p.queue.tracks.iter().map(crate::lists::key).collect();
                    let fresh: Vec<Track> = match &r {
                        Ok(feed) => super::picks(feed).iter().map(|t| app.here(t)).filter(|t| !existing.contains(&crate::lists::key(t)) && !p.seen.contains(&t.video_id)).collect(),
                        Err(_) => vec![],
                    };
                    if fresh.is_empty() {
                        p.dry_at = Some(p.queue.order.len());
                    }
                    for t in &fresh {
                        p.seen.insert(t.video_id.clone());
                    }
                    let added = !fresh.is_empty();
                    p.queue.append(fresh);
                    // what comes after where it ran out: a song queued
                    // meanwhile goes before the picks
                    let next = p.queue.pos.map(|i| i + 1).filter(|i| *i < p.queue.order.len());
                    (if play || added { next } else { None }, play)
                };
                if play {
                    app.ui().global::<Player>().set_loading(false);
                    if let Some(next) = next {
                        let autoplay = {
                            let mut p = app.player.borrow_mut();
                            p.queue.pos = Some(next);
                            p.pending_seek = None;
                            p.playing
                        };
                        app.load_current(autoplay);
                    } else {
                        {
                            let mut p = app.player.borrow_mut();
                            p.playing = false;
                            p.loading = false;
                        }
                        match tail_word(&r) {
                            Tail::End => app.toast_info(&app.t("player.queueEnd")),
                            Tail::Failed => app.toast_error(&app.t("player.radioFailed")),
                        }
                        app.player_changed();
                        app.tick();
                    }
                } else if next.is_some() {
                    app.player_changed();
                }
                // the engine couldn't be reached: the shell says so, and
                // looks for the server until it's back
                if let Err(e) = &r {
                    if e.offline() || e.unavailable() {
                        app.set_offline(true);
                    }
                }
            },
        );
    }

    fn continue_at_tail(self: &Rc<Self>) {
        self.player.borrow_mut().loading = true;
        self.ui().global::<Player>().set_loading(true);
        self.auto_radio(true);
    }

    /// Square YT Music art for the playing track; the thumbnail until then.
    /// Also for the song another device plays, shown here; the OS media
    /// controls only ever get this device's.
    pub(crate) fn find_cover(self: &Rc<Self>, t: &Track) {
        self.connect_cover_for(t);
        let key = crate::lists::key(t);
        let ui = self.ui();
        ui.global::<Player>().set_cover_big(SharedString::default());
        // a saved song has its cover on disk, there with no connection; the
        // big art takes the server's, bigger than the saved 544 px, while
        // it's there
        let local = t.playable().then(|| crate::offline::cover_url(&t.video_id)).flatten();
        if let Some(local) = &local {
            ui.global::<Player>().set_cover(local.clone().into());
            if self.is_current(&key) {
                *self.media_cover.borrow_mut() = local.clone();
            }
            if ui.global::<Lists>().get_offline() || !ui.global::<crate::Session>().get_signed_in() {
                return;
            }
        } else {
            ui.global::<Player>().set_cover(t.thumbnail_url.clone().into());
            if self.is_current(&key) {
                *self.media_cover.borrow_mut() = t.thumbnail_url.clone();
            }
        }
        let saved = local.is_some();
        let api = self.api();
        let id = t.video_id.clone();
        self.fetch(
            async move { api.get::<serde_json::Value>(&format!("/api/track/{}/cover", api::enc(&id))).await },
            move |app, r| {
                let shown = app.shown_track().is_some_and(|t| crate::lists::key(&t) == key);
                let here = app.is_current(&key);
                let Some(url) = r.ok().and_then(|v| v.get("cover_url").and_then(|u| u.as_str()).map(str::to_string)) else { return };
                if saved {
                    if shown && !app.ui().global::<Lists>().get_offline() {
                        app.ui().global::<Player>().set_cover_big(url.into());
                    }
                    return;
                }
                if shown {
                    app.ui().global::<Player>().set_cover(url.clone().into());
                }
                if here {
                    *app.media_cover.borrow_mut() = url;
                    app.media_sync();
                }
            },
        );
    }

    fn is_current(&self, key: &str) -> bool {
        self.player.borrow().queue.current().is_some_and(|c| crate::lists::key(c) == key)
    }

    /// The 2 Hz clock while playing: position, the equalizer beat, the
    /// 20-second play report, the engine prefetch and the resume point.
    pub(super) fn tick(self: &Rc<Self>) {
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
        // A device can go without its error reaching here.
        let dead = self.player.borrow().device.as_ref().filter(|d| !d.alive()).map(|d| d.id);
        if let Some(id) = dead {
            eprintln!("audio output: the device stopped playing");
            self.output_lost(id);
            return;
        }
        let ui = self.ui();
        let g = ui.global::<Player>();
        g.set_beat(g.get_beat().wrapping_add(1));
        self.sync_position();
        if g.get_sleep_on() && g.get_beat() % 20 == 0 {
            self.sync_sleep();
        }
        // The OS controls only hear of the position on a change: now and then
        // too, so what they show keeps up.
        if g.get_beat() % 10 == 0 {
            self.media_sync();
        }
        let (radio, save) = {
            let mut p = self.player.borrow_mut();
            p.listened_ms += TICK_MS;
            p.since_save += TICK_MS;
            let left = p.queue.pos.map(|x| p.queue.order.len() - x).unwrap_or(0);
            let radio = p.queue.repeat == Repeat::Off && left <= 3 && p.dry_at != Some(p.queue.order.len()) && !p.radio_busy;
            let save = p.since_save >= 15_000;
            if save {
                p.since_save = 0;
            }
            (radio, save)
        };
        // handing the song to another device, the play is that one's to
        // count, unless it stays here
        if !self.connect_handing() {
            self.count_play();
        }
        if radio {
            self.auto_radio(false);
        }
        if save {
            self.save_snapshot();
        }
    }

    /// The 20-second play of the song, once it's due.
    pub(crate) fn count_play(self: &Rc<Self>) {
        let due = {
            let mut p = self.player.borrow_mut();
            let due = if !p.play_recorded && p.listened_ms >= 20_000 { p.queue.current().cloned() } else { None };
            if due.is_some() {
                p.play_recorded = true;
            }
            due
        };
        match due {
            Some(t) if t.playable() => {
                // offline, it's kept and goes later with `ago_sec`
                let body = json!({ "video_id": t.video_id, "codec": t.codec, "bitrate": t.bitrate });
                let play = Owed::post("/api/track/play", body, crate::offline::now_ms());
                rt().spawn(owed::deliver(self.api(), self.account_uid(), play));
            }
            // a preview isn't in the catalog, where a play has to point:
            // the server keeps the song and counts the play once it's in
            Some(t) if t.keepable() => self.keep_preview(&t.video_id),
            _ => {}
        }
    }

    pub(crate) fn sync_position(&self) {
        let (pos, dur, can_prev) = match self.remote_state() {
            Some(st) => (st.position_at(self.server_now()), st.track.as_ref().and_then(|t| t.duration_sec).unwrap_or(0.0), st.can_prev),
            None => {
                let p = self.player.borrow();
                (self.position(), p.duration, p.queue.can_prev())
            }
        };
        let ui = self.ui();
        let g = ui.global::<Player>();
        g.set_position(pos as f32);
        g.set_duration(dur as f32);
        g.set_position_text(fmt::duration(pos.floor()).into());
        g.set_duration_text(fmt::duration(dur).into());
        g.set_has_prev(can_prev || pos >= 3.0);
    }

    /// The song's lines: the one here, or the one another device plays.
    fn show_track(&self, g: &Player, t: Option<&Track>) {
        match t {
            Some(t) => {
                g.set_active(true);
                g.set_key(crate::lists::key(t).into());
                g.set_vid(t.video_id.clone().into());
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
                g.set_vid(SharedString::default());
            }
        }
    }

    /// Everything the bar shows, after any change to the queue or state.
    pub fn sync_player(&self) {
        let ui = self.ui();
        let g = ui.global::<Player>();
        let repeat = |r: Repeat| match r {
            Repeat::Off => 0,
            Repeat::All => 1,
            Repeat::One => 2,
        };
        if let Some(st) = self.remote_state() {
            self.show_track(&g, self.shown_track().as_ref());
            g.set_playing(st.playing);
            g.set_loading(st.buffering);
            g.set_context(SharedString::default());
            g.set_context_link(false);
            g.set_shuffle(st.shuffle);
            g.set_repeat(repeat(st.repeat));
            g.set_has_next(st.can_next);
            g.set_volume(st.volume);
            g.set_muted(st.muted || st.volume == 0.0);
            g.set_counter(SharedString::default());
            self.sync_position();
            return;
        }
        let p = self.player.borrow();
        self.show_track(&g, p.queue.current());
        g.set_playing(p.playing);
        g.set_loading(p.loading);
        g.set_context(p.label.clone().into());
        g.set_context_link(p.from.is_some());
        g.set_shuffle(p.queue.shuffle);
        g.set_repeat(repeat(p.queue.repeat));
        g.set_has_next(p.queue.can_next());
        g.set_volume(p.volume);
        g.set_muted(p.muted || p.volume == 0.0);
        let total = p.queue.tracks.len();
        g.set_counter(if total > 1 { format!("{}/{}", p.queue.pos.map(|x| x + 1).unwrap_or(0), total) } else { String::new() }.into());
        drop(p);
        self.sync_position();
    }

    pub fn player_changed(self: &Rc<Self>) {
        // it's the music's turn: the video in the window waits
        if !self.elsewhere() && self.player.borrow().wants_play() {
            self.film_pause_for_music();
        }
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
        self.connect_state(false);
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
        let listen = self.open_listen();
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
            artist_id: p.artist_id.clone(),
            playlist_id: p.playlist_id.clone(),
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
            listen,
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
        let Some(mut snap) = snapshot_path().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice::<Snapshot>(&b).ok()) else {
            return;
        };
        // the last run's listen counts, for its account, once it can be sent;
        // the state saved again below no longer has it
        if let Some(left) = snap.listen.take() {
            owed::keep(&left.uid, left.listen);
            if snap.queue.is_empty() {
                let _ = snapshot_path().map(std::fs::remove_file);
            }
        }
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
            p.artist_id = snap.artist_id;
            p.playlist_id = snap.playlist_id;
            p.duration = p.queue.current().and_then(|t| t.duration_sec).unwrap_or(0.0);
        }
        if let Some(t) = self.player.borrow().queue.current().cloned() {
            self.find_cover(&t);
        }
        self.sync_player();
        self.save_snapshot();
    }
}

/// The kind of queue a listen came from, by the names the web gives its
/// play context (playContext.ts and its callers). None for a queue with
/// no context of its own there (home, search, the library's lists).
fn context_kind(from: Option<&Route>, playlist_id: Option<&str>) -> Option<&'static str> {
    if playlist_id.is_some() {
        return Some("playlist-recs");
    }
    let r = from?;
    Some(match r.page.as_str() {
        "liked" => "liked",
        "playlist" | "explore-playlist" => "playlist",
        "album" => "album",
        "artist" => "artist",
        "mix" => "mix",
        "radio" => "radio",
        "stats" => "stats",
        // a saved copy plays as what it's a copy of
        "offline" => match crate::offline::manifest::Kind::of(&r.arg) {
            crate::offline::manifest::Kind::Liked => "liked",
            crate::offline::manifest::Kind::Album => "album",
            crate::offline::manifest::Kind::Playlist => "playlist",
            crate::offline::manifest::Kind::Songs => return None,
        },
        _ => return None,
    })
}

/// How a listen went, by the seconds heard of it: one cut by another
/// device taking over is never a skip.
fn listen_outcome(heard: f64, duration: Option<f64>, ended: bool, interrupted: bool) -> &'static str {
    match classify(heard, duration, ended) {
        "skip" if interrupted => "partial",
        o => o,
    }
}

/// What the end of the queue says when nothing came to play after it.
#[derive(PartialEq, Debug)]
enum Tail {
    /// The engine answered with nothing new: there's nothing like it left.
    End,
    /// It didn't answer: that's not the end of anything.
    Failed,
}

fn tail_word<T>(r: &Result<T, ApiError>) -> Tail {
    if r.is_ok() { Tail::End } else { Tail::Failed }
}

/// `pad:` above: `k` of the `count` events now, the rest after `every`.
#[cfg(debug_assertions)]
fn pad(ui: slint::Weak<AppWindow>, count: usize, done: usize, dy: f64, every: Duration, k: usize) {
    use slint::winit_030::winit::dpi::PhysicalPosition;
    use slint::winit_030::winit::event::{DeviceId, MouseScrollDelta, TouchPhase, WindowEvent};
    use slint::winit_030::WinitWindowAccessor;
    let _ = slint::winit_030::invoke_from_active_event_loop(move |el| {
        let Some(app) = ui.upgrade() else { return };
        let w = app.window();
        let device_id = DeviceId::dummy();
        if done == 0 {
            // over the middle of the page
            let at = w.size();
            let position = PhysicalPosition::new(at.width as f64 * 0.6, at.height as f64 * 0.5);
            let _ = w.dispatch_winit_window_event(el, &WindowEvent::CursorMoved { device_id, position });
        }
        let to = count.min(done + k);
        for i in done..=to {
            let (dy, phase) = match i {
                i if i == count => (0.0, TouchPhase::Ended),
                i if i == to => break,
                0 => (dy, TouchPhase::Started),
                _ => (dy, TouchPhase::Moved),
            };
            let delta = MouseScrollDelta::PixelDelta(PhysicalPosition::new(0.0, dy));
            let _ = w.dispatch_winit_window_event(el, &WindowEvent::MouseWheel { device_id, delta, phase });
        }
        if to < count {
            slint::Timer::single_shot(every, move || pad(ui, count, to, dy, every, k));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_queue_that_couldnt_go_on_doesnt_say_it_ended() {
        let offline = ApiError { status: 0, message: "connection refused".into() };
        assert_eq!(tail_word::<model::QueueNext>(&Err(offline)), Tail::Failed);
        let broken = ApiError { status: 500, message: "500: boom".into() };
        assert_eq!(tail_word::<model::QueueNext>(&Err(broken)), Tail::Failed);
        assert_eq!(tail_word(&Ok(model::QueueNext::default())), Tail::End);
    }

    #[test]
    fn a_listen_says_what_its_queue_came_from() {
        let r = |page: &str, arg: &str| Route { page: page.into(), arg: arg.into() };
        assert_eq!(context_kind(Some(&r("playlist", "p1")), None), Some("playlist"));
        assert_eq!(context_kind(Some(&r("playlist", "p1")), Some("p1")), Some("playlist-recs"));
        assert_eq!(context_kind(Some(&r("album", "find\nX\nY")), None), Some("album"));
        assert_eq!(context_kind(Some(&r("artist", "Rosalía")), None), Some("artist"));
        assert_eq!(context_kind(Some(&r("mix", "m1")), None), Some("mix"));
        assert_eq!(context_kind(Some(&r("liked", "")), None), Some("liked"));
        assert_eq!(context_kind(Some(&r("offline", "liked")), None), Some("liked"));
        assert_eq!(context_kind(Some(&r("offline", "album:x|y")), None), Some("album"));
        assert_eq!(context_kind(Some(&r("offline", "songs")), None), None);
        assert_eq!(context_kind(Some(&r("search", "q")), None), None);
        assert_eq!(context_kind(None, None), None);
    }

    #[test]
    fn the_listen_left_open_is_kept_with_the_state() {
        let snap: Snapshot = serde_json::from_str(r#"{"queue": [], "position": 12.5}"#).unwrap();
        assert!(snap.listen.is_none());
        let left = LeftListen { uid: "u1".into(), listen: Owed::post("/api/track/listen", json!({ "video_id": "a", "listened_sec": 40 }), 5) };
        let s = serde_json::to_string(&Snapshot { listen: Some(left), ..Default::default() }).unwrap();
        let back: Snapshot = serde_json::from_str(&s).unwrap();
        let l = back.listen.unwrap();
        assert_eq!((l.uid.as_str(), l.listen.at, &l.listen.body["listened_sec"]), ("u1", 5, &json!(40)));
        // cut by the app closing: not a skip
        assert_eq!(listen_outcome(5.0, Some(200.0), false, true), "partial");
    }

    #[test]
    fn a_listen_goes_by_what_was_heard() {
        // 10 s heard after a seek to 3:00 of 3:20 is a skip, not near complete
        let mut p = PlayerState { listened_ms: 10_000, ..Default::default() };
        assert_eq!(listen_outcome(p.heard(), Some(200.0), false, false), "skip");
        p.listened_ms = 185_500;
        assert_eq!(listen_outcome(p.heard(), Some(200.0), false, false), "complete");
        assert_eq!(listen_outcome(5.0, Some(200.0), false, true), "partial");
        assert_eq!(listen_outcome(5.0, Some(200.0), true, false), "complete");
    }

    #[test]
    fn each_artist_knows_what_comes_before_it() {
        let links = artist_links("Dirty Suc,l0rna ,  Rico Rosa");
        let got: Vec<(&str, &str)> = links.iter().map(|a| (a.name.as_str(), a.before.as_str())).collect();
        assert_eq!(got, [("Dirty Suc", ""), ("l0rna", "Dirty Suc, "), ("Rico Rosa", "Dirty Suc, l0rna, ")]);
        assert!(artist_links("").is_empty());
        assert!(artist_links(" , ").is_empty());
    }
}
