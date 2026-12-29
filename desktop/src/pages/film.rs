//! The video in the window: libmpv plays it (libmpv.rs) and paints it into
//! the page (easel.rs), with MUSA's own controls over it. Where that can't
//! be (no libmpv, no OpenGL) it's the system's player, as ever
//! (pages/videos.rs).

use crate::app::{App, Route};
use crate::libmpv::{Lib, Mpv, Said};
use crate::pages::videos::{Source, VideoInfo};
use crate::player::owed::{self, Owed};
use crate::video;
use crate::watching::{self, Reporter, Sample, VideoCard};
use crate::*;
use slint::ComponentHandle;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

/// Left paused this long, a stream's URLs may have run out (the server
/// gives them six hours): new ones are asked for before it goes on.
const STALE: Duration = Duration::from_secs(5 * 3600);
/// A stream that breaks is asked for again, not more often than this.
const RETRY_EVERY: Duration = Duration::from_secs(60);
/// After a jump, how long the place it jumped from may still be heard.
const LANDING: Duration = Duration::from_millis(1500);
/// A jump that never lands is where a broken stream is taken up again.
const LOST: Duration = Duration::from_secs(60);
/// mpv skips the parts of a stream it can't get. Further on than this at
/// once, it isn't getting any.
const SKIPPED: f64 = 20.0;
/// How long closing the app waits for the last position to be sent.
const LAST_WORD: Duration = Duration::from_secs(1);

#[derive(Default)]
pub struct FilmState {
    /// The library, once it's been looked for.
    lib: Option<Option<Arc<Lib>>>,
    pub(crate) mpv: Option<Arc<Mpv>>,
    on: Option<Showing>,
    /// The window was full screen on its own before the video was.
    was_full: bool,
    volume_set: bool,
}

/// What has to be done about something mpv said.
#[derive(Debug, PartialEq)]
enum Turn {
    /// Only shown.
    Nothing,
    /// The position is due at the server.
    Report(f64),
    /// It can't go on.
    Broken,
}

/// The video on.
struct Showing {
    card: VideoCard,
    /// Whose viewing it is, whoever is signed in by the time it ends.
    api: api::Api,
    uid: String,
    /// What mpv was asked to open, and whether it's on it yet: until then
    /// what it says is about the one before.
    url: String,
    here: bool,
    /// The stream, any quality; none for a file.
    hls: Option<String>,
    qualities: Vec<u32>,
    pos: f64,
    /// It has played: there's a picture, and a position worth keeping.
    started: bool,
    dur: Option<f64>,
    buffered: f64,
    paused: bool,
    /// Paused by whoever watches it: mpv also pauses at the end.
    stopped: bool,
    waiting: bool,
    ended: bool,
    size: (u32, u32),
    /// Where the last jump goes, until it lands.
    aim: Option<(f64, Instant)>,
    reporter: Reporter,
    clock: Instant,
    /// When its URLs were got, and when they were last asked for again.
    got: Instant,
    retried: Option<Instant>,
    renewing: bool,
    awake: Option<crate::awake::Awake>,
}

impl Showing {
    fn new(card: VideoCard, api: api::Api, uid: String, start: f64) -> Showing {
        Showing {
            dur: card.duration_sec.filter(|d| *d > 0.0),
            card,
            api,
            uid,
            url: String::new(),
            here: false,
            hls: None,
            qualities: vec![],
            pos: start,
            started: false,
            buffered: 0.0,
            paused: false,
            stopped: false,
            waiting: true,
            ended: false,
            size: (0, 0),
            aim: None,
            reporter: Reporter::default(),
            clock: Instant::now(),
            got: Instant::now(),
            retried: None,
            renewing: false,
            awake: None,
        }
    }

