//! The admin pages: an overview, the users and their devices, every job, the
//! files on disk (with the maintenance tasks) and the server's health.

use crate::app::App;
use crate::model::Job;
use crate::player::cmd::PlayerCmd;
use crate::*;
use serde::Deserialize;
use serde_json::Value;
use slint::{ComponentHandle, Image, ModelRc, SharedString, VecModel};
use std::rc::Rc;
use std::time::Duration;

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Overview {
    users: i64,
    tracks: i64,
    storage_bytes: i64,
    plays: i64,
    active_jobs: i64,
    playlists: i64,
    schema_version: i64,
    yt_dlp_version: String,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct User {
    user_id: String,
    username: String,
    role: String,
    last_seen_at: Option<String>,
    library_count: i64,
    play_count: i64,
    avatar_url: Option<String>,
}

/// A signed-in device and the app version it last reported.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Device {
    username: String,
    /// web, android, ios or desktop; none when it never said
    platform: Option<String>,
    variant: Option<String>,
    version: Option<String>,
    last_seen_at: String,
}

/// The newest release of each app, when the server knows it.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Latest {
    desktop: Option<String>,
    mobile: Option<String>,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Devices {
    devices: Vec<Device>,
    latest: Latest,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct DiskTrack {
    video_id: String,
    codec: String,
    bitrate: String,
    title: Option<String>,
    artist: Option<String>,
    duration_sec: Option<f64>,
    file_size: Option<i64>,
    owner_count: i64,
    playlist_count: i64,
    file_exists: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Expiry {
    expired_count: i64,
    days_remaining: Option<i64>,
}

/// Listings YouTube turned away without cookies, asked again with them,
/// since the server started; when the last one was (seconds since the epoch).
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Fallbacks {
    count: i64,
    last_at: Option<f64>,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Cookies {
    configured: bool,
    source: String,
    error: Option<String>,
    expiry: Option<Expiry>,
    listing_fallbacks: Option<Fallbacks>,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Extraction {
    ok: Option<bool>,
    error: Option<String>,
    checked_at: f64,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Db {
    path: String,
    size_bytes: i64,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Disk {
    path: String,
    used_bytes: i64,
    total_bytes: i64,
    free_bytes: i64,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct System {
    yt_dlp_version: String,
    cookies: Cookies,
    extraction: Extraction,
    db: Db,
    library: Disk,
}

#[derive(Default)]
pub struct AdminState {
    tab: String,
    sort: String,
    gen: u64,
    loading: bool,
    error: String,
    overview: Option<Overview>,
    users: Vec<User>,
    devices: Option<Devices>,
    jobs: Vec<Job>,
    tracks: Vec<DiskTrack>,
    system: Option<System>,
    deleting: bool,
    /// Each maintenance task: running, and its last (updated, scanned)
    maint: [(bool, Option<(i64, i64)>); 3],
    timer: Option<slint::Timer>,
}

const MAINT: [(&str, &str); 3] = [
    // as the web: the artists tidied or fetched again aren't put back as the
    // file's tags have them
    ("/api/admin/tracks/backfill-metadata?only_missing=true", "admin.backfill"),
    ("/api/admin/tracks/normalize-artists", "admin.tidyArtists"),
    ("/api/admin/tracks/refetch-artists", "admin.refetchArtists"),
];

fn bytes(n: Option<i64>) -> String {
    let Some(b) = n else { return "—".into() };
    if b < 1024 {
        return format!("{b} B");
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut v = b as f64 / 1024.0;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if v >= 100.0 { format!("{v:.0} {}", units[i]) } else { format!("{v:.1} {}", units[i]) }
}

/// Behind the newest release of its own app. The web build has none.
fn outdated(d: &Device, latest: &Latest) -> bool {
    let newest = match d.platform.as_deref() {
        Some("desktop") => latest.desktop.as_deref(),
        Some("android" | "ios") => latest.mobile.as_deref(),
        _ => None,
    };
    match (newest, d.version.as_deref()) {
        (Some(n), Some(v)) => v != "dev" && crate::update::newer(n, v),
        _ => false,
    }
}

/// Where the server read its cookies from, by the setting's own name: the
/// API sends a bare English word. None when it has none.
fn cookie_source(source: &str) -> Option<&str> {
    match source {
        "none" | "" => None,
        "data" => Some("YT_COOKIES_DATA"),
        "file" => Some("YT_COOKIES_FILE"),
        "repo" => Some("cookies.txt"),
        other => Some(other),
    }
}

/// Roughly how wide a text is: `em` is the font's average advance.
fn text_px(s: &str, size: f32, em: f32) -> f32 {
    s.chars().count() as f32 * size * em
}

fn info(label: String, value: String, tone: &str) -> Info {
    Info { label: label.into(), value: value.into(), tone: tone.into() }
}

/// ISO 8601 (UTC) of seconds since the epoch.
fn iso_of(secs: i64) -> String {
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// How many, and when the last was.
fn fallbacks_text(f: &Fallbacks, lang: &str) -> String {
    let n = fmt::number(lang, f.count);
    match f.last_at.filter(|_| f.count > 0) {
        Some(at) => format!("{n} · {}", fmt::relative(lang, &iso_of(at as i64))),
        None => n,
    }
}

impl App {
    pub fn wire_admin(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Adm>();
        let weak = Rc::downgrade(self);
        g.on_pick_tab(move |t| {
            if let Some(app) = weak.upgrade() {
                app.admin.borrow_mut().tab = t.to_string();
                app.admin_reload();
            }
        });
        let weak = Rc::downgrade(self);
        g.on_pick_sort(move |s| {
            if let Some(app) = weak.upgrade() {
                app.admin.borrow_mut().sort = s.to_string();
                app.admin_reload();
            }
        });
        let weak = Rc::downgrade(self);
        g.on_run(move |i| {
            let Some(app) = weak.upgrade() else { return };
            let Some((path, _)) = MAINT.get(i as usize) else { return };
            let i = i as usize;
            app.admin.borrow_mut().maint[i].0 = true;
            app.admin_render();
            let api = app.api();
            app.fetch(async move { api.call(reqwest::Method::POST, path, None).await }, move |app, r| {
                app.admin.borrow_mut().maint[i].0 = false;
                match r {
                    Ok(v) => {
                        let n = |k: &str| v.get(k).and_then(Value::as_i64).unwrap_or(0);
                        app.admin.borrow_mut().maint[i].1 = Some((n("updated"), n("scanned")));
                        app.admin_reload();
                    }
                    Err(e) => {
                        app.toast_error(&app.error_text(&e));
                        app.admin_render();
                    }
                }
            });
        });
        let weak = Rc::downgrade(self);
        g.on_delete(move |i, force| {
            let Some(app) = weak.upgrade() else { return };
            let Some(t) = app.admin.borrow().tracks.get(i as usize).cloned() else { return };
            app.admin.borrow_mut().deleting = true;
            app.admin_render();
            let api = app.api();
            let path = format!(
                "/api/admin/tracks/{}/{}/{}{}",
                api::enc(&t.video_id),
                api::enc(&t.codec),
                api::enc(&t.bitrate),
                if force { "?force=true" } else { "" }
            );
            app.fetch(async move { api.call(reqwest::Method::DELETE, &path, None).await }, move |app, r| {
                app.admin.borrow_mut().deleting = false;
                match r {
                    Ok(_) => {
                        app.drop_track(&t.video_id, &t.codec, &t.bitrate);
                        app.refresh_library();
                        app.refresh_lists();
                        app.admin_reload();
                    }
                    Err(e) => {
                        app.toast_error(&app.error_text(&e));
                        app.admin_render();
                    }
                }
            });
        });
        for (kind, method, suffix) in [("cancel", reqwest::Method::POST, "/cancel"), ("retry", reqwest::Method::POST, "/retry"), ("delete", reqwest::Method::DELETE, "")] {
            let weak = Rc::downgrade(self);
            let act = move |i: i32| {
                let Some(app) = weak.upgrade() else { return };
                let Some(id) = app.admin.borrow().jobs.get(i as usize).map(|j| j.id.clone()) else { return };
                let api = app.api();
                let path = format!("/api/jobs/{}{suffix}", api::enc(&id));
                let method = method.clone();
                app.fetch(async move { api.call(method, &path, None).await }, move |app, r| {
                    if let Err(e) = r {
                        app.job_failed(kind, &e);
                    }
                    app.admin_reload();
                    app.poll_jobs();
                });
            };
            match kind {
                "cancel" => g.on_job_cancel(act),
                "retry" => g.on_job_retry(act),
                _ => g.on_job_delete(act),
            }
        }
        let weak = Rc::downgrade(self);
        g.on_job_play(move |i| {
            let Some(app) = weak.upgrade() else { return };
            let job = app.admin.borrow().jobs.get(i as usize).cloned();
            if let Some(t) = job.and_then(|j| app.job_landed(&j)) {
                app.player_cmd(PlayerCmd::load(vec![t], 0, String::new(), None));
            }
        });
    }

    pub fn load_admin(self: &Rc<Self>) {
        {
            let mut s = self.admin.borrow_mut();
            if s.tab.is_empty() {
                s.tab = "overview".into();
            }
            if s.sort.is_empty() {
                s.sort = "largest".into();
            }
        }
        self.admin_reload();
    }

    /// Fetch the open tab again.
    pub fn admin_reload(self: &Rc<Self>) {
        let (tab, sort, gen, has) = {
            let mut s = self.admin.borrow_mut();
            s.gen += 1;
            let has = match s.tab.as_str() {
                "overview" => s.overview.is_some(),
                "devices" => s.devices.is_some(),
                "system" => s.system.is_some(),
                _ => false,
            };
            (s.tab.clone(), s.sort.clone(), s.gen, has)
        };
        // keep what's shown while it refreshes, like the web's placeholder data
        {
            let mut s = self.admin.borrow_mut();
            s.loading = !has && !matches!((tab.as_str(), s.users.is_empty(), s.jobs.is_empty(), s.tracks.is_empty()), ("users", false, _, _) | ("jobs", _, false, _) | ("storage", _, _, false));
            s.error.clear();
        }
        self.admin_render();
        self.admin_watch_jobs();
        let api = self.api();
        let path = match tab.as_str() {
            "users" => "/api/admin/users".to_string(),
            "devices" => "/api/admin/devices".to_string(),
            "jobs" => "/api/admin/jobs?limit=200".to_string(),
            "storage" => format!("/api/admin/tracks?sort={sort}&limit=200"),
            "system" => "/api/admin/system".to_string(),
            _ => "/api/admin/overview".to_string(),
        };
        self.fetch(async move { api.get::<Value>(&path).await }, move |app, r| {
            if app.admin.borrow().gen != gen {
                return;
            }
            {
                let mut s = app.admin.borrow_mut();
                s.loading = false;
                match r {
                    Ok(v) => match tab.as_str() {
                        "users" => s.users = serde_json::from_value(v["users"].clone()).unwrap_or_default(),
                        "devices" => s.devices = serde_json::from_value(v).ok(),
                        "jobs" => s.jobs = serde_json::from_value(v["jobs"].clone()).unwrap_or_default(),
                        "storage" => s.tracks = serde_json::from_value(v["tracks"].clone()).unwrap_or_default(),
                        "system" => s.system = serde_json::from_value(v).ok(),
                        _ => s.overview = serde_json::from_value(v).ok(),
                    },
                    Err(e) => s.error = app.error_text(&e),
                }
            }
            if tab == "jobs" {
                let active = app.admin.borrow().jobs.iter().filter(|j| j.active()).map(|j| j.id.clone()).collect();
                app.jobs_follow_ids(active);
            }
            app.admin_render();
        });
    }

    /// The jobs tab refetches every 5 s while it's open.
    fn admin_watch_jobs(self: &Rc<Self>) {
        if self.admin.borrow().tab != "jobs" {
            self.admin.borrow_mut().timer = None;
            self.jobs_hang_up();
            return;
        }
        if self.admin.borrow().timer.is_some() {
            return;
        }
        let timer = slint::Timer::default();
        let weak = Rc::downgrade(self);
        timer.start(slint::TimerMode::Repeated, Duration::from_secs(5), move || {
            let Some(app) = weak.upgrade() else { return };
            if app.current().page == "admin" && app.admin.borrow().tab == "jobs" {
                app.admin_reload();
            } else {
                app.admin.borrow_mut().timer = None;
                app.jobs_hang_up();
            }
        });
        self.admin.borrow_mut().timer = Some(timer);
    }

    pub fn admin_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Adm>();
        let lang = self.lang();
        let num = |n: i64| fmt::number(&lang, n);
        let s = self.admin.borrow();
        g.set_tab(s.tab.clone().into());
        g.set_sort(s.sort.clone().into());
        g.set_loading(s.loading);
        g.set_error(s.error.clone().into());
        g.set_deleting(s.deleting);

        if let Some(o) = &s.overview {
            let stats = vec![
                AdmStat { value: num(o.users).into(), label: self.t("admin.stat.users").into(), alert: false },
                AdmStat { value: num(o.tracks).into(), label: self.t("admin.stat.tracks").into(), alert: false },
                AdmStat { value: bytes(Some(o.storage_bytes)).into(), label: self.t("admin.stat.storage").into(), alert: false },
                AdmStat { value: num(o.plays).into(), label: self.t("admin.stat.plays").into(), alert: false },
                AdmStat { value: num(o.playlists).into(), label: self.t("admin.stat.playlists").into(), alert: false },
                AdmStat { value: num(o.active_jobs).into(), label: self.t("admin.stat.activeJobs").into(), alert: o.active_jobs > 0 },
            ];
            g.set_stats(ModelRc::new(VecModel::from(stats)));
            let rows = vec![info(self.t("admin.schema"), o.schema_version.to_string(), ""), info("yt-dlp".into(), o.yt_dlp_version.clone(), "")];
            g.set_info(ModelRc::new(VecModel::from(rows)));
        }

        let users: Vec<AdmUser> = s
            .users
            .iter()
            .map(|u| {
                let name = if u.username.is_empty() { u.user_id.clone() } else { u.username.clone() };
                let meta = [
                    Some(self.tp("admin.userLibrary", &[("n", &u.library_count.to_string())])),
                    Some(self.tp("common.plays", &[("n", &u.play_count.to_string())])),
                    u.last_seen_at.as_deref().filter(|w| !w.is_empty()).map(|w| self.tp("admin.lastSeen", &[("when", &fmt::relative(&lang, w))])),
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" · ");
                AdmUser {
                    face: crate::identicon::face(if u.username.is_empty() { &u.user_id } else { &u.username }, u.avatar_url.as_deref()),
                    name: name.into(),
                    admin: u.role == "ADMIN",
                    meta: meta.into(),
                }
            })
            .collect();
        g.set_users(ModelRc::new(VecModel::from(users)));

        if let Some(x) = &s.devices {
            let label = |d: &Device| match d.platform.as_deref() {
                Some("android") => "Android".to_string(),
                Some("ios") => "iPhone".to_string(),
                Some("desktop") => match d.variant.as_deref() {
                    Some("windows") => "Windows".to_string(),
                    Some("macos") => "macOS".to_string(),
                    Some("linux-appimage") => "Linux (AppImage)".to_string(),
                    Some("linux") => "Linux".to_string(),
                    _ => self.t("admin.device.desktop"),
                },
                Some("web") => self.t("admin.device.browser"),
                _ => self.t("admin.device.unknown"),
            };
            let rows: Vec<AdmDevice> = x
                .devices
                .iter()
                .map(|d| AdmDevice {
                    user: d.username.clone().into(),
                    device: label(d).into(),
                    known: d.platform.is_some(),
                    version: d.version.clone().unwrap_or_else(|| "—".into()).into(),
                    reported: d.version.is_some(),
                    outdated: outdated(d, &x.latest),
                    seen: fmt::relative(&lang, &d.last_seen_at).into(),
                })
                .collect();
            // the web's table gives each column its widest cell's share
            let head = |k: &str| text_px(&self.t(k), 13.0, 0.53);
            let tag = text_px(&self.t("admin.device.outdated"), 15.0, 0.48) + 12.8 + 2.0 + 8.0;
            let mut cols = [head("admin.device.user"), head("admin.device.device"), head("admin.device.version"), head("admin.device.lastSeen")];
            for r in &rows {
                cols[0] = cols[0].max(text_px(&r.user, 14.0, 0.55));
                cols[1] = cols[1].max(text_px(&r.device, 14.0, 0.53));
                cols[2] = cols[2].max(text_px(&r.version, 18.0, 0.4) + if r.outdated { tag } else { 0.0 });
                cols[3] = cols[3].max(text_px(&r.seen, 14.0, 0.53));
            }
            g.set_device_cols(ModelRc::new(VecModel::from(cols.to_vec())));
            g.set_devices(ModelRc::new(VecModel::from(rows)));
        }

        let jobs: Vec<JobItem> = s.jobs.iter().map(|j| self.job_row(j, &lang)).collect();
        g.set_jobs(ModelRc::new(VecModel::from(jobs)));

        let icons = [ui.global::<Icons>().get_tags(), ui.global::<Icons>().get_wand_2(), ui.global::<Icons>().get_sparkles()];
        let maint: Vec<Maint> = MAINT
            .iter()
            .enumerate()
            .map(|(i, (_, key))| Maint {
                icon: icons[i].clone(),
                title: self.t(key).into(),
                hint: self.t(&format!("{key}Hint")).into(),
                result: s.maint[i].1.map(|(n, total)| self.tp("admin.updatedOf", &[("n", &n.to_string()), ("total", &total.to_string())])).unwrap_or_default().into(),
                busy: s.maint[i].0,
            })
            .collect();
        g.set_maint(ModelRc::new(VecModel::from(maint)));

        let tracks: Vec<AdmTrack> = s
            .tracks
            .iter()
            .map(|t| {
                let meta = [
                    t.artist.clone().filter(|a| !a.is_empty()),
                    t.duration_sec.map(fmt::duration),
                    Some(format!("{} · {}", t.codec, t.bitrate)),
                    Some(self.tp("admin.owners", &[("n", &t.owner_count.to_string())])),
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" · ");
                AdmTrack {
                    title: t.title.clone().filter(|x| !x.is_empty()).unwrap_or_else(|| t.video_id.clone()).into(),
                    meta: meta.into(),
                    playlists: if t.playlist_count > 0 { self.tp("admin.inPlaylists", &[("n", &t.playlist_count.to_string())]) } else { String::new() }.into(),
                    missing: !t.file_exists,
                    size: bytes(t.file_size).into(),
                    in_use: t.owner_count > 0 || t.playlist_count > 0,
                }
            })
            .collect();
        g.set_tracks(ModelRc::new(VecModel::from(tracks)));

        if let Some(x) = &s.system {
            let yes_no = |v: Option<bool>, yes: &str, no: &str, unknown: &str| match v {
                None => (unknown.to_string(), "dim"),
                Some(true) => (yes.to_string(), "ok"),
                Some(false) => (no.to_string(), "bad"),
            };
            let (probe, probe_tone) = yes_no(x.extraction.ok, &self.t("admin.ok"), &self.t("admin.failing"), &self.t("admin.notChecked"));
            let extraction = SysCard {
                title: self.t("admin.extraction").into(),
                icon: Image::default(),
                rows: ModelRc::new(VecModel::from(vec![
                    info("yt-dlp".into(), x.yt_dlp_version.clone(), ""),
                    info(self.t("admin.probe"), probe, probe_tone),
                    info(self.t("admin.checked"), fmt::relative(&lang, &iso_of(x.extraction.checked_at as i64)), ""),
                ])),
                error: x.extraction.error.clone().unwrap_or_default().into(),
                note: SharedString::default(),
                bar: -1.0,
            };
            let (conf, conf_tone) = yes_no(Some(x.cookies.configured), &self.t("admin.yes"), &self.t("admin.no"), "—");
            let mut cookie_rows = vec![info(self.t("admin.configured"), conf, conf_tone), match cookie_source(&x.cookies.source) {
                Some(v) => info(self.t("admin.source"), v.into(), ""),
                None => info(self.t("admin.source"), "—".into(), "dim"),
            }];
            if let Some(e) = &x.cookies.expiry {
                let days = e.days_remaining;
                let (v, tone) = if e.expired_count > 0 || days.is_some_and(|d| d < 0) {
                    (if e.expired_count > 0 { self.tp("admin.expiredCount", &[("n", &e.expired_count.to_string())]) } else { self.t("admin.expired") }, "bad")
                } else if let Some(d) = days {
                    (self.tp("admin.daysLeft", &[("n", &d.to_string())]), if d < 14 { "warn" } else { "ok" })
                } else {
                    (self.t("admin.sessionOnly"), "dim")
                };
                cookie_rows.push(info(self.t("admin.expiry"), v, tone));
            }
            if let Some(f) = &x.cookies.listing_fallbacks {
                cookie_rows.push(info(self.t("desktop.admin.listingFallbacks"), fallbacks_text(f, &lang), if f.count > 0 { "warn" } else { "" }));
            }
            let cookies = SysCard {
                title: self.t("admin.cookies").into(),
                icon: ui.global::<Icons>().get_cookie(),
                rows: ModelRc::new(VecModel::from(cookie_rows)),
                error: x.cookies.error.clone().unwrap_or_default().into(),
                note: SharedString::default(),
                bar: -1.0,
            };
            let db = SysCard {
                title: self.t("admin.database").into(),
                icon: ui.global::<Icons>().get_database(),
                rows: ModelRc::new(VecModel::from(vec![info(self.t("admin.size"), bytes(Some(x.db.size_bytes)), "")])),
                error: SharedString::default(),
                note: x.db.path.clone().into(),
                bar: -1.0,
            };
            let used = if x.library.total_bytes > 0 { (x.library.used_bytes as f64 / x.library.total_bytes as f64).min(1.0) } else { 0.0 };
            let disk = SysCard {
                title: self.t("admin.disk").into(),
                icon: ui.global::<Icons>().get_hard_drive(),
                rows: ModelRc::new(VecModel::from(vec![
                    info(self.t("admin.used"), bytes(Some(x.library.used_bytes)), ""),
                    info(self.t("admin.free"), bytes(Some(x.library.free_bytes)), ""),
                    info(self.t("admin.total"), bytes(Some(x.library.total_bytes)), ""),
                ])),
                error: SharedString::default(),
                note: x.library.path.clone().into(),
                bar: used as f32,
            };
            g.set_system(ModelRc::new(VecModel::from(vec![extraction, cookies, db, disk])));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(platform: Option<&str>, version: Option<&str>) -> Device {
        Device { platform: platform.map(Into::into), version: version.map(Into::into), ..Default::default() }
    }

    #[test]
    fn outdated_against_its_own_app() {
        let latest = Latest { desktop: Some("1.2.0".into()), mobile: Some("2.0.1".into()) };
        assert!(outdated(&device(Some("desktop"), Some("1.1.9")), &latest));
        assert!(outdated(&device(Some("desktop"), Some("1.0.10")), &latest));
        assert!(!outdated(&device(Some("desktop"), Some("1.2.0")), &latest));
        assert!(outdated(&device(Some("android"), Some("2.0.0")), &latest));
        assert!(!outdated(&device(Some("ios"), Some("2.0.1")), &latest));
        // the web build, the dev builds and the unknown ones are never behind
        assert!(!outdated(&device(Some("web"), Some("0.0.1")), &latest));
        assert!(!outdated(&device(Some("desktop"), Some("dev")), &latest));
        assert!(!outdated(&device(Some("desktop"), None), &latest));
        assert!(!outdated(&device(None, Some("1.0.0")), &latest));
        assert!(!outdated(&device(Some("desktop"), Some("1.0.0")), &Latest::default()));
    }

    #[test]
    fn listing_fallbacks_read_as_a_count() {
        let c: Cookies = serde_json::from_str(r#"{"configured": true, "source": "file", "listing_fallbacks": {"count": 0, "last_at": null}}"#).unwrap();
        let f = c.listing_fallbacks.unwrap();
        assert_eq!(fallbacks_text(&f, "en"), "0");
        let c: Cookies = serde_json::from_str(r#"{"listing_fallbacks": {"count": 1234, "last_at": 1766400000.5}}"#).unwrap();
        let text = fallbacks_text(&c.listing_fallbacks.unwrap(), "en");
        assert!(text.starts_with("1,234 · "), "{text}");
        // a server from before says nothing of them
        assert!(serde_json::from_str::<Cookies>(r#"{"configured": false}"#).unwrap().listing_fallbacks.is_none());
    }

    #[test]
    fn backfill_leaves_the_artists_alone() {
        assert!(MAINT.iter().all(|(path, _)| !path.contains("overwrite_artist")));
        assert!(MAINT[0].0.contains("only_missing=true"));
    }

    #[test]
    fn cookie_sources_by_their_setting() {
        assert_eq!(cookie_source("data"), Some("YT_COOKIES_DATA"));
        assert_eq!(cookie_source("file"), Some("YT_COOKIES_FILE"));
        assert_eq!(cookie_source("repo"), Some("cookies.txt"));
        assert_eq!(cookie_source("none"), None);
        assert_eq!(cookie_source("other"), Some("other"));
    }
}
