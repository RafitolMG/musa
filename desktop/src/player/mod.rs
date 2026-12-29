//! Playback: the queue and its play order (AudioPlayerProvider.tsx), the
//! audio output, and the listening session the engine continues from.

pub mod cmd;
pub mod control;
mod handoff;
pub mod keep;
pub mod media;
pub mod output;
pub mod owed;
pub mod stream;
pub mod view;

use crate::model::{QueueNext, Track};
use rand::seq::SliceRandom;

#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub enum Repeat {
    #[default]
    Off,
    All,
    One,
}

/// The queue in its original order, and `order`: the play order, a
/// permutation of queue indices (shuffled or not). `pos` walks `order`.
#[derive(Default, Clone)]
pub struct Queue {
    pub tracks: Vec<Track>,
    pub order: Vec<usize>,
    pub pos: Option<usize>,
    pub shuffle: bool,
    pub repeat: Repeat,
}

fn build_order(len: usize, start: usize, shuffle: bool) -> Vec<usize> {
    let mut order: Vec<usize> = (0..len).collect();
    if shuffle {
        let mut rest: Vec<usize> = order.into_iter().filter(|i| *i != start).collect();
        rest.shuffle(&mut rand::rng());
        order = std::iter::once(start).chain(rest).collect();
    }
    order
}

/// What `advance` decided at the end of the queue.
#[derive(PartialEq, Debug)]
pub enum Advance {
    Moved,
    /// Past the tail with repeat off: ask the engine for more.
    Tail,
}

impl Queue {
    pub fn current(&self) -> Option<&Track> {
        self.pos.and_then(|p| self.order.get(p)).and_then(|i| self.tracks.get(*i))
    }

    pub fn play(&mut self, tracks: Vec<Track>, start: usize) {
        if tracks.is_empty() {
            return;
        }
        let start = start.min(tracks.len() - 1);
        self.order = build_order(tracks.len(), start, self.shuffle);
        self.tracks = tracks;
        self.pos = Some(if self.shuffle { 0 } else { start });
    }

    pub fn can_next(&self) -> bool {
        match self.pos {
            Some(p) => p + 1 < self.order.len() || self.repeat != Repeat::One,
            None => false,
        }
    }

    pub fn can_prev(&self) -> bool {
        match self.pos {
            Some(p) => p > 0 || self.repeat == Repeat::All,
            None => false,
        }
    }

    /// Next in order; at the tail, repeat-all loops (reshuffling) and anything
    /// else continues with what the engine picks.
    pub fn advance(&mut self) -> Advance {
        let Some(p) = self.pos else { return Advance::Moved };
        if p + 1 < self.order.len() {
            self.pos = Some(p + 1);
            return Advance::Moved;
        }
        if self.repeat != Repeat::All {
            return Advance::Tail;
        }
        if self.shuffle && self.tracks.len() > 1 {
            let last = self.order[p];
            let mut rest: Vec<usize> = (0..self.tracks.len()).filter(|i| *i != last).collect();
            rest.shuffle(&mut rand::rng());
            rest.push(last);
            self.order = rest;
        }
        self.pos = Some(0);
        Advance::Moved
    }

    pub fn back(&mut self) {
        if let Some(p) = self.pos {
            if p > 0 {
                self.pos = Some(p - 1);
            } else if self.repeat == Repeat::All && !self.order.is_empty() {
                self.pos = Some(self.order.len() - 1);
            }
        }
    }

    pub fn toggle_shuffle(&mut self) {
        self.shuffle = !self.shuffle;
        if self.order.is_empty() {
            return;
        }
        let cur = self.pos.map(|p| self.order[p]).unwrap_or(0);
        self.order = build_order(self.order.len(), cur, self.shuffle);
        self.pos = Some(if self.shuffle { 0 } else { cur });
    }

    pub fn cycle_repeat(&mut self) {
        self.repeat = match self.repeat {
            Repeat::Off => Repeat::All,
            Repeat::All => Repeat::One,
            Repeat::One => Repeat::Off,
        };
    }

    /// Append to the play order (`next`: right after the current one).
    pub fn insert(&mut self, t: Track, next: bool) {
        let idx = self.tracks.len();
        self.tracks.push(t);
        match self.pos {
            Some(p) if next => self.order.insert(p + 1, idx),
            _ => self.order.push(idx),
        }
    }

