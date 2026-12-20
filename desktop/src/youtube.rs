//! «Conectar con Google»: each user links their own YouTube account, read
//! only, through HomeAuth, and MUSA learns from their subscriptions and
//! likes. What the server says about the link, when the app asks again while
//! the browser is at HomeAuth's page (and Google's), the uploads of the
//! channels they follow and «Para ti» less what they turned down. Nothing
//! here talks to the server, so the tests can give it any answer and any
//! clock.

use crate::model::null_default;
use crate::watching::{is_video_id, VideoCard};
use serde::Deserialize;
use std::collections::HashSet;

/// While HomeAuth's page is open the app asks every this many seconds...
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
    /// HomeAuth no longer gives MUSA access (taken away there or at
    /// Google): connect again.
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
    /// Linked, and usable: what the browser was sent to HomeAuth for.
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

/// HomeAuth's page, and nothing else, goes to the browser: a server that
/// answered with another scheme (`file:`, a custom handler) would have the
/// system open it as whatever it is.
pub fn auth_url_ok(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some())
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Phase {
    #[default]
    Idle,
    /// HomeAuth's page is open: asking every `WATCH_EVERY`.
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

/// After the browser goes to HomeAuth's page: when the app asks the server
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
    /// The browser went to HomeAuth's page (again: the wait starts over).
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

/// An upload of a channel the user follows (`GET /api/video/subscriptions`).
#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Upload {
    #[serde(flatten)]
    pub card: VideoCard,
    #[serde(deserialize_with = "null_default")]
    pub published_at: String,
}

#[derive(Deserialize, Default, Debug)]
#[serde(default)]
pub struct Uploads {
    pub items: Vec<Upload>,
}

/// The uploads as the server sent them, each video once.
pub fn uploads(list: Uploads) -> Vec<Upload> {
    let mut seen = HashSet::new();
    list.items.into_iter().filter(|u| is_video_id(&u.card.video_id) && seen.insert(u.card.video_id.clone())).collect()
}

/// `GET /api/video/recommended`
#[derive(Deserialize, Default, Debug)]
#[serde(default)]
pub struct Recommended {
    pub items: Vec<VideoCard>,
    /// How many "No me interesa" the user has. A server from before it said
    /// leaves it out: 0.
    #[serde(deserialize_with = "null_default")]
    pub dismissed: u32,
}

/// A card taken out of «Para ti», to put back where it was.
#[derive(Clone, Debug, PartialEq)]
pub struct Undo {
    index: usize,
    /// The card that came after it then.
    before: Option<String>,
    pub card: VideoCard,
}

/// «Para ti» as shown: what the server last sent, less what was turned down
/// here. A "No me interesa" takes the card out at once, before the server
/// has it, and keeps it out of any answer that comes meanwhile; if the
/// server says no it goes back where it was.
#[derive(Debug, Default)]
pub struct ForYou {
    /// None until the server first answers.
    items: Option<Vec<VideoCard>>,
    hidden: HashSet<String>,
    /// How many "No me interesa" the server has, as far as this app knows.
    dismissed: u32,
    /// How many it has taken from here, ever: an answer asked for before
    /// some of them doesn't count those.
    takes: u32,
}

impl ForYou {
    pub fn items(&self) -> &[VideoCard] {
        self.items.as_deref().unwrap_or_default()
    }

    #[cfg(test)]
    pub fn known(&self) -> bool {
        self.items.is_some()
    }

    /// The list as it is now (a cleared history leaves nothing to go by).
    pub fn set(&mut self, items: Vec<VideoCard>) {
        self.items = Some(items.into_iter().filter(|c| !self.hidden.contains(&c.video_id)).collect());
    }

    /// The server's answer. It may come back short while YouTube is slow to
    /// fill it in: with something watched, what it said before stays until
    /// it has more.
    pub fn answer(&mut self, items: Vec<VideoCard>, watched: bool) {
        let had = self.items.as_ref().is_some_and(|l| !l.is_empty());
        if items.is_empty() && had && watched {
            return;
        }
        self.set(items);
    }

    /// To hand back with the answer to a question asked now.
    pub fn asking(&self) -> u32 {
        self.takes
    }

    /// How many "No me interesa" the server said there were, in the answer
    /// to a question asked at `asked`; those it took from here after that
    /// come on top.
    pub fn heard_dismissed(&mut self, n: u32, asked: u32) {
        self.dismissed = n.saturating_add(self.takes.saturating_sub(asked));
    }

    /// The server took a "No me interesa" from here.
    pub fn took(&mut self) {
        self.takes += 1;
        self.dismissed += 1;
    }

    /// There's something to forget: the way to do it shows.
    pub fn any_dismissed(&self) -> bool {
        self.dismissed > 0
    }

