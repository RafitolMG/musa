//! New versions of the app (docs/app-updates.md). The server says which one
//! is current; the file itself only ever comes from the repo's releases, and
//! has to match the sha256 GitHub keeps for it: without one it isn't
//! installed.

mod install;

use crate::app::App;
use crate::*;
use install::Kind;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use slint::ComponentHandle;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;
use url::Url;

/// The app's releases: in musa-releases once the code repo goes private, in
/// the code repo until then, by its name now and the one it had before
/// (GitHub redirects the old links, and the server may still hand them out).
const RELEASES: [&str; 3] = [
    "https://github.com/RafitolMG/musa-releases/releases/download/",
    "https://github.com/RafitolMG/musa/releases/download/",
    "https://github.com/RafitolMG/ytDownloader/releases/download/",
];
/// Where an install that can't replace itself sends you for the new one.
const PAGE: &str = "https://musa.rafitolmg.dev/app";
/// Once the first screen has had its requests.
const FIRST: Duration = Duration::from_secs(20);
const EVERY: Duration = Duration::from_secs(6 * 3600);
/// A download that stalls this long gives up instead of holding the updater.
const STALL: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct Releases {
    #[serde(default)]
    desktop: Option<Release>,
}

#[derive(Deserialize, Clone, Debug)]
struct Release {
    version: String,
    #[serde(default)]
    files: HashMap<String, Asset>,
}

#[derive(Deserialize, Clone, Debug)]
struct Asset {
    url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha256: Option<String>,
}

/// What went wrong; the details go to the log.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Fail {
    Offline,
    Server,
    Invalid,
    Mismatch,
    Disk,
}

#[derive(Clone, PartialEq, Debug, Default)]
enum Stage {
    /// Not asked yet.
    #[default]
    Unknown,
    Latest,
    CheckFailed(Fail),
    /// Newer than this one, and this install can't get it by itself.
    Out(String),
    Downloading(String),
    /// The installer or the .dmg, on disk and checked.
    Ready(String, PathBuf),
    /// The AppImage, already replaced: the next start is the new version.
    Swapped(String),
    Failed(String, Fail),
}

impl Stage {
    fn version(&self) -> Option<&str> {
        match self {
            Stage::Out(v) | Stage::Downloading(v) | Stage::Ready(v, _) | Stage::Swapped(v) | Stage::Failed(v, _) => Some(v),
            _ => None,
        }
    }
}

#[derive(Default)]
pub struct UpdateState {
    stage: Stage,
    checking: bool,
    /// "Check for updates" was pressed: say how it went.
    asked: bool,
    timer: Option<slint::Timer>,
}

/// `X.Y.Z`, compared as numbers.
fn version(s: &str) -> Option<[u64; 3]> {
    let mut parts = s.split('.').map(|p| p.parse::<u64>().ok());
    let v = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(v)
}

pub(crate) fn newer(remote: &str, current: &str) -> bool {
    matches!((version(remote), version(current)), (Some(r), Some(c)) if r > c)
}

/// The version as the server takes it: digits only, `X.Y.Z`, or "dev".
/// Not `version()`, which lets a `+1` through.
fn plain(v: &str) -> &str {
    let parts: Vec<&str> = v.split('.').collect();
    let ok = parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    if ok { v } else { "dev" }
}

/// Only files from the repo's releases: a server that's been tampered with
/// can't make the app run anything else. Parsed first, so `..` and the like
/// can't climb out of the prefix.
fn allowed(url: &str) -> Option<Url> {
    let url = Url::parse(url).ok()?;
    #[cfg(debug_assertions)]
    if std::env::var_os("YTDL_UPDATE_ANY_URL").is_some() {
        return Some(url);
    }
    RELEASES.iter().any(|p| url.as_str().starts_with(p)).then_some(url)
}

/// The file this kind of install would update from, if the release has it.
fn pick(r: &Release, kind: Kind) -> Option<(Asset, Url)> {
    let asset = r.files.get(kind.asset()?)?;
    Some((asset.clone(), allowed(&asset.url)?))
}

