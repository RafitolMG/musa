//! MUSA Connect (docs/CONNECT.md): this app as one of the account's
//! devices. While it plays it says what it plays; while another device
//! plays, the player shows that one and what's asked of it goes there; and
//! playback moves between devices with its queue and its listen.

pub mod proto;
mod socket;

use self::proto::{Active, Device, Seqs, State};
use crate::app::App;
use crate::model::Track;
use crate::player::cmd::{Load, PlayerCmd};
use crate::*;
use serde_json::{json, Value};
use slint::{ComponentHandle, ModelRc, VecModel};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

/// Between the volumes sent to another device while a slider moves.
const VOLUME_EVERY: Duration = Duration::from_millis(150);
/// A source with no switch this long after its handoff keeps the song.
const HANDOFF_WAIT: Duration = Duration::from_secs(15);

/// A command or transfer waiting for its ack.
struct Sent {
    /// The device it went to, as the toast names it.
    name: String,
    transfer: bool,
    /// A queue to play: here instead if that device has gone.
    load: Option<Load>,
    /// One of many songs to queue there.
    many: Option<Many>,
}

/// Songs to queue on another device. A command takes one: they go in turn,
/// so they arrive in order, and none after one that fails.
struct Many {
    to: String,
    action: &'static str,
    /// Still to send, the next one last.
    args: Vec<Value>,
    /// Only on the first, which says how it went: how many there are, and
    /// the selection waiting to know.
    first: Option<(usize, Option<u64>)>,
}

#[derive(Default)]
pub struct Connect {
    link: Option<socket::Link>,
    /// Bumped per socket: events from one closed before are dropped.
    gen: u64,
    /// Welcomed on the socket that's open.
    live: bool,
    device: String,
    conn: String,
    /// The server's clock minus this one's, in ms.
    offset: Option<f64>,
    devices: Vec<Device>,
    active: Active,
    /// The last state of the device that plays, when it's another one.
    remote: Option<State>,
    seqs: Seqs,
    /// Ours: the last `seq` sent, and that state, without its position.
    seq: u64,
    sent: Option<State>,
    /// This connection is the active device's primary one (a claim sent
    /// counts, until the server says otherwise).
    primary: bool,
    /// Running a command from another device: its state goes after its ack.
    hold: bool,
    pending: HashMap<String, Sent>,
    /// The transfer this one gave its queue for, as the source.
    handing: Option<String>,
    /// Handing over to another device: the pause at the switch is due.
    leaving: bool,
    /// The newest volume asked of another device while the last one is
    /// still fresh, and that there is one.
    volume: Option<(String, String, Value)>,
    volume_wait: bool,
    /// The other device's position on screen moves with this.
    refresh: Option<slint::Timer>,
    /// The track whose cover the player shows.
    cover: String,
}

impl Connect {
    fn is_primary(&self) -> bool {
        self.active.device.as_deref() == Some(self.device.as_str()) && self.active.conn.as_deref() == Some(self.conn.as_str())
    }

    /// The device that plays, while it's another one: what's asked here
    /// goes to it.
    fn remote_target(&self) -> Option<&str> {
        let d = self.active.device.as_deref()?;
        (self.live && d != self.device).then_some(d)
    }

    fn name_of(&self, id: &str) -> String {
        self.devices.iter().find(|d| d.id == id).map(|d| d.name.clone()).unwrap_or_default()
    }

    fn send(&self, v: &Value) {
        if let Some(link) = self.link.as_ref().filter(|_| self.live) {
            link.send(v);
        }
    }
}

/// The name the other devices see: the computer's.
fn hostname() -> String {
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").ok();
    #[cfg(target_os = "macos")]
    let name = std::process::Command::new("scutil").args(["--get", "ComputerName"]).output().ok().and_then(|o| String::from_utf8(o.stdout).ok());
    #[cfg(not(any(windows, target_os = "macos")))]
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname").or_else(|_| std::fs::read_to_string("/etc/hostname")).ok();
    name.map(|n| n.trim().chars().take(64).collect::<String>()).filter(|n| !n.is_empty()).unwrap_or_else(|| "MUSA".into())
}

