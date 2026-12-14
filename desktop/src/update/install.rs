//! What each kind of install does with a new version once it's downloaded.

use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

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
/// the old file stays open for this process until it exits.
pub fn place(kind: Kind, part: &Path, dest: &Path) -> io::Result<()> {
    if kind == Kind::AppImage {
        executable(part)?;
    }
    std::fs::rename(part, dest)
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
