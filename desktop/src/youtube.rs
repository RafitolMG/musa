//! «Conectar con Google»: each user links their own YouTube account, read
//! only, and MUSA learns from their subscriptions and likes. What the server
//! says about the link, and when the app asks again while the browser is at
//! Google's. Nothing here talks to the server, so the tests can give it any
//! answer and any clock.

use crate::model::null_default;
use serde::Deserialize;

/// While Google's page is open the app asks every this many seconds...
pub const WATCH_EVERY: f64 = 2.0;
/// ...for this long.
pub const WATCH_FOR: f64 = 300.0;
/// After that, only coming back to the window asks again, and not past this.
pub const LAPSE_FOR: f64 = 1800.0;

/// `GET /api/youtube/link`
#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct LinkStatus {
    #[serde(deserialize_with = "null_default")]
    pub available: bool,
    #[serde(deserialize_with = "null_default")]
    pub linked: bool,
    pub channel: Option<Channel>,
    #[serde(deserialize_with = "null_default")]
    pub subscriptions: i64,
    #[serde(deserialize_with = "null_default")]
    pub likes: i64,
    pub synced_at: Option<String>,
    /// ok, syncing, revoked or error
    #[serde(deserialize_with = "null_default")]
    pub state: String,
}

#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Channel {
    #[serde(deserialize_with = "null_default")]
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail: String,
}

/// `POST /api/youtube/link`
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct AuthUrl {
    #[serde(deserialize_with = "null_default")]
    pub url: String,
}

/// What the app shows of the link.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Link {
    /// Not set up on the server, or not heard of yet: nothing at all.
    Hidden,
    NotLinked,
    Syncing,
    Linked,
    /// Google took the access back, or the token died: connect again.
    Revoked,
}

impl Link {
    /// The name the screens go by.
    pub fn as_str(self) -> &'static str {
        match self {
            Link::Hidden => "hidden",
            Link::NotLinked => "off",
            Link::Syncing => "syncing",
            Link::Linked => "on",
            Link::Revoked => "revoked",
        }
    }
}

pub fn link(s: Option<&LinkStatus>) -> Link {
    match s {
        None => Link::Hidden,
        Some(s) if !s.available => Link::Hidden,
        Some(s) if s.state == "revoked" => Link::Revoked,
        Some(s) if !s.linked => Link::NotLinked,
        Some(s) if s.state == "syncing" => Link::Syncing,
        Some(_) => Link::Linked,
    }
}

impl LinkStatus {
    /// Linked, and usable: what the browser was sent to Google for.
    pub fn usable(&self) -> bool {
        self.available && self.linked && self.state != "revoked"
    }

    /// The link is fine but its last sync wasn't.
    pub fn sync_failed(&self) -> bool {
        self.linked && self.state == "error"
    }

    /// What it is once unlinked.
    pub fn unlinked() -> LinkStatus {
        LinkStatus { available: true, ..Default::default() }
    }
}

/// Google's page, and nothing else, goes to the browser: a server that
/// answered with another scheme (`file:`, a custom handler) would have the
/// system open it as whatever it is.
pub fn auth_url_ok(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some())
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Phase {
    #[default]
    Idle,
    /// Google's page is open: asking every `WATCH_EVERY`.
    Waiting { since: f64, last: f64 },
    /// `WATCH_FOR` went by: asked again only when the window comes back.
    Lapsed { since: f64 },
}

/// What an answer meant to the watch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Heard {
    /// Nothing was being watched for.
    Idle,
    /// Not linked yet: it goes on.
    Waiting,
    /// Linked: it's over.
    Linked,
    /// The server has no such thing any more: it's over too.
    Off,
}

/// After the browser goes to Google's page: when the app asks the server
/// whether it's linked. Every `WATCH_EVERY` for `WATCH_FOR`, and whenever
/// the window gets the focus back (that's when the user comes back from the
/// browser), one question at a time. `now` is in seconds, on any clock that
/// goes on.
#[derive(Debug, Default)]
pub struct LinkWatch {
    phase: Phase,
    asking: bool,
}

impl LinkWatch {
    /// The browser went to Google's page (again: the wait starts over).
    pub fn start(&mut self, now: f64) {
        self.phase = Phase::Waiting { since: now, last: now };
    }

    pub fn stop(&mut self) {
        self.phase = Phase::Idle;
        self.asking = false;
    }

    /// Asking every 2 s; what Settings shows as waiting.
    pub fn waiting(&self) -> bool {
        matches!(self.phase, Phase::Waiting { .. })
    }

    /// Anything to watch for, the window coming back at least.
    #[cfg(test)]
    pub fn active(&self) -> bool {
        self.phase != Phase::Idle
    }