/// Has a sum to check the download against.
fn checkable(asset: &Asset) -> bool {
    asset.sha256.as_deref().is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn parse(body: &str) -> Option<Option<Release>> {
    serde_json::from_str::<Releases>(body).ok().map(|r| r.desktop)
}

fn sum_ok(asset: &Asset, sum: &str) -> bool {
    asset.sha256.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(sum))
}

/// The last answer, so the server can say "same as before" with a 304.
#[derive(Serialize, Deserialize)]
struct Cached {
    etag: String,
    body: String,
}

fn cache_path() -> Option<PathBuf> {
    let name = if std::env::var("YTDL_URL").is_ok() { "release.dev.json" } else { "release.json" };
    Some(dirs::data_dir()?.join("ytdl").join(name))
}

async fn check(http: reqwest::Client, url: String) -> Result<Option<Release>, Fail> {
    let path = cache_path();
    let cached: Option<Cached> = path.as_ref().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok());
    let mut req = http.get(&url).timeout(Duration::from_secs(30));
    if let Some(c) = cached.as_ref().filter(|c| !c.etag.is_empty()) {
        req = req.header(reqwest::header::IF_NONE_MATCH, c.etag.as_str());
    }
    let res = req.send().await.map_err(|e| {
        eprintln!("update check: {e}");
        Fail::Offline
    })?;
    let status = res.status();
    if status == reqwest::StatusCode::NOT_MODIFIED {
        return cached.and_then(|c| parse(&c.body)).ok_or(Fail::Invalid);
    }
    if !status.is_success() {
        eprintln!("update check: {status}");
        return Err(Fail::Server);
    }
    let etag = res.headers().get(reqwest::header::ETAG).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let body = res.text().await.map_err(|e| {
        eprintln!("update check: {e}");
        Fail::Offline
    })?;
    let release = parse(&body).ok_or(Fail::Invalid)?;
    if let (Some(p), Ok(bytes)) = (path, serde_json::to_vec(&Cached { etag, body })) {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(p, bytes);
    }
    Ok(release)
}

/// A download an earlier run left, still whole.
fn intact(path: &Path, asset: &Asset) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else { return false };
    let mut hash = Sha256::new();
    match std::io::copy(&mut file, &mut hash) {
        Ok(n) => (asset.size == 0 || n == asset.size) && sum_ok(asset, &format!("{:x}", hash.finalize())),
        Err(_) => false,
    }
}

async fn download(http: reqwest::Client, url: Url, asset: Asset, kind: Kind, version: String, progress: impl Fn(i32)) -> Result<PathBuf, Fail> {
    let (part, dest) = install::paths(kind, &version).ok_or(Fail::Disk)?;
    if kind != Kind::AppImage {
        install::tidy(Some(&version));
        if intact(&dest, &asset) {
            return Ok(dest);
        }
    }
    let got = fetch_to(&http, url, &asset, &part, progress).await;
    let placed = match got {
        Ok(()) => {
            // the AppImage is started once to see it runs: off the network threads
            let (p, d) = (part.clone(), dest.clone());
            let placed = tokio::task::spawn_blocking(move || install::place(kind, &p, &d, &version)).await;
            match placed.unwrap_or_else(|e| Err(std::io::Error::other(e.to_string()))) {
                Ok(()) => Ok(()),
                Err(e) => {
                    eprintln!("update: {}: {e}", dest.display());
                    Err(if e.kind() == std::io::ErrorKind::InvalidData { Fail::Invalid } else { Fail::Disk })
                }
            }
        }
        Err(e) => Err(e),
    };
    if placed.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    placed.map(|_| dest)
}