impl App {
    /// Joins the account's devices; called once signed in.
    pub fn connect_start(self: &Rc<Self>) {
        if self.connect.borrow().link.is_some() {
            return;
        }
        let device = {
            let mut s = self.settings.borrow_mut();
            if s.device_id.is_empty() {
                s.device_id = crate::player::new_id();
                s.save();
            }
            s.device_id.clone()
        };
        let (conn, gen) = {
            let mut c = self.connect.borrow_mut();
            if c.conn.is_empty() {
                c.conn = crate::player::new_id();
            }
            c.device = device.clone();
            c.gen += 1;
            (c.conn.clone(), c.gen)
        };
        let (link, mut events) = socket::open(self.api(), proto::hello(&conn, &device, &hostname()));
        self.connect.borrow_mut().link = Some(link);
        let weak = Rc::downgrade(self);
        let _ = slint::spawn_local(async move {
            while let Some(ev) = events.recv().await {
                let Some(app) = weak.upgrade() else { return };
                if app.connect.borrow().gen != gen {
                    return;
                }
                app.connect_event(ev);
            }
        });
    }

    /// Leaves them: signed out. What was sent before still goes.
    pub fn connect_stop(self: &Rc<Self>) {
        let link = {
            let mut c = self.connect.borrow_mut();
            c.gen += 1;
            Self::connect_forget(&mut c);
            c.link.take()
        };
        if let Some(link) = link {
            link.close();
        }
        self.drop_stage(None);
        self.connect_sync();
    }

    fn connect_forget(c: &mut Connect) {
        c.live = false;
        c.primary = false;
        c.handing = None;
        c.leaving = false;
        c.remote = None;
        c.active = Active::default();
        c.devices.clear();
        c.pending.clear();
        c.sent = None;
        c.volume = None;
    }

    /// Server time now, in ms.
    pub fn server_now(&self) -> f64 {
        proto::client_ms() + self.connect.borrow().offset.unwrap_or(0.0)
    }

    /// Handing the song to another device, until the switch or a while
    /// without one.
    pub fn connect_handing(&self) -> bool {
        self.connect.borrow().handing.is_some()
    }

    /// Another device plays.
    pub fn elsewhere(&self) -> bool {
        self.connect.borrow().remote_target().is_some()
    }

    /// The other device's state, while it's the one playing (once it has
    /// said what it plays: until then the player shows its own).
    pub fn remote_state(&self) -> Option<State> {
        let c = self.connect.borrow();
        c.remote_target()?;
        c.remote.clone()
    }

    /// The song the player shows: this one's, or the other device's.
    pub fn shown_track(&self) -> Option<Track> {
        match self.remote_state() {
            Some(st) => st.track.map(|t| self.here(&t)),
            None => self.player.borrow().queue.current().cloned(),
        }
    }

    pub fn connect_cover_for(&self, t: &Track) {
        self.connect.borrow_mut().cover = crate::lists::key(t);
    }

    fn connect_event(self: &Rc<Self>, ev: socket::Event) {
        match ev {
            socket::Event::Offset(o) => self.connect.borrow_mut().offset = Some(o),
            socket::Event::Down { code, stopped } => {
                let held = {
                    let mut c = self.connect.borrow_mut();
                    let held = c.pending.values().find_map(|s| s.many.as_ref()?.first?.1);
                    Self::connect_forget(&mut c);
                    if stopped {
                        c.link = None;
                    }
                    held
                };
                // no one will say how that went
                self.select_done(held, false);
                if let Some(code) = code.filter(|_| stopped) {
                    eprintln!("connect: closed with {code}");
                }
                // a queue on its way from another device won't get its switch
                self.drop_stage(None);
                self.connect_sync();
            }
            socket::Event::Msg(v) => match v.get("type").and_then(Value::as_str).unwrap_or_default() {
                "welcome" => self.on_welcome(&v),
                "devices" => self.on_devices(&v),
                "active" => self.on_active(Active::from_wire(&v)),
                "state" => self.on_state(&v),
                "cmd" => self.on_cmd(&v),
                "ack" => self.on_ack(&v),
                "handoff_req" => self.on_handoff_req(&v),
                "prepare" => self.on_prepare(&v),
                "switch" => self.on_switch(&v),
                "abort" => self.drop_stage(v.get("xfer").and_then(Value::as_str)),
                _ => {}
            },
        }
    }

