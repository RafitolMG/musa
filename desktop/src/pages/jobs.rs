//! The Downloads page: every job, refetched every 5 s while it's open, and
//! the running ones followed live over their progress socket.

use crate::app::App;
use crate::model::{Job, Track};
use crate::player::cmd::PlayerCmd;
use crate::*;
use serde::Deserialize;
use serde_json::Value;
use slint::{ComponentHandle, Model, ModelRc, VecModel};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

#[derive(Deserialize, Default)]
#[serde(default)]
struct JobsResponse {
    jobs: Vec<Job>,
}

#[derive(Default, Clone)]
struct Live {
    progress: Option<f64>,
    status: Option<String>,
    track: Option<(i64, i64, String)>,
}

#[derive(Default)]
pub struct JobsState {
    jobs: Vec<Job>,
    loaded: bool,
    failed: bool,
    filter: String,
    clearing: bool,
    shown: Vec<String>,
    model: Option<Rc<VecModel<JobItem>>>,
    live: HashMap<String, Live>,
    sockets: HashMap<String, tokio::task::JoinHandle<()>>,
    timer: Option<slint::Timer>,
    fetching: bool,
    /// Jobs whose file is being fetched, or was: no second Save.
    saving: std::collections::HashSet<String>,
}

fn failed(s: &str) -> bool {
    s == "error" || s == "interrupted"
}

fn video_id_of(u: &str) -> Option<String> {
    let u = url::Url::parse(u).ok()?;
    if u.host_str()?.ends_with("youtu.be") {
        return Some(u.path().trim_start_matches('/').to_string()).filter(|s| !s.is_empty());
    }
    u.query_pairs().find(|(k, _)| k == "v").map(|(_, v)| v.to_string())
}

impl App {
    pub fn wire_jobs(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Dls>();
        let weak = Rc::downgrade(self);
        g.on_pick_filter(move |f| {
            if let Some(app) = weak.upgrade() {
                app.jobs.borrow_mut().filter = f.to_string();
                app.jobs_render();
            }
        });
        let weak = Rc::downgrade(self);
        g.on_clear(move || {
            if let Some(app) = weak.upgrade() {
                app.jobs_clear();
            }
        });
        for (kind, method, suffix) in [("cancel", reqwest::Method::POST, "/cancel"), ("retry", reqwest::Method::POST, "/retry"), ("delete", reqwest::Method::DELETE, "")] {
            let weak = Rc::downgrade(self);
            let act = move |i: i32| {
                let Some(app) = weak.upgrade() else { return };
                let Some(id) = app.jobs.borrow().shown.get(i as usize).cloned() else { return };
                let api = app.api();
                let path = format!("/api/jobs/{}{suffix}", api::enc(&id));
                let method = method.clone();
                app.fetch(async move { api.call(method, &path, None).await }, move |app, r| {
                    if let Err(e) = r {
                        app.job_failed(kind, &e);
                    }
                    app.jobs_fetch();
                    app.poll_jobs();
                });
            };
            match kind {
                "cancel" => g.on_cancel(act),
                "retry" => g.on_retry(act),
                _ => g.on_delete(act),
            }
        }
        let weak = Rc::downgrade(self);
        g.on_save(move |i| {
            let Some(app) = weak.upgrade() else { return };
            let job = { app.jobs.borrow().shown.get(i as usize).and_then(|id| app.jobs.borrow().jobs.iter().find(|j| &j.id == id).cloned()) };
            if let Some(j) = job {
                app.job_save(j);
            }
        });
        let weak = Rc::downgrade(self);
        g.on_play(move |i| {
            let Some(app) = weak.upgrade() else { return };
            let job = { app.jobs.borrow().shown.get(i as usize).and_then(|id| app.jobs.borrow().jobs.iter().find(|j| &j.id == id).cloned()) };
            if let Some(t) = job.and_then(|j| app.job_landed(&j)) {
                app.player_cmd(PlayerCmd::load(vec![t], 0, String::new(), None));
            }
        });
    }

