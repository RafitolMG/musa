//! What docs/CONNECT.md says, apart from the socket and the player: the
//! messages, the shared clock, and the checks on what comes in.

use crate::app::Route;
use crate::model::Track;
use crate::pages::artist::artist_arg;
use crate::player::cmd::{Load, PlayerCmd};
use crate::player::Repeat;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const PROTO: u32 = 1;

/// Room for a snapshot or a `load` in its 2 MiB frame, with the envelope.
pub const SNAPSHOT_BUDGET: usize = 1_800_000;

/// After these the client waits for a new sign-in.
pub fn stops(code: u16) -> bool {
    matches!(code, 4401 | 4403 | 4409)
}

/// The wait before the next try: 1, 2, 4, 8, 16, then 30 s, plus up to 20 %
/// (`jitter` is a random number in 0..1).
pub fn backoff(attempt: u32, jitter: f64) -> Duration {
    let base = [1.0, 2.0, 4.0, 8.0, 16.0, 30.0][attempt.min(5) as usize];
    Duration::from_secs_f64(base * (1.0 + 0.2 * jitter.clamp(0.0, 1.0)))
}

pub fn client_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// How far the server's clock is from this one, from the pings: of the last
/// 8, the one that took least to come back.
#[derive(Default)]
pub struct Clock {
    /// (round trip, offset), in ms
    samples: VecDeque<(f64, f64)>,
}

impl Clock {
    /// The pong for a ping sent at `t`, the server's `now` in it, back at
    /// `back` (both `t` and `back` on this clock).
    pub fn pong(&mut self, t: f64, now: f64, back: f64) {
        let rtt = (back - t).max(0.0);
        self.samples.push_back((rtt, now - (t + rtt / 2.0)));
        if self.samples.len() > 8 {
            self.samples.pop_front();
        }
    }

    /// Server ms minus client ms.
    pub fn offset(&self) -> Option<f64> {
        self.samples.iter().min_by(|a, b| a.0.total_cmp(&b.0)).map(|s| s.1)
    }
}

/// Where a song is at server time `now`, from a reading `position` at `at`:
/// moving while it plays, up to its end.
pub fn extrapolate(position: f64, at: f64, running: bool, duration: Option<f64>, now: f64) -> f64 {
    let p = if running { position + (now - at) / 1000.0 } else { position };
    let p = p.max(0.0);
    match duration.filter(|d| d.is_finite() && *d > 0.0) {
        Some(d) => p.min(d),
        None => p,
    }
}

/// The last `seq` from each device and connection: an older state, or one
/// sent twice, is dropped.
#[derive(Default)]
pub struct Seqs(HashMap<(String, String), u64>);

impl Seqs {
    pub fn fresh(&mut self, device: &str, conn: &str, seq: u64) -> bool {
        let key = (device.to_string(), conn.to_string());
        match self.0.get(&key) {
            Some(last) if seq <= *last => false,
            _ => {
                self.0.insert(key, seq);
                true
            }
        }
    }
}

pub fn repeat_in(s: &str) -> Option<Repeat> {
    match s {
        "off" => Some(Repeat::Off),
        "all" => Some(Repeat::All),
        "one" => Some(Repeat::One),
        _ => None,
    }
}

pub fn repeat_out(r: Repeat) -> &'static str {
    match r {
        Repeat::Off => "off",
        Repeat::All => "all",
        Repeat::One => "one",
    }
}

fn next_repeat(r: Repeat) -> Repeat {
    match r {
        Repeat::Off => Repeat::All,
        Repeat::All => Repeat::One,
        Repeat::One => Repeat::Off,
    }
}

fn text(o: &Map<String, Value>, k: &str) -> String {
    match o.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn int(o: &Map<String, Value>, k: &str) -> Option<i64> {
    o.get(k).and_then(|v| v.as_i64().or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f as i64)))
}

/// A track as the web's library items have it. Only those fields are read,
/// so whatever else a client carries can't trip the rest; a preview's
/// `codec: "preview"` is this app's empty codec, and `no_keep: true` marks a
/// preview that mustn't be kept (a plain YouTube video).
pub fn track_in(v: &Value) -> Option<Track> {
    let o = v.as_object()?;
    let video_id = text(o, "video_id");
    if video_id.is_empty() {
        return None;
    }
    let (mut codec, mut bitrate) = (text(o, "codec"), text(o, "bitrate"));
    if codec == "preview" {
        codec.clear();
        bitrate.clear();
    }
    Some(Track {
        video_id,
        codec,
        bitrate,
        title: text(o, "title"),
        artist: text(o, "artist"),
        album: text(o, "album"),
        album_artist: text(o, "album_artist"),
        release_year: int(o, "release_year"),
        duration_sec: o.get("duration_sec").and_then(Value::as_f64).filter(|d| d.is_finite() && *d >= 0.0),
        thumbnail_url: text(o, "thumbnail_url"),
        source_url: text(o, "source_url"),
        file_size: int(o, "file_size"),
        added_at: text(o, "added_at"),
        source_playlist_title: text(o, "source_playlist_title"),
        no_keep: o.get("no_keep").and_then(Value::as_bool).unwrap_or(false),
        ..Default::default()
    })
}

pub fn track_out(t: &Track) -> Value {
    let opt = |s: &str| if s.is_empty() { Value::Null } else { json!(s) };
    let preview = !t.playable();
    let mut v = json!({
        "video_id": t.video_id,
        "codec": if preview { "preview" } else { t.codec.as_str() },
        "bitrate": if preview { "0" } else { t.bitrate.as_str() },
        "title": opt(&t.title),
        "artist": opt(&t.artist),
        "album": opt(&t.album),
        "album_artist": opt(&t.album_artist),
        "release_year": t.release_year,
        "duration_sec": t.duration_sec,
        "thumbnail_url": opt(&t.thumbnail_url),
        "source_url": t.source_url,
        "file_size": t.file_size,
        "added_at": t.added_at,
        "source_playlist_title": opt(&t.source_playlist_title),
    });
    if t.no_keep {
        v["no_keep"] = json!(true);
    }
    v
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub volume: bool,
    pub transfer: bool,
}

