//! Moving playback between devices (docs/CONNECT.md, "Transfer"). As the
//! source this player gives what it holds and, at the switch, pauses without
//! ending the listen: the listen goes on elsewhere. As the target it loads
//! the queue's song paused at about where it will be, apart from what it
//! was playing, so an abort leaves everything as it was; at the switch it
//! takes it in and carries the listen on.

use super::control::{open_decoder, Loaded};
use super::output::{Controlled, Ctl};
use super::{stream, Queue, Session};
use crate::app::App;
use crate::connect::proto::{Context, Listen, SessionData, Snapshot};
use crate::*;
use slint::ComponentHandle;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// How far before where the song will be at the switch it's loaded: the
/// seek then goes forward into bytes already here, while one back past
/// where the download started would fetch it all again.
const LEAD: f64 = 1.0;
/// Still loading after this long, it says ready all the same: better late
/// than not at all. The switch then loads it as any song.
const READY_BY: Duration = Duration::from_secs(6);

pub struct Stage {
    xfer: String,
    snap: Snapshot,
    play: bool,
    /// Its download, while it starts.
    building: Option<stream::Handle>,
    /// Loaded, paused, and how long it is.
    ready: Option<(Loaded, f64)>,
    /// The load generation it's given at the switch: its end's, and, not
    /// loaded by then, the load's it finishes as.
    gen: Arc<AtomicU64>,
    /// `ready` went.
    answered: bool,
    /// It didn't load, after saying `ready`.
    failed: bool,
}

impl App {
    /// What this player holds, read at server time `now`, for another
    /// device to go on from. None with nothing loaded.
    pub fn handoff_snapshot(&self, now: f64) -> Option<Snapshot> {
        let position = self.position();
        let p = self.player.borrow();
        let pos = p.queue.pos.filter(|pos| *pos < p.queue.order.len())?;
        // as its listen would be reported here: by where the song got to
        let heard = match p.prev {
            Some(_) => (position + p.heard_adjust).max(0.0),
            None => 0.0,
        };
        let listen = (heard > 0.0 || p.play_recorded).then(|| Listen {
            sec: heard,
            played: p.play_recorded,
            session: p.session.as_ref().map(|s| SessionData { id: s.id.clone(), history: s.history.clone() }),
        });
        Some(Snapshot {
            queue: p.queue.tracks.clone(),
            order: p.queue.order.clone(),
            pos,
            position,
            at: now,
            playing: p.playing,
            shuffle: p.queue.shuffle,
            repeat: p.queue.repeat,
            label: p.label.clone(),
            context: Context { from: p.from.clone(), artist_id: p.artist_id.clone(), playlist_id: p.playlist_id.clone() },
            listen,
        })
    }

    /// At the switch, as the source: paused where it is, its queue kept and
    /// its listen dropped, not reported; a later play here starts another.
    pub fn hand_over(self: &Rc<Self>) {
        {
            let mut p = self.player.borrow_mut();
            p.prev = None;
            p.listened_ms = 0;
            p.play_recorded = false;
            p.heard_adjust = 0.0;
        }
        self.hold();
    }

    pub fn staging(&self) -> bool {
        self.player.borrow().stage.is_some()
    }

    pub fn staging_for(&self, xfer: &str) -> bool {
        self.player.borrow().stage.as_ref().is_some_and(|s| s.xfer == xfer)
    }

    /// The load generation a stage taken over unloaded was given, while
    /// it's still the player's.
    fn switched_load(&self, slot: &AtomicU64) -> Option<u64> {
        let g = slot.load(Ordering::Relaxed);
        (g != u64::MAX && self.player.borrow().gen == g).then_some(g)
    }

    /// The song won't load: `unsupported`, unless `ready` went already; then
    /// the switch loads it again, and what fails then fails as any song.
    fn stage_failed(&self, xfer: &str) {
        let answered = {
            let mut p = self.player.borrow_mut();
            let s = p.stage.as_mut().filter(|s| s.xfer == xfer);
            s.map(|s| {
                s.failed = s.answered;
                s.answered
            })
        };
        if answered == Some(false) {
            self.stage_ready(xfer, Err("unsupported"));
            self.drop_stage(Some(xfer));
        }
    }