    /// Something mpv said, at `now`.
    fn hear(&mut self, said: Said, now: Instant) -> Turn {
        match said {
            Said::Path(p) => {
                self.here = p == self.url;
                return Turn::Nothing;
            }
            // about mpv itself, whatever it has open
            Said::Paused(_) if self.renewing => return Turn::Nothing,
            Said::Paused(on) => {
                self.paused = on;
                return self.due(now);
            }
            Said::Failed(why) => {
                eprintln!("video: {why}");
                return Turn::Broken;
            }
            _ if !self.here => return Turn::Nothing,
            Said::Pos(p) => {
                if let Some((aim, since)) = self.aim {
                    if (p - aim).abs() <= 3.0 {
                        self.aim = None;
                    } else if now.duration_since(since) < LANDING {
                        return Turn::Nothing;
                    }
                }
                if self.hls.is_some() && self.started && p > self.pos + SKIPPED {
                    return Turn::Broken;
                }
                self.pos = p;
                self.started = true;
                return self.due(now);
            }
            Said::Dur(d) => self.dur = Some(d),
            Said::Buffered(t) => self.buffered = t,
            Said::Waiting(on) => self.waiting = on,
            Said::Ended(on) => {
                self.ended = on;
                // a stream cut short looks like its end
                if on && self.hls.is_some() && self.dur.is_some_and(|d| self.pos < d - 15.0) {
                    return Turn::Broken;
                }
            }
            Said::Width(w) => self.size.0 = w,
            Said::Height(h) => self.size.1 = h,
        }
        Turn::Nothing
    }

    /// The position to report, if it's time.
    fn due(&mut self, now: Instant) -> Turn {
        if !self.started {
            return Turn::Nothing;
        }
        let look = Sample { pos: Some(self.pos), dur: self.dur, paused: self.paused };
        match self.reporter.sample(look, now.duration_since(self.clock).as_secs_f64()) {
            Some(p) => Turn::Report(p),
            None => Turn::Nothing,
        }
    }

    /// Where a jump to `to` goes.
    fn jump(&mut self, to: f64, now: Instant) -> f64 {
        let end = self.dur.map_or(f64::MAX, |d| (d - 0.5).max(0.0));
        let to = to.clamp(0.0, end);
        self.pos = to;
        self.ended = false;
        self.aim = Some((to, now));
        to
    }

    /// Another file for the same place, which it says: mpv is told by who
    /// asks.
    fn reopen(&mut self, url: String, now: Instant) -> f64 {
        if let Some((aim, _)) = self.aim.filter(|(_, since)| now.duration_since(*since) < LOST) {
            self.pos = aim;
        }
        self.url = url;
        self.here = false;
        self.waiting = true;
        self.ended = false;
        self.aim = None;
        self.pos
    }

    fn quality(&self, asked: u32) -> Option<u32> {
        self.hls.as_ref().map(|_| video::seen_in(asked, &video::offered(&self.qualities)))
    }
}

/// libmpv, ready to play: the one there is, or a new one and what it says.
pub(crate) type Player = (Arc<Mpv>, Option<mpsc::UnboundedReceiver<Said>>);

/// What's needed to look for it off the UI thread.
pub(crate) struct Finder {
    lib: Option<Option<Arc<Lib>>>,
    mpv: Option<Arc<Mpv>>,
    gl: bool,
}

impl Finder {
    /// Loading it takes a moment the first time.
    pub(crate) fn find(self) -> Option<Player> {
        if !self.gl {
            return None;
        }
        if let Some(mpv) = self.mpv {
            return Some((mpv, None));
        }
        let lib = match self.lib {
            Some(known) => known,
            None => crate::libmpv::load(),
        }?;
        let (tx, rx) = mpsc::unbounded_channel();
        match Mpv::new(lib, move |said| drop(tx.send(said))) {
            Ok(mpv) => Some((mpv, Some(rx))),
            Err(e) => {
                eprintln!("video: libmpv: {e}");
                None
            }
        }
    }
}

impl App {
    pub fn wire_film(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Film>();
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
        on!(on_toggle, |app| app.film_toggle());
        on!(on_seek, |app, to| app.film_seek(f64::from(to)));
        on!(on_seek_by, |app, by| {
            let at = app.film.borrow().on.as_ref().map(|s| s.pos);
            if let Some(at) = at {
                app.film_seek(at + f64::from(by));
            }
        });
        on!(on_set_volume, |app, v| app.film_volume(Some(v), None));
        on!(on_mute, |app| {
            let muted = app.settings.borrow().video_muted;
            app.film_volume(None, Some(!muted));
        });
        on!(on_fullscreen, |app| {
            let full = app.ui().global::<Film>().get_full();
            app.film_full(!full);
        });
        on!(on_quality_menu, |app, x, y| app.quality_menu(x, y));
        g.set_volume(self.settings.borrow().video_volume);
        g.set_muted(self.settings.borrow().video_muted);
    }