pub fn devices(v: &Value) -> Vec<Device> {
    let Some(list) = v.as_array() else { return vec![] };
    list.iter()
        .filter_map(|d| {
            let o = d.as_object()?;
            let caps = o.get("caps");
            let cap = |k: &str| caps.and_then(|c| c.get(k)).and_then(Value::as_bool).unwrap_or(true);
            Some(Device { id: text(o, "id"), name: text(o, "name"), kind: text(o, "kind"), volume: cap("volume"), transfer: cap("transfer") }).filter(|d| !d.id.is_empty())
        })
        .collect()
}

/// Who plays for the account: a device and the connection that took it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Active {
    pub device: Option<String>,
    pub conn: Option<String>,
    pub epoch: u64,
}

impl Active {
    pub fn from_wire(v: &Value) -> Active {
        let s = |k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        Active { device: s("device"), conn: s("conn"), epoch: v.get("epoch").and_then(Value::as_u64).unwrap_or(0) }
    }
}

/// What a device playing says of itself.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct State {
    /// Stamped by the server on the way.
    pub device: String,
    pub conn: String,
    pub seq: u64,
    pub track: Option<Track>,
    pub playing: bool,
    pub buffering: bool,
    pub position: f64,
    pub at: f64,
    pub volume: f32,
    pub muted: bool,
    pub shuffle: bool,
    pub repeat: Repeat,
    pub can_prev: bool,
    pub can_next: bool,
}

impl State {
    pub fn from_wire(v: &Value) -> Option<State> {
        let o = v.as_object()?;
        let b = |k: &str| o.get(k).and_then(Value::as_bool).unwrap_or(false);
        let f = |k: &str| o.get(k).and_then(Value::as_f64).filter(|x| x.is_finite());
        Some(State {
            device: text(o, "device"),
            conn: text(o, "conn"),
            seq: o.get("seq").and_then(Value::as_u64)?,
            track: o.get("track").and_then(track_in),
            playing: b("playing"),
            buffering: b("buffering"),
            position: f("position").unwrap_or(0.0).max(0.0),
            at: f("at").unwrap_or(0.0),
            volume: f("volume").unwrap_or(1.0).clamp(0.0, 1.0) as f32,
            muted: b("muted"),
            shuffle: b("shuffle"),
            repeat: o.get("repeat").and_then(Value::as_str).and_then(repeat_in).unwrap_or_default(),
            can_prev: b("can_prev"),
            can_next: b("can_next"),
        })
    }

    pub fn to_wire(&self) -> Value {
        json!({
            "type": "state",
            "seq": self.seq,
            "track": self.track.as_ref().map(track_out),
            "playing": self.playing,
            "buffering": self.buffering,
            "position": (self.position * 1000.0).round() / 1000.0,
            "at": self.at.round() as i64,
            "volume": self.volume,
            "muted": self.muted,
            "shuffle": self.shuffle,
            "repeat": repeat_out(self.repeat),
            "can_prev": self.can_prev,
            "can_next": self.can_next,
        })
    }

    pub fn position_at(&self, now: f64) -> f64 {
        extrapolate(self.position, self.at, self.playing && !self.buffering, self.track.as_ref().and_then(|t| t.duration_sec), now)
    }
}

/// The listening session a listen belongs to, as the engine continues it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SessionData {
    pub id: String,
    /// (video, skipped), oldest first
    pub history: Vec<(String, bool)>,
}

/// The listen of the song playing: what was heard of it, and whether its
/// 20-second play was counted.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Listen {
    pub sec: f64,
    pub played: bool,
    pub session: Option<SessionData>,
}

/// What a queue is beyond its label: the page it came from, and the artist
/// or playlist recommendations the engine goes on with. On the wire it's the
/// web app's play context: a kind, the id that kind needs and a web path.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Context {
    pub from: Option<Route>,
    pub artist_id: Option<String>,
    pub playlist_id: Option<String>,
}

impl Context {
    /// None (an older client) is a queue with nothing but its label, as
    /// before. `label` names the artist when no artist page came with it.
    pub fn from_wire(v: Option<&Value>, label: &str) -> Context {
        let Some(o) = v.and_then(Value::as_object) else { return Context::default() };
        let s = |k: &str| o.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
        let id = s("id").filter(|id| id.len() <= 256).map(str::to_string);
        let mut c = Context { from: s("to").and_then(route_of), ..Default::default() };
        match s("kind") {
            Some("artist") => {
                // the radio after it keeps to the artist of an artist page
                if c.from.as_ref().is_none_or(|r| r.page != "artist") && !label.is_empty() {
                    c.from = Some(Route { page: "artist".into(), arg: artist_arg(label, id.as_deref()) });
                }
                c.artist_id = id;
            }
            Some("playlist-recs") => c.playlist_id = id,
            _ => {}
        }
        c
    }

    pub fn to_wire(&self) -> Option<Value> {
        let (kind, id) = match (&self.artist_id, &self.playlist_id) {
            (Some(a), _) => (Some("artist"), Some(a.as_str())),
            (None, Some(p)) => (Some("playlist-recs"), Some(p.as_str())),
            _ => (self.from.as_ref().and_then(kind_of), None),
        };
        let mut o = Map::new();
        if let Some(k) = kind {
            o.insert("kind".into(), json!(k));
        }
        if let Some(id) = id {
            o.insert("id".into(), json!(id));
        }
        if let Some(to) = self.from.as_ref().and_then(path_of) {
            o.insert("to".into(), json!(to));
        }
        (!o.is_empty()).then_some(Value::Object(o))
    }
}

/// The web app's kind of play context for a queue started on that page.
fn kind_of(r: &Route) -> Option<&'static str> {
    Some(match r.page.as_str() {
        "playlist" | "explore-playlist" => "playlist",
        "liked" => "liked",
        "album" => "album",
        "artist" => "artist",
        "mix" => "mix",
        "radio" => "radio",
        "stats" => "stats",
        "offline" if r.arg == "liked" => "liked",
        "offline" if r.arg.starts_with("album:") => "album",
        "offline" => "playlist",
        _ => return None,
    })
}

