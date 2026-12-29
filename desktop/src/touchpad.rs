//! Two-finger scrolling on Wayland, put right on its way to Slint.
//!
//! Slint moves the page by exactly what the compositor sends, a crawl next to
//! GTK or Firefox, which scale it up. And it works out how fast the fingers
//! let go from when it gets to each event, not from when they happened: after
//! a slow frame several come at once, microseconds apart, and the page shot
//! off. So they're added up here and handed over scaled, never two of them
//! closer than `GAP`.

use crate::AppWindow;
use slint::winit_030::winit::dpi::PhysicalPosition;
use slint::winit_030::winit::event::{DeviceId, MouseScrollDelta, TouchPhase, WindowEvent};
use slint::winit_030::{invoke_from_active_event_loop, EventResult, WinitWindowAccessor};
use slint::ComponentHandle;
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// What GTK 4 scales it by.
const SPEED: f64 = 2.5;
/// Under a frame at 60 Hz, and longer than most touchpads take between events.
const GAP: Duration = Duration::from_millis(8);

/// Part of a gesture, as Slint will get it.
#[derive(Debug, Default, PartialEq)]
struct Step {
    start: bool,
    x: f64,
    y: f64,
    end: bool,
}

#[derive(Default)]
struct Pad {
    /// Fingers on the touchpad: the last step isn't the end of a gesture.
    down: bool,
    steps: VecDeque<Step>,
    /// When Slint got the last one.
    sent: Option<Instant>,
    /// `send` is on its way.
    waiting: bool,
}

impl Pad {
    fn moved(&mut self, x: f64, y: f64) {
        // A wheel with less than a notch to tell sends these too.
        if x == 0.0 && y == 0.0 {
            return;
        }
        if !self.down {
            self.down = true;
            self.steps.push_back(Step { start: true, ..Step::default() });
        }
        let step = self.last();
        step.x += x * SPEED;
        step.y += y * SPEED;
    }

    fn ended(&mut self) {
        if self.down {
            self.last().end = true;
            self.down = false;
        }
    }

    /// The step still being added to.
    fn last(&mut self) -> &mut Step {
        if self.steps.back().is_none_or(|s| s.end) {
            self.steps.push_back(Step::default());
        }
        self.steps.back_mut().unwrap()
    }

    /// How long until the next step can go.
    fn wait(&self, now: Instant) -> Duration {
        self.sent.map_or(Duration::ZERO, |t| GAP.saturating_sub(now - t))
    }
}

thread_local! {
    static PAD: RefCell<Pad> = RefCell::default();
    /// The event going through winit is one of ours.
    static OURS: Cell<bool> = const { Cell::new(false) };
}

/// A scroll event from winit, before Slint sees it. Wheels go straight on:
/// theirs come in lines.
pub fn scrolled(ui: &slint::Weak<AppWindow>, delta: &MouseScrollDelta, phase: TouchPhase) -> EventResult {
    let MouseScrollDelta::PixelDelta(by) = delta else { return EventResult::Propagate };
    if OURS.get() {
        return EventResult::Propagate;
    }
    PAD.with_borrow_mut(|pad| match phase {
        TouchPhase::Started | TouchPhase::Moved => pad.moved(by.x, by.y),
        TouchPhase::Ended | TouchPhase::Cancelled => pad.ended(),
    });
    next(ui);
    EventResult::PreventDefault
}

/// Sends the next step once it can go. Never right away: the rest of what
/// came with this event is still to be added to it.
fn next(ui: &slint::Weak<AppWindow>) {
    let wait = PAD.with_borrow_mut(|pad| {
        if pad.waiting || pad.steps.is_empty() {
            return None;
        }
        pad.waiting = true;
        Some(pad.wait(Instant::now()))
    });
    let ui = ui.clone();
    match wait {
        None => {}
        Some(Duration::ZERO) => send(ui),
        Some(wait) => slint::Timer::single_shot(wait, move || send(ui)),
    }
}

fn send(ui: slint::Weak<AppWindow>) {
    let _ = invoke_from_active_event_loop(move |el| {
        let step = PAD.with_borrow_mut(|pad| {
            pad.waiting = false;
            pad.sent = Some(Instant::now());
            pad.steps.pop_front()
        });
        let (Some(step), Some(app)) = (step, ui.upgrade()) else { return };
        let give = |x, y, phase| {
            let delta = MouseScrollDelta::PixelDelta(PhysicalPosition::new(x, y));
            let ev = WindowEvent::MouseWheel { device_id: DeviceId::dummy(), delta, phase };
            OURS.set(true);
            let _ = app.window().dispatch_winit_window_event(el, &ev);
            OURS.set(false);
        };
        if step.start {
            give(0.0, 0.0, TouchPhase::Started);
        }
        if step.x != 0.0 || step.y != 0.0 {
            give(step.x, step.y, TouchPhase::Moved);
        }
        if step.end {
            give(0.0, 0.0, TouchPhase::Ended);
        }
        next(&ui);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_that_come_together_make_one_step() {
        let mut pad = Pad::default();
        pad.moved(0.0, -4.0);
        pad.moved(0.0, -6.0);
        pad.ended();
        assert_eq!(pad.steps, [Step { start: true, x: 0.0, y: -10.0 * SPEED, end: true }]);
    }

    #[test]
    fn a_gesture_never_joins_the_one_before() {
        let mut pad = Pad::default();
        pad.moved(0.0, -4.0);
        pad.ended();
        pad.moved(0.0, 2.0);
        assert_eq!(
            pad.steps,
            [
                Step { start: true, x: 0.0, y: -4.0 * SPEED, end: true },
                Step { start: true, x: 0.0, y: 2.0 * SPEED, end: false },
            ]
        );
    }

    #[test]
    fn letting_go_after_the_last_step_went_still_ends_it() {
        let mut pad = Pad::default();
        pad.moved(3.0, 0.0);
        pad.steps.clear();
        pad.ended();
        assert_eq!(pad.steps, [Step { end: true, ..Step::default() }]);
    }

    #[test]
    fn a_wheel_that_has_nothing_to_tell_starts_nothing() {
        let mut pad = Pad::default();
        pad.moved(0.0, 0.0);
        pad.ended();
        assert!(pad.steps.is_empty());
    }

    #[test]
    fn steps_keep_their_distance() {
        let now = Instant::now();
        let mut pad = Pad::default();
        assert_eq!(pad.wait(now), Duration::ZERO);
        pad.sent = Some(now);
        assert_eq!(pad.wait(now), GAP);
        assert_eq!(pad.wait(now + GAP * 3), Duration::ZERO);
    }
}
