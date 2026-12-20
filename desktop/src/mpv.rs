//! Following mpv while it plays a video, over its JSON IPC
//! (`--input-ipc-server`): a Unix socket on Linux and macOS, a named pipe on
//! Windows. One request at a time, each waiting for its answer, so the pipe
//! needs nothing more than reads and writes.

use crate::video::{How, Os};
use crate::watching::{Reporter, Sample};
use serde_json::{json, Value};
use std::io;
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

/// An answer slower than this skips that look; the next one tries again.
const ANSWER: Duration = Duration::from_secs(5);
/// What `sun_path` holds on macOS (104) and Linux (108), less some room.
const MAX_SOCKET_PATH: usize = 100;

pub struct Ipc<R, W> {
    r: BufReader<R>,
    w: W,
    id: u64,
}

pub type Link = Ipc<Box<dyn AsyncRead + Unpin + Send>, Box<dyn AsyncWrite + Unpin + Send>>;

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Ipc<R, W> {
    pub fn new(r: R, w: W) -> Self {
        Ipc { r: BufReader::new(r), w, id: 0 }
    }

    /// A property; none while mpv has no value for it (no `time-pos`
    /// before it plays).
    pub async fn get(&mut self, name: &str) -> io::Result<Option<Value>> {
        self.id += 1;
        let id = self.id;
        let mut line = json!({ "command": ["get_property", name], "request_id": id }).to_string();
        line.push('\n');
        self.w.write_all(line.as_bytes()).await?;
        self.w.flush().await?;
        let mut buf = String::new();
        loop {
            buf.clear();
            if self.r.read_line(&mut buf).await? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            // events, and the answer to a look that was given up on
            let Ok(v) = serde_json::from_str::<Value>(&buf) else { continue };
            if v.get("request_id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            let ok = v.get("error").and_then(Value::as_str) == Some("success");
            return Ok(v.get("data").filter(|d| ok && !d.is_null()).cloned());
        }
    }

    pub async fn sample(&mut self) -> io::Result<Sample> {
        let pos = self.get("time-pos").await?.and_then(|v| v.as_f64());
        let dur = self.get("duration").await?.and_then(|v| v.as_f64());
        let paused = self.get("pause").await?.and_then(|v| v.as_bool()).unwrap_or(false);
        Ok(Sample { pos, dur, paused })
    }
}

/// Looks at the player every `every` until it's gone, and hands `report`
/// each position that's due (watching::Reporter), with the video's length
/// when known; the last one is where it was left.
pub async fn follow<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(ipc: &mut Ipc<R, W>, every: Duration, mut report: impl FnMut(f64, Option<f64>)) {
    let mut reporter = Reporter::default();
    let clock = tokio::time::Instant::now();
    loop {
        match tokio::time::timeout(ANSWER, ipc.sample()).await {
            Ok(Ok(s)) => {
                if let Some(p) = reporter.sample(s, clock.elapsed().as_secs_f64()) {
                    report(p, reporter.duration());
                }
            }
            Ok(Err(_)) => break,
            Err(_) => {}
        }
        tokio::time::sleep(every).await;
    }
    if let Some(p) = reporter.end() {
        report(p, reporter.duration());
    }
}

/// Where this viewing's IPC server goes, `tag` making it its own. None where
/// the app couldn't reach it: a flatpak's /tmp is its own, so its socket
/// goes in the runtime dir it shares with the system, at the same path, and
/// without one there's nowhere.
pub fn endpoint(os: Os, how: &How, runtime: Option<&Path>, temp: &Path, tag: &str) -> Option<String> {
    let name = format!("musa-mpv-{tag}");
    if os == Os::Windows {
        return Some(format!(r"\\.\pipe\{name}"));
    }
    let file = format!("{name}.sock");
    let path = match (how, os) {
        (How::Flatpak { app, .. }, _) => runtime?.join("app").join(app).join(file),
        (_, Os::Linux) => runtime.unwrap_or(temp).join(file),
        _ => temp.join(file),
    };
    let path = path.to_str()?.to_string();
    (path.len() <= MAX_SOCKET_PATH).then_some(path)
}

#[cfg(unix)]
pub async fn connect(path: &str) -> io::Result<Link> {
    let (r, w) = tokio::net::UnixStream::connect(path).await?.into_split();
    Ok(Ipc::new(Box::new(r), Box::new(w)))
}

#[cfg(windows)]
pub async fn connect(path: &str) -> io::Result<Link> {
    let pipe = tokio::net::windows::named_pipe::ClientOptions::new().open(path)?;
    let (r, w) = tokio::io::split(pipe);
    Ok(Ipc::new(Box::new(r), Box::new(w)))
}

/// What's left of the socket once mpv is gone (it removes its own when it
/// quits cleanly).
pub fn cleanup(path: &str) {
    if cfg!(unix) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap()
    }

    /// An mpv that answers from `states`, one per look (time-pos, duration,
    /// pause), with events and a broken line in between, then quits.
    async fn fake_mpv(io: tokio::io::DuplexStream, states: Vec<(Option<f64>, Option<f64>, bool)>) {
        let (r, mut w) = tokio::io::split(io);
        let mut lines = BufReader::new(r).lines();
        let mut i = 0;
        while let Ok(Some(line)) = lines.next_line().await {
            let Some(&(pos, dur, paused)) = states.get(i) else { break };
            let req: Value = serde_json::from_str(&line).unwrap();
            let id = req["request_id"].as_u64().unwrap();
            let answer = |v: Option<Value>| match v {
                Some(v) => json!({ "data": v, "request_id": id, "error": "success" }),
                None => json!({ "request_id": id, "error": "property unavailable" }),
            };
            let out = match req["command"][1].as_str().unwrap() {
                "time-pos" => answer(pos.map(Value::from)),
                "duration" => answer(dur.map(Value::from)),
                _ => {
                    i += 1;
                    answer(Some(paused.into()))
                }
            };
            let noise = "{\"event\":\"playback-restart\"}\nnot json\n{\"request_id\": 999, \"error\": \"success\", \"data\": 1}\n";
            w.write_all(format!("{noise}{out}\n").as_bytes()).await.unwrap();
        }
    }

    #[test]
    fn a_property_is_read_past_events_and_other_answers() {
        rt().block_on(async {
            let (ours, theirs) = tokio::io::duplex(4096);
            tokio::spawn(fake_mpv(theirs, vec![(Some(12.5), Some(60.0), true)]));
            let (r, w) = tokio::io::split(ours);
            let mut ipc = Ipc::new(r, w);
            assert_eq!(ipc.sample().await.unwrap(), Sample { pos: Some(12.5), dur: Some(60.0), paused: true });
            // it quit
            assert!(ipc.get("time-pos").await.is_err());
        });
    }

    #[test]
    fn mpv_is_followed_until_it_quits() {
        let states = vec![
            (None, None, false),
            (Some(300.0), Some(600.0), false),
            (Some(301.0), Some(600.0), false),
            (Some(302.0), Some(600.0), true),
            (Some(302.0), Some(600.0), true),
            (Some(303.5), Some(600.0), false),
        ];
        let got = rt().block_on(async {
            let (ours, theirs) = tokio::io::duplex(4096);
            tokio::spawn(fake_mpv(theirs, states));
            let (r, w) = tokio::io::split(ours);
            let mut ipc = Ipc::new(r, w);
            let mut got = vec![];
            follow(&mut ipc, Duration::from_millis(1), |p, d| got.push((p, d))).await;
            got
        });
        // it starts playing where it was left, it's paused, and it's closed
        assert_eq!(got, [(300.0, Some(600.0)), (302.0, Some(600.0)), (303.5, Some(600.0))]);
    }

    #[test]
    fn an_mpv_that_never_played_reports_nothing() {
        let got = rt().block_on(async {
            let (ours, theirs) = tokio::io::duplex(4096);
            tokio::spawn(fake_mpv(theirs, vec![(None, None, false), (None, None, false)]));
            let (r, w) = tokio::io::split(ours);
            let mut got = vec![];
            follow(&mut Ipc::new(r, w), Duration::from_millis(1), |p, d| got.push((p, d))).await;
            got
        });
        assert!(got.is_empty());
    }

    #[test]
    fn each_system_has_its_own_place_for_the_socket() {
        let exe = How::Exe("/usr/bin/mpv".into());
        let run = PathBuf::from("/run/user/1000");
        let tmp = PathBuf::from("/tmp");
        assert_eq!(endpoint(Os::Linux, &exe, Some(&run), &tmp, "7-1").as_deref(), Some("/run/user/1000/musa-mpv-7-1.sock"));
        assert_eq!(endpoint(Os::Linux, &exe, None, &tmp, "7-1").as_deref(), Some("/tmp/musa-mpv-7-1.sock"));
        let flatpak = How::Flatpak { flatpak: "/usr/bin/flatpak".into(), app: "io.mpv.Mpv" };
        assert_eq!(endpoint(Os::Linux, &flatpak, Some(&run), &tmp, "7-1").as_deref(), Some("/run/user/1000/app/io.mpv.Mpv/musa-mpv-7-1.sock"));
        assert_eq!(endpoint(Os::Linux, &flatpak, None, &tmp, "7-1"), None);
        let mac_tmp = PathBuf::from("/var/folders/x1/abcdefgh12345678/T");
        assert_eq!(endpoint(Os::Mac, &exe, None, &mac_tmp, "7-1").as_deref(), Some("/var/folders/x1/abcdefgh12345678/T/musa-mpv-7-1.sock"));
        assert_eq!(endpoint(Os::Windows, &How::Exe(r"C:\mpv\mpv.exe".into()), None, &tmp, "7-1").as_deref(), Some(r"\\.\pipe\musa-mpv-7-1"));
        // too long for a socket's address: no following
        let deep = PathBuf::from(format!("/home/u/{}", "d".repeat(90)));
        assert_eq!(endpoint(Os::Linux, &exe, None, &deep, "7-1"), None);
    }
}
