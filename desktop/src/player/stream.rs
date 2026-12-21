//! A track's bytes as a seekable reader for the decoder. The whole file is
//! fetched in the background into memory (a song is a few MB); reads past
//! what has arrived wait for it. A seek far ahead of the download starts a
//! range request from there instead of waiting for the bytes in between, and
//! a download that breaks picks up where it stopped a few times before the
//! read fails.

use crate::api::{Api, ApiError};
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

/// Further than this past the download, a seek opens a new range request.
const JUMP: u64 = 512 * 1024;
/// How long the server has to start answering: a preview is resolved first,
/// and the server gives up on that after 45 s.
const ANSWER: Duration = Duration::from_secs(60);
/// A download with no bytes for this long has broken.
const STALL: Duration = Duration::from_secs(30);
/// Downloads started again in a row, with no bytes in between, before a read
/// gives up.
const RETRIES: u32 = 3;

/// Reads waiting for bytes right now, in any stream: the audio thread may be
/// one of them, and then it isn't asking the device for more.
static WAITING: AtomicUsize = AtomicUsize::new(0);

pub fn waiting() -> bool {
    WAITING.load(Ordering::Relaxed) > 0
}

#[derive(Default)]
struct State {
    /// Bytes from `base` on.
    data: Vec<u8>,
    base: u64,
    len: Option<u64>,
    done: bool,
    error: Option<ApiError>,
    cancelled: bool,
    /// Bumped by each new request, so a superseded one stops.
    epoch: u64,
    retries: u32,
    /// The status a read gave up on (0 for the network): the decoder then
    /// stops early, as if the song had ended there.
    failed: Option<u16>,
    /// While a preview's decoder is built (see `open`).
    probing: bool,
    /// Readers over these bytes; the download stops with the last one.
    readers: usize,
}

struct Shared {
    state: Mutex<State>,
    cv: Condvar,
    api: Api,
    url: String,
}

fn lock(shared: &Shared) -> MutexGuard<'_, State> {
    shared.state.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct HttpStream {
    shared: Arc<Shared>,
    pos: u64,
}

pub struct Opened {
    pub stream: HttpStream,
    pub len: Option<u64>,
    pub mime: String,
}

/// The player's hold on a stream the decoder owns.
#[derive(Clone)]
pub struct Handle(Arc<Shared>);

impl Handle {
    /// Stops the download, and any read waiting on it returns at once.
    pub fn cancel(&self) {
        lock(&self.0).cancelled = true;
        self.0.cv.notify_all();
    }

    pub fn failure(&self) -> Option<u16> {
        lock(&self.0).failed
    }

    /// The decoder is built: reads past the download wait for it again.
    pub fn probed(&self) {
        lock(&self.0).probing = false;
    }
}

impl HttpStream {
    pub fn handle(&self) -> Handle {
        Handle(self.shared.clone())
    }

    /// Another reader from the start, over the bytes already here.
    pub fn again(&self) -> HttpStream {
        lock(&self.shared).readers += 1;
        HttpStream { shared: self.shared.clone(), pos: 0 }
    }
}

impl Drop for HttpStream {
    fn drop(&mut self) {
        let mut s = lock(&self.shared);
        s.readers = s.readers.saturating_sub(1);
        if s.readers == 0 {
            s.cancelled = true;
            self.shared.cv.notify_all();
        }
    }
}

fn net(e: impl std::fmt::Display) -> ApiError {
    ApiError { status: 0, message: e.to_string() }
}

/// What an error answer says (it's short; the wait for it is too).
async fn refused(res: reqwest::Response) -> ApiError {
    let status = res.status();
    let body = tokio::time::timeout(Duration::from_secs(10), res.text()).await.ok().and_then(Result::ok).unwrap_or_default();
    crate::api::answer_error(status, &body)
}

fn http(status: reqwest::StatusCode) -> ApiError {
    ApiError { status: status.as_u16(), message: format!("HTTP {}", status.as_u16()) }
}