    pub(crate) fn film_finder(&self) -> Finder {
        let f = self.film.borrow();
        Finder { lib: f.lib.clone(), mpv: f.mpv.clone(), gl: self.canvas.has_gl() }
    }

    /// What the finder found is kept, and listened to from here on.
    pub(crate) fn film_found(self: &Rc<Self>, player: Option<Player>) -> Option<Arc<Mpv>> {
        let Some((mpv, said)) = player else {
            self.film.borrow_mut().lib = Some(None);
            return None;
        };
        if let Some(mut said) = said {
            // two clicks may have looked for it at once: the first one stays
            let first = self.film.borrow().mpv.clone();
            if first.is_some() {
                rt().spawn_blocking(move || mpv.quit());
                return first;
            }
            {
                let mut f = self.film.borrow_mut();
                f.lib = Some(Some(mpv.lib.clone()));
                f.mpv = Some(mpv.clone());
            }
            let weak = Rc::downgrade(self);
            let _ = slint::spawn_local(async move {
                while let Some(s) = said.recv().await {
                    let Some(app) = weak.upgrade() else { return };
                    app.film_hear(s);
                }
            });
        }
        Some(mpv)
    }

    /// Plays it in the page, from `start`; `outside` if it turns out it
    /// can't be done here.
    pub(crate) fn film_open(self: &Rc<Self>, mpv: Arc<Mpv>, card: VideoCard, src: Source, qualities: Vec<u32>, start: f64, outside: impl FnOnce(&Rc<App>) + 'static) {
        self.film_close();
        let mut s = Showing::new(card, self.api(), self.account_uid(), start);
        s.url = match &src {
            Source::Hls(hls) => video::single(hls, self.video_quality()),
            Source::Url(url) => url.clone(),
            Source::File(f) => f.to_string_lossy().into_owned(),
        };
        if let Source::Hls(hls) = &src {
            s.hls = Some(hls.clone());
            s.qualities = qualities;
        }
        let url = s.url.clone();
        self.film.borrow_mut().on = Some(s);
        self.pause_for_video();
        self.film_sync();
        let weak = Rc::downgrade(self);
        let player = mpv.clone();
        self.canvas.prepare(&self.ui(), mpv, move |made| {
            let Some(app) = weak.upgrade() else { return };
            // left meanwhile
            if app.film.borrow().on.as_ref().is_none_or(|s| s.url != url) {
                return;
            }
            if let Err(e) = made {
                eprintln!("video: no picture in the window: {e}");
                {
                    let mut f = app.film.borrow_mut();
                    f.lib = Some(None);
                    f.mpv = None;
                    f.on = None;
                }
                app.film_sync();
                app.watch_sync();
                return outside(&app);
            }
            app.canvas.show(&app.ui(), true);
            app.film_apply_volume();
            player.set("pause", "no");
            app.film_load(start);
        });
    }

    /// mpv opens what's to be shown, at `at`.
    fn film_load(&self, at: f64) {
        let f = self.film.borrow();
        let (Some(mpv), Some(s)) = (&f.mpv, &f.on) else { return };
        // the last one's place isn't this one's
        mpv.set("start", &if at > 0.0 { format!("{at:.3}") } else { "none".into() });
        mpv.command(&["loadfile", &s.url, "replace"]);
    }

    fn film_hear(self: &Rc<Self>, said: Said) {
        let turn = {
            let mut f = self.film.borrow_mut();
            let Some(s) = f.on.as_mut() else { return };
            s.hear(said, Instant::now())
        };
        match turn {
            Turn::Nothing => {}
            Turn::Report(pos) => self.film_report(pos),
            Turn::Broken => return self.film_broken(),
        }
        self.film_sync();
    }