    /// Every card turned down: Para ti stays, empty, for the way back.
    pub fn all_dismissed(&self) -> bool {
        self.items().is_empty() && self.any_dismissed()
    }

    /// "No me interesa": out now.
    pub fn dismiss(&mut self, id: &str) -> Option<Undo> {
        let list = self.items.as_mut()?;
        let index = list.iter().position(|c| c.video_id == id)?;
        let card = list.remove(index);
        self.hidden.insert(card.video_id.clone());
        Some(Undo { index, before: list.get(index).map(|c| c.video_id.clone()), card })
    }

    /// The server said no: back where it was, as near as what's left allows.
    pub fn undo(&mut self, u: Undo) {
        self.hidden.remove(&u.card.video_id);
        let list = self.items.get_or_insert_with(Vec::new);
        if list.iter().any(|c| c.video_id == u.card.video_id) {
            return;
        }
        let at = u.before.and_then(|b| list.iter().position(|c| c.video_id == b)).unwrap_or(u.index.min(list.len()));
        list.insert(at, u.card);
    }

    /// Every "No me interesa" was forgotten: they may come back. The count
    /// goes with the next answer, which brings them, so an emptied Para ti
    /// doesn't blink out in between.
    pub fn cleared(&mut self) {
        self.hidden.clear();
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
        // linked stays true when the access is taken back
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
        assert!(auth_url_ok("https://auth.rafitolmg.dev/connect/google?app=musa&return=https%3A%2F%2Fmusa.rafitolmg.dev%2Fapi%2Fyoutube%2Freturn"));
        assert!(!auth_url_ok("http://auth.rafitolmg.dev/connect/google"));
        assert!(!auth_url_ok("file:///etc/passwd"));
        assert!(!auth_url_ok("javascript:alert(1)"));
        assert!(!auth_url_ok(""));
        assert!(!auth_url_ok("/connect/google?app=musa"));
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

    #[test]
    fn uploads_are_cards_with_their_date() {
        let list: Uploads = serde_json::from_str(
            r#"{"items": [
                {"video_id": "abcDEF12345", "title": "A", "channel": "Ch", "duration_sec": 754, "thumbnail": "https://i.ytimg.com/vi/abcDEF12345/mqdefault.jpg", "published_at": "2026-12-20T09:00:00Z"},
                {"video_id": "abcDEF12345", "title": "again", "published_at": "2026-12-19T09:00:00Z"},
                {"video_id": "short", "title": "no id"},
                {"video_id": "zzzzzzzzzzz", "title": null, "channel": null, "duration_sec": null, "thumbnail": null, "published_at": null}
            ]}"#,
        )
        .unwrap();
        let got = uploads(list);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].card, VideoCard { video_id: "abcDEF12345".into(), title: "A".into(), channel: "Ch".into(), duration_sec: Some(754.0), thumbnail: "https://i.ytimg.com/vi/abcDEF12345/mqdefault.jpg".into() });
        assert_eq!(got[0].published_at, "2026-12-20T09:00:00Z");
        assert_eq!((got[1].card.title.as_str(), got[1].published_at.as_str(), got[1].card.duration_sec), ("", "", None));
        // not linked
        assert!(uploads(serde_json::from_str(r#"{"items": []}"#).unwrap()).is_empty());
        assert!(uploads(serde_json::from_str("{}").unwrap()).is_empty());
    }

    fn cards(ids: &[&str]) -> Vec<VideoCard> {
        ids.iter().map(|id| VideoCard { video_id: id.to_string(), ..Default::default() }).collect()
    }

    fn ids(f: &ForYou) -> Vec<&str> {
        f.items().iter().map(|c| c.video_id.as_str()).collect()
    }

    #[test]
    fn not_interested_goes_at_once_and_comes_back_if_the_server_says_no() {
        let mut f = ForYou::default();
        assert!(f.dismiss("a").is_none() && !f.known());
        f.set(cards(&["a", "b", "c", "d"]));
        let b = f.dismiss("b").unwrap();
        assert_eq!(ids(&f), ["a", "c", "d"]);
        assert!(f.dismiss("b").is_none());
        f.undo(b);
        assert_eq!(ids(&f), ["a", "b", "c", "d"]);
        // the last one
        let d = f.dismiss("d").unwrap();
        f.undo(d);
        assert_eq!(ids(&f), ["a", "b", "c", "d"]);
    }

    #[test]
    fn several_at_once_come_back_in_their_order() {
        for first_back in [true, false] {
            let mut f = ForYou::default();
            f.set(cards(&["a", "b", "c"]));
            let a = f.dismiss("a").unwrap();
            let b = f.dismiss("b").unwrap();
            assert_eq!(ids(&f), ["c"]);
            if first_back {
                f.undo(a);
                f.undo(b);
            } else {
                f.undo(b);
                f.undo(a);
            }
            assert_eq!(ids(&f), ["a", "b", "c"]);
        }
    }

    #[test]
    fn what_was_turned_down_stays_out_of_answers_meanwhile() {
        let mut f = ForYou::default();
        f.set(cards(&["a", "b", "c"]));
        let b = f.dismiss("b").unwrap();
        // an answer from before the server had it
        f.answer(cards(&["a", "b", "c", "e"]), true);
        assert_eq!(ids(&f), ["a", "c", "e"]);
        // and a no after it: back where it was
        f.undo(b);
        assert_eq!(ids(&f), ["a", "b", "c", "e"]);
        // once is enough when the answer already had it again
        let mut f = ForYou::default();
        f.set(cards(&["a", "b"]));
        let a = f.dismiss("a").unwrap();
        f.set(cards(&["b"]));
        f.undo(a.clone());
        f.undo(a);
        assert_eq!(ids(&f), ["a", "b"]);
    }

    #[test]
    fn cleared_they_can_come_back() {
        let mut f = ForYou::default();
        f.set(cards(&["a", "b"]));
        f.dismiss("a");
        f.set(cards(&["a", "b"]));
        assert_eq!(ids(&f), ["b"]);
        f.cleared();
        f.set(cards(&["a", "b"]));
        assert_eq!(ids(&f), ["a", "b"]);
    }

    #[test]
    fn the_recommended_list_says_how_many_were_turned_down() {
        let r: Recommended = serde_json::from_str(r#"{"items": [{"video_id": "abcDEF12345"}], "dismissed": 3}"#).unwrap();
        assert_eq!((r.items.len(), r.dismissed), (1, 3));
        // a server from before it said, or a null
        let r: Recommended = serde_json::from_str(r#"{"items": []}"#).unwrap();
        assert_eq!(r.dismissed, 0);
        let r: Recommended = serde_json::from_str(r#"{"items": [], "dismissed": null}"#).unwrap();
        assert_eq!(r.dismissed, 0);
    }

    #[test]
    fn the_way_to_forget_them_shows_only_with_something_to_forget() {
        let mut f = ForYou::default();
        assert!(!f.any_dismissed());
        f.heard_dismissed(2, f.asking());
        assert!(f.any_dismissed());
        // forgotten on another device
        f.heard_dismissed(0, f.asking());
        assert!(!f.any_dismissed());
        // one here shows it at once, once the server has it
        f.set(cards(&["a", "b"]));
        f.dismiss("a");
        assert!(!f.any_dismissed());
        f.took();
        assert!(f.any_dismissed());
        // and an answer to a question asked before that doesn't hide it
        let asked = f.asking();
        f.dismiss("b");
        f.took();
        f.heard_dismissed(1, asked);
        assert!(f.any_dismissed());
        f.heard_dismissed(0, asked);
        assert!(f.any_dismissed());
        // forgotten here, it goes with the answer asked for after that
        f.cleared();
        assert!(f.any_dismissed());
        f.heard_dismissed(0, f.asking());
        assert!(!f.any_dismissed());
    }

    #[test]
    fn with_every_card_turned_down_the_way_back_stays() {
        let mut f = ForYou::default();
        // nothing to recommend and nothing turned down: no Para ti
        f.answer(vec![], true);
        assert!(!f.all_dismissed());
        f.answer(cards(&["a", "b"]), true);
        f.dismiss("a");
        f.took();
        assert!(!f.all_dismissed());
        f.dismiss("b");
        f.took();
        assert!(f.all_dismissed());
        // the next answer has nothing either
        let asked = f.asking();
        f.heard_dismissed(2, asked);
        f.answer(vec![], true);
        assert!(f.all_dismissed());
        // forgotten: still there until the answer brings them back
        f.cleared();
        assert!(f.all_dismissed());
        f.heard_dismissed(0, f.asking());
        f.answer(cards(&["a", "b"]), true);
        assert!(!f.all_dismissed());
        assert_eq!(ids(&f), ["a", "b"]);
        // turned down on another device, all of them
        f.heard_dismissed(2, f.asking());
        f.answer(vec![], false);
        assert!(f.all_dismissed());
    }

    #[test]
    fn a_short_answer_keeps_what_was_there() {
        let mut f = ForYou::default();
        // the first answer is what it is, empty or not
        f.answer(vec![], true);
        assert!(f.known() && f.items().is_empty());
        f.answer(cards(&["a"]), true);
        f.answer(vec![], true);
        assert_eq!(ids(&f), ["a"]);
        // with nothing watched there's nothing to recommend from
        f.answer(vec![], false);
        assert!(f.items().is_empty());
        // a history cleared on purpose
        f.answer(cards(&["a"]), true);
        f.set(vec![]);
        assert!(f.items().is_empty());
    }
}