    pub fn load_downloads(self: &Rc<Self>) {
        {
            let mut s = self.jobs.borrow_mut();
            if s.filter.is_empty() {
                s.filter = "all".into();
            }
        }
        self.jobs_render();
        self.jobs_fetch();
        if self.jobs.borrow().timer.is_none() {
            let timer = slint::Timer::default();
            let weak = Rc::downgrade(self);
            timer.start(slint::TimerMode::Repeated, Duration::from_secs(5), move || {
                let Some(app) = weak.upgrade() else { return };
                if app.current().page == "downloads" {
                    app.jobs_fetch();
                } else {
                    app.jobs_leave();
                }
            });
            self.jobs.borrow_mut().timer = Some(timer);
        }
    }

    /// Off the page: no refetching, no sockets.
    fn jobs_leave(&self) {
        let mut s = self.jobs.borrow_mut();
        s.timer = None;
        for (_, h) in s.sockets.drain() {
            h.abort();
        }
        s.live.clear();
    }

    fn jobs_fetch(self: &Rc<Self>) {
        if self.jobs.borrow().fetching {
            return;
        }
        self.jobs.borrow_mut().fetching = true;
        let api = self.api();
        self.fetch(async move { api.get::<JobsResponse>("/api/jobs").await }, |app, r| {
            {
                let mut s = app.jobs.borrow_mut();
                s.fetching = false;
                match r {
                    Ok(r) => {
                        s.jobs = r.jobs;
                        s.loaded = true;
                        s.failed = false;
                    }
                    Err(_) => s.failed = true,
                }
            }
            if app.current().page != "downloads" {
                return;
            }
            app.jobs_follow();
            app.jobs_render();
        });
    }

    /// The list polled while downloads run, for the page if it's open.
    pub fn jobs_feed(self: &Rc<Self>, jobs: &[Job]) {
        if self.current().page != "downloads" {
            return;
        }
        {
            let mut s = self.jobs.borrow_mut();
            s.jobs = jobs.to_vec();
            s.loaded = true;
            s.failed = false;
        }
        self.jobs_follow();
        self.jobs_render();
    }

    /// A socket for each running job, and none for the rest.
    fn jobs_follow(self: &Rc<Self>) {
        let active: Vec<String> = self.jobs.borrow().jobs.iter().filter(|j| j.active()).map(|j| j.id.clone()).collect();
        self.jobs_follow_ids(active);
    }

    /// Follow these running jobs live (the Downloads page or the admin's).
    pub fn jobs_follow_ids(self: &Rc<Self>, active: Vec<String>) {
        {
            let mut s = self.jobs.borrow_mut();
            let gone: Vec<String> = s.sockets.keys().filter(|k| !active.contains(k)).cloned().collect();
            for k in gone {
                if let Some(h) = s.sockets.remove(&k) {
                    h.abort();
                }
                s.live.remove(&k);
            }
        }
        for id in active {
            if self.jobs.borrow().sockets.contains_key(&id) {
                continue;
            }
            let (task, mut rx) = self.job_socket(&id);
            self.jobs.borrow_mut().sockets.insert(id.clone(), task);
            let weak = Rc::downgrade(self);
            let _ = slint::spawn_local(async move {
                while let Some(ev) = rx.recv().await {
                    let Some(app) = weak.upgrade() else { return };
                    if app.jobs_event(&id, &ev) {
                        if app.current().page == "admin" {
                            app.admin_reload();
                        } else {
                            app.jobs_fetch();
                        }
                        app.poll_jobs();
                    }
                }
            });
        }
    }

    /// One live event; true when the job has ended.
    fn jobs_event(self: &Rc<Self>, id: &str, ev: &Value) -> bool {
        let kind = ev.get("type").and_then(Value::as_str).unwrap_or_default();
        let mut end = false;
        {
            let mut s = self.jobs.borrow_mut();
            if !s.sockets.contains_key(id) {
                return false;
            }
            let live = s.live.entry(id.to_string()).or_default();
            match kind {
                "snapshot" => {
                    live.progress = ev["job"].get("progress_pct").and_then(Value::as_f64);
                    live.status = ev["job"].get("status").and_then(Value::as_str).map(str::to_string);
                }
                "progress" => live.progress = ev.get("value").and_then(Value::as_f64),
                "status" => live.status = ev.get("value").and_then(Value::as_str).map(str::to_string),
                "track" => {
                    let n = |k: &str| ev.get(k).and_then(Value::as_i64).unwrap_or(0);
                    live.track = Some((n("index"), n("total"), ev.get("title").and_then(Value::as_str).unwrap_or_default().to_string()));
                }
                "done" | "error" | "cancelled" => {
                    live.status = Some(kind.to_string());
                    end = true;
                }
                _ => return false,
            }
        }
        if self.current().page == "admin" {
            self.admin_render();
        } else {
            self.jobs_render();
        }
        end
    }