    fn on_welcome(self: &Rc<Self>, v: &Value) {
        let received = proto::client_ms();
        let (primary, taken) = {
            let mut c = self.connect.borrow_mut();
            c.live = true;
            if c.offset.is_none() {
                c.offset = v.get("now").and_then(Value::as_f64).map(|now| now - received);
            }
            c.devices = proto::devices(&v["devices"]);
            c.active = Active::from_wire(&v["active"]);
            c.primary = c.is_primary();
            c.sent = None;
            // its state is where the count starts over
            c.seqs = Seqs::default();
            c.remote = None;
            if let Some(st) = State::from_wire(&v["state"]) {
                c.seqs.fresh(&st.device, &st.conn, st.seq);
                if st.conn != c.conn && c.active.device.as_deref() == Some(st.device.as_str()) {
                    c.remote = Some(st);
                }
            }
            (c.primary, c.active.device.is_some())
        };
        let playing = self.player.borrow().wants_play();
        if primary {
            self.connect_state(true);
        } else if playing && taken {
            self.pause_elsewhere();
        } else if playing {
            // it played meanwhile with no one to tell
            self.connect_claim();
            self.connect_state(true);
        }
        self.connect_sync();
    }

    fn on_devices(self: &Rc<Self>, v: &Value) {
        self.connect.borrow_mut().devices = proto::devices(&v["devices"]);
        let active = Active::from_wire(&v["active"]);
        if active != self.connect.borrow().active {
            self.on_active(active);
        } else {
            self.connect_sync();
        }
    }

    fn on_active(self: &Rc<Self>, a: Active) {
        let taken = a.device.is_some();
        let (primary, leaving) = {
            let mut c = self.connect.borrow_mut();
            if c.active.device != a.device || c.active.conn != a.conn {
                // the last state was the one before's
                c.remote = None;
            }
            c.active = a;
            c.primary = c.is_primary();
            if !c.primary {
                c.sent = None;
            }
            (c.primary, c.leaving)
        };
        if taken && !primary && !leaving && self.player.borrow().wants_play() {
            self.pause_elsewhere();
        }
        self.connect_sync();
    }

    /// Another device took over: this one stops, and its listen ends there.
    fn pause_elsewhere(self: &Rc<Self>) {
        self.hold();
        self.end_listen_interrupted();
    }

    fn on_state(self: &Rc<Self>, v: &Value) {
        let Some(st) = State::from_wire(v) else { return };
        {
            let mut c = self.connect.borrow_mut();
            if st.conn == c.conn || c.active.device.as_deref() != Some(st.device.as_str()) || !c.seqs.fresh(&st.device, &st.conn, st.seq) {
                return;
            }
            c.remote = Some(st);
        }
        self.connect_sync();
    }

    /// A command from another device: run here, answered, and the new state.
    fn on_cmd(self: &Rc<Self>, v: &Value) {
        let Some(id) = v.get("id").and_then(Value::as_str).map(str::to_string) else { return };
        let action = v.get("action").and_then(Value::as_str).unwrap_or_default();
        let arg = v.get("arg").cloned().unwrap_or(Value::Null);
        let busy = self.connect.borrow().leaving || self.staging();
        self.connect.borrow_mut().hold = true;
        let done = if busy {
            Err("busy")
        } else {
            proto::command(action, &arg).and_then(|cmd| self.run_cmd(cmd).map_err(|e| e.code()))
        };
        self.connect.borrow_mut().hold = false;
        let claimed = self.connect_claim_if_playing();
        let ack = match done {
            Ok(()) => json!({ "type": "ack", "id": id, "ok": true }),
            Err(e) => json!({ "type": "ack", "id": id, "ok": false, "error": e }),
        };
        self.connect.borrow().send(&ack);
        self.connect_state(true);
        if claimed {
            self.connect_sync();
        }
    }

