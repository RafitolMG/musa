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
use std::collections::HashMap;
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
    /// playlists once it's in the library.
    pub fn download_into(self: &Rc<Self>, t: &Track, own: bool, playlist: Option<String>) {
        if matches!(self.download_state(&t.video_id), 1 | 2) {
            return;
        }
        let id = t.video_id.clone();
        self.set_dl(&id, Dl { phase: 1, ..Default::default() });
        let url = if t.source_url.is_empty() { format!("https://www.youtube.com/watch?v={id}") } else { t.source_url.clone() };
        let api = self.api();
        self.fetch(
            async move {
                let mut body = json!({ "url": url, "format_code": "mp3-320", "as_file": false, "own": own });
                if let Some(id) = playlist {
                    body["playlist_id"] = json!(id);
                }
                let r = api.call(reqwest::Method::POST, "/api/download", Some(body)).await?;
                Ok(r.get("job_id").and_then(|v| v.as_str()).unwrap_or("").to_string())
            },
            move |app, r| match r {
                Ok(job) => {
                    app.set_dl(&id, Dl { phase: 1, job, ..Default::default() });
                    app.poll_jobs();
                }
                Err(e) => {
                    let error = e.words(&app.lang(), app.t("track.downloadFailed"));
                    app.set_dl(&id, Dl { phase: 3, error: error.clone(), ..Default::default() });
                    app.toast_error(&error);
                    if e.offline() || e.unavailable() {
                        app.set_offline(true);
                    }
                }
            },
        );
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
                    finished = true;
                } else if job.active() {
                    let pct = job.progress_pct.round() as i32;
                    if pct != d.pct {
                        app.set_dl(vid, Dl { pct, ..d.clone() });
                    }
                } else {
                    let error = if job.error_message.is_empty() { app.t("track.downloadFailed") } else { job.error_message.clone() };
                    app.set_dl(vid, Dl { phase: 3, error, ..d.clone() });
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
