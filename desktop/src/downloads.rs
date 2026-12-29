//! Downloads started from rows, cards and menus. Progress comes from
//! polling `/api/jobs` while any is running (a request a second and a half,
//! only then); every row and card showing the song follows it.

use crate::app::App;
use crate::model::{Job, Track};
use crate::*;
use serde::Deserialize;
use serde_json::json;
use futures_util::StreamExt;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

/// The `type` of the event `job_socket` sends when the connection fails.
pub const SOCKET_LOST: &str = "socket-lost";

/// TLS for the progress and connect sockets, with the provider and verifier
/// reqwest uses.
pub(crate) fn tls() -> Option<Arc<rustls::ClientConfig>> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .ok()?
        .with_platform_verifier()
        .ok()?
        .with_no_client_auth();
    Some(Arc::new(cfg))
}

/// Many asked for at once go a few at a time. The server takes so many a
/// minute from each user, searches and radios included: once it says so they
/// wait, and then go slowly enough to leave room for the rest.
const PARALLEL: usize = 3;
const HELD: Duration = Duration::from_secs(20);
const PACED: Duration = Duration::from_millis(2500);

/// A song to ask the server for.
#[derive(Clone)]
struct Ask {
    video_id: String,
    url: String,
    own: bool,
    playlist: Option<String>,
}

#[derive(Clone, Default)]
pub struct Dl {
    /// 1 running, 2 done, 3 failed
    pub phase: i32,
    pub pct: i32,
    pub job: String,
    pub error: String,
}

#[derive(Default)]
pub struct Downloads {
    pub by_video: HashMap<String, Dl>,
    timer: Option<slint::Timer>,
    polling: bool,
    /// The refresh after songs land, once for a burst of them.
    landed: Option<slint::Timer>,
    /// Still to ask for, how many are being asked, and the wait until the
    /// next once the server said there were too many.
    asks: VecDeque<Ask>,
    asking: usize,
    paced: bool,
    wait: Option<slint::Timer>,
    /// Wanted in a playlist while already on their way for something else:
    /// asked for again when that's over, which puts them there.
    after: Vec<Ask>,
}