    /// The position goes to the server, and to the history here.
    fn film_report(self: &Rc<Self>, pos: f64) {
        let Some((api, uid, card, dur)) = self.film.borrow().on.as_ref().map(|s| (s.api.clone(), s.uid.clone(), s.card.clone(), s.dur)) else { return };
        if watching::is_video_id(&card.video_id) {
            let report = report_of(&card, pos, dur);
            rt().spawn(async move {
                if let Err(e) = owed::deliver(api, uid, report).await {
                    eprintln!("video history: {e}");
                }
            });
        }
        self.viewed(&card, pos, dur);
    }

    /// A stream that stops gets new URLs once; it's over if that was tried
    /// a moment ago, or if it never started.
    fn film_broken(self: &Rc<Self>) {
        let again = self.film.borrow().on.as_ref().is_some_and(|s| s.renewing || (s.started && s.hls.is_some() && s.retried.is_none_or(|t| t.elapsed() > RETRY_EVERY)));
        if again {
            return self.film_renew();
        }
        self.film_close();
        self.toast_error(&self.t("video.playerFailed"));
    }

    fn film_renew(self: &Rc<Self>) {
        let id = {
            let mut f = self.film.borrow_mut();
            let Some(s) = f.on.as_mut() else { return };
            if std::mem::replace(&mut s.renewing, true) {
                return;
            }
            s.waiting = true;
            s.card.video_id.clone()
        };
        self.film_sync();
        let api = self.api();
        let path = format!("/api/video/{}", api::enc(&id));
        self.fetch(async move { api.get::<VideoInfo>(&path).await }, move |app, r| {
            if app.film.borrow().on.as_ref().is_none_or(|s| s.card.video_id != id || !s.renewing) {
                return;
            }
            let hls = match r {
                Ok(VideoInfo { hls: Some(hls), .. }) => app.api().url(&hls),
                Ok(_) => {
                    app.film_close();
                    return app.toast_error(&app.t("video.openFailed"));
                }
                Err(e) => {
                    app.film_close();
                    return app.video_error(&e);
                }
            };
            let url = video::single(&hls, app.video_quality());
            let at = {
                let mut f = app.film.borrow_mut();
                let f = &mut *f;
                let (Some(mpv), Some(s)) = (&f.mpv, f.on.as_mut()) else { return };
                s.renewing = false;
                s.paused = s.stopped;
                mpv.set("pause", if s.stopped { "yes" } else { "no" });
                s.retried = Some(Instant::now());
                s.got = Instant::now();
                s.hls = Some(hls);
                s.reopen(url, Instant::now())
            };
            app.film_load(at);
            app.film_sync();
        });
    }

    pub(crate) fn film_toggle(self: &Rc<Self>) {
        enum Do {
            Pause(bool),
            Again,
            Renew,
        }
        let what = {
            let f = self.film.borrow();
            let Some(s) = &f.on else { return };
            if !s.paused && !s.ended {
                Do::Pause(true)
            } else if s.hls.is_some() && s.got.elapsed() > STALE {
                Do::Renew
            } else if s.ended {
                Do::Again
            } else {
                Do::Pause(false)
            }
        };
        match what {
            Do::Pause(on) => return self.film_pause(on),
            Do::Again => self.film_seek(0.0),
            Do::Renew => {}
        }
        self.film_pause(false);
        if matches!(what, Do::Renew) {
            self.film_renew();
        }
    }

    pub(crate) fn film_pause(self: &Rc<Self>, on: bool) {
        {
            let mut f = self.film.borrow_mut();
            let f = &mut *f;
            let (Some(mpv), Some(s)) = (&f.mpv, f.on.as_mut()) else { return };
            // it says so itself in a moment: the key answers at once
            s.paused = on;
            s.stopped = on;
            mpv.set("pause", if on { "yes" } else { "no" });
        }
        if !on {
            self.pause_for_video();
        }
        self.film_sync();
    }

    pub(crate) fn film_pause_for_music(self: &Rc<Self>) {
        let playing = self.film.borrow().on.as_ref().is_some_and(|s| !s.paused && !s.ended);
        if playing {
            self.film_pause(true);
        }
    }

    /// It's playing, or paused but the last thing that did: the media keys
    /// are its.
    pub(crate) fn film_has_keys(&self) -> bool {
        self.film.borrow().on.is_some() && (self.elsewhere() || !self.player.borrow().wants_play())
    }

