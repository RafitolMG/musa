//! A pasted link: look it up (a video or a playlist), pick what to do with it
//! (into the library, or a file), download it and follow the job live over the
//! progress socket, like the web's LinkPanel.

use crate::app::App;
use crate::model::Track;
use crate::player::cmd::PlayerCmd;
use crate::*;
use serde::Deserialize;
use serde_json::{json, Value};
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};
use std::rc::Rc;

/// What a file can be as audio (and a playlist's ZIP quality).
const FILE_AUDIO: [(&str, &str); 4] = [("mp3-320", "MP3 · 320"), ("mp3-192", "MP3 · 192"), ("m4a", "M4A"), ("flac", "FLAC")];
const PEEK: usize = 5;

#[derive(Deserialize, Clone, Default)]
#[serde(default)]
struct Format {
    format_code: String,
    resolution: String,
    ext: String,
    size_display: String,
}

#[derive(Deserialize, Clone, Default)]
#[serde(default)]
struct PeekItem {
    title: String,
    duration_sec: Option<f64>,
}

#[derive(Default)]
pub struct Capture {
    pub url: String,
    gen: u64,
    phase: &'static str,
    error: String,
    formats: Vec<Format>,
    thumb: String,
    title: String,
    uploader: String,
    duration: Option<f64>,
    is_playlist: bool,
    playlist_count: Option<i64>,
    tracks: Vec<PeekItem>,
    is_music: bool,
    /// An audio quality, or else a video format (index into formats).
    audio: Option<String>,
    video: Option<usize>,
    to_file: bool,
    zip: bool,
    zip_quality: String,
    show_all: bool,
    job: Option<String>,
    status: String,
    progress: f64,
    track: Option<(i64, i64, String)>,
    done_import: bool,
    summary: Option<(i64, i64, i64)>,
    socket: Option<tokio::task::JoinHandle<()>>,
}

impl Capture {
    fn stop_socket(&mut self) {
        if let Some(h) = self.socket.take() {
            h.abort();
        }
    }
}

fn normalize(s: &str) -> String {
    let v = s.trim();
    if v.to_lowercase().starts_with("http://") || v.to_lowercase().starts_with("https://") { v.to_string() } else { format!("https://{v}") }
}

/// A link's `list=`.
fn list_of(u: &str) -> Option<String> {
    url::Url::parse(u).ok()?.query_pairs().find(|(k, _)| k == "list").map(|(_, v)| v.into_owned())
}

fn video_id_of(u: &str) -> Option<String> {
    let u = url::Url::parse(u).ok()?;
    if u.host_str()?.ends_with("youtu.be") {
        return Some(u.path().trim_start_matches('/').to_string()).filter(|s| !s.is_empty());
    }
    u.query_pairs().find(|(k, _)| k == "v").map(|(_, v)| v.to_string())
}