async fn fetch_to(http: &reqwest::Client, url: Url, asset: &Asset, part: &Path, progress: impl Fn(i32)) -> Result<(), Fail> {
    let net = |e: &dyn std::fmt::Display| {
        eprintln!("update download: {e}");
        Fail::Offline
    };
    let disk = |e: std::io::Error| {
        eprintln!("update download: {}: {e}", part.display());
        Fail::Disk
    };
    // first, so a folder it can't write to doesn't cost a download
    if let Some(dir) = part.parent() {
        std::fs::create_dir_all(dir).map_err(disk)?;
    }
    let mut file = std::fs::File::create(part).map_err(disk)?;
    let mut res = match tokio::time::timeout(STALL, http.get(url).send()).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => return Err(net(&e)),
        Err(e) => return Err(net(&e)),
    };
    if !res.status().is_success() {
        eprintln!("update download: {}", res.status());
        return Err(Fail::Server);
    }
    let total = if asset.size > 0 { asset.size } else { res.content_length().unwrap_or(0) };
    let mut hash = Sha256::new();
    let mut done = 0u64;
    let mut shown = -1;
    loop {
        let chunk = match tokio::time::timeout(STALL, res.chunk()).await {
            Ok(Ok(Some(c))) => c,
            Ok(Ok(None)) => break,
            Ok(Err(e)) => return Err(net(&e)),
            Err(e) => return Err(net(&e)),
        };
        hash.update(&chunk);
        file.write_all(&chunk).map_err(disk)?;
        done += chunk.len() as u64;
        if total > 0 {
            let pct = (done * 100 / total).min(100) as i32;
            if pct != shown {
                shown = pct;
                progress(pct);
            }
        }
    }
    // on disk before it's renamed over the old one
    file.sync_all().map_err(disk)?;
    let sum = format!("{:x}", hash.finalize());
    if (asset.size > 0 && done != asset.size) || !sum_ok(asset, &sum) {
        eprintln!("update download: got {done} bytes, sha256 {sum}; expected {} bytes, {:?}", asset.size, asset.sha256);
        return Err(Fail::Mismatch);
    }
    Ok(())
}

pub use install::{after_swap, swap_ok};

impl App {
    pub fn wire_update(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Upd>();
        g.set_kind(Kind::here().name().into());
        let app = Rc::downgrade(self);
        g.on_check(move || {
            if let Some(app) = app.upgrade() {
                app.update_check(true);
            }
        });
        let app = Rc::downgrade(self);
        g.on_act(move || {
            if let Some(app) = app.upgrade() {
                app.update_act();
            }
        });
        let app = Rc::downgrade(self);
        g.on_dismiss(move || {
            if let Some(app) = app.upgrade() {
                app.update_dismiss();
            }
        });
        self.update_later(FIRST);
    }

    /// Tells the server which version runs here, for the admin panel's list
    /// of devices. Once a session works: at startup or after a login. Nothing
    /// is said to the user if it fails, and it isn't tried again.
    pub fn report_version(&self) {
        let api = self.api();
        let version = plain(env!("CARGO_PKG_VERSION"));
        let variant = Kind::here().variant();
        rt().spawn(async move {
            if let Err(e) = api.report_client(version, variant).await {
                eprintln!("version report: {e}");
            }
        });
    }