    fn on_ack(self: &Rc<Self>, v: &Value) {
        let Some(id) = v.get("id").and_then(Value::as_str) else { return };
        let Some(sent) = self.connect.borrow_mut().pending.remove(id) else { return };
        let error = v.get("error").and_then(Value::as_str);
        if let Some(many) = sent.many {
            let ok = v.get("ok").and_then(Value::as_bool) == Some(true);
            match many.first {
                Some((n, held)) if ok => self.select_queued(held, n),
                Some((_, held)) => self.select_done(held, false),
                None => {}
            }
            if ok {
                return self.connect_many(&sent.name, Many { first: None, ..many });
            }
        }
        // cancelled: another device took over meanwhile, which says it all
        if v.get("ok").and_then(Value::as_bool) == Some(true) || error == Some("cancelled") {
            return;
        }
        // that device went (it's in its grace): the queue plays here
        if let (Some("offline"), Some(load)) = (error, sent.load) {
            self.player_cmd_here(PlayerCmd::Load(load));
            return;
        }
        let key = if sent.transfer { "connect.transferFailed" } else { "connect.commandFailed" };
        self.toast_error(&self.tp(key, &[("device", &sent.name)]));
    }

    fn on_handoff_req(self: &Rc<Self>, v: &Value) {
        let Some(xfer) = v.get("xfer").and_then(Value::as_str) else { return };
        let msg = match self.handoff_snapshot(self.server_now()) {
            Some(mut snap) => {
                snap.fit(proto::SNAPSHOT_BUDGET);
                self.connect.borrow_mut().handing = Some(xfer.to_string());
                let weak = Rc::downgrade(self);
                let id = xfer.to_string();
                slint::Timer::single_shot(HANDOFF_WAIT, move || {
                    let Some(app) = weak.upgrade() else { return };
                    let failed = app.connect.borrow_mut().handing.take_if(|h| *h == id).is_some();
                    // it stays here, and so does the play held back meanwhile
                    if failed {
                        app.count_play();
                    }
                });
                json!({ "type": "handoff", "xfer": xfer, "snapshot": snap.to_wire() })
            }
            None => json!({ "type": "handoff", "xfer": xfer, "ok": false, "error": "nothing_loaded" }),
        };
        self.connect.borrow().send(&msg);
    }

    fn on_prepare(self: &Rc<Self>, v: &Value) {
        let Some(xfer) = v.get("xfer").and_then(Value::as_str).map(str::to_string) else { return };
        match proto::Snapshot::from_wire(&v["snapshot"]) {
            Ok(snap) => {
                let play = v.get("play").and_then(Value::as_bool).unwrap_or(snap.playing);
                self.stage_handoff(xfer, snap, play, self.server_now());
            }
            Err(e) => self.connect_ready(&xfer, Err(e)),
        }
    }

    pub fn connect_ready(&self, xfer: &str, r: Result<(), &str>) {
        let msg = match r {
            Ok(()) => json!({ "type": "ready", "xfer": xfer }),
            Err(e) => json!({ "type": "ready", "xfer": xfer, "ok": false, "error": e }),
        };
        self.connect.borrow().send(&msg);
    }