impl App {
    pub fn wire_capture(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Cap>();
        macro_rules! on {
            ($set:ident, |$app:ident $(, $arg:ident)*| $body:expr) => {{
                let weak = Rc::downgrade(self);
                g.$set(move |$($arg),*| {
                    if let Some($app) = weak.upgrade() {
                        $body;
                    }
                });
            }};
        }
        on!(on_close, |app| {
            // a link typed in the search box goes with the panel
            let typed = app.ui().global::<Srch>().get_text();
            if crate::pages::search::is_link(&typed) {
                app.ui().global::<Srch>().set_text(SharedString::default());
                app.search_edited(String::new());
            }
            app.close_link_panel();
        });
        on!(on_retry, |app| {
            let url = app.cap.borrow().url.clone();
            app.cap.borrow_mut().url.clear();
            app.open_link_panel(&url);
        });
        on!(on_set_target, |app, t| {
            {
                let mut c = app.cap.borrow_mut();
                if c.is_playlist {
                    c.zip = t.as_str() == "file";
                } else {
                    c.audio = Some("mp3-320".into());
                    c.video = None;
                    c.to_file = t.as_str() == "file";
                }
            }
            app.cap_render();
        });
        on!(on_pick_audio, |app, i| {
            if let Some((q, _)) = FILE_AUDIO.get(i as usize) {
                let mut c = app.cap.borrow_mut();
                if c.is_playlist {
                    c.zip_quality = q.to_string();
                } else {
                    c.audio = Some(q.to_string());
                    c.video = None;
                    c.to_file = true;
                }
            }
            app.cap_render();
        });
        on!(on_pick_video, |app, i| {
            let i = i as usize;
            {
                let mut c = app.cap.borrow_mut();
                if i < c.formats.len() {
                    c.video = Some(i);
                    c.audio = None;
                }
            }
            app.cap_render();
        });
        on!(on_toggle_peek, |app| {
            let open = !app.cap.borrow().show_all;
            app.cap.borrow_mut().show_all = open;
            app.cap_render();
        });
        on!(on_start, |app| app.cap_start());
        on!(on_abort, |app| {
            let Some(id) = app.cap.borrow().job.clone() else { return };
            let api = app.api();
            app.fetch(async move { api.call(reqwest::Method::POST, &format!("/api/jobs/{}/cancel", api::enc(&id)), None).await }, |app, r| {
                if let Err(e) = r {
                    app.cap.borrow_mut().error = app.error_text(&e);
                }
            });
        });
        on!(on_play_now, |app| {
            if let Some(t) = app.cap_landed() {
                app.player_cmd(PlayerCmd::load(vec![t], 0, String::new(), None));
            }
        });
        on!(on_open_liked, |app| app.go("liked", ""));
    }

    pub fn open_link_panel(self: &Rc<Self>, link: &str) {
        let url = normalize(link);
        let gen = {
            let mut c = self.cap.borrow_mut();
            if c.url == url && c.phase != "" {
                return;
            }
            c.stop_socket();
            let gen = c.gen + 1;
            *c = Capture { url: url.clone(), gen, phase: "analyzing", is_music: true, zip_quality: "mp3-320".into(), ..Default::default() };
            gen
        };
        self.ui().global::<Cap>().set_open(true);
        self.cap_render();
        let api = self.api();
        let body = json!({ "url": url });
        self.fetch(async move { api.post::<Value>("/api/resolutions", body).await }, move |app, r| {
            if app.cap.borrow().gen != gen {
                return;
            }
            {
                let mut c = app.cap.borrow_mut();
                match r {
                    Ok(v) if v.get("is_playlist").and_then(Value::as_bool) == Some(true) => {
                        c.is_playlist = true;
                        c.title = v.get("title").and_then(Value::as_str).unwrap_or_default().to_string();
                        c.playlist_count = v.get("count").and_then(Value::as_i64);
                        c.thumb = v.get("thumbnail_url").and_then(Value::as_str).unwrap_or_default().to_string();
                        c.tracks = serde_json::from_value(v.get("tracks").cloned().unwrap_or_default()).unwrap_or_default();
                        c.phase = "ready";
                    }
                    Ok(v) if v.get("formats").is_some() => {
                        c.formats = serde_json::from_value(v["formats"].clone()).unwrap_or_default();
                        c.thumb = v.get("thumbnail_url").and_then(Value::as_str).unwrap_or_default().to_string();
                        c.is_music = v.get("is_music").and_then(Value::as_bool).unwrap_or(true);
                        // what the web picks first: a song to the library, else
                        // the best video, else an mp3 file
                        if c.is_music {
                            c.audio = Some("mp3-320".into());
                        } else if !c.formats.is_empty() {
                            c.video = Some(0);
                            c.to_file = true;
                        } else {
                            c.audio = Some("mp3-320".into());
                            c.to_file = true;
                        }
                        c.phase = "ready";
                    }
                    Ok(_) => {
                        c.error = app.t("common.loadError");
                        c.phase = "error";
                    }
                    Err(e) => {
                        c.error = app.error_text(&e);
                        c.phase = "error";
                    }
                }
            }
            app.cap_render();
        });
    }

    pub fn close_link_panel(self: &Rc<Self>) {
        {
            let mut c = self.cap.borrow_mut();
            c.stop_socket();
            let gen = c.gen + 1;
            *c = Capture { gen, ..Default::default() };
        }
        self.ui().global::<Cap>().set_open(false);
    }