    fn film_seek(self: &Rc<Self>, to: f64) {
        {
            let mut f = self.film.borrow_mut();
            let f = &mut *f;
            let (Some(mpv), Some(s)) = (&f.mpv, f.on.as_mut()) else { return };
            let to = s.jump(to, Instant::now());
            // not open yet: it opens there
            if s.started {
                mpv.command(&["seek", &format!("{to:.3}"), "absolute"]);
            }
        }
        self.film_sync();
    }

    fn film_volume(self: &Rc<Self>, volume: Option<f32>, muted: Option<bool>) {
        {
            let mut s = self.settings.borrow_mut();
            if let Some(v) = volume {
                s.video_volume = v.clamp(0.0, 1.0);
                // turned up is heard
                s.video_muted = false;
            }
            if let Some(m) = muted {
                s.video_muted = m;
            }
        }
        self.film_apply_volume();
        // dragging it changes it many times a second: written once
        if !std::mem::replace(&mut self.film.borrow_mut().volume_set, true) {
            let weak = Rc::downgrade(self);
            slint::Timer::single_shot(Duration::from_millis(800), move || {
                if let Some(app) = weak.upgrade() {
                    app.film.borrow_mut().volume_set = false;
                    app.settings.borrow_mut().save();
                }
            });
        }
    }

    fn film_apply_volume(&self) {
        let (volume, muted) = {
            let s = self.settings.borrow();
            (s.video_volume, s.video_muted)
        };
        let ui = self.ui();
        let g = ui.global::<Film>();
        g.set_volume(volume);
        g.set_muted(muted);
        if let Some(mpv) = &self.film.borrow().mpv {
            mpv.set("volume", &format!("{:.1}", volume * 100.0));
            mpv.set("mute", if muted { "yes" } else { "no" });
        }
    }

    /// Another quality for the video on: it goes on from where it is.
    pub(crate) fn film_quality(self: &Rc<Self>, id: &str, quality: u32) {
        let at = {
            let mut f = self.film.borrow_mut();
            let Some(s) = f.on.as_mut().filter(|s| s.card.video_id == id) else { return };
            let Some(url) = s.hls.as_ref().map(|hls| video::single(hls, quality)) else { return };
            // one it isn't in: it's in the best there is already
            if s.renewing || s.quality(quality) == s.quality(self.film_quality_now(&s.url)) {
                return;
            }
            s.reopen(url, Instant::now())
        };
        self.film_load(at);
        self.film_sync();
    }

    /// The quality a stream's URL asks for.
    fn film_quality_now(&self, url: &str) -> u32 {
        url.rsplit_once("max_height=").and_then(|(_, q)| q.parse().ok()).unwrap_or_default()
    }

    /// What the server says the video on comes in; nothing said, nothing on.
    pub(crate) fn film_qualities(&self, id: &str) -> Vec<u32> {
        self.film.borrow().on.as_ref().filter(|s| s.card.video_id == id).map(|s| s.qualities.clone()).unwrap_or_default()
    }

    /// The size of the picture, where that video is on.
    pub(crate) fn film_size(&self, id: &str) -> Option<(u32, u32)> {
        self.film.borrow().on.as_ref().filter(|s| s.card.video_id == id && s.size.0 > 0 && s.size.1 > 0).map(|s| s.size)
    }

    pub(crate) fn film_on(&self) -> bool {
        self.film.borrow().on.is_some()
    }

    fn film_full(self: &Rc<Self>, on: bool) {
        let ui = self.ui();
        let g = ui.global::<Film>();
        if on == g.get_full() || (on && !self.film_on()) {
            return;
        }
        if on {
            self.film.borrow_mut().was_full = ui.window().is_fullscreen();
        }
        g.set_full(on);
        if !self.film.borrow().was_full {
            ui.window().set_fullscreen(on);
        }
    }