    /// Both ends of a transfer switch at `at`, by the shared clock.
    fn on_switch(self: &Rc<Self>, v: &Value) {
        let Some(xfer) = v.get("xfer").and_then(Value::as_str).map(str::to_string) else { return };
        let at = v.get("at").and_then(Value::as_f64).unwrap_or_else(|| self.server_now());
        let target = self.staging_for(&xfer);
        {
            let mut c = self.connect.borrow_mut();
            let source = c.handing.as_deref() == Some(xfer.as_str());
            if !target && !source {
                return;
            }
            if target {
                // the server made this one active already: its state counts
                let epoch = v.get("epoch").and_then(Value::as_u64).unwrap_or(c.active.epoch);
                c.active = Active { device: Some(c.device.clone()), conn: Some(c.conn.clone()), epoch };
                c.primary = true;
                c.remote = None;
                c.sent = None;
            } else {
                c.leaving = true;
                c.primary = false;
            }
        }
        let wait = Duration::from_millis((at - self.server_now()).clamp(0.0, 5000.0) as u64);
        let weak = Rc::downgrade(self);
        slint::Timer::single_shot(wait, move || {
            let Some(app) = weak.upgrade() else { return };
            if target {
                app.take_over(&xfer, at);
            } else {
                app.hand_over();
                let mut c = app.connect.borrow_mut();
                c.leaving = false;
                c.handing = None;
            }
            app.connect_sync();
        });
        self.connect_sync();
    }

    /// What this player says of itself, as the device that plays: on every
    /// change, never on a clock (`force`: a seek, or it must be said again).
    pub fn connect_state(&self, force: bool) {
        if !{
            let c = self.connect.borrow();
            c.live && c.primary && !c.hold
        } {
            return;
        }
        let position = self.position();
        let mut st = {
            let p = self.player.borrow();
            // its real length once it's known, so the bar elsewhere ends
            // where the song does
            let mut track = p.queue.current().cloned();
            if let Some(t) = track.as_mut().filter(|_| p.duration() > 0.0) {
                t.duration_sec = Some(p.duration());
            }
            State {
                track,
                playing: p.playing,
                buffering: p.loading,
                position,
                volume: p.volume,
                muted: p.muted,
                shuffle: p.queue.shuffle,
                repeat: p.queue.repeat,
                can_prev: p.queue.can_prev(),
                can_next: p.queue.can_next(),
                ..Default::default()
            }
        };
        let now = self.server_now();
        let mut c = self.connect.borrow_mut();
        let key = State { position: 0.0, ..st.clone() };
        if !force && c.sent.as_ref() == Some(&key) {
            return;
        }
        c.seq += 1;
        st.seq = c.seq;
        st.at = now;
        c.sent = Some(key);
        c.send(&st.to_wire());
    }

    fn connect_claim(&self) {
        let mut c = self.connect.borrow_mut();
        if !c.live {
            return;
        }
        c.active = Active { device: Some(c.device.clone()), conn: Some(c.conn.clone()), epoch: c.active.epoch };
        c.primary = true;
        c.remote = None;
        c.sent = None;
        c.send(&json!({ "type": "claim" }));
    }

    /// Playing because of something done here, and not the device that
    /// plays yet: it is now.
    fn connect_claim_if_playing(&self) -> bool {
        let need = {
            let c = self.connect.borrow();
            c.live && !c.primary
        };
        if need && self.player.borrow().wants_play() {
            self.connect_claim();
            return true;
        }
        false
    }

    pub fn connect_after_cmd(self: &Rc<Self>) {
        if self.connect_claim_if_playing() {
            self.connect_state(true);
            self.connect_sync();
        }
    }

    /// Nothing loaded any more.
    pub fn connect_release(&self) {
        let mut c = self.connect.borrow_mut();
        if !(c.live && c.primary) {
            return;
        }
        c.send(&json!({ "type": "release" }));
        c.primary = false;
        c.active = Active { epoch: c.active.epoch, ..Default::default() };
        c.sent = None;
    }

