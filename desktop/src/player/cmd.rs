//! Everything asked of the player goes through `player_cmd`: the bar and the
//! now-playing view, the keys, the OS media controls, menus and pages, and
//! commands from another device. While another device plays, what's asked
//! here goes to it instead (connect), but for the OS media controls: they
//! show this device's player.

use super::Repeat;
use crate::app::{App, Route};
use crate::model::Track;
use crate::*;
use slint::ComponentHandle;
use std::rc::Rc;

/// A queue to play: as `play(queue, startAt)` on the web.
#[derive(Clone, Debug, Default)]
pub struct Load {
    pub tracks: Vec<Track>,
    pub start: usize,
    pub label: String,
    pub from: Option<Route>,
    /// The YouTube Music channel of the artist the queue came from.
    pub artist_id: Option<String>,
    /// The playlist whose recommendations the queue came from.
    pub playlist_id: Option<String>,
}

#[derive(Clone, Debug)]
pub enum PlayerCmd {
    /// Play or pause, as the button.
    Toggle,
    Play,
    Pause,
    Next,
    Prev,
    Seek(f64),
    /// Seconds from where it is.
    SeekBy(f64),
    Volume(f32),
    ToggleMute,
    /// Either or both, as another device sets them.
    Sound { volume: Option<f32>, muted: Option<bool> },
    ToggleShuffle,
    Shuffle(bool),
    CycleRepeat,
    Repeat(Repeat),
    Load(Load),
    Enqueue { track: Box<Track>, next: bool },
    /// A play-order position of the queue.
    Jump(usize),
    Remove(usize),
    Stop,
}

impl PlayerCmd {
    /// Play `tracks` from the `i`th, with no artist or playlist behind them.
    pub fn load(tracks: Vec<Track>, i: usize, label: String, from: Option<Route>) -> PlayerCmd {
        PlayerCmd::Load(Load { tracks, start: i, label, from, ..Default::default() })
    }
}

/// Why a command couldn't run, as the protocol says it.
#[derive(Debug, PartialEq, Clone, Copy)]
pub enum CmdError {
    NothingLoaded,
    BadArg,
}

impl CmdError {
    pub fn code(self) -> &'static str {
        match self {
            CmdError::NothingLoaded => "nothing_loaded",
            CmdError::BadArg => "bad_arg",
        }
    }
}

impl App {
    pub fn player_cmd(self: &Rc<Self>, cmd: PlayerCmd) {
        if !self.connect_forward(&cmd) {
            self.player_cmd_here(cmd);
        }
    }

    /// On this device whichever plays; playing here makes it the one.
    pub fn player_cmd_here(self: &Rc<Self>, cmd: PlayerCmd) {
        let _ = self.run_cmd(cmd);
        self.connect_after_cmd();
    }

    /// The command on this device's player.
    pub(crate) fn run_cmd(self: &Rc<Self>, cmd: PlayerCmd) -> Result<(), CmdError> {
        let has = self.player.borrow().queue.current().is_some();
        match cmd {
            PlayerCmd::Toggle => self.toggle_play(),
            PlayerCmd::Play => {
                if !has {
                    return Err(CmdError::NothingLoaded);
                }
                if !self.player.borrow().wants_play() {
                    self.toggle_play();
                }
            }
            PlayerCmd::Pause => self.pause_player(),
            PlayerCmd::Next => {
                if !has {
                    return Err(CmdError::NothingLoaded);
                }
                self.next_track();
            }
            PlayerCmd::Prev => {
                if !has {
                    return Err(CmdError::NothingLoaded);
                }
                self.prev_track();
            }
            PlayerCmd::Seek(at) => {
                if !has {
                    return Err(CmdError::NothingLoaded);
                }
                self.seek(at);
            }
            PlayerCmd::SeekBy(by) => self.seek_by(by),
            PlayerCmd::Volume(v) => self.set_volume(v),
            PlayerCmd::ToggleMute => self.toggle_mute(),
            PlayerCmd::Sound { volume, muted } => {
                if let Some(v) = volume {
                    self.set_volume(v);
                }
                if let Some(m) = muted {
                    self.set_muted(m);
                }
            }
            PlayerCmd::ToggleShuffle => {
                self.player.borrow_mut().queue.toggle_shuffle();
                self.player_changed();
            }
            PlayerCmd::Shuffle(on) => {
                let changed = self.player.borrow().queue.shuffle != on;
                if changed {
                    self.player.borrow_mut().queue.toggle_shuffle();
                    self.player_changed();
                }
            }
            PlayerCmd::CycleRepeat => {
                self.player.borrow_mut().queue.cycle_repeat();
                self.player_changed();
            }
            PlayerCmd::Repeat(r) => {
                self.player.borrow_mut().queue.repeat = r;
                self.player_changed();
            }
            PlayerCmd::Load(l) => {
                if l.tracks.is_empty() {
                    return Err(CmdError::BadArg);
                }
                self.play_tracks_from(l.tracks, l.start, l.label, l.from, l.artist_id, l.playlist_id);
            }
            PlayerCmd::Enqueue { track, next } => self.enqueue(&track, next),
            PlayerCmd::Jump(at) => {
                let ok = at < self.player.borrow().queue.order.len();
                if !ok {
                    return Err(CmdError::BadArg);
                }
                self.player.borrow_mut().queue.pos = Some(at);
                self.load_current(true);
            }
            PlayerCmd::Remove(at) => {
                self.player.borrow_mut().queue.remove_at(at);
                self.player_changed();
            }
            PlayerCmd::Stop => self.stop_player(),
        }
        Ok(())
    }

    pub fn wire_player_cmds(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Player>();
        macro_rules! on {
            ($set:ident, $cmd:expr) => {{
                let app = Rc::downgrade(self);
                g.$set(move || {
                    if let Some(app) = app.upgrade() {
                        app.player_cmd($cmd);
                    }
                });
            }};
        }
        on!(on_toggle, PlayerCmd::Toggle);
        on!(on_stop, PlayerCmd::Stop);
        on!(on_next, PlayerCmd::Next);
        on!(on_prev, PlayerCmd::Prev);
        on!(on_mute, PlayerCmd::ToggleMute);
        on!(on_toggle_shuffle, PlayerCmd::ToggleShuffle);
        on!(on_cycle_repeat, PlayerCmd::CycleRepeat);
        let app = Rc::downgrade(self);
        g.on_seek(move |secs| {
            if let Some(app) = app.upgrade() {
                app.player_cmd(PlayerCmd::Seek(secs as f64));
            }
        });
        let app = Rc::downgrade(self);
        g.on_set_volume(move |v| {
            if let Some(app) = app.upgrade() {
                app.player_cmd(PlayerCmd::Volume(v));
            }
        });
        let q = ui.global::<QueueState>();
        let app = Rc::downgrade(self);
        q.on_jump(move |at| {
            if let Some(app) = app.upgrade() {
                app.player_cmd(PlayerCmd::Jump(usize::try_from(at).unwrap_or(usize::MAX)));
            }
        });
        let app = Rc::downgrade(self);
        q.on_remove(move |at| {
            if let Some(app) = app.upgrade() {
                app.player_cmd(PlayerCmd::Remove(usize::try_from(at).unwrap_or(usize::MAX)));
            }
        });
    }
}