    /// The window has another size: out of full screen, maybe, by the window
    /// manager's own key. It may be on its way in: looked at in a moment.
    pub(crate) fn film_resized(self: &Rc<Self>) {
        if !self.ui().global::<Film>().get_full() {
            return;
        }
        let weak = Rc::downgrade(self);
        slint::Timer::single_shot(Duration::from_millis(500), move || {
            if let Some(app) = weak.upgrade() {
                if !app.ui().window().is_fullscreen() {
                    app.ui().global::<Film>().set_full(false);
                }
            }
        });
    }

    /// Another page: the video stays on its own.
    pub(crate) fn film_route(self: &Rc<Self>, route: &Route) {
        let left = self.film.borrow().on.as_ref().is_some_and(|s| route.page != "video" || route.arg != s.card.video_id);
        if left {
            self.film_close();
        }
    }

    /// Off, and where it was left reported.
    pub(crate) fn film_close(self: &Rc<Self>) {
        if !self.film_on() {
            return;
        }
        self.film_full(false);
        if let Some(mpv) = &self.film.borrow().mpv {
            mpv.command(&["stop"]);
        }
        let last = self.film.borrow().on.as_ref().and_then(|s| s.started.then_some(s.pos));
        if let Some(pos) = last {
            self.film_report(pos);
        }
        self.film.borrow_mut().on = None;
        self.canvas.show(&self.ui(), false);
        self.film_sync();
        self.watch_sync();
    }

    /// The app is closing: the last position is kept here, and sent if the
    /// server takes it quickly; and mpv is taken down.
    pub fn film_quit(&self) {
        let (mpv, on) = {
            let mut f = self.film.borrow_mut();
            (f.mpv.take(), f.on.take())
        };
        if let Some(mpv) = &mpv {
            mpv.command(&["stop"]);
        }
        if let Some(s) = on {
            // the window it's about is gone
            std::mem::forget(s.awake);
            if s.started && watching::is_video_id(&s.card.video_id) {
                let report = report_of(&s.card, s.pos, s.dur);
                owed::keep(&s.uid, report.clone());
                let _ = rt().block_on(async { tokio::time::timeout(LAST_WORD, owed::deliver(s.api, s.uid, report)).await });
            }
        }
        // only once nothing paints with it, or it would wait forever
        if let Some(mpv) = mpv.filter(|_| !self.canvas.has_easel()) {
            mpv.quit();
        }
    }

    /// The page shows how the video goes.
    fn film_sync(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Film>();
        let sized = {
            let mut f = self.film.borrow_mut();
            let Some(s) = f.on.as_mut() else {
                g.set_on(false);
                g.set_started(false);
                g.set_playing(false);
                g.set_held(false);
                g.set_frame(slint::Image::default());
                return;
            };
            let playing = !s.paused && !s.ended;
            // the screen may go off again once it's paused
            if playing != s.awake.is_some() {
                s.awake = if playing { crate::awake::hold(ui.window()) } else { None };
            }
            g.set_on(true);
            g.set_started(s.started);
            g.set_playing(playing);
            g.set_waiting(s.waiting && !s.ended);
            g.set_ended(s.ended);
            g.set_position(s.pos as f32);
            g.set_duration(s.dur.unwrap_or(0.0) as f32);
            g.set_buffered(s.buffered as f32);
            g.set_title(s.card.title.clone().into());
            g.set_channel(s.card.channel.clone().into());
            g.set_quality(s.quality(self.film_quality_now(&s.url)).map(video::quality_name).unwrap_or_default().into());
            s.size
        };
        let shown = if sized.0 > 0 && sized.1 > 0 { format!("{} × {}", sized.0, sized.1) } else { String::new() };
        if ui.global::<Watch>().get_playing_at() != shown.as_str() {
            self.watch_sync();
        }
    }
}