    /// `insert` for many, which keep their order.
    pub fn insert_many(&mut self, ts: Vec<Track>, next: bool) {
        let first = self.tracks.len();
        self.tracks.extend(ts);
        let at = match self.pos {
            Some(p) if next => p + 1,
            _ => self.order.len(),
        };
        self.order.splice(at..at, first..self.tracks.len());
    }

    pub fn append(&mut self, ts: Vec<Track>) {
        for t in ts {
            self.insert(t, false);
        }
    }

    /// Drop the entry at a play-order position (not the playing one).
    pub fn remove_at(&mut self, at: usize) {
        if at >= self.order.len() || Some(at) == self.pos {
            return;
        }
        let gone = self.order.remove(at);
        self.tracks.remove(gone);
        for i in self.order.iter_mut() {
            if *i > gone {
                *i -= 1;
            }
        }
        if let Some(p) = self.pos {
            if at < p {
                self.pos = Some(p - 1);
            }
        }
    }

    /// Drop every entry of a track (it's gone from disk). Entries before the
    /// current one shift it back; a dropped current hands over to whichever
    /// survivor now sits at its place. Some(true) when that happened, None
    /// when nothing is left to play.
    pub fn drop_key(&mut self, key: &str) -> Option<bool> {
        let gone: Vec<bool> = self.tracks.iter().map(|t| crate::lists::key(t) == key).collect();
        let Some(pos) = self.pos else { return Some(false) };
        if !gone.iter().any(|g| *g) {
            return Some(false);
        }
        let was_current = self.order.get(pos).is_some_and(|i| gone[*i]);
        let new_pos = pos - self.order[..pos].iter().filter(|i| gone[**i]).count();
        let mut remap = vec![0usize; self.tracks.len()];
        let mut n = 0;
        for (i, g) in gone.iter().enumerate() {
            if !g {
                remap[i] = n;
                n += 1;
            }
        }
        let order: Vec<usize> = self.order.iter().filter(|i| !gone[**i]).map(|i| remap[*i]).collect();
        if new_pos >= order.len() {
            self.clear();
            return None;
        }
        let mut keep = gone.iter();
        self.tracks.retain(|_| !*keep.next().unwrap());
        self.order = order;
        self.pos = Some(new_pos);
        Some(was_current)
    }

    pub fn clear(&mut self) {
        self.tracks.clear();
        self.order.clear();
        self.pos = None;
    }

    /// The play order from the current track on, with order positions.
    pub fn upcoming(&self) -> Vec<(usize, &Track)> {
        self.order.iter().enumerate().filter_map(|(op, qi)| self.tracks.get(*qi).map(|t| (op, t))).collect()
    }
}

/// Previews spread evenly through a list of downloaded tracks, each part
/// kept in its own order, so a queue doesn't bunch them at one end
/// (spreadPreviews.ts).
pub fn spread_previews<T>(items: Vec<T>, previews: Vec<T>) -> Vec<T> {
    if previews.is_empty() {
        return items;
    }
    if items.is_empty() {
        return previews;
    }
    let (np, total) = (previews.len(), items.len() + previews.len());
    let mut out = Vec::with_capacity(total);
    let (mut items, mut previews) = (items.into_iter().peekable(), previews.into_iter());
    let mut j = 0;
    for n in 0..total {
        // preview j belongs (j + 1) / (previews + 1) of the way along
        let due = (n + 1) * (np + 1) >= (j + 1) * (total + 1);
        if j < np && (due || items.peek().is_none()) {
            out.extend(previews.next());
            j += 1;
        } else {
            out.extend(items.next());
        }
    }
    out
}

/// What the engine's answer adds to the queue, in play order: as `order`
/// says when it's set (a playlist's recommendations, catalog and previews
/// mixed); else more of an artist comes in order, the catalog's first, and
/// the radio's previews spread among its picks.
pub fn picks(feed: &QueueNext) -> Vec<Track> {
    let catalog = feed.items.iter().filter(|t| t.playable()).cloned();
    let previews = feed.external.iter().filter(|t| !t.video_id.is_empty() && !t.playable()).cloned();
    if feed.order.is_empty() {
        let of_artist = feed.items.first().is_some_and(|t| t.reason == "artist");
        return if of_artist { catalog.chain(previews).collect() } else { spread_previews(catalog.collect(), previews.collect()) };
    }
    let mut left: Vec<Option<Track>> = catalog.chain(previews).map(Some).collect();
    let mut out: Vec<Track> = feed.order.iter().filter_map(|id| left.iter_mut().find(|t| t.as_ref().is_some_and(|t| t.video_id == *id))?.take()).collect();
    // one the order leaves out still comes, after
    out.extend(left.into_iter().flatten());
    out
}