impl Downloads {
    pub fn stop_polling(&mut self) {
        self.timer = None;
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct JobsResponse {
    jobs: Vec<Job>,
}

impl App {
    /// A job's live events from /ws/progress, as JSON, until it closes.
    /// Abort the handle to hang up.
    pub fn job_socket(&self, id: &str) -> (tokio::task::JoinHandle<()>, tokio::sync::mpsc::UnboundedReceiver<Value>) {
        let api = self.api();
        let mut ws = api.base.clone();
        let _ = ws.set_scheme(if api.base.scheme() == "https" { "wss" } else { "ws" });
        ws.set_path(&format!("/ws/progress/{id}"));
        let cookie = api.session().map(|s| format!("{}={s}", api::SESSION_COOKIE));
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
        let task = rt().spawn(async move {
            use tokio_tungstenite::tungstenite::client::IntoClientRequest;
            let Ok(mut req) = ws.as_str().into_client_request() else { return };
            if let Some(c) = cookie.and_then(|c| c.parse().ok()) {
                req.headers_mut().insert("Cookie", c);
            }
            let connector = tls().map(tokio_tungstenite::Connector::Rustls);
            // a socket that couldn't open or dropped says so before it ends,
            // like the browser's onerror before onclose
            let lost = || json!({ "type": SOCKET_LOST });
            let Ok((mut stream, _)) = tokio_tungstenite::connect_async_tls_with_config(req, None, false, connector).await else {
                let _ = tx.send(lost());
                return;
            };
            while let Some(msg) = stream.next().await {
                let Ok(msg) = msg else {
                    let _ = tx.send(lost());
                    break;
                };
                if let tokio_tungstenite::tungstenite::Message::Text(t) = msg {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if tx.send(v).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        (task, rx)
    }

    pub fn download_state(&self, video_id: &str) -> i32 {
        self.downloads.borrow().by_video.get(video_id).map(|d| d.phase).unwrap_or(0)
    }

    fn set_dl(&self, video_id: &str, d: Dl) {
        self.refresh_download(video_id, d.phase, d.pct, &d.error);
        self.downloads.borrow_mut().by_video.insert(video_id.to_string(), d);
        self.coll_rest_text();
    }

    /// Download (and own) a song that's only on YouTube Music.
    /// `own` false adds it to the shared catalog without making it yours
    /// (a mix or a radio's songs).
    pub fn download_track(self: &Rc<Self>, t: &Track, own: bool) {
        self.download_into(t, own, None);
    }

    /// Like `download_track`, and the job also puts the song in one of your
    /// playlists once it's in the library. False when there was nothing to
    /// ask for: it's here, or on its way.
    pub fn download_into(self: &Rc<Self>, t: &Track, own: bool, playlist: Option<String>) -> bool {
        let id = t.video_id.clone();
        let url = if t.source_url.is_empty() { format!("https://www.youtube.com/watch?v={id}") } else { t.source_url.clone() };
        let ask = Ask { video_id: id, url, own, playlist };
        match (self.download_state(&t.video_id), &ask.playlist) {
            (1 | 2, None) => return false,
            (1, Some(_)) => {
                self.downloads.borrow_mut().after.push(ask);
                return true;
            }
            _ => {}
        }
        self.download_ask(ask);
        true
    }

    fn download_ask(self: &Rc<Self>, ask: Ask) {
        self.set_dl(&ask.video_id, Dl { phase: 1, ..Default::default() });
        self.downloads.borrow_mut().asks.push_back(ask);
        self.download_pump();
    }

    fn download_pump(self: &Rc<Self>) {
        loop {
            let ask = {
                let mut d = self.downloads.borrow_mut();
                if d.asks.is_empty() && d.asking == 0 {
                    d.paced = false;
                }
                if d.wait.is_some() || d.asking >= if d.paced { 1 } else { PARALLEL } {
                    return;
                }
                let Some(ask) = d.asks.pop_front() else { return };
                d.asking += 1;
                ask
            };
            self.download_send(ask);
        }
    }

    /// The next one, after a while.
    fn download_wait(self: &Rc<Self>, wait: Duration) {
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, wait, move || {
            if let Some(app) = app.upgrade() {
                app.downloads.borrow_mut().wait = None;
                app.download_pump();
            }
        });
        self.downloads.borrow_mut().wait = Some(timer);
    }

    fn download_send(self: &Rc<Self>, ask: Ask) {
        let api = self.api();
        let Ask { video_id: id, url, own, playlist } = ask.clone();
        self.fetch(
            async move {
                let mut body = json!({ "url": url, "format_code": "mp3-320", "as_file": false, "own": own });
                if let Some(id) = playlist {
                    body["playlist_id"] = json!(id);
                }
                let r = api.call(reqwest::Method::POST, "/api/download", Some(body)).await?;
                Ok(r.get("job_id").and_then(|v| v.as_str()).unwrap_or("").to_string())
            },
            move |app, r| {
                app.downloads.borrow_mut().asking -= 1;
                match r {
                    Ok(job) => {
                        app.set_dl(&id, Dl { phase: 1, job, ..Default::default() });
                        app.poll_jobs();
                    }
                    Err(e) if e.status == 429 => {
                        let mut d = app.downloads.borrow_mut();
                        d.paced = true;
                        d.asks.push_front(ask);
                        drop(d);
                        return app.download_wait(HELD);
                    }
                    Err(e) => {
                        let error = e.words(&app.lang(), app.t("track.downloadFailed"));
                        let failed = Dl { phase: 3, error: error.clone(), ..Default::default() };
                        app.set_dl(&id, failed.clone());
                        app.toast_error(&error);
                        let gone = e.offline() || e.unavailable();
                        if gone || e.status == 401 {
                            // the rest would only say it again
                            let rest = std::mem::take(&mut app.downloads.borrow_mut().asks);
                            rest.iter().for_each(|a| app.set_dl(&a.video_id, failed.clone()));
                        }
                        if gone {
                            app.set_offline(true);
                        }
                        app.download_over(&id);
                    }
                }
                let (paced, waiting) = {
                    let d = app.downloads.borrow();
                    (d.paced, d.wait.is_some())
                };
                if !paced {
                    app.download_pump();
                } else if !waiting {
                    app.download_wait(PACED);
                }
            },
        );
    }

    /// It's over, however it went: into the playlists it was wanted in
    /// meanwhile.
    fn download_over(self: &Rc<Self>, video_id: &str) {
        let (now, later) = std::mem::take(&mut self.downloads.borrow_mut().after).into_iter().partition(|a: &Ask| a.video_id == video_id);
        self.downloads.borrow_mut().after = later;
        let now: Vec<Ask> = now;
        now.into_iter().for_each(|a| self.download_ask(a));
    }

    /// Start polling if it isn't already.
    pub fn poll_jobs(self: &Rc<Self>) {
        if self.downloads.borrow().timer.is_some() {
            return;
        }
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::Repeated, Duration::from_millis(1500), move || {
            if let Some(app) = app.upgrade() {
                app.poll_once();
            }
        });
        self.downloads.borrow_mut().timer = Some(timer);
    }

    fn poll_once(self: &Rc<Self>) {
        if self.downloads.borrow().polling {
            return;
        }
        self.downloads.borrow_mut().polling = true;
        let api = self.api();
        self.fetch(async move { api.get::<JobsResponse>("/api/jobs").await }, |app, r| {
            app.downloads.borrow_mut().polling = false;
            let r = match r {
                Ok(r) => r,
                // signed out: the login takes over and the polling stops there
                Err(e) if e.status == 401 => return app.api_error(&e),
                // offline: tried again on the next round
                Err(_) => return,
            };
            app.jobs_feed(&r.jobs);
            let active = r.jobs.iter().filter(|j| j.active()).count();
            app.ui().global::<Lists>().set_active_jobs(active as i32);
            let tracked: Vec<(String, Dl)> = app.downloads.borrow().by_video.iter().filter(|(_, d)| d.phase == 1 && !d.job.is_empty()).map(|(k, d)| (k.clone(), d.clone())).collect();
            let mut finished = false;
            for (vid, d) in &tracked {
                let Some(job) = r.jobs.iter().find(|j| j.id == d.job) else { continue };
                if job.status == "done" {
                    app.set_dl(vid, Dl { phase: 2, pct: 100, job: d.job.clone(), ..Default::default() });
                    app.download_landed(vid);
                    app.download_over(vid);
                    finished = true;
                } else if job.active() {
                    let pct = job.progress_pct.round() as i32;
                    if pct != d.pct {
                        app.set_dl(vid, Dl { pct, ..d.clone() });
                    }
                } else {
                    let error = if job.error_message.is_empty() { app.t("track.downloadFailed") } else { job.error_message.clone() };
                    app.set_dl(vid, Dl { phase: 3, error, ..d.clone() });
                    app.download_over(vid);
                }
            }
            if finished {
                // The new songs show up as downloaded where they're listed.
                let weak = Rc::downgrade(app);
                let timer = slint::Timer::default();
                timer.start(slint::TimerMode::SingleShot, Duration::from_millis(1200), move || {
                    if let Some(app) = weak.upgrade() {
                        app.refresh_library();
                        app.refresh_lists();
                        app.refresh_page();
                    }
                });
                app.downloads.borrow_mut().landed = Some(timer);
            }
            let running = app.downloads.borrow().by_video.values().any(|d| d.phase == 1);
            if !running && active == 0 {
                app.downloads.borrow_mut().timer = None;
            }
        });
    }
}

impl App {
    /// Songs fetched from a mix or a radio join the catalog, not your library.
    pub fn owns_downloads(&self) -> bool {
        !matches!(self.current().page.as_str(), "mix" | "radio")
    }

    pub fn wire_downloads(self: &Rc<Self>, ui: &AppWindow) {
        let weak = Rc::downgrade(self);
        ui.global::<Act>().on_download(move |list, i| {
            if let Some(app) = weak.upgrade() {
                let t = app.lists.borrow().get(list.as_str()).and_then(|l| l.tracks.get(i as usize).cloned());
                if let Some(t) = t {
                    app.download_track(&t, app.owns_downloads());
                }
            }
        });
        let weak = Rc::downgrade(self);
        ui.global::<Cards>().on_download(move |list, i| {
            if let Some(app) = weak.upgrade() {
                let t = app.lists.borrow().get(list.as_str()).and_then(|l| l.tracks.get(i as usize).cloned());
                if let Some(t) = t {
                    app.download_track(&t, app.owns_downloads());
                }
            }
        });
    }
}
