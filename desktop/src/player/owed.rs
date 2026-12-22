//! Plays, listens and video positions that didn't reach the server (no
//! connection, the session gone), kept on disk per account with when they
//! happened, and sent again once it answers: plays and listens dated with
//! `ago_sec`, a video's position only the last one.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The most kept per account: the oldest go first.
pub const MAX: usize = 500;
/// The server takes `ago_sec` up to 30 days back; older ones are dropped.
pub const MAX_AGE_MS: i64 = 30 * 86_400_000;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Owed {
    /// "POST" or "PUT"
    pub method: String,
    pub path: String,
    pub body: Value,
    /// When it happened, ms since the epoch.
    pub at: i64,
}

impl Owed {
    pub fn post(path: &str, body: Value, at: i64) -> Owed {
        Owed { method: "POST".into(), path: path.into(), body, at }
    }

    /// A position: only the latest of each path matters, and it says no time.
    pub fn put(path: &str, body: Value, at: i64) -> Owed {
        Owed { method: "PUT".into(), path: path.into(), body, at }
    }

    fn replaces(&self) -> bool {
        self.method == "PUT"
    }

    /// The body to send now: plays and listens say how long ago it was.
    pub fn body_now(&self, now: i64) -> Value {
        let mut body = self.body.clone();
        if !self.replaces() {
            let ago = ((now - self.at).max(0) as f64 / 1000.0).round() as i64;
            if ago >= 1 {
                body["ago_sec"] = json!(ago);
            }
        }
        body
    }

    pub fn method(&self) -> reqwest::Method {
        if self.replaces() { reqwest::Method::PUT } else { reqwest::Method::POST }
    }
}

/// In with the rest: a newer position of the same video takes the old
/// one's place; what's too old or past the cap goes.
pub fn push(list: &mut Vec<Owed>, o: Owed, now: i64) {
    if o.replaces() {
        list.retain(|x| !(x.replaces() && x.path == o.path));
    }
    list.push(o);
    prune(list, now);
}

fn prune(list: &mut Vec<Owed>, now: i64) {
    list.retain(|x| now - x.at <= MAX_AGE_MS);
    if list.len() > MAX {
        let extra = list.len() - MAX;
        list.drain(..extra);
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Stored {
    owed: Vec<Owed>,
}

pub fn file(uid: &str) -> Option<PathBuf> {
    if uid.is_empty() {
        return None;
    }
    let dir = if std::env::var("YTDL_URL").is_ok() { "owed.dev" } else { "owed" };
    let name = format!("{}.json", crate::offline::manifest::safe_name(uid));
    Some(dirs::data_dir()?.join("ytdl").join(dir).join(name))
}

pub fn load(path: &Path) -> Vec<Owed> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<Stored>(&b).ok()).map(|s| s.owed).unwrap_or_default()
}

fn store(path: &Path, list: &[Owed]) {
    let r = if list.is_empty() {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    } else {
        serde_json::to_vec(&Stored { owed: list.to_vec() }).map_err(std::io::Error::other).and_then(|b| crate::settings::write_atomic(path, &b))
    };
    if let Err(e) = r {
        eprintln!("owed reports: {}: {e}", path.display());
    }
}

/// One file at a time, from whichever thread a report fails on.
static LOCK: Mutex<()> = Mutex::new(());

fn change<R>(uid: &str, f: impl FnOnce(&mut Vec<Owed>) -> R) -> Option<R> {
    let path = file(uid)?;
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load(&path);
    let before = list.clone();
    let r = f(&mut list);
    if list != before {
        store(&path, &list);
    }
    Some(r)
}

/// Kept for `uid`, to send when the server is back.
pub fn keep(uid: &str, o: Owed) {
    keep_all(uid, vec![o]);
}

fn keep_all(uid: &str, list: Vec<Owed>) {
    if list.is_empty() {
        return;
    }
    let now = crate::offline::now_ms();
    change(uid, |l| {
        for o in list {
            push(l, o, now);
        }
    });
}

/// A position that did go: an older one kept for it isn't sent after it.
pub fn settled(uid: &str, path: &str) {
    change(uid, |l| l.retain(|x| !(x.replaces() && x.path == path)));
}

/// Everything kept for `uid`, taken out to be sent.
pub fn take(uid: &str) -> Vec<Owed> {
    let now = crate::offline::now_ms();
    change(uid, |l| {
        prune(l, now);
        std::mem::take(l)
    })
    .unwrap_or_default()
}