    /// Says `ready` for the transfer being prepared, once.
    fn stage_ready(&self, xfer: &str, r: Result<(), &str>) {
        let first = {
            let mut p = self.player.borrow_mut();
            match p.stage.as_mut().filter(|s| s.xfer == xfer && !s.answered) {
                Some(s) => {
                    s.answered = true;
                    true
                }
                None => false,
            }
        };
        if first {
            self.connect_ready(xfer, r);
        }
    }

    /// Drops what was being prepared (`xfer`'s, or any with None).
    pub fn drop_stage(&self, xfer: Option<&str>) {
        let gone = {
            let mut p = self.player.borrow_mut();
            let ours = p.stage.as_ref().is_some_and(|s| xfer.is_none_or(|x| s.xfer == x));
            if ours { p.stage.take() } else { None }
        };
        if let Some(b) = gone.as_ref().and_then(|s| s.building.as_ref()) {
            b.cancel();
        }
    }

    /// As the target: the snapshot's song loaded and paused, unheard, where
    /// it will be about when the switch comes (`now`: server time). Says
    /// `ready` when it is.
    pub fn stage_handoff(self: &Rc<Self>, xfer: String, snap: Snapshot, play: bool, now: f64) {
        self.drop_stage(None);
        if !self.device() {
            self.connect_ready(&xfer, Err("unsupported"));
            return;
        }
        let track = snap.current().clone();
        let start = (snap.position_at(now) - LEAD).max(0.0);
        let gen = Arc::new(AtomicU64::new(u64::MAX));
        self.player.borrow_mut().stage = Some(Stage { xfer: xfer.clone(), snap, play, building: None, ready: None, gen: gen.clone(), answered: false, failed: false });
        let weak = Rc::downgrade(self);
        let id = xfer.clone();
        slint::Timer::single_shot(READY_BY, move || {
            if let Some(app) = weak.upgrade() {
                app.stage_ready(&id, Ok(()));
            }
        });
        let (rx, job) = open_decoder(self.api(), &track, Some(start));
        let app = self.clone();
        let id = xfer.clone();
        let slot = gen.clone();
        let _ = slint::spawn_local(async move {
            if let Ok(handle) = rx.await {
                let switched = app.switched_load(&slot);
                let mut p = app.player.borrow_mut();
                match p.stage.as_mut().filter(|s| s.xfer == id) {
                    Some(s) => s.building = Some(handle),
                    None if switched.is_some() => p.building = Some(handle),
                    None => handle.cancel(),
                }
            }
        });
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let res = job.await.unwrap_or_else(|e| Err(crate::api::ApiError { status: crate::api::UNREADABLE, message: e.to_string() }));
            let still = app.player.borrow().stage.as_ref().is_some_and(|s| s.xfer == xfer);
            if !still {
                // switched before it loaded: it's this device's song now,
                // loading as any other
                match (res, app.switched_load(&gen)) {
                    (Ok((decoder, handle)), Some(g)) => {
                        app.player.borrow_mut().building = None;
                        app.loaded(g, decoder, handle, track);
                    }
                    (Err(_), Some(_)) => app.start_load(track),
                    (Ok((_, handle)), None) => handle.cancel(),
                    (Err(_), None) => {}
                }
                return;
            }
            let (decoder, handle) = match res {
                Ok(d) => d,
                Err(e) => {
                    eprintln!("handoff {}: {e}", track.video_id);
                    app.stage_failed(&xfer);
                    return;
                }
            };
            use rodio::Source;
            let total = decoder.total_duration().map(|d| d.as_secs_f64()).filter(|d| *d > 0.0);
            let Some(out) = app.player.borrow().device.as_ref().map(super::output::Device::player) else {
                app.stage_failed(&xfer);
                return;
            };
            let ctl = Arc::new(Ctl::default());
            out.pause();
            out.append(Controlled::starting_at(decoder, ctl.clone(), start));
            out.append(rodio::source::EmptyCallback::new(Box::new(move || {
                let gen = gen.load(Ordering::Relaxed);
                let _ = slint::invoke_from_event_loop(move || super::control::with_app(|app| app.ended(gen)));
            })));
            {
                let mut p = app.player.borrow_mut();
                if let Some(s) = p.stage.as_mut() {
                    s.building = None;
                    s.ready = Some((Loaded { out, ctl, stream: handle }, total.or(track.duration_sec).unwrap_or(0.0)));
                }
            }
            app.stage_ready(&xfer, Ok(()));
        });
    }

    /// At the switch, as the target (`at`: its server time): the prepared
    /// song takes over where the source is, with its queue, and plays if
    /// asked; its listen goes on, so the song counts once. One still
    /// loading goes on loading, to start from there.
    pub fn take_over(self: &Rc<Self>, xfer: &str, at: f64) -> bool {
        let Some(stage) = self.player.borrow_mut().stage.take_if(|s| s.xfer == xfer) else { return false };
        let Stage { snap, play, building, ready, gen, failed, .. } = stage;
        // whatever was loaded here before ends as replacing a queue does
        self.close_listen();
        self.report_previous();
        let track = snap.current().clone();
        let duration = ready.as_ref().map(|r| r.1).or(track.duration_sec).unwrap_or(0.0);
        let start = snap.position_at(at);
        let start = if duration > 0.0 { start.min(duration) } else { start };
        // the source played on until the switch: that's heard too
        let carried = if snap.playing { ((at - snap.at) / 1000.0).max(0.0) } else { 0.0 };
        let heard = snap.listen.as_ref().map(|l| l.sec + carried).unwrap_or(carried);
        let loaded = ready.map(|r| r.0);
        let in_now = loaded.is_some();
        {
            let mut p = self.player.borrow_mut();
            if let Some(b) = p.building.take() {
                b.cancel();
            }
            p.seen.clear();
            p.dry_at = None;
            p.queue_id += 1;
            p.radio_busy = false;
            p.radio_play = false;
            p.queue = Queue { tracks: snap.queue, order: snap.order, pos: Some(snap.pos), shuffle: snap.shuffle, repeat: snap.repeat };
            p.label = snap.label;
            p.from = snap.context.from;
            p.artist_id = snap.context.artist_id;
            p.playlist_id = snap.context.playlist_id;
            p.playing = play;
            p.duration = duration;
            p.failures = 0;
            p.resumes = 0;
            p.reopens = 0;
            p.ended_naturally = false;
            p.kept = None;
            p.paused_beat = None;
            // the listen as it was there: heard so far, its play counted or
            // not, its session
            p.prev = Some((track.clone(), start, duration));
            p.heard_adjust = heard - start;
            p.listened_ms = (heard * 1000.0) as u64;
            p.play_recorded = snap.listen.as_ref().is_some_and(|l| l.played);
            if let Some(s) = snap.listen.and_then(|l| l.session) {
                p.session = Some(Session::adopt(s.id, s.history));
            }
            p.gen += 1;
            gen.store(p.gen, Ordering::Relaxed);
            match loaded {
                Some(loaded) => {
                    p.loaded = true;
                    p.loading = false;
                    p.pending_seek = None;
                    loaded.ctl.seek(Duration::from_secs_f64(start));
                    if play {
                        loaded.out.play();
                    }
                    p.track = Some(loaded);
                }
                None => {
                    p.loaded = false;
                    p.loading = true;
                    p.track = None;
                    p.building = building;
                    p.pending_seek = (start > 0.0).then_some(start);
                }
            }
        }
        self.find_cover(&track);
        if failed {
            self.start_load(track);
            return true;
        }
        self.ui().global::<Player>().set_loading(!in_now);
        if in_now {
            self.apply_volume();
        }
        self.player_changed();
        self.tick();
        true
    }
}