/// A path piece as the web app's encodeURIComponent writes it, so the path
/// reads the same as the ones it makes.
fn seg(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn unescape(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The web app's path for a page here; None for one it doesn't have.
pub fn path_of(r: &Route) -> Option<String> {
    let a = r.arg.as_str();
    let id = |prefix: &str| (!a.is_empty()).then(|| format!("{prefix}{}", seg(a)));
    match r.page.as_str() {
        "home" => Some("/".into()),
        "liked" => Some("/playlists/liked".into()),
        "playlist" => id("/playlists/"),
        "album" => match a.strip_prefix("find\n") {
            Some(rest) => {
                let (title, artist) = rest.split_once('\n').unwrap_or((rest, ""));
                let mut q = url::form_urlencoded::Serializer::new(String::new());
                q.append_pair("title", title);
                if !artist.is_empty() {
                    q.append_pair("artist", artist);
                }
                Some(format!("/albums/find?{}", q.finish()))
            }
            None => id("/albums/"),
        },
        "artist" => match a.split_once('\n') {
            Some((name, ch)) if !ch.is_empty() => Some(format!("/artists/{}?id={}", seg(name), seg(ch))),
            Some((name, _)) => Some(format!("/artists/{}", seg(name))),
            None => id("/artists/"),
        },
        "mix" => id("/mixes/"),
        "radio" => id("/radio/"),
        "library" if a.is_empty() => Some("/library".into()),
        "library" => id("/library?tab="),
        "offline" if a == "liked" => Some("/playlists/liked".into()),
        // the web app has no page of its own for a saved album
        "offline" if a.starts_with("album:") => Some("/library?tab=offline".into()),
        "offline" => id("/playlists/"),
        "explore-playlist" => id("/explore/playlists/"),
        "explore" => id("/explore/"),
        "search" => id("/search?q="),
        "video" => id("/video/"),
        "stats" | "videos" | "downloads" | "import" | "settings" | "admin" => Some(format!("/{}", r.page)),
        _ => None,
    }
}

/// The page here for a web app path; None for one it doesn't have, or one
/// that isn't a path inside the app.
pub fn route_of(path: &str) -> Option<Route> {
    if !path.starts_with('/') || path.starts_with("//") || path.starts_with("/\\") || path.len() > 2048 {
        return None;
    }
    let u = url::Url::parse("http://musa/").ok()?.join(path).ok()?;
    let segs: Vec<String> = u.path_segments()?.map(unescape).collect::<Option<_>>()?;
    let q = |k: &str| u.query_pairs().find(|(n, _)| n == k).map(|(_, v)| v.into_owned()).filter(|v| !v.is_empty());
    let r = |page: &str, arg: &str| Some(Route { page: page.into(), arg: arg.into() });
    let segs: Vec<&str> = segs.iter().map(String::as_str).collect();
    match segs.as_slice() {
        [""] => r("home", ""),
        ["playlists", "liked"] => r("liked", ""),
        ["albums", "find"] => r("album", &format!("find\n{}\n{}", q("title")?, q("artist").unwrap_or_default())),
        ["artists", name] if !name.is_empty() => r("artist", &artist_arg(name, q("id").as_deref())),
        ["library"] => r("library", &q("tab").unwrap_or_default()),
        ["search"] => r("search", &q("q").unwrap_or_default()),
        ["explore", "playlists", id] if !id.is_empty() => r("explore-playlist", id),
        [page @ ("playlists" | "albums" | "mixes" | "radio" | "explore" | "video"), id] if !id.is_empty() => {
            let page = match *page {
                "playlists" => "playlist",
                "albums" => "album",
                "mixes" => "mix",
                p => p,
            };
            r(page, id)
        }
        [page @ ("stats" | "videos" | "downloads" | "import" | "settings" | "admin")] => r(page, ""),
        _ => None,
    }
}

/// The player as it moves to another device.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    pub queue: Vec<Track>,
    pub order: Vec<usize>,
    pub pos: usize,
    pub position: f64,
    pub at: f64,
    pub playing: bool,
    pub shuffle: bool,
    pub repeat: Repeat,
    pub label: String,
    pub context: Context,
    pub listen: Option<Listen>,
}

pub fn is_permutation(order: &[usize], n: usize) -> bool {
    if order.len() != n {
        return false;
    }
    let mut seen = vec![false; n];
    order.iter().all(|i| *i < n && !std::mem::replace(&mut seen[*i], true))
}

fn listen_in(v: &Value) -> Option<Listen> {
    let o = v.as_object()?;
    let session = o.get("session").and_then(|s| {
        let id = s.get("id")?.as_str()?.to_string();
        let history = s
            .get("history")
            .and_then(Value::as_array)
            .map(|h| h.iter().filter_map(|e| Some((e.get("video_id")?.as_str()?.to_string(), e.get("skipped").and_then(Value::as_bool).unwrap_or(false)))).collect())
            .unwrap_or_default();
        (!id.is_empty()).then_some(SessionData { id, history })
    });
    Some(Listen {
        sec: o.get("sec").and_then(Value::as_f64).filter(|s| s.is_finite()).unwrap_or(0.0).max(0.0),
        played: o.get("played").and_then(Value::as_bool).unwrap_or(false),
        session,
    })
}

impl Snapshot {
    /// Checked as the protocol asks: every track readable, `order` a
    /// permutation of the queue and `pos` inside it.
    pub fn from_wire(v: &Value) -> Result<Snapshot, &'static str> {
        const BAD: &str = "bad_arg";
        let o = v.as_object().ok_or(BAD)?;
        let queue: Vec<Track> = o.get("queue").and_then(Value::as_array).ok_or(BAD)?.iter().map(track_in).collect::<Option<_>>().ok_or(BAD)?;
        let order: Vec<usize> = o.get("order").and_then(Value::as_array).ok_or(BAD)?.iter().map(|i| i.as_u64().map(|i| i as usize)).collect::<Option<_>>().ok_or(BAD)?;
        let pos = o.get("pos").and_then(Value::as_u64).ok_or(BAD)? as usize;
        if queue.is_empty() || !is_permutation(&order, queue.len()) || pos >= order.len() {
            return Err(BAD);
        }
        let f = |k: &str| o.get(k).and_then(Value::as_f64).filter(|x| x.is_finite());
        let label = text(o, "label");
        Ok(Snapshot {
            queue,
            order,
            pos,
            position: f("position").unwrap_or(0.0).max(0.0),
            at: f("at").unwrap_or(0.0),
            playing: o.get("playing").and_then(Value::as_bool).unwrap_or(false),
            shuffle: o.get("shuffle").and_then(Value::as_bool).unwrap_or(false),
            repeat: o.get("repeat").and_then(Value::as_str).and_then(repeat_in).unwrap_or_default(),
            context: Context::from_wire(o.get("context"), &label),
            label,
            listen: o.get("listen").and_then(listen_in),
        })
    }

    pub fn to_wire(&self) -> Value {
        let listen = self.listen.as_ref().map(|l| {
            json!({
                "sec": (l.sec * 10.0).round() / 10.0,
                "played": l.played,
                "session": l.session.as_ref().map(|s| json!({
                    "id": s.id,
                    "history": s.history.iter().map(|(v, skipped)| json!({ "video_id": v, "skipped": skipped })).collect::<Vec<_>>(),
                })),
            })
        });
        let mut v = json!({
            "queue": self.queue.iter().map(track_out).collect::<Vec<_>>(),
            "order": self.order,
            "pos": self.pos,
            "position": (self.position * 1000.0).round() / 1000.0,
            "at": self.at.round() as i64,
            "playing": self.playing,
            "shuffle": self.shuffle,
            "repeat": repeat_out(self.repeat),
            "label": self.label,
            "listen": listen,
        });
        if let Some(c) = self.context.to_wire() {
            v["context"] = c;
        }
        v
    }

    pub fn current(&self) -> &Track {
        &self.queue[self.order[self.pos]]
    }

    /// Where the song is at server time `now`.
    pub fn position_at(&self, now: f64) -> f64 {
        extrapolate(self.position, self.at, self.playing, self.current().duration_sec, now)
    }

    /// A queue too big for its frame keeps a stretch of its play order
    /// around the current track, in the same orders.
    pub fn fit(&mut self, budget: usize) {
        let sizes: Vec<usize> = self.order.iter().map(|qi| track_out(&self.queue[*qi]).to_string().len() + 8).collect();
        let keep = window(&sizes, self.pos, budget);
        if keep.len() == self.order.len() {
            return;
        }
        let mut picked: Vec<usize> = self.order[keep.clone()].to_vec();
        picked.sort_unstable();
        let at = |qi: usize| picked.binary_search(&qi).unwrap_or(0);
        self.order = self.order[keep.clone()].iter().map(|qi| at(*qi)).collect();
        self.queue = picked.iter().map(|qi| self.queue[*qi].clone()).collect();
        self.pos -= keep.start;
    }
}