/// Sends it now; kept for `uid` when it can't go.
pub async fn deliver(api: crate::api::Api, uid: String, o: Owed) -> crate::api::Result<Value> {
    let r = api.call(o.method(), &o.path, Some(o.body_now(crate::offline::now_ms()))).await;
    match &r {
        Err(e) if worth_keeping(e) => keep(&uid, o),
        Ok(_) if o.replaces() => settled(&uid, &o.path),
        _ => {}
    }
    r
}

/// What was kept for `uid`, sent in order. At the first that can't go
/// either, it and the rest are kept again for the next time; one the
/// server turns down is dropped.
pub async fn send_all(api: crate::api::Api, uid: String) {
    let mut left = take(&uid).into_iter();
    while let Some(o) = left.next() {
        match api.call(o.method(), &o.path, Some(o.body_now(crate::offline::now_ms()))).await {
            Err(e) if worth_keeping(&e) => {
                keep_all(&uid, std::iter::once(o).chain(left).collect());
                return;
            }
            Err(e) => eprintln!("owed report {}: {e}", o.path),
            Ok(_) => {}
        }
    }
}

/// Whether a failure is one to try again later: the server wasn't there,
/// or didn't know the session (the account's to send once it's back).
pub fn worth_keeping(e: &crate::api::ApiError) -> bool {
    e.offline() || e.unavailable() || e.status == 401
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_766_400_000_000;

    #[test]
    fn plays_and_listens_say_how_long_ago() {
        let o = Owed::post("/api/track/listen", json!({ "video_id": "a", "listened_sec": 30 }), NOW - 90_400);
        assert_eq!(o.body_now(NOW)["ago_sec"], 90);
        assert_eq!(o.body_now(NOW)["listened_sec"], 30);
        // just now: no date, as a live one
        assert!(o.body_now(o.at + 300).get("ago_sec").is_none());
        // a position never does
        let p = Owed::put("/api/video/history/x", json!({ "position_sec": 12 }), NOW - 90_000);
        assert!(p.body_now(NOW).get("ago_sec").is_none());
        assert_eq!(p.method(), reqwest::Method::PUT);
    }

    #[test]
    fn capped_by_age_and_count() {
        let mut l = vec![];
        push(&mut l, Owed::post("/api/track/play", json!({}), NOW - MAX_AGE_MS - 1), NOW);
        assert!(l.is_empty());
        for i in 0..MAX + 5 {
            push(&mut l, Owed::post("/api/track/play", json!({ "i": i }), NOW), NOW);
        }
        assert_eq!(l.len(), MAX);
        assert_eq!(l[0].body["i"], 5);
    }

    #[test]
    fn only_a_videos_last_position_is_kept() {
        let mut l = vec![];
        push(&mut l, Owed::put("/api/video/history/x", json!({ "position_sec": 1 }), NOW), NOW);
        push(&mut l, Owed::post("/api/track/play", json!({}), NOW), NOW);
        push(&mut l, Owed::put("/api/video/history/x", json!({ "position_sec": 9 }), NOW), NOW);
        push(&mut l, Owed::put("/api/video/history/y", json!({ "position_sec": 3 }), NOW), NOW);
        let pos: Vec<(&str, &Value)> = l.iter().filter(|o| o.replaces()).map(|o| (o.path.as_str(), &o.body["position_sec"])).collect();
        assert_eq!(pos, [("/api/video/history/x", &json!(9)), ("/api/video/history/y", &json!(3))]);
        assert_eq!(l.len(), 3);
    }

    #[test]
    fn the_list_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("musa-owed-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("u1.json");
        assert!(load(&path).is_empty());
        let l = vec![Owed::post("/api/track/listen", json!({ "video_id": "a" }), NOW)];
        store(&path, &l);
        assert_eq!(load(&path), l);
        store(&path, &[]);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn what_is_worth_trying_again() {
        let e = |status, message: &str| crate::api::ApiError { status, message: message.into() };
        assert!(worth_keeping(&e(0, "connection refused")));
        assert!(worth_keeping(&e(401, "401: not signed in")));
        assert!(worth_keeping(&e(503, "503: auth service unreachable")));
        assert!(!worth_keeping(&e(422, "422: invalid video id")));
        assert!(!worth_keeping(&e(500, "500: boom")));
    }
}
