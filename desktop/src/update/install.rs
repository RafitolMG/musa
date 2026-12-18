//! What each kind of install does with a new version once it's downloaded.

use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    /// The Linux AppImage: the new one replaces the file it runs from.
    AppImage,
    /// The NSIS installer, run when the user agrees to restart.
    Windows,
    /// The .dmg, opened for the user to drag into Applications.
    Mac,
    /// A .deb, an .rpm or a build of its own: it can only point to the download.
    Manual,
}

impl Kind {
    pub fn here() -> Kind {
        if cfg!(windows) {
            Kind::Windows
        } else if cfg!(target_os = "macos") {
            Kind::Mac
        } else if cfg!(target_arch = "x86_64") && appimage().is_some() {
            Kind::AppImage
        } else {
            Kind::Manual
        }
    }

    /// The release file it updates from, as the desktop workflow names it.
    pub fn asset(self) -> Option<&'static str> {
        match self {
            Kind::AppImage => Some("YTDL-linux-x86_64.AppImage"),
            Kind::Windows => Some("YTDL-windows-x64-setup.exe"),
            Kind::Mac => Some("YTDL-macos-universal.dmg"),
            Kind::Manual => None,
        }
    }

    /// How the server's admin panel tells installs apart.
    pub fn variant(self) -> &'static str {
        match self {
            Kind::AppImage => "linux-appimage",
            Kind::Windows => "windows",
            Kind::Mac => "macos",
            Kind::Manual => "linux",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Kind::AppImage => "appimage",
            Kind::Windows => "windows",
            Kind::Mac => "mac",
            Kind::Manual => "manual",
        }
    }
}

/// The AppImage this runs from: its runtime sets APPIMAGE to the real file.
pub fn appimage() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("APPIMAGE")?);
    path.is_file().then_some(path)
}

/// Where a download is written as it comes in, and where it goes once
/// checked. The AppImage's sits next to it, so the swap is a rename.
pub fn paths(kind: Kind, version: &str) -> Option<(PathBuf, PathBuf)> {
    let name = kind.asset()?;
    if kind == Kind::AppImage {
        let dest = appimage()?;
        let part = dest.with_file_name(format!(".{}.part", dest.file_name()?.to_string_lossy()));
        return Some((part, dest));
    }
    let dir = staging().join(version);
    Some((dir.join(format!("{name}.part")), dir.join(name)))
}

/// Installers and images waiting for a restart, a folder per version. Not
/// the cache dir: on Windows that's %LOCALAPPDATA%\ytdl, the very folder the
/// app went in while it was called YTDL (paths ignore case there).
fn staging() -> PathBuf {
    std::env::temp_dir().join("ytdl-update")
}

/// Drops what other versions left waiting.
pub fn tidy(keep: Option<&str>) {
    let Ok(dirs) = std::fs::read_dir(staging()) else { return };
    for d in dirs.flatten() {
        if d.file_name().to_str() != keep {
            let _ = std::fs::remove_dir_all(d.path());
        }
    }
}

/// Moves a checked download where it goes. Over the running AppImage too:
/// the old file stays open for this process until it exits, and is kept
/// beside it until the new one has shown its window (`after_swap`).
pub fn place(kind: Kind, part: &Path, dest: &Path, version: &str) -> io::Result<()> {
    if kind != Kind::AppImage {
        return std::fs::rename(part, dest);
    }
    executable(part)?;
    if !runs(part, version) {
        // not downloaded again by itself (and a swap still waiting stays)
        let mut s = read_swap().unwrap_or_default();
        s.failed = version.to_string();
        write_swap(&s);
        return Err(io::Error::new(io::ErrorKind::InvalidData, "the new version doesn't start here"));
    }
    let old = dest.with_file_name(format!(".{}.old", dest.file_name().unwrap_or_default().to_string_lossy()));
    std::fs::rename(dest, &old)?;
    if let Err(e) = std::fs::rename(part, dest) {
        let _ = std::fs::rename(&old, dest);
        return Err(e);
    }
    write_swap(&Swap { version: version.to_string(), app: dest.to_path_buf(), old, ..Default::default() });
    Ok(())
}