async fn fetch(shared: Arc<Shared>, from: u64, epoch: u64, first: Option<reqwest::Response>) -> Result<(), ApiError> {
    let mut res = match first {
        Some(r) => r,
        None => {
            let req = shared.api.http.get(&shared.url).header("Range", format!("bytes={from}-"));
            let r = tokio::time::timeout(ANSWER, req.send()).await.map_err(|_| net("no answer"))?.map_err(net)?;
            if !r.status().is_success() {
                return Err(refused(r).await);
            }
            // A whole file where a part was asked for would land in the wrong place.
            if from > 0 && r.status() != reqwest::StatusCode::PARTIAL_CONTENT {
                return Err(http(reqwest::StatusCode::RANGE_NOT_SATISFIABLE));
            }
            r
        }
    };
    loop {
        let chunk = tokio::time::timeout(STALL, res.chunk()).await.map_err(|_| net("stalled"))?.map_err(net)?;
        let mut s = lock(&shared);
        if s.cancelled || s.epoch != epoch {
            return Ok(());
        }
        match chunk {
            Some(bytes) => {
                s.data.extend_from_slice(&bytes);
                s.retries = 0;
            }
            None => {
                s.done = true;
                shared.cv.notify_all();
                return Ok(());
            }
        }
        shared.cv.notify_all();
    }
}

fn spawn(shared: Arc<Shared>, from: u64, epoch: u64, first: Option<reqwest::Response>) {
    crate::rt().spawn(async move {
        if let Err(e) = fetch(shared.clone(), from, epoch, first).await {
            let mut s = lock(&shared);
            if s.epoch == epoch {
                s.error = Some(e);
                shared.cv.notify_all();
            }
        }
    });
}

/// Starts the download; returns once the server has answered.
///
/// `probe` is for previews: YouTube's m4a comes in a few dozen fragments,
/// and building its decoder walks every one of them, which waits for nearly
/// the whole file. While probing, a read past what has arrived gets zeros:
/// a box that runs to the end of the file, where the walk stops. The real
/// bytes are read in order as it plays.
pub async fn open(api: Api, url: String, probe: bool) -> Result<Opened, ApiError> {
    let res = tokio::time::timeout(ANSWER, api.http.get(&url).send()).await.map_err(|_| net("no answer"))?.map_err(net)?;
    if !res.status().is_success() {
        return Err(refused(res).await);
    }
    let len = res.content_length();
    let mime = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let shared = Arc::new(Shared {
        state: Mutex::new(State { len, probing: probe, readers: 1, ..Default::default() }),
        cv: Condvar::new(),
        api,
        url,
    });
    spawn(shared.clone(), 0, 0, Some(res));
    Ok(Opened { stream: HttpStream { shared, pos: 0 }, len, mime })
}

/// A song saved on this computer, read whole: the same reader over bytes
/// that are all here, so nothing is ever asked of the network.
pub fn local(api: Api, bytes: Vec<u8>, mime: &str) -> Opened {
    let len = bytes.len() as u64;
    let shared = Arc::new(Shared {
        state: Mutex::new(State { data: bytes, len: Some(len), done: true, readers: 1, ..Default::default() }),
        cv: Condvar::new(),
        api,
        url: String::new(),
    });
    Opened { stream: HttpStream { shared, pos: 0 }, len: Some(len), mime: mime.to_string() }
}

fn wait<'a>(shared: &'a Shared, s: MutexGuard<'a, State>, for_: Duration) -> MutexGuard<'a, State> {
    WAITING.fetch_add(1, Ordering::Relaxed);
    let s = shared.cv.wait_timeout(s, for_).unwrap_or_else(|e| e.into_inner()).0;
    WAITING.fetch_sub(1, Ordering::Relaxed);
    s
}