/// The stretch of `sizes` around `center` that fits in `budget`: a few
/// before it, then as many after as there's room for.
pub fn window(sizes: &[usize], center: usize, budget: usize) -> std::ops::Range<usize> {
    if sizes.iter().sum::<usize>() <= budget || center >= sizes.len() {
        return 0..sizes.len();
    }
    let (mut lo, mut hi, mut used) = (center, center + 1, sizes[center]);
    while lo > 0 && center - lo < 25 && used + sizes[lo - 1] <= budget {
        lo -= 1;
        used += sizes[lo];
    }
    while hi < sizes.len() && used + sizes[hi] <= budget {
        used += sizes[hi];
        hi += 1;
    }
    lo..hi
}

/// A `load` that fits its frame: the stretch of the queue around `start`.
pub fn fit_load(tracks: Vec<Track>, start: usize, budget: usize) -> (Vec<Track>, usize) {
    let sizes: Vec<usize> = tracks.iter().map(|t| track_out(t).to_string().len() + 8).collect();
    let keep = window(&sizes, start, budget);
    let start = start.saturating_sub(keep.start);
    (tracks.into_iter().skip(keep.start).take(keep.len()).collect(), start)
}

/// A command from another device, checked.
pub fn command(action: &str, arg: &Value) -> Result<PlayerCmd, &'static str> {
    const BAD: &str = "bad_arg";
    let num = |k: &str| arg.get(k).and_then(Value::as_f64).filter(|x| x.is_finite());
    Ok(match action {
        "play" => PlayerCmd::Play,
        "pause" => PlayerCmd::Pause,
        "next" => PlayerCmd::Next,
        "prev" => PlayerCmd::Prev,
        "seek" => PlayerCmd::Seek(num("position").filter(|p| *p >= 0.0).ok_or(BAD)?),
        "volume" => {
            let volume = match arg.get("volume") {
                None | Some(Value::Null) => None,
                Some(_) => Some(num("volume").filter(|v| (0.0..=1.0).contains(v)).ok_or(BAD)? as f32),
            };
            let muted = match arg.get("muted") {
                None | Some(Value::Null) => None,
                Some(m) => Some(m.as_bool().ok_or(BAD)?),
            };
            if volume.is_none() && muted.is_none() {
                return Err(BAD);
            }
            PlayerCmd::Sound { volume, muted }
        }
        "shuffle" => PlayerCmd::Shuffle(arg.get("on").and_then(Value::as_bool).ok_or(BAD)?),
        "repeat" => PlayerCmd::Repeat(arg.get("mode").and_then(Value::as_str).and_then(repeat_in).ok_or(BAD)?),
        "load" => {
            let tracks: Vec<Track> = arg.get("queue").and_then(Value::as_array).ok_or(BAD)?.iter().map(track_in).collect::<Option<_>>().ok_or(BAD)?;
            let start = match arg.get("start") {
                None | Some(Value::Null) => 0,
                Some(s) => s.as_u64().ok_or(BAD)? as usize,
            };
            if start >= tracks.len() {
                return Err(BAD);
            }
            let label = arg.get("label").and_then(Value::as_str).unwrap_or_default().to_string();
            let Context { from, artist_id, playlist_id } = Context::from_wire(arg.get("context"), &label);
            PlayerCmd::Load(Load { tracks, start, label, from, artist_id, playlist_id })
        }
        "play_next" | "enqueue" => PlayerCmd::Enqueue { track: Box::new(arg.get("track").and_then(track_in).ok_or(BAD)?), next: action == "play_next" },
        _ => return Err("unsupported"),
    })
}