    /// While another device plays, a command asked here goes to it. True
    /// when it did (or there's nothing it can do there).
    pub fn connect_forward(self: &Rc<Self>, cmd: &PlayerCmd) -> bool {
        let (to, name, st, volume_ok) = {
            let c = self.connect.borrow();
            let Some(to) = c.remote_target() else { return false };
            let volume_ok = c.devices.iter().find(|d| d.id == to).is_none_or(|d| d.volume);
            (to.to_string(), c.name_of(to), c.remote.clone().unwrap_or_default(), volume_ok)
        };
        let mut cmd = cmd.clone();
        match &mut cmd {
            PlayerCmd::Load(l) => l.tracks.iter_mut().for_each(|t| *t = self.here(t)),
            PlayerCmd::Enqueue { track, .. } => **track = self.here(track),
            _ => {}
        }
        let Some((action, arg)) = proto::forward(&cmd, &st, self.server_now()) else { return true };
        if action == "volume" {
            if volume_ok {
                self.remote_volume(to, name, arg);
            }
            return true;
        }
        let load = match cmd {
            PlayerCmd::Load(l) => Some(l),
            _ => None,
        };
        self.connect_cmd(&to, &name, action, arg, load);
        true
    }

    /// Queue `songs` on the device that plays, when it's another one. How it
    /// went goes to the selection they come from.
    pub fn connect_queue(self: &Rc<Self>, songs: &[Track], next: bool, held: Option<u64>) -> bool {
        let (to, name, playing) = {
            let c = self.connect.borrow();
            let Some(to) = c.remote_target() else { return false };
            (to.to_string(), c.name_of(to), c.remote.as_ref().is_some_and(|r| r.track.is_some()))
        };
        let next = next && playing;
        let mut args: Vec<Value> = songs.iter().map(|t| json!({ "track": proto::track_out(&self.here(t)) })).collect();
        // each "next" goes right after the song playing, so the last one goes
        // first; nothing playing there, they go in as they are
        if !next {
            args.reverse();
        }
        let action = if next { "play_next" } else { "enqueue" };
        self.connect_many(&name, Many { to, action, args, first: Some((songs.len(), held)) });
        true
    }

    fn connect_many(&self, name: &str, mut many: Many) {
        let Some(arg) = many.args.pop() else { return };
        let id = crate::player::new_id();
        let mut c = self.connect.borrow_mut();
        c.send(&json!({ "type": "cmd", "id": id, "to": many.to, "action": many.action, "arg": arg }));
        c.pending.insert(id, Sent { name: name.to_string(), transfer: false, load: None, many: Some(many) });
    }

    fn connect_cmd(&self, to: &str, name: &str, action: &str, arg: Value, load: Option<Load>) {
        let id = crate::player::new_id();
        let mut c = self.connect.borrow_mut();
        c.send(&json!({ "type": "cmd", "id": id, "to": to, "action": action, "arg": arg }));
        c.pending.insert(id, Sent { name: name.to_string(), transfer: false, load, many: None });
    }

    /// A slider sends a volume per step: the first goes, then the newest
    /// every so often. The bar shows it at once.
    fn remote_volume(self: &Rc<Self>, to: String, name: String, arg: Value) {
        let wait = {
            let mut c = self.connect.borrow_mut();
            if let Some(r) = c.remote.as_mut() {
                if let Some(v) = arg.get("volume").and_then(Value::as_f64) {
                    r.volume = v as f32;
                }
                if let Some(m) = arg.get("muted").and_then(Value::as_bool) {
                    r.muted = m;
                }
            }
            if c.volume_wait {
                c.volume = Some((to.clone(), name.clone(), arg.clone()));
            }
            c.volume_wait
        };
        self.sync_player();
        if wait {
            return;
        }
        self.connect_cmd(&to, &name, "volume", arg, None);
        self.volume_later();
    }

    fn volume_later(self: &Rc<Self>) {
        self.connect.borrow_mut().volume_wait = true;
        let weak = Rc::downgrade(self);
        slint::Timer::single_shot(VOLUME_EVERY, move || {
            let Some(app) = weak.upgrade() else { return };
            let next = {
                let mut c = app.connect.borrow_mut();
                c.volume_wait = false;
                c.volume.take()
            };
            if let Some((to, name, arg)) = next {
                app.connect_cmd(&to, &name, "volume", arg, None);
                app.volume_later();
            }
        });
    }

