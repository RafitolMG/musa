//! What's been watched: the video history the server keeps for each user
//! (docs/VIDEO.md), where a video starts again, and when a viewing is
//! reported. Nothing here talks to the server or the player, so the tests
//! can give it any answer and any clock.

use crate::model::null_default;
use serde::Deserialize;
use serde_json::{json, Value};

/// Under this, a video starts from the beginning again.
pub const RESUME_MIN: f64 = 30.0;
/// While it plays, a report every so often.
pub const REPORT_EVERY: f64 = 15.0;

/// A video as every list of them comes (related, recommended), and what a
/// report says about it.
#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct VideoCard {
    #[serde(deserialize_with = "null_default")]
    pub video_id: String,
    #[serde(deserialize_with = "null_default")]
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub channel: String,
    pub duration_sec: Option<f64>,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail: String,
}

/// One entry of the history.
#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Watched {
    #[serde(deserialize_with = "null_default")]
    pub video_id: String,
    #[serde(deserialize_with = "null_default")]
    pub title: String,
    #[serde(deserialize_with = "null_default")]
    pub channel: String,
    pub duration_sec: Option<f64>,
    #[serde(deserialize_with = "null_default")]
    pub thumbnail: String,
    #[serde(deserialize_with = "null_default")]
    pub position_sec: f64,
    #[serde(deserialize_with = "null_default")]
    pub finished: bool,
    #[serde(deserialize_with = "null_default")]
    pub watched_at: String,
}

impl Watched {
    pub fn card(&self) -> VideoCard {
        VideoCard { video_id: self.video_id.clone(), title: self.title.clone(), channel: self.channel.clone(), duration_sec: self.duration_sec, thumbnail: self.thumbnail.clone() }
    }
}

/// `GET /api/video/history`
#[derive(Deserialize, Default, Debug)]
#[serde(default)]
pub struct HistoryPage {
    pub items: Vec<Watched>,
    pub next: Option<String>,
}

/// `GET /api/video/{id}/related` and `/api/video/recommended`
#[derive(Deserialize, Default, Debug)]
#[serde(default)]
pub struct CardList {
    pub items: Vec<VideoCard>,
}

/// A YouTube video id: the only thing the server takes.
pub fn is_video_id(s: &str) -> bool {
    s.len() == 11 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The history as the server sent it, less what couldn't be anything.
pub fn history(page: HistoryPage) -> (Vec<Watched>, Option<String>) {
    let items = page.items.into_iter().filter(|w| is_video_id(&w.video_id)).collect();
    (items, page.next.filter(|n| !n.is_empty()))
}

/// A list of cards, each video once.
pub fn cards(list: CardList) -> Vec<VideoCard> {
    let mut seen = std::collections::HashSet::new();
    list.items.into_iter().filter(|c| is_video_id(&c.video_id) && seen.insert(c.video_id.clone())).collect()
}

/// Left halfway: it starts there next time.
pub fn resumes(w: &Watched) -> bool {
    !w.finished && w.position_sec >= RESUME_MIN
}

/// Where the video starts.
pub fn resume_at(w: Option<&Watched>) -> f64 {
    w.filter(|w| resumes(w)).map_or(0.0, |w| w.position_sec)
}

/// "Seguir viendo": the history's videos left halfway, newest first.
pub fn continue_watching(items: &[Watched]) -> Vec<Watched> {
    items.iter().filter(|w| resumes(w)).cloned().collect()
}

/// How much of it was watched, 0 to 1, for the bar on its thumbnail: only
/// for one that starts again there. Seen to the end, or barely started, it
/// starts from the beginning, and has no bar.
pub fn progress(w: &Watched) -> f32 {
    match w.duration_sec {
        Some(d) if d > 0.0 && resumes(w) => (w.position_sec / d).clamp(0.0, 1.0) as f32,
        _ => 0.0,
    }
}

/// The server's own rule: in the last 5 % or the last 20 s.
pub fn finished_at(position: f64, duration: Option<f64>) -> bool {
    duration.is_some_and(|d| d > 0.0 && position >= (d * 0.95).min(d - 20.0))
}

/// The body of `PUT /api/video/history/{id}`. Whole seconds: the server
/// only keeps those.
pub fn report_body(card: &VideoCard, duration: Option<f64>, position: f64) -> Value {
    let known = |d: &f64| d.is_finite() && *d > 0.0;
    let duration = duration.filter(known).or(card.duration_sec.filter(known));
    // what's left null the server fills in, or keeps from before
    let text = |s: &str| if s.is_empty() { Value::Null } else { json!(s) };
    let thumbnail = if card.thumbnail.starts_with("https://") { json!(card.thumbnail) } else { Value::Null };
    json!({
        "title": text(&card.title),
        "channel": text(&card.channel),
        "thumbnail": thumbnail,
        "duration_sec": duration.map(|d| d.round() as i64),
        "position_sec": position.max(0.0).floor() as i64,
    })
}

/// A report sent from here, into the history this app holds, as the server
/// will have it: on top, with the position and whether it's seen.
pub fn record(items: &mut Vec<Watched>, card: &VideoCard, duration: Option<f64>, position: f64, now: &str) {
    let old = items.iter().position(|w| w.video_id == card.video_id).map(|i| items.remove(i));
    let duration = duration.or(card.duration_sec).or(old.as_ref().and_then(|w| w.duration_sec));
    let position = duration.map_or(position, |d| position.min(d)).max(0.0);
    let pick = |new: &str, old: Option<&String>| if new.is_empty() { old.cloned().unwrap_or_default() } else { new.to_string() };
    items.insert(
        0,
        Watched {
            video_id: card.video_id.clone(),
            title: pick(&card.title, old.as_ref().map(|w| &w.title)),
            channel: pick(&card.channel, old.as_ref().map(|w| &w.channel)),
            thumbnail: pick(&card.thumbnail, old.as_ref().map(|w| &w.thumbnail)),
            duration_sec: duration,
            position_sec: position,
            finished: finished_at(position, duration),
            watched_at: now.to_string(),
        },
    );
}

/// One look at the player: where it is (none until it plays), how long the
/// video is, and whether it's paused.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Sample {
    pub pos: Option<f64>,
    pub dur: Option<f64>,
    pub paused: bool,
}