/// How a track ended: a skip is leaving before 30 s (or half a short song).
pub fn classify(listened: f64, duration: Option<f64>, ended: bool) -> &'static str {
    if ended {
        return "complete";
    }
    let dur = duration.filter(|d| d.is_finite() && *d > 0.0);
    if let Some(d) = dur {
        if listened >= d * 0.9 {
            return "complete";
        }
    }
    let skip_before = dur.map(|d| (d * 0.5).min(30.0)).unwrap_or(30.0);
    if listened < skip_before { "skip" } else { "partial" }
}

/// What played in this sitting and what was skipped; a 30-minute gap starts
/// a new one. The engine continues the queue from it.
pub struct Session {
    pub id: String,
    last: std::time::Instant,
    history: Vec<(String, bool)>,
}

impl Session {
    pub fn new() -> Session {
        Session { id: new_id(), last: std::time::Instant::now(), history: vec![] }
    }

    /// One that went on on another device: its id and what it heard.
    pub fn adopt(id: String, mut history: Vec<(String, bool)>) -> Session {
        history.drain(..history.len().saturating_sub(50));
        Session { id, last: std::time::Instant::now(), history }
    }

    pub fn record(&mut self, video_id: &str, outcome: &str) {
        if self.last.elapsed().as_secs() > 30 * 60 {
            self.id = new_id();
            self.history.clear();
        }
        self.last = std::time::Instant::now();
        self.history.push((video_id.to_string(), outcome == "skip"));
        if self.history.len() > 50 {
            self.history.remove(0);
        }
    }

    pub fn context(&self, current: &str) -> Vec<serde_json::Value> {
        let n = self.history.len().saturating_sub(12);
        let mut v: Vec<(String, bool)> = self.history[n..].to_vec();
        if v.last().map(|x| x.0.as_str()) != Some(current) {
            v.push((current.to_string(), false));
        }
        v.into_iter().map(|(id, skipped)| serde_json::json!({ "video_id": id, "skipped": skipped })).collect()
    }
}