fn report_of(card: &VideoCard, pos: f64, dur: Option<f64>) -> Owed {
    let path = format!("/api/video/history/{}", api::enc(&card.video_id));
    Owed::put(&path, watching::report_body(card, dur, pos), crate::offline::now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn showing(url: &str) -> Showing {
        let card = VideoCard { video_id: "abcDEF12345".into(), duration_sec: Some(600.0), ..Default::default() };
        let mut s = Showing::new(card, api::Api::new("http://127.0.0.1:1", None), "u".into(), 90.0);
        s.url = url.into();
        s.hls = Some("http://x/master.m3u8".into());
        s
    }

    #[test]
    fn nothing_of_the_last_video_is_taken_for_this_ones() {
        let mut s = showing("b");
        let now = Instant::now();
        for said in [Said::Path("a".into()), Said::Pos(500.0), Said::Dur(1000.0), Said::Ended(true), Said::Width(640)] {
            assert_eq!(s.hear(said, now), Turn::Nothing);
        }
        assert_eq!((s.pos, s.dur, s.ended, s.size, s.started), (90.0, Some(600.0), false, (0, 0), false));
        s.hear(Said::Path("b".into()), now);
        s.hear(Said::Dur(601.0), now);
        // the first position is a report: it started
        assert_eq!(s.hear(Said::Pos(90.2), now), Turn::Report(90.2));
        assert_eq!(s.hear(Said::Pos(90.4), now), Turn::Nothing);
        assert_eq!(s.dur, Some(601.0));
        // and so is a pause
        assert_eq!(s.hear(Said::Paused(true), now), Turn::Report(90.4));
        // the next, while it plays, 15 s later
        s.hear(Said::Paused(false), now);
        assert_eq!(s.hear(Said::Pos(95.0), now + Duration::from_secs(5)), Turn::Nothing);
        assert_eq!(s.hear(Said::Pos(105.5), now + Duration::from_secs(16)), Turn::Report(105.5));
    }

    #[test]
    fn a_jump_doesnt_go_back_before_it_lands() {
        let mut s = showing("a");
        let now = Instant::now();
        s.hear(Said::Path("a".into()), now);
        s.hear(Said::Pos(100.0), now);
        assert_eq!(s.jump(300.0, now), 300.0);
        s.hear(Said::Pos(100.2), now);
        assert_eq!(s.pos, 300.0);
        s.hear(Said::Pos(299.8), now);
        s.hear(Said::Pos(300.0), now);
        assert_eq!((s.pos, s.aim.is_none()), (300.0, true));
        // one that lands elsewhere (the nearest there is) is believed later
        s.jump(500.0, now);
        s.hear(Said::Pos(480.0), now + Duration::from_secs(2));
        assert_eq!(s.pos, 480.0);
        // never past the end, nor before the start
        assert_eq!(s.jump(9999.0, now), 599.5);
        assert_eq!(s.jump(-5.0, now), 0.0);
    }

    #[test]
    fn a_stream_cut_short_isnt_the_end() {
        let mut s = showing("a");
        let now = Instant::now();
        s.hear(Said::Path("a".into()), now);
        s.hear(Said::Pos(200.0), now);
        assert_eq!(s.hear(Said::Ended(true), now), Turn::Broken);
        s.jump(599.0, now);
        s.hear(Said::Pos(599.0), now);
        assert_eq!(s.hear(Said::Ended(true), now), Turn::Nothing);
        assert!(s.ended);
        assert_eq!(s.hear(Said::Failed("no".into()), now), Turn::Broken);
        // nothing more to be had: mpv skips all of it, and is at the end
        let mut s = showing("a");
        s.hear(Said::Path("a".into()), now);
        s.hear(Said::Pos(200.0), now);
        s.hear(Said::Pos(207.0), now);
        assert_eq!(s.hear(Said::Pos(599.0), now), Turn::Broken);
        assert_eq!(s.pos, 207.0);
        // its own pause there isn't the watcher's
        s.renewing = true;
        assert_eq!(s.hear(Said::Paused(true), now), Turn::Nothing);
        assert!(!s.paused && !s.stopped);
        // a jump that takes long to land is no skip
        s.renewing = false;
        s.jump(500.0, now);
        s.hear(Said::Pos(500.0), now + Duration::from_secs(9));
        assert_eq!(s.pos, 500.0);
        // one that never does is where it goes on with new URLs
        s.jump(300.0, now);
        s.hear(Said::Pos(120.0), now + Duration::from_secs(3));
        assert_eq!(s.pos, 120.0);
        assert_eq!(s.reopen("b".into(), now + Duration::from_secs(4)), 300.0);
        assert!(s.waiting && s.aim.is_none() && !s.here);
    }
}