/// When a viewing is reported: when it starts playing, every
/// `REPORT_EVERY` while it plays, when it's paused, and where it was left
/// once the player is gone. The end of the video is either of the last two:
/// mpv quits there, or stays paused on the last frame.
#[derive(Default, Debug)]
pub struct Reporter {
    started: bool,
    paused: bool,
    last: f64,
    pos: f64,
    dur: Option<f64>,
}

impl Reporter {
    /// A look at the player at `now` (seconds, any clock that goes on): the
    /// position to report, if it's time.
    pub fn sample(&mut self, s: Sample, now: f64) -> Option<f64> {
        if s.dur.is_some_and(|d| d > 0.0) {
            self.dur = s.dur;
        }
        let pos = s.pos?;
        self.pos = pos;
        let was_paused = std::mem::replace(&mut self.paused, s.paused);
        let due = if !self.started {
            self.started = true;
            true
        } else if s.paused {
            !was_paused
        } else {
            now - self.last >= REPORT_EVERY
        };
        due.then(|| {
            self.last = now;
            pos
        })
    }

    /// The player is gone: where it was left, if it ever played.
    pub fn end(&self) -> Option<f64> {
        self.started.then_some(self.pos)
    }

    pub fn duration(&self) -> Option<f64> {
        self.dur
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn watched(id: &str, pos: f64, finished: bool) -> Watched {
        Watched { video_id: id.into(), title: format!("Video {id}"), duration_sec: Some(600.0), position_sec: pos, finished, ..Default::default() }
    }

    #[test]
    fn the_servers_answers_read_whatever_they_leave_out() {
        let page: HistoryPage = serde_json::from_str(
            r#"{"items": [
                {"video_id": "abcDEF12345", "title": "A", "channel": null, "duration_sec": 754, "thumbnail": "https://i.ytimg.com/vi/abcDEF12345/mqdefault.jpg",
                 "position_sec": 120.5, "finished": false, "watched_at": "2026-12-20T10:00:00Z"},
                {"video_id": "bad id", "title": "B", "position_sec": 1, "finished": true, "watched_at": "2026-12-19T10:00:00Z"},
                {"video_id": "x_y-z012345", "title": null, "channel": "C", "duration_sec": null, "thumbnail": null,
                 "position_sec": 0, "finished": true, "watched_at": "2026-12-18T10:00:00Z", "later": 1}
            ], "next": "2026-12-18T10:00:00Z"}"#,
        )
        .unwrap();
        let (items, next) = history(page);
        assert_eq!(next.as_deref(), Some("2026-12-18T10:00:00Z"));
        assert_eq!(items.iter().map(|w| w.video_id.as_str()).collect::<Vec<_>>(), ["abcDEF12345", "x_y-z012345"]);
        assert_eq!(items[0].channel, "");
        assert_eq!(items[0].duration_sec, Some(754.0));
        assert_eq!(items[0].position_sec, 120.5);
        assert_eq!(items[1].title, "");
        assert_eq!(items[1].duration_sec, None);
        assert!(items[1].finished);
        let (_, next) = history(serde_json::from_str(r#"{"items": [], "next": null}"#).unwrap());
        assert_eq!(next, None);
        // an answer with nothing in it is an empty history, not an error
        assert!(history(serde_json::from_str("{}").unwrap()).0.is_empty());

        let list: CardList = serde_json::from_str(
            r#"{"items": [{"video_id": "abcDEF12345", "title": "A", "channel": "Ch", "duration_sec": 61, "thumbnail": null},
                          {"video_id": "", "title": "no id"}, {"video_id": "abcDEF12345", "title": "again"},
                          {"video_id": "zzzzzzzzzzz", "title": "Z"}]}"#,
        )
        .unwrap();
        let got = cards(list);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0], VideoCard { video_id: "abcDEF12345".into(), title: "A".into(), channel: "Ch".into(), duration_sec: Some(61.0), thumbnail: String::new() });
        assert_eq!(got[1].video_id, "zzzzzzzzzzz");
    }

    #[test]
    fn video_ids_are_youtubes() {
        assert!(is_video_id("dQw4w9WgXcQ"));
        assert!(is_video_id("a-b_c-d_e-f"));
        assert!(!is_video_id("dQw4w9WgXc"));
        assert!(!is_video_id("dQw4w9WgXcQQ"));
        assert!(!is_video_id("dQw4w9WgX/Q"));
        assert!(!is_video_id("dQw4w9WgXcñ"));
    }

    #[test]
    fn continue_watching_is_what_was_left_halfway() {
        let items = [watched("a", 300.0, false), watched("b", 29.9, false), watched("c", 590.0, true), watched("d", 30.0, false), watched("e", 0.0, false)];
        let ids: Vec<String> = continue_watching(&items).into_iter().map(|w| w.video_id).collect();
        assert_eq!(ids, ["a", "d"]);
        assert!(continue_watching(&[]).is_empty());
    }

    #[test]
    fn a_video_starts_where_it_was_left() {
        assert_eq!(resume_at(Some(&watched("a", 300.0, false))), 300.0);
        assert_eq!(resume_at(Some(&watched("a", 30.0, false))), 30.0);
        // barely started, seen to the end, or never seen: from the start
        assert_eq!(resume_at(Some(&watched("a", 29.0, false))), 0.0);
        assert_eq!(resume_at(Some(&watched("a", 598.0, true))), 0.0);
        assert_eq!(resume_at(None), 0.0);
    }

    #[test]
    fn the_bar_shows_how_much_is_watched() {
        assert_eq!(progress(&watched("a", 150.0, false)), 0.25);
        assert_eq!(progress(&watched("a", 900.0, false)), 1.0);
        assert_eq!(progress(&watched("a", 590.0, true)), 0.0);
        assert_eq!(progress(&watched("a", 20.0, false)), 0.0);
        assert_eq!(progress(&Watched { duration_sec: None, ..watched("a", 150.0, false) }), 0.0);
    }

    #[test]
    fn seen_means_the_last_twenty_seconds_or_five_percent() {
        // 10 min: the last 30 s (5 %) count
        assert!(finished_at(570.0, Some(600.0)));
        assert!(!finished_at(569.0, Some(600.0)));
        // 2 min: the last 20 s (more than 5 %)
        assert!(finished_at(100.0, Some(120.0)));
        assert!(!finished_at(99.0, Some(120.0)));
        assert!(!finished_at(10_000.0, None));
    }

    #[test]
    fn a_report_says_whole_seconds_and_nulls_for_what_isnt_known() {
        let card = VideoCard { video_id: "abcDEF12345".into(), title: "T".into(), ..Default::default() };
        assert_eq!(
            report_body(&card, Some(754.4), 120.9),
            json!({"title": "T", "channel": null, "thumbnail": null, "duration_sec": 754, "position_sec": 120})
        );
        let card = VideoCard { channel: "C".into(), thumbnail: "https://i.ytimg.com/x.jpg".into(), duration_sec: Some(61.0), ..card };
        let body = report_body(&card, None, -3.0);
        assert_eq!(body["duration_sec"], json!(61));
        assert_eq!(body["position_sec"], json!(0));
        assert_eq!(body["channel"], json!("C"));
        assert_eq!(report_body(&card, Some(f64::NAN), 1.0)["duration_sec"], json!(61));
        // a file's own picture means nothing to the other devices
        let card = VideoCard { title: String::new(), thumbnail: "/home/me/v.jpg".into(), ..card };
        let body = report_body(&card, None, 1.0);
        assert_eq!((&body["title"], &body["thumbnail"]), (&Value::Null, &Value::Null));
    }

    #[test]
    fn a_report_from_here_goes_on_top_of_the_history() {
        let mut items = vec![watched("a", 100.0, false), watched("b", 200.0, false)];
        let card = VideoCard { video_id: "b".into(), ..Default::default() };
        record(&mut items, &card, None, 590.0, "now");
        assert_eq!(items.iter().map(|w| w.video_id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        // what the report didn't know is kept, and the end counts as seen
        assert_eq!(items[0].title, "Video b");
        assert_eq!(items[0].duration_sec, Some(600.0));
        assert!(items[0].finished);
        assert_eq!(items[0].watched_at, "now");
        // watched again from the start: not seen any more
        record(&mut items, &card, None, 40.0, "later");
        assert!(!items[0].finished);
        assert_eq!(items.len(), 2);
        // a new one, past its end: as far as its end
        let new = VideoCard { video_id: "c".into(), title: "C".into(), duration_sec: Some(60.0), ..Default::default() };
        record(&mut items, &new, None, 75.0, "now");
        assert_eq!((items[0].position_sec, items[0].finished, items.len()), (60.0, true, 3));
    }

    fn at(pos: f64, paused: bool) -> Sample {
        Sample { pos: Some(pos), dur: Some(600.0), paused }
    }

    #[test]
    fn reports_go_at_the_start_every_fifteen_seconds_and_on_pause() {
        let mut r = Reporter::default();
        // still opening: nothing yet, and nothing to say if it ends now
        assert_eq!(r.sample(Sample { pos: None, dur: None, paused: false }, 0.0), None);
        assert_eq!(r.end(), None);
        // it plays (from where it was left)
        assert_eq!(r.sample(at(300.0, false), 1.0), Some(300.0));
        assert_eq!(r.duration(), Some(600.0));
        let mut sent = vec![];
        for s in 2..=31 {
            if let Some(p) = r.sample(at(298.0 + s as f64, false), s as f64) {
                sent.push((s, p));
            }
        }
        assert_eq!(sent, [(16, 314.0), (31, 329.0)]);
        // paused: once, however long it stays paused
        assert_eq!(r.sample(at(330.0, true), 32.0), Some(330.0));
        for s in 33..100 {
            assert_eq!(r.sample(at(330.0, true), s as f64), None);
        }
        // playing again after a long pause: it's been more than 15 s
        assert_eq!(r.sample(at(331.0, false), 100.0), Some(331.0));
        assert_eq!(r.sample(at(332.0, false), 101.0), None);
        // the player is gone: where it was left
        assert_eq!(r.end(), Some(332.0));
    }

    #[test]
    fn a_duration_the_player_doesnt_know_yet_isnt_forgotten() {
        let mut r = Reporter::default();
        r.sample(Sample { pos: Some(0.0), dur: Some(120.0), paused: false }, 0.0);
        r.sample(Sample { pos: Some(1.0), dur: None, paused: false }, 1.0);
        assert_eq!(r.duration(), Some(120.0));
    }
}