    fn cap_landed(&self) -> Option<Track> {
        let id = video_id_of(&self.cap.borrow().url)?;
        self.library.borrow().iter().flatten().find(|t| t.video_id == id).cloned()
    }

    pub fn cap_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Cap>();
        let c = self.cap.borrow();
        g.set_phase(c.phase.into());
        g.set_thumb(c.thumb.clone().into());
        g.set_is_playlist(c.is_playlist);
        g.set_title(c.title.clone().into());
        let bare = c.url.trim_start_matches("https://").trim_start_matches("http://").trim_start_matches("www.");
        g.set_url_text(bare.into());
        let sub = if c.is_playlist {
            self.tp("capture.playlistTracks", &[("n", &c.playlist_count.unwrap_or(c.tracks.len() as i64).to_string())])
        } else {
            [Some(c.uploader.clone()).filter(|s| !s.is_empty()), c.duration.filter(|d| *d > 0.0).map(fmt::duration)].into_iter().flatten().collect::<Vec<_>>().join(" · ")
        };
        g.set_sub(sub.into());
        g.set_error(c.error.clone().into());

        let to_file = if c.is_playlist { c.zip } else { c.to_file };
        g.set_target(if to_file { "file" } else { "library" }.into());
        g.set_library_disabled(!c.is_playlist && !c.is_music);
        g.set_library_hint(
            self.t(if c.is_playlist {
                "capture.importPlaylistHint"
            } else if c.is_music {
                "capture.toLibraryHint"
            } else {
                "capture.notMusic"
            })
            .into(),
        );
        let picked = if c.is_playlist { Some(c.zip_quality.as_str()) } else { c.audio.as_deref() };
        let audio: Vec<FormatChip> = FILE_AUDIO.iter().map(|(q, label)| FormatChip { label: (*label).into(), size: SharedString::default(), on: picked == Some(*q) }).collect();
        g.set_audio(ModelRc::new(VecModel::from(audio)));
        let video: Vec<FormatChip> = if c.is_playlist || c.is_music {
            vec![]
        } else {
            c.formats.iter().enumerate().map(|(i, f)| FormatChip { label: f.resolution.clone().into(), size: f.size_display.clone().into(), on: c.audio.is_none() && c.video == Some(i) }).collect()
        };
        g.set_video(ModelRc::new(VecModel::from(video)));
        let shown = if c.show_all { c.tracks.len() } else { c.tracks.len().min(PEEK) };
        let peek: Vec<PeekTrack> = c.tracks[..shown]
            .iter()
            .enumerate()
            .map(|(i, t)| PeekTrack { n: i as i32 + 1, title: t.title.clone().into(), duration: t.duration_sec.filter(|d| *d > 0.0).map(fmt::duration).unwrap_or_default().into() })
            .collect();
        g.set_peek(ModelRc::new(VecModel::from(peek)));
        g.set_peek_more(
            if c.tracks.len() > PEEK {
                if c.show_all { self.t("common.showLess") } else { format!("{} ({})", self.t("common.seeAll"), c.tracks.len()) }
            } else {
                String::new()
            }
            .into(),
        );
        g.set_can_start(c.is_playlist || c.audio.is_some() || c.video.is_some());

        let status = match c.status.as_str() {
            "queued" => "queued",
            _ if c.progress >= 99.0 => "processing",
            _ => "downloading",
        };
        g.set_status(self.t(&format!("capture.status.{status}")).into());
        g.set_track(c.track.as_ref().map(|(i, n, _)| self.tp("capture.track", &[("i", &i.to_string()), ("n", &n.to_string())])).unwrap_or_default().into());
        g.set_track_title(c.track.as_ref().map(|t| t.2.clone()).unwrap_or_default().into());
        g.set_progress(c.progress as f32);