pub(crate) fn new_id() -> String {
    use rand::Rng;
    let mut r = rand::rng();
    format!("{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}", r.random::<u32>(), r.random::<u16>(), r.random::<u16>() & 0xfff, (r.random::<u16>() & 0x3fff) | 0x8000, r.random::<u64>() & 0xffff_ffff_ffff)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str) -> Track {
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "192".into(), ..Default::default() }
    }

    #[test]
    fn walks_and_ends() {
        let mut q = Queue::default();
        q.play(vec![t("a"), t("b")], 1);
        assert_eq!(q.current().unwrap().video_id, "b");
        assert_eq!(q.advance(), Advance::Tail);
        q.repeat = Repeat::All;
        assert_eq!(q.advance(), Advance::Moved);
        assert_eq!(q.current().unwrap().video_id, "a");
    }

    #[test]
    fn shuffle_keeps_the_current_first() {
        let mut q = Queue::default();
        q.shuffle = true;
        q.play((0..20).map(|i| t(&i.to_string())).collect(), 7);
        assert_eq!(q.current().unwrap().video_id, "7");
        q.toggle_shuffle();
        assert_eq!(q.current().unwrap().video_id, "7");
        assert_eq!(q.order, (0..20).collect::<Vec<_>>());
    }

    #[test]
    fn many_go_in_together_in_their_order() {
        let ids = |q: &Queue| q.order.iter().map(|&i| q.tracks[i].video_id.as_str()).collect::<String>();
        let mut q = Queue::default();
        q.play(vec![t("a"), t("b"), t("c")], 1);
        q.insert_many(vec![t("x"), t("y")], true);
        assert_eq!(ids(&q), "abxyc");
        assert_eq!(q.current().unwrap().video_id, "b");
        q.insert_many(vec![t("v"), t("w")], false);
        assert_eq!(ids(&q), "abxycvw");
    }

    #[test]
    fn remove_keeps_the_current() {
        let mut q = Queue::default();
        q.play(vec![t("a"), t("b"), t("c")], 1);
        q.remove_at(0);
        assert_eq!(q.current().unwrap().video_id, "b");
        assert_eq!(q.tracks.len(), 2);
    }

    #[test]
    fn previews_spread_evenly_through_the_tracks_both_in_their_own_order() {
        let items: Vec<String> = (0..11).map(|i| format!("c{i}")).collect();
        let previews: Vec<String> = (0..4).map(|i| format!("p{i}")).collect();
        let out = spread_previews(items.clone(), previews.clone());
        assert_eq!(out.len(), 15);
        assert_eq!(out.iter().filter(|x| x.starts_with('c')).cloned().collect::<Vec<_>>(), items);
        assert_eq!(out.iter().filter(|x| x.starts_with('p')).cloned().collect::<Vec<_>>(), previews);
        let at: Vec<usize> = out.iter().enumerate().filter(|(_, x)| x.starts_with('p')).map(|(i, _)| i).collect();
        assert_eq!(at, [3, 6, 9, 12]);
    }

    #[test]
    fn with_one_side_empty_the_other_comes_back_as_it_was() {
        assert_eq!(spread_previews(vec!["a", "b"], vec![]), ["a", "b"]);
        assert_eq!(spread_previews(vec![], vec!["p"]), ["p"]);
        let mut out = spread_previews(vec!["a"], vec!["p0", "p1", "p2"]);
        out.sort();
        assert_eq!(out, ["a", "p0", "p1", "p2"]);
    }

    fn feed(v: serde_json::Value) -> Vec<String> {
        picks(&serde_json::from_value(v).unwrap()).into_iter().map(|t| t.video_id).collect()
    }

    #[test]
    fn a_playlists_recommendations_come_in_the_order_given() {
        let c = |id: &str| serde_json::json!({ "video_id": id, "codec": "mp3", "bitrate": "320", "reason": "similar", "seed": null, "source": "catalog" });
        let x = |id: &str| serde_json::json!({ "video_id": id, "title": id, "artist": "A", "source": "external" });
        let got = feed(serde_json::json!({
            "items": [c("c1"), c("c2"), c("c3")],
            "external": [x("x1"), x("x2")],
            "order": ["x1", "c1", "x2", "c2", "c3"],
        }));
        assert_eq!(got, ["x1", "c1", "x2", "c2", "c3"]);
        // an id named twice or never sent is passed over; one left out still comes
        let got = feed(serde_json::json!({ "items": [c("c1"), c("c2")], "external": [x("x1")], "order": ["x1", "gone", "x1", "c2"] }));
        assert_eq!(got, ["x1", "c2", "c1"]);
    }

    #[test]
    fn without_an_order_an_artist_comes_catalog_first_and_the_radio_spread() {
        let c = |id: &str, reason: &str| serde_json::json!({ "video_id": id, "codec": "mp3", "bitrate": "320", "reason": reason });
        let x = |id: &str| serde_json::json!({ "video_id": id });
        let got = feed(serde_json::json!({ "items": [c("c1", "artist"), c("c2", "artist")], "external": [x("x1"), x("x2")] }));
        assert_eq!(got, ["c1", "c2", "x1", "x2"]);
        let items: Vec<_> = (0..11).map(|i| c(&format!("c{i}"), "similar")).collect();
        let got = feed(serde_json::json!({ "items": items, "external": [x("p0"), x("p1"), x("p2"), x("p3")], "order": null }));
        let at: Vec<usize> = got.iter().enumerate().filter(|(_, id)| id.starts_with('p')).map(|(i, _)| i).collect();
        assert_eq!(at, [3, 6, 9, 12]);
        // a preview without an id, or one already in the catalog, isn't one
        assert_eq!(feed(serde_json::json!({ "external": [x(""), c("c9", "")] })), Vec::<String>::new());
    }

    #[test]
    fn listens() {
        assert_eq!(classify(10.0, Some(200.0), false), "skip");
        assert_eq!(classify(100.0, Some(200.0), false), "partial");
        assert_eq!(classify(190.0, Some(200.0), false), "complete");
    }
}