    /// The clock: true when it's time to ask.
    pub fn tick(&mut self, now: f64) -> bool {
        match self.phase {
            Phase::Waiting { since, .. } if now - since >= WATCH_FOR => {
                self.phase = Phase::Lapsed { since };
                false
            }
            Phase::Lapsed { since } if now - since >= LAPSE_FOR => {
                self.phase = Phase::Idle;
                false
            }
            Phase::Waiting { since, last } if !self.asking && now - last >= WATCH_EVERY => {
                self.phase = Phase::Waiting { since, last: now };
                self.asking = true;
                true
            }
            _ => false,
        }
    }

    /// The window has the focus again: true to ask now.
    pub fn focused(&mut self, now: f64) -> bool {
        // what the clock would say first
        self.tick(now);
        if self.asking {
            return false;
        }
        match self.phase {
            Phase::Idle => false,
            Phase::Waiting { since, .. } => {
                self.phase = Phase::Waiting { since, last: now };
                self.asking = true;
                true
            }
            Phase::Lapsed { .. } => {
                self.asking = true;
                true
            }
        }
    }

    /// The server's answer to the last question; none if it couldn't be
    /// had (no network): it goes on.
    pub fn heard(&mut self, answer: Option<&LinkStatus>) -> Heard {
        self.asking = false;
        if self.phase == Phase::Idle {
            return Heard::Idle;
        }
        match answer {
            Some(s) if !s.available => {
                self.phase = Phase::Idle;
                Heard::Off
            }
            Some(s) if s.usable() => {
                self.phase = Phase::Idle;
                Heard::Linked
            }
            _ => Heard::Waiting,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(json: &str) -> LinkStatus {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn the_link_reads_whatever_the_server_leaves_out() {
        let s = status(
            r#"{"available": true, "linked": true, "channel": {"title": "Rafa", "thumbnail": "https://yt3.ggpht.com/a.jpg"},
                "subscriptions": 123, "likes": 456, "synced_at": "2026-12-20T10:53:00Z", "state": "ok", "later": [1]}"#,
        );
        assert_eq!(s.channel.as_ref().map(|c| c.title.as_str()), Some("Rafa"));
        assert_eq!((s.subscriptions, s.likes), (123, 456));
        assert_eq!(s.synced_at.as_deref(), Some("2026-12-20T10:53:00Z"));
        assert_eq!(link(Some(&s)), Link::Linked);
        // not configured: that and nothing else
        let off = status(r#"{"available": false, "linked": false}"#);
        assert_eq!(off, LinkStatus::default());
        assert_eq!(link(Some(&off)), Link::Hidden);
        // nulls are nothing
        let s = status(r#"{"available": true, "linked": false, "channel": null, "subscriptions": null, "likes": null, "synced_at": null, "state": null}"#);
        assert_eq!(s, LinkStatus::unlinked());
        assert_eq!(link(Some(&s)), Link::NotLinked);
        let s = status(r#"{"available": true, "linked": true, "channel": {"title": null}, "state": "syncing"}"#);
        assert_eq!(s.channel.unwrap().thumbnail, "");
        // configured, not linked: that and nothing else
        let s = status(r#"{"available": true, "linked": false}"#);
        assert_eq!(link(Some(&s)), Link::NotLinked);
        // linked stays true when Google takes the access back
        let s = status(r#"{"available": true, "linked": true, "channel": null, "subscriptions": 12, "likes": 3, "synced_at": null, "state": "revoked"}"#);
        assert_eq!(link(Some(&s)), Link::Revoked);
        assert_eq!((s.subscriptions, s.likes), (12, 3));
        // an empty answer, or none at all, shows nothing
        assert_eq!(link(Some(&status("{}"))), Link::Hidden);
        assert_eq!(link(None), Link::Hidden);
    }

    #[test]
    fn each_state_shows_as_itself() {
        let s = |linked: bool, state: &str| LinkStatus { available: true, linked, state: state.into(), ..Default::default() };
        assert_eq!(link(Some(&s(false, ""))), Link::NotLinked);
        assert_eq!(link(Some(&s(true, "syncing"))), Link::Syncing);
        assert_eq!(link(Some(&s(true, "ok"))), Link::Linked);
        // a failed sync is still a link, with a word about it
        assert_eq!(link(Some(&s(true, "error"))), Link::Linked);
        assert!(s(true, "error").sync_failed() && !s(true, "ok").sync_failed());
        // whatever a later server adds is a link too
        assert_eq!(link(Some(&s(true, "paused"))), Link::Linked);
        // revoked, whether the server still counts it linked or not
        assert_eq!(link(Some(&s(true, "revoked"))), Link::Revoked);
        assert_eq!(link(Some(&s(false, "revoked"))), Link::Revoked);
        assert!(!s(true, "revoked").usable());
        assert!(s(true, "syncing").usable());
        assert_eq!([Link::Hidden, Link::NotLinked, Link::Syncing, Link::Linked, Link::Revoked].map(Link::as_str), ["hidden", "off", "syncing", "on", "revoked"]);
    }

    #[test]
    fn only_a_web_page_goes_to_the_browser() {
        assert!(auth_url_ok("https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y"));
        assert!(!auth_url_ok("http://accounts.google.com/o/oauth2/v2/auth"));
        assert!(!auth_url_ok("file:///etc/passwd"));
        assert!(!auth_url_ok("javascript:alert(1)"));
        assert!(!auth_url_ok(""));
        assert!(!auth_url_ok("/api/youtube/oauth"));
    }

    fn linked() -> LinkStatus {
        LinkStatus { available: true, linked: true, state: "syncing".into(), ..Default::default() }
    }

    /// Ticks once a second from `from` to `to`: when it asked, answering each
    /// question with `answer` right away.
    fn run(w: &mut LinkWatch, from: u32, to: u32, answer: Option<&LinkStatus>) -> Vec<u32> {
        let mut asked = vec![];
        for s in from..=to {
            if w.tick(s as f64) {
                asked.push(s);
                w.heard(answer);
            }
        }
        asked
    }

    #[test]
    fn it_asks_every_two_seconds_until_linked() {
        let mut w = LinkWatch::default();
        assert!(!w.tick(0.0) && !w.active());
        w.start(0.0);
        assert!(w.waiting());
        let not_yet = LinkStatus::unlinked();
        assert_eq!(run(&mut w, 0, 7, Some(&not_yet)), [2, 4, 6]);
        // no network: it goes on
        assert_eq!(run(&mut w, 8, 9, None), [8]);
        assert!(w.tick(10.0));
        assert_eq!(w.heard(Some(&linked())), Heard::Linked);
        assert!(!w.waiting() && !w.active());
        assert_eq!(run(&mut w, 11, 30, Some(&not_yet)), Vec::<u32>::new());
    }

    #[test]
    fn one_question_at_a_time() {
        let mut w = LinkWatch::default();
        w.start(0.0);
        assert!(w.tick(2.0));
        // the answer is slow: nothing more is asked meanwhile, not even on focus
        assert!(!w.tick(4.0) && !w.tick(6.0));
        assert!(!w.focused(6.5));
        assert_eq!(w.heard(None), Heard::Waiting);
        assert!(w.tick(7.0));
    }

    #[test]
    fn coming_back_to_the_window_asks_at_once() {
        let mut w = LinkWatch::default();
        // nothing to watch for: the focus asks nothing
        assert!(!w.focused(0.0));
        w.start(0.0);
        assert!(w.focused(0.5));
        assert_eq!(w.heard(Some(&LinkStatus::unlinked())), Heard::Waiting);
        // and the clock counts from there
        assert!(!w.tick(2.0));
        assert!(w.tick(2.5));
        assert_eq!(w.heard(Some(&linked())), Heard::Linked);
        assert!(!w.focused(3.0));
    }

    #[test]
    fn after_five_minutes_only_the_focus_asks() {
        let mut w = LinkWatch::default();
        w.start(0.0);
        let not_yet = LinkStatus::unlinked();
        assert_eq!(run(&mut w, 0, 400, Some(&not_yet)).len(), 149);
        assert!(!w.waiting() && w.active());
        // back from the browser at last
        assert!(w.focused(600.0));
        assert_eq!(w.heard(Some(&not_yet)), Heard::Waiting);
        assert!(w.focused(900.0));
        assert_eq!(w.heard(Some(&linked())), Heard::Linked);
        assert!(!w.active());
        // half an hour on, it's given up
        w.start(0.0);
        run(&mut w, 0, 400, Some(&not_yet));
        assert!(!w.focused(1800.0));
        assert!(!w.active());
    }

    #[test]
    fn connecting_again_starts_the_wait_over() {
        let mut w = LinkWatch::default();
        w.start(0.0);
        run(&mut w, 0, 299, Some(&LinkStatus::unlinked()));
        w.start(299.0);
        assert!(!w.tick(300.0));
        assert!(w.tick(301.0));
        assert!(w.waiting());
    }

    #[test]
    fn a_revoked_link_isnt_linked_yet_and_a_server_without_it_stops_the_wait() {
        let mut w = LinkWatch::default();
        w.start(0.0);
        assert!(w.tick(2.0));
        let revoked = LinkStatus { state: "revoked".into(), ..linked() };
        assert_eq!(w.heard(Some(&revoked)), Heard::Waiting);
        assert!(w.tick(4.0));
        assert_eq!(w.heard(Some(&LinkStatus::default())), Heard::Off);
        assert!(!w.active());
        // a late answer, after it stopped
        assert_eq!(w.heard(Some(&linked())), Heard::Idle);
        w.start(10.0);
        w.stop();
        assert!(!w.active() && !w.focused(11.0));
    }
}