        g.set_done_title(
            self.t(if c.done_import {
                if c.is_playlist { "capture.doneLibraryPlaylist" } else { "capture.doneLibrary" }
            } else {
                "capture.done"
            })
            .into(),
        );
        let summary = match (c.summary, c.is_playlist) {
            (Some((new, reused, skipped)), true) => {
                let mut parts = vec![self.tp("capture.new", &[("n", &new.to_string())])];
                if reused > 0 {
                    parts.push(self.tp("capture.reused", &[("n", &reused.to_string())]));
                }
                if skipped > 0 {
                    parts.push(self.tp("capture.skipped", &[("n", &skipped.to_string())]));
                }
                parts.join(" · ")
            }
            _ => String::new(),
        };
        g.set_summary(summary.into());
        g.set_can_open_liked(c.done_import);
        let done_import = c.done_import;
        drop(c);
        g.set_can_play(done_import && self.cap_landed().is_some());
    }

    fn cap_start(self: &Rc<Self>) {
        let (url, body, path) = {
            let c = self.cap.borrow();
            if c.is_playlist {
                let q = if c.zip { c.zip_quality.clone() } else { "mp3-320".into() };
                let mut body = json!({ "url": c.url, "quality": q, "as_file": c.zip });
                if let Some(k) = list_of(&c.url).and_then(|id| crate::pages::import::liked_list_name(&id)) {
                    body["name"] = json!(self.t(k));
                }
                (c.url.clone(), body, "/api/download-playlist")
            } else if let Some(q) = &c.audio {
                let code = if c.to_file { q.clone() } else { "mp3-320".into() };
                (c.url.clone(), json!({ "url": c.url, "format_code": code, "as_file": c.to_file }), "/api/download")
            } else if let Some(f) = c.video.and_then(|i| c.formats.get(i)) {
                (c.url.clone(), json!({ "url": c.url, "format_code": f.format_code, "resolution": f.resolution, "ext": f.ext }), "/api/download")
            } else {
                return;
            }
        };
        let gen = {
            let mut c = self.cap.borrow_mut();
            c.phase = "downloading";
            c.status = "queued".into();
            c.progress = 0.0;
            c.done_import = false;
            c.error.clear();
            c.gen
        };
        self.cap_render();
        let api = self.api();
        self.fetch(async move { api.post::<Value>(path, body).await }, move |app, r| {
            if app.cap.borrow().gen != gen || app.cap.borrow().url != url {
                return;
            }
            match r.map(|v| v.get("job_id").and_then(Value::as_str).map(str::to_string)) {
                Ok(Some(id)) => {
                    app.cap.borrow_mut().job = Some(id.clone());
                    app.cap_follow(&id, gen);
                    app.poll_jobs();
                }
                Ok(None) => app.cap_failed(gen, app.t("common.error")),
                Err(e) => app.cap_failed(gen, app.error_text(&e)),
            }
        });
    }

    fn cap_failed(self: &Rc<Self>, gen: u64, msg: String) {
        if self.cap.borrow().gen != gen {
            return;
        }
        {
            let mut c = self.cap.borrow_mut();
            c.error = msg;
            c.phase = "error";
            c.status = "error".into();
        }
        self.cap_render();
    }

    /// Follow a job over /ws/progress: events come back here as JSON.
    fn cap_follow(self: &Rc<Self>, id: &str, gen: u64) {
        let (task, mut rx) = self.job_socket(id);
        self.cap.borrow_mut().socket = Some(task);
        let weak = Rc::downgrade(self);
        let _ = slint::spawn_local(async move {
            let mut terminated = false;
            let mut snapshot = String::new();
            while let Some(ev) = rx.recv().await {
                let Some(app) = weak.upgrade() else { return };
                if app.cap.borrow().gen != gen {
                    return;
                }
                if let Some(s) = ev.get("job").and_then(|j| j.get("status")).and_then(Value::as_str) {
                    snapshot = s.to_string();
                }
                if app.cap_event(gen, &ev) {
                    terminated = true;
                }
            }
            // the socket closed without a last word
            let Some(app) = weak.upgrade() else { return };
            if terminated || app.cap.borrow().gen != gen {
                return;
            }
            if snapshot == "done" {
                {
                    let mut c = app.cap.borrow_mut();
                    c.progress = 100.0;
                    c.phase = "done";
                }
                app.cap_render();
                return;
            }
            if app.cap.borrow().phase == "downloading" {
                let msg = app.t("capture.lostConnection");
                app.cap_failed(gen, msg);
            }
        });
    }

    /// One event of the socket; true when it ends the job.
    fn cap_event(self: &Rc<Self>, gen: u64, ev: &Value) -> bool {
        let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        let kind = ev.get("type").and_then(Value::as_str).unwrap_or_default();
        let mut end = false;
        let mut save: Option<(String, String)> = None;
        {
            let mut c = self.cap.borrow_mut();
            match kind {
                "snapshot" => {
                    let j = &ev["job"];
                    c.status = s(j, "status").unwrap_or_default();
                    c.progress = j.get("progress_pct").and_then(Value::as_f64).unwrap_or(0.0);
                    if let Some(t) = s(j, "title") {
                        c.title = t;
                        c.uploader = s(j, "uploader").unwrap_or_default();
                        c.duration = j.get("duration_sec").and_then(Value::as_f64);
                        if let Some(th) = s(j, "thumbnail_url") {
                            c.thumb = th;
                        }
                    }
                }
                "metadata" => {
                    if !c.is_playlist {
                        if let Some(t) = s(ev, "title") {
                            c.title = t;
                        }
                    } else if let Some(t) = s(ev, "playlist_title") {
                        c.title = t;
                    }
                    if let Some(u) = s(ev, "uploader") {
                        c.uploader = u;
                    }
                    if let Some(d) = ev.get("duration_sec").and_then(Value::as_f64) {
                        c.duration = Some(d);
                    }
                    if let Some(n) = ev.get("playlist_count").and_then(Value::as_i64) {
                        c.playlist_count = Some(n);
                    }
                    if let Some(th) = s(ev, "thumbnail_url") {
                        c.thumb = th;
                    }
                }
                "progress" => {
                    c.progress = ev.get("value").and_then(Value::as_f64).unwrap_or(c.progress);
                    if c.status.is_empty() || c.status == "queued" {
                        c.status = "downloading".into();
                    }
                }
                "status" => c.status = s(ev, "value").unwrap_or_default(),
                "track" => {
                    let n = |k: &str| ev.get(k).and_then(Value::as_i64).unwrap_or(0);
                    c.track = Some((n("index"), n("total"), s(ev, "title").unwrap_or_default()));
                }
                "done" => {
                    end = true;
                    c.status = "done".into();
                    c.progress = 100.0;
                    c.phase = "done";
                    match s(ev, "filename") {
                        Some(name) => save = c.job.clone().map(|id| (id, name)),
                        None => {
                            c.done_import = true;
                            let n = |k: &str| ev.get(k).and_then(Value::as_i64).unwrap_or(0);
                            c.summary = Some((n("imported"), n("reused"), n("skipped")));
                        }
                    }
                }
                "error" => {
                    end = true;
                    c.status = "error".into();
                    // the server's message is in English only
                    c.error = api::event_says(&self.lang(), &s(ev, "reason").unwrap_or_default(), &s(ev, "message").unwrap_or_default());
                    c.phase = "error";
                }
                "cancelled" => {
                    end = true;
                    c.status = "cancelled".into();
                    c.phase = "ready";
                }
                _ => {}
            }
        }
        if end {
            self.poll_jobs();
            if self.cap.borrow().done_import {
                self.refresh_library();
            }
        }
        if let Some((id, name)) = save {
            self.cap_save(gen, id, name);
        }
        self.cap_render();
        end
    }

    /// A file job is done: ask where to keep it and fetch it there. A video
    /// goes on the list of saved videos too.
    fn cap_save(self: &Rc<Self>, gen: u64, id: String, name: String) {
        let meta = {
            let c = self.cap.borrow();
            (!c.is_playlist && c.audio.is_none() && c.video.is_some()).then(|| crate::pages::videos::VideoMeta {
                video_id: video_id_of(&c.url).unwrap_or_default(),
                title: c.title.clone(),
                channel: c.uploader.clone(),
                thumbnail: c.thumb.clone(),
                duration_sec: c.duration,
            })
        };
        self.fetch(save_job_file(self.api(), id, name), move |app, r| match r {
            Ok(Some(path)) => match meta {
                Some(meta) => app.video_saved(meta, &path),
                None => app.toast_saved(&path),
            },
            Ok(None) => {}
            Err(e) => {
                let msg = format!("{}: {}", app.t("capture.saveFailed"), e.message);
                app.cap_failed(gen, msg);
            }
        });
    }

    pub fn toast_saved(self: &Rc<Self>, path: &str) {
        self.toast(&format!("{} · {path}", self.t("capture.done")));
    }
}