    /// The job's file, from the server to where the person picks, as when
    /// the download ended with its page open; a video goes into the saved
    /// ones.
    fn job_save(self: &Rc<Self>, j: Job) {
        if j.file_name.is_empty() || !self.jobs.borrow_mut().saving.insert(j.id.clone()) {
            return;
        }
        self.jobs_render();
        let meta = video_id_of(&j.url).filter(|_| !j.resolution.is_empty()).map(|video_id| crate::pages::videos::VideoMeta {
            video_id,
            title: j.title.clone(),
            channel: j.uploader.clone(),
            thumbnail: j.thumbnail_url.clone(),
            duration_sec: j.duration_sec,
        });
        let id = j.id.clone();
        self.fetch(crate::pages::capture::save_job_file(self.api(), j.id, j.file_name), move |app, r| {
            match r {
                Ok(Some(path)) => match meta {
                    Some(meta) => app.video_saved(meta, &path),
                    None => app.toast_saved(&path),
                },
                // the dialog closed: it can be asked for again
                Ok(None) => {
                    app.jobs.borrow_mut().saving.remove(&id);
                }
                Err(e) => {
                    app.jobs.borrow_mut().saving.remove(&id);
                    app.toast_error(&format!("{}: {}", app.t("capture.saveFailed"), e.message));
                }
            }
            app.jobs_render();
        });
    }

    /// A cancel, retry or delete that didn't go. Retrying what was already
    /// retried (a second tap, another device) is no error: the refetch just
    /// takes its Retry away.
    pub fn job_failed(self: &Rc<Self>, kind: &str, e: &api::ApiError) {
        if kind == "retry" && e.status == 409 && e.message.contains("already retried") {
            return;
        }
        self.toast_error(&self.error_text(e));
    }

    /// The live state of a job, for the admin's rows.
    pub fn job_row(&self, j: &Job, lang: &str) -> JobItem {
        let s = self.jobs.borrow();
        self.job_item(j, s.live.get(&j.id), lang, true)
    }

    /// Hang up every job socket unless the Downloads page still wants them.
    pub fn jobs_hang_up(&self) {
        if self.current().page == "downloads" {
            return;
        }
        let mut s = self.jobs.borrow_mut();
        for (_, h) in s.sockets.drain() {
            h.abort();
        }
        s.live.clear();
    }

    pub fn job_landed(&self, j: &Job) -> Option<Track> {
        if j.is_playlist || j.status != "done" {
            return None;
        }
        let id = video_id_of(&j.url)?;
        self.library.borrow().iter().flatten().find(|t| t.video_id == id).cloned()
    }