/// What a command asked of this player becomes for the device that plays,
/// going by its last state (`now`: server time). None for what can't be
/// done from here yet (the queue's jump and remove).
pub fn forward(cmd: &PlayerCmd, st: &State, now: f64) -> Option<(&'static str, Value)> {
    Some(match cmd {
        PlayerCmd::Toggle if st.playing => ("pause", Value::Null),
        PlayerCmd::Toggle | PlayerCmd::Play => ("play", Value::Null),
        // the device keeps its queue: stopping it from here is pausing it
        PlayerCmd::Pause | PlayerCmd::Stop => ("pause", Value::Null),
        PlayerCmd::Next => ("next", Value::Null),
        PlayerCmd::Prev => ("prev", Value::Null),
        PlayerCmd::Seek(s) => ("seek", json!({ "position": s.max(0.0) })),
        PlayerCmd::SeekBy(by) => ("seek", json!({ "position": (st.position_at(now) + by).max(0.0) })),
        PlayerCmd::Volume(v) => ("volume", json!({ "volume": v.clamp(0.0, 1.0) })),
        PlayerCmd::ToggleMute => ("volume", json!({ "muted": !st.muted })),
        PlayerCmd::Sound { volume, muted } => {
            let mut arg = json!({});
            if let Some(v) = volume {
                arg["volume"] = json!(v.clamp(0.0, 1.0));
            }
            if let Some(m) = muted {
                arg["muted"] = json!(m);
            }
            ("volume", arg)
        }
        PlayerCmd::ToggleShuffle => ("shuffle", json!({ "on": !st.shuffle })),
        PlayerCmd::Shuffle(on) => ("shuffle", json!({ "on": on })),
        PlayerCmd::CycleRepeat => ("repeat", json!({ "mode": repeat_out(next_repeat(st.repeat)) })),
        PlayerCmd::Repeat(r) => ("repeat", json!({ "mode": repeat_out(*r) })),
        PlayerCmd::Load(l) => {
            let tracks: Vec<Track> = l.tracks.iter().map(crate::lists::resolved).collect();
            if tracks.is_empty() {
                return None;
            }
            let (tracks, start) = fit_load(tracks, l.start.min(l.tracks.len() - 1), SNAPSHOT_BUDGET);
            let mut arg = json!({ "queue": tracks.iter().map(track_out).collect::<Vec<_>>(), "start": start, "label": l.label });
            let context = Context { from: l.from.clone(), artist_id: l.artist_id.clone(), playlist_id: l.playlist_id.clone() };
            if let Some(c) = context.to_wire() {
                arg["context"] = c;
            }
            ("load", arg)
        }
        PlayerCmd::Enqueue { track, next } => (if *next { "play_next" } else { "enqueue" }, json!({ "track": track_out(&crate::lists::resolved(track)) })),
        PlayerCmd::Jump(_) | PlayerCmd::Remove(_) => return None,
    })
}