    /// A device picked: playback moves there. With nothing playing anywhere,
    /// this one takes it first, so its queue is the one that goes.
    fn connect_pick(self: &Rc<Self>, id: &str) {
        let (live, me, active, name) = {
            let c = self.connect.borrow();
            (c.live, c.device.clone(), c.active.device.clone(), c.name_of(id))
        };
        if !live || active.as_deref() == Some(id) {
            return;
        }
        if active.is_none() {
            if self.player.borrow().queue.current().is_none() {
                return;
            }
            self.connect_claim();
            self.connect_state(true);
        }
        let xfer = crate::player::new_id();
        let name = if id == me { self.t("connect.thisDevice") } else { name };
        let mut c = self.connect.borrow_mut();
        c.send(&json!({ "type": "transfer", "id": xfer, "to": id, "play": null }));
        c.pending.insert(xfer, Sent { name, transfer: true, load: None, many: None });
    }

    pub fn wire_connect(self: &Rc<Self>, ui: &AppWindow) {
        let app = Rc::downgrade(self);
        ui.global::<Devices>().on_pick(move |id| {
            if let Some(app) = app.upgrade() {
                app.connect_pick(&id);
            }
        });
    }

    /// The device list, where it plays, and the player as it should show.
    pub fn connect_sync(self: &Rc<Self>) {
        let (rows, shown, elsewhere, volume_ok, run) = {
            let c = self.connect.borrow();
            let active = c.active.device.as_deref();
            let remote = c.remote_target();
            // nothing playing anywhere and nothing here: nothing to move
            let movable = active.is_some() || self.player.borrow().queue.current().is_some();
            let mut rows = vec![DeviceRow { id: c.device.clone().into(), name: self.t("connect.thisDevice").into(), kind: "desktop".into(), active: active == Some(c.device.as_str()), enabled: movable }];
            for d in c.devices.iter().filter(|d| d.id != c.device) {
                let on = active == Some(d.id.as_str());
                rows.push(DeviceRow { id: d.id.clone().into(), name: d.name.clone().into(), kind: d.kind.clone().into(), active: on, enabled: on || (movable && d.transfer) });
            }
            let elsewhere = remote.map(|id| c.devices.iter().find(|d| d.id == id).map(|d| d.name.clone()).unwrap_or_default());
            let volume_ok = remote.is_none_or(|id| c.devices.iter().find(|d| d.id == id).is_none_or(|d| d.volume));
            let run = c.remote.as_ref().is_some_and(|r| r.playing && !r.buffering) && remote.is_some();
            // only while there's another device to choose
            let shown = c.live && (rows.len() > 1 || remote.is_some());
            (rows, shown, elsewhere, volume_ok, run)
        };
        // the sleep timer is this device's, hidden while another one plays:
        // left there, it would go off on what plays then
        if elsewhere.is_some() {
            self.sleep_off();
        }
        let ui = self.ui();
        let g = ui.global::<Devices>();
        g.set_shown(shown);
        g.set_devices(ModelRc::new(VecModel::from(rows)));
        g.set_elsewhere(elsewhere.is_some());
        g.set_where(elsewhere.unwrap_or_default().into());
        g.set_volume_ok(volume_ok);
        // the cover of what's shown now
        let shown = self.shown_track();
        let key = shown.as_ref().map(crate::lists::key).unwrap_or_default();
        if key != self.connect.borrow().cover {
            match shown {
                Some(t) => self.find_cover(&t),
                None => self.connect.borrow_mut().cover = key,
            }
        }
        self.sync_player();
        self.coll_sync_playing();
        self.search_sync_playing();
        let p = ui.global::<Player>();
        if p.get_queue_open() || p.get_now_open() {
            self.sync_queue();
        }
        // the other device's position moves on screen; nothing is sent
        if !run {
            self.connect.borrow_mut().refresh = None;
        } else if self.connect.borrow().refresh.is_none() {
            let timer = slint::Timer::default();
            let weak = Rc::downgrade(self);
            timer.start(slint::TimerMode::Repeated, Duration::from_millis(500), move || {
                if let Some(app) = weak.upgrade() {
                    app.sync_position();
                }
            });
            self.connect.borrow_mut().refresh = Some(timer);
        }
    }
}