impl Read for HttpStream {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let shared = self.shared.clone();
        let mut s = lock(&shared);
        loop {
            if s.cancelled {
                // not Interrupted: the decoder would only ask again
                return Err(io::Error::other("cancelled"));
            }
            if let Some(len) = s.len {
                if self.pos >= len {
                    return Ok(0);
                }
            }
            let end = s.base + s.data.len() as u64;
            if self.pos >= s.base && self.pos < end {
                let at = (self.pos - s.base) as usize;
                let n = out.len().min(s.data.len() - at);
                out[..n].copy_from_slice(&s.data[at..at + n]);
                self.pos += n as u64;
                return Ok(n);
            }
            if s.probing && self.pos > end {
                let n = s.len.map(|len| out.len().min((len - self.pos) as usize)).unwrap_or(out.len());
                out[..n].fill(0);
                self.pos += n as u64;
                return Ok(n);
            }
            if self.pos < s.base || self.pos > end + JUMP {
                // Outside what this download will cover soon: restart from here.
                s.epoch += 1;
                s.base = self.pos;
                s.data.clear();
                s.done = false;
                s.error = None;
                s.retries = 0;
                let epoch = s.epoch;
                spawn(shared.clone(), self.pos, epoch, None);
                continue;
            }
            if s.done {
                return Ok(0);
            }
            if let Some(e) = s.error.clone() {
                // what the server refused it will refuse again
                let refused = (400..500).contains(&e.status);
                if refused || s.retries >= RETRIES {
                    s.failed = Some(e.status);
                    return Err(io::Error::other(e.message));
                }
                s.retries += 1;
                let pause = Duration::from_secs(1 << (s.retries - 1));
                WAITING.fetch_add(1, Ordering::Relaxed);
                s = shared.cv.wait_timeout_while(s, pause, |s| !s.cancelled).unwrap_or_else(|e| e.into_inner()).0;
                WAITING.fetch_sub(1, Ordering::Relaxed);
                if s.cancelled {
                    continue;
                }
                // on from where it stopped, keeping what came
                s.epoch += 1;
                s.error = None;
                let epoch = s.epoch;
                spawn(shared.clone(), end, epoch, None);
                continue;
            }
            s = wait(&shared, s, Duration::from_secs(1));
        }
    }
}

impl Seek for HttpStream {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let len = lock(&self.shared).len;
        let next = match to {
            SeekFrom::Start(n) => n as i64,
            SeekFrom::Current(d) => self.pos as i64 + d,
            SeekFrom::End(d) => match len {
                Some(l) => l as i64 + d,
                None => return Err(io::Error::new(io::ErrorKind::Unsupported, "length unknown")),
            },
        };
        if next < 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "before start"));
        }
        self.pos = next as u64;
        Ok(self.pos)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_song_reads_and_seeks_with_no_network() {
        // nothing listens there: any request would fail the read
        let api = Api::new("http://127.0.0.1:9", None);
        let bytes: Vec<u8> = (0..=255u8).cycle().take(3 * 1024 * 1024).collect();
        let mut s = local(api, bytes.clone(), "audio/mpeg").stream;
        let mut head = [0u8; 16];
        s.read_exact(&mut head).unwrap();
        assert_eq!(head[..], bytes[..16]);
        // far past JUMP, and back before the start of what was read
        s.seek(SeekFrom::Start(2 * 1024 * 1024)).unwrap();
        s.read_exact(&mut head).unwrap();
        assert_eq!(head[..], bytes[2 * 1024 * 1024..2 * 1024 * 1024 + 16]);
        assert_eq!(s.seek(SeekFrom::End(-4)).unwrap(), bytes.len() as u64 - 4);
        let mut rest = vec![];
        s.read_to_end(&mut rest).unwrap();
        assert_eq!(rest, bytes[bytes.len() - 4..]);
        s.seek(SeekFrom::Start(0)).unwrap();
        s.read_exact(&mut head).unwrap();
        assert_eq!(head[..], bytes[..16]);
    }
}