pub fn hello(conn: &str, device: &str, name: &str) -> Value {
    json!({
        "type": "hello",
        "proto": PROTO,
        "conn": conn,
        "device": { "id": device, "name": name, "kind": "desktop" },
        "caps": { "volume": true, "transfer": true },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str) -> Track {
        Track { video_id: id.into(), codec: "mp3".into(), bitrate: "320".into(), title: format!("T {id}"), duration_sec: Some(200.0), ..Default::default() }
    }

    #[test]
    fn the_offset_comes_from_the_quickest_ping() {
        let mut c = Clock::default();
        assert_eq!(c.offset(), None);
        // sent at 1000, back at 1100: the server read 5050 halfway
        c.pong(1000.0, 5050.0, 1100.0);
        assert_eq!(c.offset(), Some(4000.0));
        // a slow one doesn't move it
        c.pong(2000.0, 6400.0, 2600.0);
        assert_eq!(c.offset(), Some(4000.0));
        // a quicker one does
        c.pong(3000.0, 7010.0, 3020.0);
        assert_eq!(c.offset(), Some(4000.0));
        c.pong(4000.0, 8005.0, 4010.0);
        assert_eq!(c.offset(), Some(4000.0));
        // only the last 8 count: the quick ones fall off
        for i in 0..8 {
            let t = 10_000.0 + i as f64 * 1000.0;
            c.pong(t, t + 3100.0 + 100.0, t + 200.0);
        }
        assert_eq!(c.offset(), Some(3100.0));
    }

    #[test]
    fn a_position_moves_only_while_it_plays_and_stops_at_the_end() {
        assert_eq!(extrapolate(83.25, 1000.0, true, Some(213.0), 3000.0), 85.25);
        assert_eq!(extrapolate(83.25, 1000.0, false, Some(213.0), 3000.0), 83.25);
        assert_eq!(extrapolate(212.0, 1000.0, true, Some(213.0), 9000.0), 213.0);
        assert_eq!(extrapolate(10.0, 1000.0, true, None, 9000.0), 18.0);
        // a clock a little behind doesn't go below zero
        assert_eq!(extrapolate(0.0, 5000.0, true, None, 4000.0), 0.0);
        let st = State { position: 10.0, at: 1000.0, playing: true, buffering: true, track: Some(t("a")), ..Default::default() };
        assert_eq!(st.position_at(5000.0), 10.0);
        let st = State { buffering: false, ..st };
        assert_eq!(st.position_at(5000.0), 14.0);
    }

    #[test]
    fn a_state_not_newer_than_the_last_from_its_connection_is_dropped() {
        let mut s = Seqs::default();
        assert!(s.fresh("d1", "c1", 0));
        assert!(s.fresh("d1", "c1", 1));
        assert!(!s.fresh("d1", "c1", 1));
        assert!(!s.fresh("d1", "c1", 0));
        // another connection keeps its own count
        assert!(s.fresh("d1", "c2", 1));
        assert!(s.fresh("d2", "c1", 1));
        assert!(s.fresh("d1", "c1", 5));
        assert!(!s.fresh("d1", "c1", 4));
    }

    #[test]
    fn backoff_doubles_to_30_with_up_to_a_fifth_more() {
        let secs: Vec<f64> = (0..8).map(|a| backoff(a, 0.0).as_secs_f64()).collect();
        assert_eq!(secs, [1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0, 30.0]);
        assert_eq!(backoff(0, 1.0).as_secs_f64(), 1.2);
        assert_eq!(backoff(9, 0.5).as_secs_f64(), 33.0);
        assert!(stops(4401) && stops(4403) && stops(4409));
        assert!(!stops(4400) && !stops(4408) && !stops(1006));
    }

    #[test]
    fn a_web_track_and_a_preview_go_both_ways() {
        let web = json!({
            "video_id": "dQw4w9WgXcQ", "codec": "mp3", "bitrate": "320", "title": "Never", "artist": "Rick, Someone",
            "album": "Whenever", "album_artist": null, "release_year": 1987, "duration_sec": 213.5,
            "thumbnail_url": "https://i.ytimg.com/x.jpg", "source_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "file_size": 5123456, "added_at": "2026-01-01T00:00:00Z", "source_playlist_title": null,
        });
        let tr = track_in(&web).unwrap();
        assert!(tr.playable());
        assert_eq!(tr.artist, "Rick, Someone");
        assert_eq!(track_out(&tr), web);
        let preview = json!({
            "video_id": "abc", "codec": "preview", "bitrate": "0", "title": "P", "artist": "A", "album": null,
            "album_artist": null, "release_year": null, "duration_sec": 180, "thumbnail_url": null,
            "source_url": "https://www.youtube.com/watch?v=abc", "file_size": null, "added_at": "", "source_playlist_title": null,
        });
        let p = track_in(&preview).unwrap();
        assert!(!p.playable());
        assert_eq!(crate::lists::key(&p), "abc/preview");
        let back = track_out(&p);
        assert_eq!(back["codec"], "preview");
        assert_eq!(back["bitrate"], "0");
        assert_eq!(back["duration_sec"], 180.0);
        assert_eq!(back["title"], "P");
        assert!(p.keepable() && back.get("no_keep").is_none());
        // a plain video's preview stays one that isn't kept, there and back
        let mut video = preview.clone();
        video["no_keep"] = json!(true);
        let v = track_in(&video).unwrap();
        assert!(v.no_keep && !v.keepable());
        assert_eq!(track_out(&v)["no_keep"], true);
        assert!(track_in(&track_out(&v)).is_some_and(|t| t.no_keep));
        // extra fields, odd types and no id
        assert!(track_in(&json!({ "codec": "mp3" })).is_none());
        let odd = track_in(&json!({ "video_id": "x", "codec": "flac", "bitrate": 900, "url": "u", "source_url": "s", "file_size": 12.0, "catalog": 3 })).unwrap();
        assert_eq!((odd.bitrate.as_str(), odd.source_url.as_str(), odd.file_size), ("900", "s", Some(12)));
    }

    fn snap(v: Value) -> Result<Snapshot, &'static str> {
        Snapshot::from_wire(&v)
    }

    #[test]
    fn a_snapshot_needs_its_order_to_be_a_permutation_and_pos_inside() {
        let q = json!([t("a"), t("b"), t("c")].iter().map(track_out).collect::<Vec<_>>());
        let good = snap(json!({ "queue": q, "order": [2, 0, 1], "pos": 1, "position": 83.25, "at": 1797600001234u64, "playing": true,
            "shuffle": true, "repeat": "all", "label": "Daily Mix 1",
            "listen": { "sec": 81.9, "played": true, "session": { "id": "4e9", "history": [{ "video_id": "z", "skipped": true }] } } }))
        .unwrap();
        assert_eq!(good.current().video_id, "a");
        assert_eq!(good.repeat, Repeat::All);
        let l = good.listen.clone().unwrap();
        assert_eq!((l.sec, l.played), (81.9, true));
        assert_eq!(l.session.unwrap().history, [("z".to_string(), true)]);
        // and back the same
        assert_eq!(Snapshot::from_wire(&good.to_wire()).unwrap(), good);
        assert_eq!(snap(json!({ "queue": q, "order": [2, 0, 0], "pos": 0 })), Err("bad_arg"));
        assert_eq!(snap(json!({ "queue": q, "order": [2, 0], "pos": 0 })), Err("bad_arg"));
        assert_eq!(snap(json!({ "queue": q, "order": [2, 0, 3], "pos": 0 })), Err("bad_arg"));
        assert_eq!(snap(json!({ "queue": q, "order": [2, 0, 1], "pos": 3 })), Err("bad_arg"));
        assert_eq!(snap(json!({ "queue": q, "order": [2, 0, -1], "pos": 0 })), Err("bad_arg"));
        assert_eq!(snap(json!({ "queue": [], "order": [], "pos": 0 })), Err("bad_arg"));
        assert_eq!(snap(json!({ "queue": [{ "title": "no id" }], "order": [0], "pos": 0 })), Err("bad_arg"));
        // nothing heard yet, nothing to say of the listen
        let bare = snap(json!({ "queue": q, "order": [0, 1, 2], "pos": 2, "listen": null })).unwrap();
        assert_eq!(bare.listen, None);
        assert!(!bare.playing);
    }

    fn route(page: &str, arg: &str) -> Route {
        Route { page: page.into(), arg: arg.into() }
    }

    #[test]
    fn pages_and_web_paths_map_both_ways() {
        let both = [
            (route("home", ""), "/"),
            (route("liked", ""), "/playlists/liked"),
            (route("playlist", "p1"), "/playlists/p1"),
            (route("album", "MPREb_x"), "/albums/MPREb_x"),
            (route("album", "find\nEl Mal Querer\nRosalía"), "/albums/find?title=El+Mal+Querer&artist=Rosal%C3%ADa"),
            (route("artist", "Rels B"), "/artists/Rels%20B"),
            (route("artist", "Rels B\nUC1"), "/artists/Rels%20B?id=UC1"),
            (route("mix", "cluster-1"), "/mixes/cluster-1"),
            (route("radio", "dQw4w9WgXcQ"), "/radio/dQw4w9WgXcQ"),
            (route("library", "catalog"), "/library?tab=catalog"),
            (route("explore-playlist", "VL1"), "/explore/playlists/VL1"),
            (route("explore", "rock"), "/explore/rock"),
            (route("search", "a/b c"), "/search?q=a%2Fb%20c"),
            (route("stats", ""), "/stats"),
        ];
        for (r, p) in both {
            assert_eq!(path_of(&r).as_deref(), Some(p), "{r:?}");
            assert_eq!(route_of(p), Some(r), "{p}");
        }
        // the web app's own spellings read too
        assert_eq!(route_of("/radio/x?roll=2"), Some(route("radio", "x")));
        assert_eq!(route_of("/search?q=a+b"), Some(route("search", "a b")));
        assert_eq!(route_of("/artists/Ni%C3%B1o%20(2)"), Some(route("artist", "Niño (2)")));
        // a saved list is the list's page there
        assert_eq!(path_of(&route("offline", "p1")).as_deref(), Some("/playlists/p1"));
        assert_eq!(path_of(&route("offline", "liked")).as_deref(), Some("/playlists/liked"));
        // nothing outside the app, nor what it hasn't
        for p in ["https://x.com/", "//x.com/playlists/a", "/\\x.com", "stats", "/playlists/", "/nowhere", "/artists/%ZZ"] {
            assert_eq!(route_of(p), None, "{p}");
        }
        assert_eq!(path_of(&route("playlist", "")), None);
    }

    #[test]
    fn a_context_carries_what_the_queue_goes_on_with() {
        let c = Context::from_wire(Some(&json!({ "kind": "artist", "id": "UC1", "to": "/artists/Rels%20B?id=UC1" })), "Rels B");
        assert_eq!(c, Context { from: Some(route("artist", "Rels B\nUC1")), artist_id: Some("UC1".into()), playlist_id: None });
        assert_eq!(c.to_wire(), Some(json!({ "kind": "artist", "id": "UC1", "to": "/artists/Rels%20B?id=UC1" })));
        let recs = Context::from_wire(Some(&json!({ "kind": "playlist-recs", "id": "p1", "to": "/playlists/p1" })), "Recomendadas");
        assert_eq!(recs, Context { from: Some(route("playlist", "p1")), artist_id: None, playlist_id: Some("p1".into()) });
        assert_eq!(recs.to_wire(), Some(json!({ "kind": "playlist-recs", "id": "p1", "to": "/playlists/p1" })));
        // an artist with no page behind it: the label names them
        let bare = Context::from_wire(Some(&json!({ "kind": "artist" })), "Quevedo");
        assert_eq!(bare.from, Some(route("artist", "Quevedo")));
        // the kind of the page it came from
        let mix = Context { from: Some(route("mix", "m1")), ..Default::default() };
        assert_eq!(mix.to_wire(), Some(json!({ "kind": "mix", "to": "/mixes/m1" })));
        let search = Context { from: Some(route("search", "q")), ..Default::default() };
        assert_eq!(search.to_wire(), Some(json!({ "to": "/search?q=q" })));
        // an older client sends none: the label alone, as before
        assert_eq!(Context::from_wire(None, "Mix"), Context::default());
        assert_eq!(Context::default().to_wire(), None);
        assert_eq!(Context::from_wire(Some(&json!({ "kind": "mix", "to": "//x.com" })), "Mix"), Context::default());
    }

    #[test]
    fn a_load_and_a_snapshot_take_the_context_along() {
        let q: Vec<Value> = [t("a"), t("b")].iter().map(track_out).collect();
        let arg = json!({ "queue": q, "start": 0, "label": "Recomendadas", "context": { "kind": "playlist-recs", "id": "p1", "to": "/playlists/p1" } });
        let Ok(PlayerCmd::Load(l)) = command("load", &arg) else { panic!() };
        assert_eq!((l.from, l.artist_id, l.playlist_id.as_deref()), (Some(route("playlist", "p1")), None, Some("p1")));
        // with none, as an older client sends it
        let Ok(PlayerCmd::Load(l)) = command("load", &json!({ "queue": q, "label": "Mix" })) else { panic!() };
        assert_eq!((l.from, l.artist_id, l.playlist_id), (None, None, None));
        // what goes out carries it
        let st = State::default();
        let load = Load { tracks: vec![t("a")], label: "Rels B".into(), from: Some(route("artist", "Rels B\nUC1")), artist_id: Some("UC1".into()), ..Default::default() };
        let (_, arg) = forward(&PlayerCmd::Load(load), &st, 0.0).unwrap();
        assert_eq!(arg["context"], json!({ "kind": "artist", "id": "UC1", "to": "/artists/Rels%20B?id=UC1" }));
        let (_, arg) = forward(&PlayerCmd::load(vec![t("a")], 0, String::new(), None), &st, 0.0).unwrap();
        assert!(arg.get("context").is_none());
        let s = Snapshot {
            queue: vec![t("a")],
            order: vec![0],
            label: "Mix 1".into(),
            context: Context { from: Some(route("mix", "m1")), ..Default::default() },
            ..Default::default()
        };
        let wire = s.to_wire();
        assert_eq!(wire["context"], json!({ "kind": "mix", "to": "/mixes/m1" }));
        assert_eq!(Snapshot::from_wire(&wire).unwrap(), s);
    }

    #[test]
    fn a_big_queue_keeps_its_stretch_around_the_song_in_both_orders() {
        let queue: Vec<Track> = (0..100).map(|i| t(&format!("v{i:02}"))).collect();
        // play order: the queue backwards
        let order: Vec<usize> = (0..100).rev().collect();
        let mut s = Snapshot { queue, order, pos: 50, ..Default::default() };
        let each = track_out(&s.queue[0]).to_string().len() + 8;
        s.fit(each * 31);
        assert_eq!(s.order.len(), 31);
        assert!(is_permutation(&s.order, s.queue.len()));
        // the current one (v49) with 25 before it in play order and 5 after
        assert_eq!(s.current().video_id, "v49");
        assert_eq!(s.pos, 25);
        assert_eq!(s.queue[s.order[0]].video_id, "v74");
        assert_eq!(s.queue[*s.order.last().unwrap()].video_id, "v44");
        // the queue stays in its own order
        assert_eq!(s.queue.first().unwrap().video_id, "v44");
        let (tracks, start) = fit_load((0..100).map(|i| t(&i.to_string())).collect(), 3, each * 10);
        assert_eq!((tracks.len(), start, tracks[start].video_id.as_str()), (10, 3, "3"));
        let (tracks, start) = fit_load(vec![t("a"), t("b")], 1, SNAPSHOT_BUDGET);
        assert_eq!((tracks.len(), start), (2, 1));
    }

    #[test]
    fn commands_are_read_and_checked() {
        assert!(matches!(command("play", &Value::Null), Ok(PlayerCmd::Play)));
        assert!(matches!(command("prev", &json!({})), Ok(PlayerCmd::Prev)));
        assert!(matches!(command("seek", &json!({ "position": 120 })), Ok(PlayerCmd::Seek(p)) if p == 120.0));
        assert_eq!(command("seek", &json!({ "position": -1 })).err(), Some("bad_arg"));
        assert_eq!(command("seek", &json!({})).err(), Some("bad_arg"));
        assert!(matches!(command("volume", &json!({ "volume": 0.5 })), Ok(PlayerCmd::Sound { volume: Some(v), muted: None }) if v == 0.5));
        assert!(matches!(command("volume", &json!({ "muted": true })), Ok(PlayerCmd::Sound { volume: None, muted: Some(true) })));
        assert_eq!(command("volume", &json!({ "volume": 2 })).err(), Some("bad_arg"));
        assert_eq!(command("volume", &json!({})).err(), Some("bad_arg"));
        assert!(matches!(command("shuffle", &json!({ "on": true })), Ok(PlayerCmd::Shuffle(true))));
        assert!(matches!(command("repeat", &json!({ "mode": "one" })), Ok(PlayerCmd::Repeat(Repeat::One))));
        assert_eq!(command("repeat", &json!({ "mode": "twice" })).err(), Some("bad_arg"));
        let q: Vec<Value> = [t("a"), t("b")].iter().map(track_out).collect();
        match command("load", &json!({ "queue": q, "start": 1, "label": "Mix" })) {
            Ok(PlayerCmd::Load(l)) => assert_eq!((l.tracks.len(), l.start, l.label.as_str()), (2, 1, "Mix")),
            other => panic!("{other:?}"),
        }
        assert_eq!(command("load", &json!({ "queue": q, "start": 2 })).err(), Some("bad_arg"));
        assert_eq!(command("load", &json!({ "queue": [] })).err(), Some("bad_arg"));
        assert!(matches!(command("play_next", &json!({ "track": q[0] })), Ok(PlayerCmd::Enqueue { next: true, .. })));
        assert!(matches!(command("enqueue", &json!({ "track": q[0] })), Ok(PlayerCmd::Enqueue { next: false, .. })));
        assert_eq!(command("enqueue", &json!({})).err(), Some("bad_arg"));
        assert_eq!(command("toggle", &Value::Null).err(), Some("unsupported"));
    }

    #[test]
    fn what_is_asked_here_goes_to_the_device_that_plays() {
        let st = State { playing: true, position: 30.0, at: 1000.0, muted: false, shuffle: true, repeat: Repeat::All, track: Some(t("a")), ..Default::default() };
        let fwd = |c: PlayerCmd| forward(&c, &st, 3000.0);
        // never a toggle: what the state shows decides
        assert_eq!(fwd(PlayerCmd::Toggle).unwrap().0, "pause");
        let paused = State { playing: false, ..st.clone() };
        assert_eq!(forward(&PlayerCmd::Toggle, &paused, 3000.0).unwrap().0, "play");
        assert_eq!(fwd(PlayerCmd::SeekBy(10.0)), Some(("seek", json!({ "position": 42.0 }))));
        assert_eq!(fwd(PlayerCmd::ToggleMute), Some(("volume", json!({ "muted": true }))));
        assert_eq!(fwd(PlayerCmd::ToggleShuffle), Some(("shuffle", json!({ "on": false }))));
        assert_eq!(fwd(PlayerCmd::CycleRepeat), Some(("repeat", json!({ "mode": "one" }))));
        assert_eq!(fwd(PlayerCmd::Stop).unwrap().0, "pause");
        assert!(fwd(PlayerCmd::Jump(1)).is_none());
        assert!(fwd(PlayerCmd::Remove(1)).is_none());
        let (action, arg) = fwd(PlayerCmd::load(vec![t("a"), t("b")], 1, "Mix".into(), None)).unwrap();
        assert_eq!((action, arg["start"].as_u64(), arg["label"].as_str()), ("load", Some(1), Some("Mix")));
        // what goes out reads back as the same command
        assert!(matches!(command(action, &arg), Ok(PlayerCmd::Load(l)) if l.tracks[1].video_id == "b"));
        let (action, arg) = fwd(PlayerCmd::Enqueue { track: Box::new(t("c")), next: true }).unwrap();
        assert!(matches!(command(action, &arg), Ok(PlayerCmd::Enqueue { next: true, track }) if track.video_id == "c"));
    }

    #[test]
    fn states_go_out_and_come_back() {
        let st = State { seq: 41, track: Some(t("a")), playing: true, position: 83.25, at: 1797600001234.0, volume: 0.8, repeat: Repeat::One, can_next: true, ..Default::default() };
        let mut wire = st.to_wire();
        assert_eq!(wire["type"], "state");
        // whole milliseconds
        assert_eq!(wire["at"].to_string(), "1797600001234");
        assert_eq!(wire["repeat"], "one");
        wire["device"] = json!("d");
        wire["conn"] = json!("c");
        let back = State::from_wire(&wire).unwrap();
        assert_eq!(back, State { device: "d".into(), conn: "c".into(), ..st });
        assert!(State::from_wire(&json!({ "track": null })).is_none());
        let idle = State::from_wire(&json!({ "seq": 1, "track": null, "playing": false })).unwrap();
        assert_eq!((idle.track, idle.volume), (None, 1.0));
    }

    #[test]
    fn devices_and_the_active_one_read_leniently() {
        let d = devices(&json!([{ "id": "8b2", "name": "Firefox · Linux", "kind": "web", "caps": { "volume": true, "transfer": false } }, { "name": "no id" }, { "id": "x" }]));
        assert_eq!(d.len(), 2);
        assert!(!d[0].transfer && d[0].volume);
        assert!(d[1].volume && d[1].transfer);
        assert_eq!(Active::from_wire(&json!({ "device": null, "conn": null, "epoch": 7 })), Active { device: None, conn: None, epoch: 7 });
        let a = Active::from_wire(&json!({ "device": "8b2", "conn": "c1f", "epoch": 8 }));
        assert_eq!((a.device.as_deref(), a.conn.as_deref()), (Some("8b2"), Some("c1f")));
        let h = hello("c", "d", "rafa-desktop");
        assert_eq!((h["proto"].as_u64(), h["device"]["kind"].as_str()), (Some(1), Some("desktop")));
    }
}