/// The new AppImage starts on this system and is the version it says (a
/// newer glibc on the build machine fails right here).
fn runs(file: &Path, version: &str) -> bool {
    let child = Command::new(file).arg("--version").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn();
    let Ok(mut child) = child else { return false };
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut out = String::new();
                if let Some(mut o) = child.stdout.take() {
                    let _ = io::Read::read_to_string(&mut o, &mut out);
                }
                let ok = status.success() && out.lines().any(|l| l.trim() == version);
                if !ok {
                    eprintln!("update: {} --version: {status}, {:?}", file.display(), out.trim());
                }
                return ok;
            }
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// An AppImage swap waiting to prove itself, or the version that didn't.
#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Swap {
    version: String,
    app: PathBuf,
    old: PathBuf,
    /// Starts of the new version so far.
    tries: u32,
    /// A version that didn't get its window up and was undone.
    failed: String,
}

fn swap_path() -> Option<PathBuf> {
    let name = if std::env::var_os("YTDL_URL").is_some() { "swap.dev.json" } else { "swap.json" };
    Some(dirs::data_dir()?.join("ytdl").join(name))
}

fn read_swap() -> Option<Swap> {
    serde_json::from_slice(&std::fs::read(swap_path()?).ok()?).ok()
}

fn write_swap(s: &Swap) {
    let Some(p) = swap_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(bytes) = serde_json::to_vec(s) {
        let _ = std::fs::write(p, bytes);
    }
}

fn drop_swap() {
    if let Some(p) = swap_path() {
        let _ = std::fs::remove_file(p);
    }
}

/// At start, before the window. The first start of a swapped-in AppImage
/// is counted; a second with no window shown in between puts the old one
/// back and starts it.
pub fn after_swap() {
    let Some(mut s) = read_swap() else { return };
    if s.version.is_empty() {
        return;
    }
    if s.version != env!("CARGO_PKG_VERSION") || appimage().as_deref() != Some(s.app.as_path()) {
        // replaced by hand since, or that's the old one running
        return;
    }
    if s.tries == 0 {
        s.tries = 1;
        write_swap(&s);
        return;
    }
    eprintln!("update: {} didn't start last time; back to the previous version", s.version);
    if std::fs::rename(&s.old, &s.app).is_err() {
        drop_swap();
        return;
    }
    write_swap(&Swap { failed: s.version, ..Default::default() });
    // the old one is the app now
    crate::instance::release();
    if relaunch(&s.app).is_ok() {
        std::process::exit(0);
    }
    crate::instance::claim();
}

/// The window is up, or was closed by the user: the new version works here
/// and the old file can go.
pub fn swap_ok() {
    let Some(s) = read_swap() else { return };
    if s.version == env!("CARGO_PKG_VERSION") && s.tries > 0 {
        let _ = std::fs::remove_file(&s.old);
        drop_swap();
    }
}

/// A new AppImage is in place and hasn't started yet: another one waits
/// until it has.
pub fn pending() -> bool {
    // newer than this one: a record left from before is no hold
    read_swap().is_some_and(|s| super::newer(&s.version, env!("CARGO_PKG_VERSION")))
}

/// The version undone by `after_swap`: not swapped in again by itself.
pub fn undone(version: &str) -> bool {
    read_swap().is_some_and(|s| s.failed == version)
}

#[cfg(unix)]
fn executable(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn executable(_: &Path) -> io::Result<()> {
    Ok(())
}

/// Starts the new version on its way in; the app quits right after.
pub fn hand_over(kind: Kind, file: &Path) -> io::Result<()> {
    match kind {
        Kind::AppImage => relaunch(file),
        // cargo-packager's NSIS script: /P installs without a question, only
        // its progress bar, /NS leaves the shortcuts as the user has them and
        // /R starts the app again when it's done. It closes a ytdl.exe still
        // running by itself.
        Kind::Windows => Command::new(file).args(["/P", "/NS", "/R"]).spawn().map(drop),
        Kind::Mac => Command::new("open").arg(file).spawn().map(drop),
        Kind::Manual => Ok(()),
    }
}

/// The new AppImage, started from where the user started this one: AppRun
/// moved this process into its mount, which goes away when it quits.
fn relaunch(file: &Path) -> io::Result<()> {
    let mut cmd = Command::new(file);
    if let Some(dir) = std::env::var_os("OWD") {
        cmd.current_dir(dir);
    }
    // out of this one's job: closing the terminal it was started from would
    // take the new one down too
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn().map(drop)
}