    fn job_item(&self, j: &Job, live: Option<&Live>, lang: &str, owner: bool) -> JobItem {
        let status = live.and_then(|l| l.status.clone()).unwrap_or_else(|| j.status.clone());
        let pct = live.and_then(|l| l.progress).unwrap_or(j.progress_pct);
        let key = match status.as_str() {
            "downloading" | "merging" | "transcoding" => "running",
            s => s,
        };
        let active = j.active();
        let landed = self.job_landed(j);
        let title = [&j.title, &j.playlist_title, &j.url].into_iter().find(|s| !s.is_empty()).cloned().unwrap_or_default();
        let fmt_code = if j.resolution.is_empty() { j.format_code.clone() } else { j.resolution.clone() };
        let meta: Vec<String> = [
            if j.is_playlist { self.tp("downloads.playlistOf", &[("n", &j.playlist_count.unwrap_or(0).to_string())]) } else { j.uploader.clone() },
            fmt_code,
            if owner { j.owner_id.clone() } else { String::new() },
            fmt::relative(lang, &j.created_at),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
        JobItem {
            id: j.id.clone().into(),
            thumb: landed.as_ref().filter(|_| j.resolution.is_empty()).map(|t| t.thumbnail_url.clone()).unwrap_or_else(|| j.thumbnail_url.clone()).into(),
            video: !j.resolution.is_empty(),
            status: key.into(),
            status_text: self.t(&format!("downloads.status.{key}")).into(),
            playlist: j.is_playlist,
            title: title.into(),
            meta: meta.join(" · ").into(),
            active,
            pct: pct as f32,
            track: live.and_then(|l| l.track.as_ref()).map(|(i, n, t)| format!("{i}/{n} · {t}")).unwrap_or_default().into(),
            error: if status == "error" { j.error_message.clone() } else { String::new() }.into(),
            can_play: landed.is_some(),
            can_retry: status != "done" && j.retried_as.is_none(),
            can_save: !active && !j.file_name.is_empty() && !self.jobs.borrow().saving.contains(&j.id),
        }
    }

    pub fn jobs_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Dls>();
        let lang = self.lang();
        let s = self.jobs.borrow();
        let list = &s.jobs;
        let active = list.iter().filter(|j| j.active()).count();
        let done = list.iter().filter(|j| j.status == "done").count();
        let failed_n = list.iter().filter(|j| failed(&j.status)).count();
        let shown: Vec<&Job> = list
            .iter()
            .filter(|j| match s.filter.as_str() {
                "active" => j.active(),
                "done" => j.status == "done",
                "failed" => failed(&j.status),
                _ => true,
            })
            .collect();
        g.set_filter(s.filter.clone().into());
        g.set_loading(!s.loaded && !s.failed);
        g.set_error(if s.failed && list.is_empty() { self.t("common.loadError") } else { String::new() }.into());
        g.set_active_count(active as i32);
        g.set_failed_count(failed_n as i32);
        g.set_can_clear(done > 0);
        g.set_clearing(s.clearing);
        // no hint under "No hay descargas": the Buscar button says it
        let (notice, hint, search) = if !s.loaded || !shown.is_empty() {
            (String::new(), String::new(), false)
        } else if !list.is_empty() && s.filter != "all" {
            let k = match s.filter.as_str() {
                "active" => "downloads.noneActive",
                "done" => "downloads.noneDone",
                _ => "downloads.noneFailed",
            };
            (self.t(k), String::new(), false)
        } else {
            (self.t("downloads.empty"), String::new(), true)
        };
        g.set_notice(notice.into());
        g.set_notice_hint(hint.into());
        g.set_notice_search(search);

        let items: Vec<JobItem> = shown.iter().map(|j| self.job_item(j, s.live.get(&j.id), &lang, false)).collect();
        let ids: Vec<String> = shown.iter().map(|j| j.id.clone()).collect();
        let same = s.shown == ids && s.model.is_some();
        let model = s.model.clone();
        drop(s);
        // same rows: update in place so the covers don't blink
        if same {
            let m = model.unwrap();
            for (i, it) in items.into_iter().enumerate() {
                if m.row_data(i).as_ref() != Some(&it) {
                    m.set_row_data(i, it);
                }
            }
        } else {
            let m = Rc::new(VecModel::from(items));
            g.set_jobs(ModelRc::from(m.clone()));
            let mut s = self.jobs.borrow_mut();
            s.model = Some(m);
            s.shown = ids;
        }
    }

    fn jobs_clear(self: &Rc<Self>) {
        let ids: Vec<String> = self.jobs.borrow().jobs.iter().filter(|j| j.status == "done" || j.status == "cancelled").map(|j| j.id.clone()).collect();
        self.jobs.borrow_mut().clearing = true;
        self.jobs_render();
        let api = self.api();
        self.fetch(
            async move {
                for id in ids {
                    api.call(reqwest::Method::DELETE, &format!("/api/jobs/{}", api::enc(&id)), None).await?;
                }
                Ok(())
            },
            |app, r| {
                app.jobs.borrow_mut().clearing = false;
                if r.is_err() {
                    app.toast_error(&app.t("common.error"));
                }
                app.jobs_fetch();
            },
        );
    }
}