/// A finished file job's file (`/api/file/{job}`), where the person picks
/// (the downloads folder to start with); `None` if they close the dialog,
/// which leaves it on the server to ask for again.
pub async fn save_job_file(api: api::Api, job: String, name: String) -> api::Result<Option<String>> {
    let err = |e: String| api::ApiError { status: 0, message: e };
    let mut dialog = rfd::AsyncFileDialog::new().set_file_name(&name);
    if let Some(dir) = dirs::download_dir() {
        dialog = dialog.set_directory(dir);
    }
    let Some(handle) = dialog.save_file().await else { return Ok(None) };
    let path = handle.path().to_path_buf();
    let res = api.http.get(api.url(&format!("/api/file/{}", api::enc(&job)))).send().await.map_err(|e| err(e.to_string()))?;
    if !res.status().is_success() {
        return Err(err(res.status().to_string()));
    }
    download_to(res, &path).await.map_err(err)?;
    Ok(Some(path.display().to_string()))
}

/// Into `<name>.part` until it's all there, so a cut download never leaves a
/// file that looks whole under the name chosen. The disk is written off the
/// async threads.
async fn download_to(mut res: reqwest::Response, path: &std::path::Path) -> Result<(), String> {
    let part = path.with_file_name(format!("{}.part", path.file_name().unwrap_or_default().to_string_lossy()));
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    let writer = {
        let part = part.clone();
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            let mut out = std::fs::File::create(&part)?;
            while let Some(chunk) = rx.blocking_recv() {
                std::io::Write::write_all(&mut out, &chunk)?;
            }
            out.sync_all()
        })
    };
    let fetched = loop {
        match res.chunk().await {
            Ok(Some(chunk)) => {
                if tx.send(chunk.into()).await.is_err() {
                    break Ok(()); // the writer failed: it says why
                }
            }
            Ok(None) => break Ok(()),
            Err(e) => break Err(e.to_string()),
        }
    };
    drop(tx);
    let written = writer.await.map_err(|e| e.to_string()).and_then(|r| r.map_err(|e| e.to_string()));
    let done = fetched.and(written);
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let r = done.and_then(|()| std::fs::rename(&part, &path).map_err(|e| e.to_string()));
        if r.is_err() {
            let _ = std::fs::remove_file(&part);
        }
        r
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{download_to, list_of};

    #[test]
    fn a_links_list() {
        assert_eq!(list_of("https://www.youtube.com/playlist?list=LL").as_deref(), Some("LL"));
        assert_eq!(list_of("https://music.youtube.com/watch?v=abc&list=LM").as_deref(), Some("LM"));
        assert_eq!(list_of("https://youtu.be/abc"), None);
    }
    use std::io::{Read, Write};

    /// Serves one response, `head` then `body`, and hangs up.
    fn serve(head: &'static str, body: &'static [u8]) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf);
            let _ = s.write_all(head.as_bytes());
            let _ = s.write_all(body);
        });
        format!("http://{addr}/")
    }

    #[test]
    fn a_cut_download_leaves_nothing_and_a_whole_one_lands() {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let dir = std::env::temp_dir().join(format!("musa-capture-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("song.mp3");
        let part = dir.join("song.mp3.part");

        let url = serve("HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n", b"0123456789");
        let r = rt.block_on(async { download_to(reqwest::get(url).await.unwrap(), &path).await });
        assert!(r.is_err());
        assert!(!path.exists() && !part.exists());

        let url = serve("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n", b"0123456789");
        let r = rt.block_on(async { download_to(reqwest::get(url).await.unwrap(), &path).await });
        assert_eq!(r, Ok(()));
        assert_eq!(std::fs::read(&path).unwrap(), b"0123456789");
        assert!(!part.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