    fn update_later(self: &Rc<Self>, after: Duration) {
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, after, move || {
            if let Some(app) = app.upgrade() {
                app.update_check(false);
            }
        });
        self.update.borrow_mut().timer = Some(timer);
    }

    fn update_check(self: &Rc<Self>, asked: bool) {
        {
            let mut u = self.update.borrow_mut();
            u.asked |= asked;
            if u.checking {
                return;
            }
            u.checking = true;
        }
        self.update_render();
        let api = self.api();
        let url = api.url("/api/app/releases");
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let r = rt().spawn(check(api.http, url)).await.unwrap_or(Err(Fail::Offline));
            let asked = {
                let mut u = app.update.borrow_mut();
                u.checking = false;
                std::mem::take(&mut u.asked)
            };
            app.update_later(EVERY);
            match r {
                Ok(release) => app.update_found(release, asked),
                Err(e) => {
                    {
                        let mut u = app.update.borrow_mut();
                        if u.stage.version().is_none() {
                            u.stage = Stage::CheckFailed(e);
                        }
                    }
                    if asked {
                        app.toast_error(&app.t("appUpdate.checkFailed"));
                    }
                }
            }
            app.update_render();
        });
    }

    fn update_found(self: &Rc<Self>, release: Option<Release>, asked: bool) {
        let Some(r) = release.filter(|r| newer(&r.version, env!("CARGO_PKG_VERSION"))) else {
            self.update.borrow_mut().stage = Stage::Latest;
            rt().spawn_blocking(|| install::tidy(None));
            if asked {
                self.toast(&self.t("appUpdate.upToDate"));
            }
            return;
        };
        // Already on it; a failed download gets another go.
        let stage = self.update.borrow().stage.clone();
        if stage.version() == Some(&r.version) && !matches!(stage, Stage::Failed(..)) {
            return;
        }
        let kind = Kind::here();
        // One swap at a time: a newer one waits until the one in place has
        // started (its record is what undoes it).
        if kind == Kind::AppImage && (matches!(stage, Stage::Swapped(..)) || install::pending()) {
            return;
        }
        match pick(&r, kind) {
            // this version came back from a swap that didn't start here
            Some(_) if kind == Kind::AppImage && install::undone(&r.version) => self.update.borrow_mut().stage = Stage::Out(r.version),
            Some((asset, url)) if checkable(&asset) => self.update_download(r.version, asset, url, kind, asked),
            Some(_) => {
                eprintln!("update: {} has no sha256 to check it against", r.version);
                if asked {
                    self.toast_error(&self.tp("update.unverified", &[("version", &r.version)]));
                }
                self.update.borrow_mut().stage = Stage::Out(r.version);
            }
            None => self.update.borrow_mut().stage = Stage::Out(r.version),
        }
    }

    fn update_download(self: &Rc<Self>, version: String, asset: Asset, url: Url, kind: Kind, asked: bool) {
        self.update.borrow_mut().stage = Stage::Downloading(version.clone());
        self.ui().global::<Upd>().set_pct(0);
        let http = self.api().http.clone();
        let progress = |pct| {
            let _ = slint::invoke_from_event_loop(move || crate::player::control::with_app(|app| app.ui().global::<Upd>().set_pct(pct)));
        };
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let r = rt().spawn(download(http, url, asset, kind, version.clone(), progress)).await.unwrap_or(Err(Fail::Offline));
            let stage = match r {
                Ok(_) if kind == Kind::AppImage => Stage::Swapped(version),
                Ok(file) => Stage::Ready(version, file),
                // somewhere it can't write, like /opt: the user updates it
                Err(Fail::Disk) if kind == Kind::AppImage => Stage::Out(version),
                Err(e) => {
                    if asked {
                        app.toast_error(&app.t("appUpdate.failed"));
                    }
                    Stage::Failed(version, e)
                }
            };
            app.update.borrow_mut().stage = stage;
            app.update_render();
        });
    }

    fn update_act(self: &Rc<Self>) {
        let stage = self.update.borrow().stage.clone();
        let file = match stage {
            Stage::Out(_) => {
                let _ = open::that_detached(PAGE);
                return;
            }
            // the web's "available" after a failed download: try it again
            Stage::Failed(..) => {
                self.update_check(true);
                return;
            }
            Stage::Ready(_, file) => file,
            Stage::Swapped(_) => match install::appimage() {
                Some(file) => file,
                None => return,
            },
            _ => return,
        };
        self.save_snapshot();
        // the single-window name, free for the new one
        crate::instance::release();
        match install::hand_over(Kind::here(), &file) {
            Ok(()) => {
                // the media keys' D-Bus name, free for the new one
                self.media.borrow_mut().take();
                let _ = slint::quit_event_loop();
            }
            Err(e) => {
                eprintln!("update: {}: {e}", file.display());
                crate::instance::claim();
                self.toast_error(&self.t("common.error"));
            }
        }
    }

    fn update_dismiss(&self) {
        let Some(version) = self.update.borrow().stage.version().map(str::to_string) else { return };
        {
            let mut s = self.settings.borrow_mut();
            s.update_dismissed = version;
            s.save();
        }
        self.update_render();
    }

    fn update_render(&self) {
        let ui = self.ui();
        let g = ui.global::<Upd>();
        let u = self.update.borrow();
        let stage = match &u.stage {
            Stage::Unknown => "",
            Stage::Latest => "latest",
            Stage::CheckFailed(_) => "check-failed",
            Stage::Out(_) => "out",
            Stage::Downloading(_) => "downloading",
            Stage::Ready(..) => "ready",
            Stage::Swapped(_) => "swapped",
            Stage::Failed(..) => "failed",
        };
        let version = u.stage.version().unwrap_or_default();
        g.set_stage(stage.into());
        g.set_version(version.into());
        g.set_checking(u.checking);
        let noticed = matches!(u.stage, Stage::Out(_) | Stage::Ready(..) | Stage::Swapped(_) | Stage::Failed(..));
        g.set_notice(noticed && self.settings.borrow().update_dismissed != version);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BODY: &str = r#"{
      "desktop": {
        "version": "1.0.6",
        "published_at": "2026-12-11T18:43:21Z",
        "page": "https://github.com/RafitolMG/musa-releases/releases/tag/desktop-v1.0.6",
        "notes": "…",
        "files": {
          "YTDL-windows-x64-setup.exe": { "url": "https://github.com/RafitolMG/musa-releases/releases/download/desktop-v1.0.6/YTDL-windows-x64-setup.exe", "size": 10485760, "sha256": null },
          "YTDL-linux-x86_64.rpm": { "url": "https://github.com/RafitolMG/musa-releases/releases/download/desktop-v1.0.6/YTDL-linux-x86_64.rpm", "size": 9000000, "sha256": "2CF24DBA5FB0A30E26E83B2AC5B9E29E1B161E5C1FA7425E73043362938B9824" },
          "YTDL-macos-universal.dmg": { "url": "https://github.com/RafitolMG/musa-releases/releases/download/desktop-v1.0.6/YTDL-macos-universal.dmg", "size": 12000000, "sha256": "AB12" },
          "YTDL-linux-x86_64.AppImage": { "url": "https://github.com/RafitolMG/musa-releases/releases/download/desktop-v1.0.6/YTDL-linux-x86_64.AppImage", "size": 11000000, "sha256": "ab12" },
          "YTDL-linux-amd64.deb": { "url": "https://github.com/RafitolMG/musa-releases/releases/download/desktop-v1.0.6/YTDL-linux-amd64.deb", "size": 9000000, "sha256": "cd34" }
        }
      },
      "mobile": { "version": "1.1.0", "build": 10100, "files": {} }
    }"#;

    #[test]
    fn versions_compare_as_numbers() {
        assert!(newer("1.0.6", "1.0.5"));
        assert!(newer("1.0.10", "1.0.9"));
        assert!(newer("1.1.0", "1.0.99"));
        assert!(newer("2.0.0", "1.9.9"));
        assert!(!newer("1.0.5", "1.0.5"));
        assert!(!newer("1.0.4", "1.0.5"));
        assert!(!newer("0.9.9", "1.0.0"));
    }

    #[test]
    fn only_plain_versions_count() {
        assert!(!newer("1.1", "1.0.5"));
        assert!(!newer("1.0.6.1", "1.0.5"));
        assert!(!newer("1.0.6-beta", "1.0.5"));
        assert!(!newer("v1.0.6", "1.0.5"));
        assert!(!newer("", "1.0.5"));
        assert!(!newer("1.0.6", "dev"));
        assert!(version(env!("CARGO_PKG_VERSION")).is_some());
    }

    #[test]
    fn reports_the_install_and_a_plain_version() {
        assert_eq!(Kind::AppImage.variant(), "linux-appimage");
        assert_eq!(Kind::Manual.variant(), "linux");
        assert_eq!(Kind::Windows.variant(), "windows");
        assert_eq!(Kind::Mac.variant(), "macos");
        assert_eq!(plain("1.0.9"), "1.0.9");
        assert_eq!(plain("10.0.123"), "10.0.123");
        assert_eq!(plain(env!("CARGO_PKG_VERSION")), env!("CARGO_PKG_VERSION"));
        for v in ["1.0", "1.0.9.1", "1.0.9-beta.1", "1.0.9+abc", "v1.0.9", "+1.0.9", "1..9", " 1.0.9", "", "dev"] {
            assert_eq!(plain(v), "dev", "{v}");
        }
    }

    #[test]
    fn downloads_only_from_the_repo_releases() {
        for ok in [
            "https://github.com/RafitolMG/ytDownloader/releases/download/desktop-v1.0.6/YTDL-windows-x64-setup.exe",
            "https://github.com/RafitolMG/musa/releases/download/desktop-v1.0.9/YTDL-windows-x64-setup.exe",
            "https://github.com/RafitolMG/musa-releases/releases/download/desktop-v1.1.0/YTDL-windows-x64-setup.exe",
        ] {
            assert_eq!(allowed(ok).map(String::from).as_deref(), Some(ok));
        }
        for bad in [
            "http://github.com/RafitolMG/ytDownloader/releases/download/desktop-v1.0.6/x.exe",
            "https://github.com.evil.dev/RafitolMG/ytDownloader/releases/download/desktop-v1.0.6/x.exe",
            "https://evil.dev/RafitolMG/ytDownloader/releases/download/desktop-v1.0.6/x.exe",
            "https://user@github.com/RafitolMG/ytDownloader/releases/download/desktop-v1.0.6/x.exe",
            "https://github.com/RafitolMG/ytDownloader-evil/releases/download/desktop-v1.0.6/x.exe",
            "https://github.com/RafitolMG/ytDownloader/releases/tag/desktop-v1.0.6",
            "https://github.com/RafitolMG/ytDownloader/releases/download/../../../evil/repo/releases/download/v1/x.exe",
            "https://github.com/RafitolMG/ytDownloader/releases/download/%2e%2e/%2E%2E/../evil/x.exe",
            "/RafitolMG/ytDownloader/releases/download/desktop-v1.0.6/x.exe",
            "http://github.com/RafitolMG/musa/releases/download/desktop-v1.0.9/x.exe",
            "https://github.com.evil.dev/RafitolMG/musa/releases/download/desktop-v1.0.9/x.exe",
            "https://evil.dev/RafitolMG/musa/releases/download/desktop-v1.0.9/x.exe",
            "https://user@github.com/RafitolMG/musa/releases/download/desktop-v1.0.9/x.exe",
            "https://github.com/RafitolMG/musa-evil/releases/download/desktop-v1.0.9/x.exe",
            "https://github.com/RafitolMG/musaevil/releases/download/desktop-v1.0.9/x.exe",
            "https://github.com/RafitolMG/musa/releases/tag/desktop-v1.0.9",
            "https://github.com/RafitolMG/musa/releases/download/../../../evil/repo/releases/download/v1/x.exe",
            "https://github.com/RafitolMG/musa/releases/download/%2e%2e/%2E%2E/../evil/x.exe",
            "https://github.com/RafitolMG/musa/releases/download/../../ytDownloader-evil/releases/download/v1/x.exe",
            "/RafitolMG/musa/releases/download/desktop-v1.0.9/x.exe",
            "https://github.com/RafitolMG/musa-releases-evil/releases/download/desktop-v1.1.0/x.exe",
            "https://github.com/RafitolMG/musa-releases/releases/download/../../../evil/repo/releases/download/v1/x.exe",
            "https://github.com/RafitolMG/musa-releases/releases/tag/desktop-v1.1.0",
            "",
        ] {
            assert!(allowed(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn each_install_picks_its_file() {
        let r = parse(BODY).unwrap().unwrap();
        let name = |k| pick(&r, k).map(|(_, u)| u.path().rsplit('/').next().unwrap().to_string());
        assert_eq!(name(Kind::AppImage).as_deref(), Some("YTDL-linux-x86_64.AppImage"));
        assert_eq!(name(Kind::Windows).as_deref(), Some("YTDL-windows-x64-setup.exe"));
        assert_eq!(name(Kind::Mac).as_deref(), Some("YTDL-macos-universal.dmg"));
        assert_eq!(name(Kind::Manual), None);
        let (exe, _) = pick(&r, Kind::Windows).unwrap();
        assert_eq!((exe.size, exe.sha256), (10485760, None));
    }

    #[test]
    fn a_file_missing_or_from_elsewhere_isnt_picked() {
        let mut r = parse(BODY).unwrap().unwrap();
        r.files.remove("YTDL-macos-universal.dmg");
        assert!(pick(&r, Kind::Mac).is_none());
        r.files.get_mut("YTDL-windows-x64-setup.exe").unwrap().url = "https://evil.dev/YTDL-windows-x64-setup.exe".into();
        assert!(pick(&r, Kind::Windows).is_none());
        assert!(pick(&r, Kind::AppImage).is_some());
    }

    #[test]
    fn parses_the_releases() {
        let r = parse(BODY).unwrap().unwrap();
        assert_eq!(r.version, "1.0.6");
        assert_eq!(r.files.len(), 5);
        assert_eq!(parse(r#"{"desktop": null, "mobile": null}"#).unwrap().map(|r| r.version), None);
        assert_eq!(parse(r#"{"mobile": {"version": "1.1.0"}}"#).unwrap().map(|r| r.version), None);
        assert_eq!(parse(r#"{"desktop": {"version": "1.0.7"}}"#).unwrap().map(|r| r.files.len()), Some(0));
        assert!(parse(r#"{"desktop": {"files": {}}}"#).is_none());
        assert!(parse("<html>").is_none());
    }

    #[test]
    fn sums_compare_without_case() {
        let r = parse(BODY).unwrap().unwrap();
        let dmg = &r.files["YTDL-macos-universal.dmg"];
        assert!(sum_ok(dmg, "ab12"));
        assert!(!sum_ok(dmg, "ab13"));
        // no sum given: nothing to vouch for the file
        assert!(!sum_ok(&r.files["YTDL-windows-x64-setup.exe"], "anything"));
    }

    #[test]
    fn only_a_file_with_its_sum_is_installed() {
        let r = parse(BODY).unwrap().unwrap();
        assert!(!checkable(&r.files["YTDL-windows-x64-setup.exe"]));
        // too short to be a sha256
        assert!(!checkable(&r.files["YTDL-macos-universal.dmg"]));
        assert!(checkable(&r.files["YTDL-linux-x86_64.rpm"]));
        let empty = Asset { url: String::new(), size: 0, sha256: Some(String::new()) };
        assert!(!checkable(&empty));
    }

    #[test]
    fn a_left_download_is_used_only_if_whole() {
        let dir = std::env::temp_dir().join(format!("ytdl-update-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("file");
        std::fs::write(&path, b"hello").unwrap();
        let sum = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        let asset = |size, sha256: Option<&str>| Asset { url: String::new(), size, sha256: sha256.map(str::to_string) };
        assert!(intact(&path, &asset(5, Some(sum))));
        assert!(intact(&path, &asset(0, Some(&sum.to_uppercase()))));
        assert!(!intact(&path, &asset(0, None)));
        assert!(!intact(&path, &asset(6, Some(sum))));
        assert!(!intact(&path, &asset(5, Some("00"))));
        assert!(!intact(&dir.join("missing"), &asset(0, None)));
        let _ = std::fs::remove_dir_all(dir);
    }
}
