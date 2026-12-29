//! Watching a video. The app has no video decoder: the stream MUSA relays
//! (docs/VIDEO.md), or a video saved on this computer, goes to a player
//! found on the system. Finding it and building its command line are kept
//! apart from the system itself, so the tests can give them any.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};

/// The qualities on offer, best first. 4K and 1440p are the desktop's alone:
/// they come in VP9, some 11 GB an hour at 4K.
pub const QUALITIES: [u32; 6] = [2160, 1440, 1080, 720, 480, 360];

/// Until another is picked.
pub const DEFAULT_QUALITY: u32 = 1080;

/// The quality kept from last time, or the default.
pub fn quality(kept: u32) -> u32 {
    if QUALITIES.contains(&kept) { kept } else { DEFAULT_QUALITY }
}

/// What to offer for a video the server says comes in `known`; all of them
/// while it hasn't said. One with nothing in common offers what it has.
pub fn offered(known: &[u32]) -> Vec<u32> {
    let some: Vec<u32> = QUALITIES.into_iter().filter(|q| known.contains(q)).collect();
    match (some.is_empty(), known.is_empty()) {
        (true, true) => QUALITIES.to_vec(),
        (true, false) => known.to_vec(),
        _ => some,
    }
}

/// The one it's seen in, asked for in `quality`: the best up to it, or the
/// smallest there is.
pub fn seen_in(quality: u32, offered: &[u32]) -> u32 {
    offered.iter().copied().filter(|q| *q <= quality).max().or_else(|| offered.iter().copied().min()).unwrap_or(quality)
}

pub fn quality_name(quality: u32) -> String {
    if quality == 2160 { "4K".into() } else { format!("{quality}p") }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Mpv,
    Celluloid,
    Vlc,
    Haruna,
    Smplayer,
    Iina,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum How {
    /// Its own program.
    Exe(PathBuf),
    /// `flatpak run <app>`
    Flatpak { flatpak: PathBuf, app: &'static str },
    /// `open -a <bundle>`: a macOS app with no command line of its own.
    OpenApp(PathBuf),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Player {
    pub kind: Kind,
    pub how: How,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    Linux,
    Windows,
    Mac,
}

impl Os {
    pub fn here() -> Os {
        if cfg!(windows) {
            Os::Windows
        } else if cfg!(target_os = "macos") {
            Os::Mac
        } else {
            Os::Linux
        }
    }
}

/// What discovery may look at.
pub struct Probe<'a> {
    pub env: &'a dyn Fn(&str) -> Option<OsString>,
    /// An executable file at that path.
    pub exe: &'a dyn Fn(&Path) -> bool,
    /// Windows: the default value of a registry key, as a path.
    pub reg: &'a dyn Fn(&str) -> Option<PathBuf>,
}

/// On the Linux PATH, best first: mpv and its front ends play HLS best.
const LINUX: [(Kind, &str); 5] = [(Kind::Mpv, "mpv"), (Kind::Celluloid, "celluloid"), (Kind::Vlc, "vlc"), (Kind::Haruna, "haruna"), (Kind::Smplayer, "smplayer")];
const FLATPAKS: [(Kind, &str); 2] = [(Kind::Mpv, "io.mpv.Mpv"), (Kind::Vlc, "org.videolan.VLC")];
const WINDOWS_PATH: [(Kind, &str); 2] = [(Kind::Mpv, "mpv.exe"), (Kind::Vlc, "vlc.exe")];
const WINDOWS_REG: [(Kind, &str); 4] = [
    (Kind::Mpv, r"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\mpv.exe"),
    (Kind::Mpv, r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\mpv.exe"),
    (Kind::Vlc, r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\vlc.exe"),
    (Kind::Vlc, r"HKLM\SOFTWARE\VideoLAN\VLC"),
];
/// The bundle, and its program inside.
const MAC_APPS: [(Kind, &str, &str); 3] = [(Kind::Iina, "IINA.app", "iina-cli"), (Kind::Vlc, "VLC.app", "VLC"), (Kind::Mpv, "mpv.app", "mpv")];
/// Not on the PATH an app started from the Finder gets.
const MAC_BIN_DIRS: [&str; 3] = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"];

fn path_dirs(os: Os, p: &Probe) -> Vec<PathBuf> {
    let Some(path) = (p.env)("PATH") else { return vec![] };
    let sep = if os == Os::Windows { ';' } else { ':' };
    path.to_string_lossy().split(sep).map(|d| d.trim().trim_matches('"')).filter(|d| !d.is_empty()).map(PathBuf::from).collect()
}

fn which(dirs: &[PathBuf], name: &str, p: &Probe) -> Option<PathBuf> {
    dirs.iter().map(|d| d.join(name)).find(|f| (p.exe)(f))
}

/// The video player to use here, if there is one.
pub fn find(os: Os, p: &Probe) -> Option<Player> {
    let exe = |kind, path| Player { kind, how: How::Exe(path) };
    let mut dirs = path_dirs(os, p);
    match os {
        Os::Linux => {
            if let Some(found) = LINUX.iter().find_map(|(k, n)| which(&dirs, n, p).map(|f| exe(*k, f))) {
                return Some(found);
            }
            let flatpak = which(&dirs, "flatpak", p)?;
            let mut roots = vec![PathBuf::from("/var/lib/flatpak")];
            let data = (p.env)("XDG_DATA_HOME").map(PathBuf::from).or_else(|| (p.env)("HOME").map(|h| PathBuf::from(h).join(".local/share")));
            roots.extend(data.map(|d| d.join("flatpak")));
            FLATPAKS.iter().find_map(|(k, app)| {
                roots.iter().any(|r| (p.exe)(&r.join("exports/bin").join(app))).then(|| Player { kind: *k, how: How::Flatpak { flatpak: flatpak.clone(), app } })
            })
        }
        Os::Windows => {
            if let Some(found) = WINDOWS_PATH.iter().find_map(|(k, n)| which(&dirs, n, p).map(|f| exe(*k, f))) {
                return Some(found);
            }
            let vlc = ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"].iter().filter_map(|v| (p.env)(v)).map(|d| PathBuf::from(d).join(r"VideoLAN\VLC\vlc.exe")).find(|f| (p.exe)(f));
            if let Some(f) = vlc {
                return Some(exe(Kind::Vlc, f));
            }
            WINDOWS_REG.iter().find_map(|(k, key)| (p.reg)(key).filter(|f| (p.exe)(f)).map(|f| exe(*k, f)))
        }
        Os::Mac => {
            let mut apps = vec![PathBuf::from("/Applications")];
            apps.extend((p.env)("HOME").map(|h| PathBuf::from(h).join("Applications")));
            for (kind, bundle, bin) in MAC_APPS {
                for dir in &apps {
                    let app = dir.join(bundle);
                    let inner = app.join("Contents/MacOS");
                    if (p.exe)(&inner.join(bin)) {
                        return Some(exe(kind, inner.join(bin)));
                    }
                    // an IINA from before its command line
                    if kind == Kind::Iina && (p.exe)(&inner.join("IINA")) {
                        return Some(Player { kind, how: How::OpenApp(app) });
                    }
                }
            }
            dirs.extend(MAC_BIN_DIRS.iter().map(PathBuf::from));
            [(Kind::Mpv, "mpv"), (Kind::Vlc, "vlc")].iter().find_map(|(k, n)| which(&dirs, n, p).map(|f| exe(*k, f)))
        }
    }
}

/// The player on this computer, looked for now: one installed while the app
/// runs is found the next time.
pub fn find_here() -> Option<Player> {
    let env = |k: &str| std::env::var_os(k);
    let reg = |key: &str| reg_default(key);
    find(Os::here(), &Probe { env: &env, exe: &is_exe, reg: &reg })
}

fn is_exe(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else { return false };
    #[cfg(unix)]
    let runs = {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let runs = true;
    m.is_file() && runs
}

#[cfg(windows)]
fn reg_default(key: &str) -> Option<PathBuf> {
    use std::os::windows::process::CommandExt;
    let out = Command::new("reg").args(["query", key, "/ve"]).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| reg_value(&String::from_utf8_lossy(&out.stdout))).flatten()
}

#[cfg(not(windows))]
fn reg_default(_key: &str) -> Option<PathBuf> {
    None
}

/// The default value in what `reg query <key> /ve` prints:
/// `    (Default)    REG_SZ    C:\Program Files\VideoLAN\VLC\vlc.exe`
/// (the first column is translated, so it's found by its type).
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn reg_value(out: &str) -> Option<PathBuf> {
    out.lines().find_map(|l| {
        let (_, v) = l.split_once("REG_SZ").or_else(|| l.split_once("REG_EXPAND_SZ"))?;
        let v = v.trim().trim_matches('"');
        (!v.is_empty()).then(|| PathBuf::from(v))
    })
}

/// What the player opens.
#[derive(Clone, Copy, Debug)]
pub enum Media<'a> {
    Url(&'a str),
    File(&'a Path),
}

/// Where it starts, and where mpv takes requests (mpv.rs).
#[derive(Clone, Copy, Debug, Default)]
pub struct Opts<'a> {
    pub start: f64,
    pub ipc: Option<&'a str>,
}

/// It can say where it is: mpv itself, over its IPC.
pub fn follows(p: &Player) -> bool {
    p.kind == Kind::Mpv
}

/// It can start a video part of the way in.
pub fn resumes(p: &Player) -> bool {
    match p.kind {
        Kind::Mpv | Kind::Vlc => true,
        Kind::Iina => matches!(p.how, How::Exe(_)),
        _ => false,
    }
}

/// Whole seconds, as every player reads them.
fn secs(t: f64) -> String {
    format!("{}", t.max(0.0).floor() as u64)
}

/// One line of the title; a player takes it as it is, as one argument.
fn clean_title(title: &str) -> String {
    title.chars().map(|c| if c.is_control() { ' ' } else { c }).collect::<String>().trim().to_string()
}

/// The program and its arguments. Never through a shell: each argument goes
/// as it is, quotes and all. The media is an absolute path or a URL, so it
/// can't be read as an option.
pub fn command(p: &Player, media: Media, title: &str, opts: Opts) -> (OsString, Vec<OsString>) {
    let title = clean_title(title);
    let mut args: Vec<OsString> = vec![];
    let program = match &p.how {
        How::Exe(path) => path.clone().into_os_string(),
        How::Flatpak { flatpak, app } => {
            args.push("run".into());
            // a file from outside its sandbox goes in through the document portal
            if matches!(media, Media::File(_)) {
                args.push("--file-forwarding".into());
            }
            args.push((*app).into());
            flatpak.clone().into_os_string()
        }
        How::OpenApp(app) => {
            args.extend(["-a".into(), app.clone().into_os_string()]);
            "open".into()
        }
    };
    let start = (opts.start >= 1.0).then(|| secs(opts.start));
    if !matches!(p.how, How::OpenApp(_)) {
        match p.kind {
            Kind::Mpv => {
                // A window even if the video track fails, but only once the
                // video is there. With "immediate" mpv draws an empty frame
                // before the stream loads; on NVIDIA under Wayland the driver
                // then holds the surface's color management object, mpv asks
                // for its own when the video starts, the compositor drops the
                // connection and mpv closes a second after opening.
                args.push("--force-window=yes".into());
                // no yt-dlp on a URL that's MUSA's own
                args.push("--ytdl=no".into());
                // on the graphics card where that's known to work: 4K is
                // too much for many a processor
                args.push("--hwdec=auto-safe".into());
                if !title.is_empty() {
                    args.push(format!("--force-media-title={title}").into());
                }
                if let Some(s) = &start {
                    args.push(format!("--start={s}").into());
                }
                if let Some(ipc) = opts.ipc {
                    args.push(format!("--input-ipc-server={ipc}").into());
                }
            }
            Kind::Vlc => {
                if !title.is_empty() {
                    args.push(format!("--meta-title={title}").into());
                }
                if let Some(s) = &start {
                    args.push(format!("--start-time={s}").into());
                }
            }
            Kind::Iina => {
                if !title.is_empty() {
                    args.push(format!("--mpv-force-media-title={title}").into());
                }
                if let Some(s) = &start {
                    args.push(format!("--mpv-start={s}").into());
                }
            }
            _ => {}
        }
    }
    let forwarded = matches!((&p.how, media), (How::Flatpak { .. }, Media::File(_)));
    if forwarded {
        args.push("@@".into());
    }
    args.push(match media {
        Media::Url(u) => u.into(),
        Media::File(f) => f.as_os_str().to_owned(),
    });
    if forwarded {
        args.push("@@".into());
    }
    (program, args)
}

/// The master playlist as the external player wants it: its best variant
/// only, up to that quality (mpv and ffmpeg probe every variant they're
/// given). A video that isn't that small gives its smallest.
pub fn single(hls: &str, quality: u32) -> String {
    let sep = if hls.contains('?') { '&' } else { '?' };
    format!("{hls}{sep}single=1&max_height={quality}")
}

/// The variables an AppImage's AppRun points into the image, as they were
/// before it: a player from the system would load the image's libraries (or
/// its Python, its Qt plugins). `None` takes the variable away.
pub fn outside_appimage(appdir: &str, get: impl Fn(&str) -> Option<String>) -> Vec<(&'static str, Option<String>)> {
    const LISTS: [&str; 9] = ["LD_LIBRARY_PATH", "PATH", "PYTHONPATH", "XDG_DATA_DIRS", "PERLLIB", "GSETTINGS_SCHEMA_DIR", "QT_PLUGIN_PATH", "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0"];
    let appdir = appdir.trim_end_matches('/');
    if appdir.is_empty() {
        return vec![];
    }
    let inside = |e: &str| e == appdir || e.starts_with(&format!("{appdir}/"));
    let mut out = vec![];
    for var in LISTS {
        let Some(v) = get(var) else { continue };
        let kept: Vec<&str> = v.split(':').filter(|e| !e.is_empty() && !inside(e)).collect();
        if kept.len() != v.split(':').filter(|e| !e.is_empty()).count() {
            out.push((var, (!kept.is_empty()).then(|| kept.join(":"))));
        }
    }
    if get("PYTHONHOME").is_some_and(|h| inside(&h)) {
        out.push(("PYTHONHOME", None));
        out.push(("PYTHONDONTWRITEBYTECODE", None));
    }
    out
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Starts a program on its own: no terminal, its own process group (a
/// Ctrl+C to the app isn't for it), the app's AppImage left behind. Its end
/// is waited for on a thread of its own, so it never lingers as a zombie;
/// the receiver gets how it ended.
pub fn spawn(mut cmd: Command) -> std::io::Result<tokio::sync::oneshot::Receiver<Option<ExitStatus>>> {
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Ok(appdir) = std::env::var("APPDIR") {
        if std::env::var_os("APPIMAGE").is_some() {
            for (k, v) in outside_appimage(&appdir, |k| std::env::var(k).ok()) {
                match v {
                    Some(v) => cmd.env(k, v),
                    None => cmd.env_remove(k),
                };
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // a console program (a scoop shim) would open a console window
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new().name("video-player".into()).spawn(move || {
        let _ = tx.send(child.wait().ok());
    })?;
    Ok(rx)
}

/// The player with that media.
pub fn launch(p: &Player, media: Media, title: &str, opts: Opts) -> std::io::Result<tokio::sync::oneshot::Receiver<Option<ExitStatus>>> {
    let (program, args) = command(p, media, title, opts);
    let mut cmd = Command::new(program);
    cmd.args(args);
    spawn(cmd)
}

/// With the app the system opens it with (a browser, for a URL): the first
/// opener there is.
pub fn open_default(target: &std::ffi::OsStr) -> std::io::Result<()> {
    let mut last = std::io::Error::from(std::io::ErrorKind::NotFound);
    for cmd in open::commands(target) {
        match spawn(cmd) {
            Ok(_) => return Ok(()),
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// The file picked out in the system's file manager; failing that (Linux
/// without FileManager1), its folder opened.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn reveal(path: &Path) -> std::io::Result<()> {
    if show_items(path) {
        return Ok(());
    }
    open_default(path.parent().unwrap_or(path).as_os_str())
}

#[cfg(target_os = "macos")]
pub fn reveal(path: &Path) -> std::io::Result<()> {
    let mut cmd = Command::new("open");
    cmd.arg("-R").arg(path);
    spawn(cmd).map(drop)
}

#[cfg(windows)]
pub fn reveal(path: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // explorer reads /select, its own way: the path quoted after the comma
    let mut cmd = Command::new("explorer");
    cmd.raw_arg(format!("/select,\"{}\"", path.display()));
    spawn(cmd).map(drop)
}

/// The FileManager1 D-Bus interface (Nautilus, Dolphin, Nemo, Thunar...).
#[cfg(all(unix, not(target_os = "macos")))]
fn show_items(path: &Path) -> bool {
    let Ok(uri) = url::Url::from_file_path(path) else { return false };
    let Ok(conn) = zbus::blocking::Connection::session() else { return false };
    conn.call_method(Some("org.freedesktop.FileManager1"), "/org/freedesktop/FileManager1", Some("org.freedesktop.FileManager1"), "ShowItems", &(vec![uri.as_str()], ""))
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    /// A system with these variables and executables, and registry values.
    fn system(os: Os, env: &[(&str, &str)], exes: &[&str], reg: &[(&str, &str)]) -> Option<Player> {
        let env: HashMap<String, OsString> = env.iter().map(|(k, v)| (k.to_string(), OsString::from(v))).collect();
        let exes: HashSet<PathBuf> = exes.iter().map(PathBuf::from).collect();
        let reg: HashMap<String, PathBuf> = reg.iter().map(|(k, v)| (k.to_string(), PathBuf::from(v))).collect();
        let env_f = |k: &str| env.get(k).cloned();
        let exe_f = |p: &Path| exes.contains(p);
        let reg_f = |k: &str| reg.get(k).cloned();
        find(os, &Probe { env: &env_f, exe: &exe_f, reg: &reg_f })
    }

    fn exe(kind: Kind, path: &str) -> Option<Player> {
        Some(Player { kind, how: How::Exe(PathBuf::from(path)) })
    }

    #[test]
    fn linux_takes_the_best_player_on_the_path() {
        let path = [("PATH", "/home/u/bin:/usr/local/bin:/usr/bin")];
        assert_eq!(system(Os::Linux, &path, &["/usr/bin/vlc", "/usr/local/bin/mpv"], &[]), exe(Kind::Mpv, "/usr/local/bin/mpv"));
        assert_eq!(system(Os::Linux, &path, &["/usr/bin/vlc", "/usr/bin/celluloid"], &[]), exe(Kind::Celluloid, "/usr/bin/celluloid"));
        assert_eq!(system(Os::Linux, &path, &["/usr/bin/smplayer", "/usr/bin/haruna"], &[]), exe(Kind::Haruna, "/usr/bin/haruna"));
        // the first directory of the PATH wins for the same player
        assert_eq!(system(Os::Linux, &path, &["/usr/bin/mpv", "/home/u/bin/mpv"], &[]), exe(Kind::Mpv, "/home/u/bin/mpv"));
        // off the PATH it isn't there
        assert_eq!(system(Os::Linux, &[("PATH", "/usr/bin")], &["/opt/mpv/mpv"], &[]), None);
        assert_eq!(system(Os::Linux, &[], &["/usr/bin/mpv"], &[]), None);
    }

    #[test]
    fn linux_falls_back_to_a_flatpak() {
        let env = [("PATH", "/usr/bin"), ("HOME", "/home/u")];
        let flatpak = |app: &'static str| Some(Player { kind: if app == "io.mpv.Mpv" { Kind::Mpv } else { Kind::Vlc }, how: How::Flatpak { flatpak: "/usr/bin/flatpak".into(), app } });
        assert_eq!(system(Os::Linux, &env, &["/usr/bin/flatpak", "/var/lib/flatpak/exports/bin/org.videolan.VLC"], &[]), flatpak("org.videolan.VLC"));
        // installed for the user only
        assert_eq!(system(Os::Linux, &env, &["/usr/bin/flatpak", "/home/u/.local/share/flatpak/exports/bin/io.mpv.Mpv", "/var/lib/flatpak/exports/bin/org.videolan.VLC"], &[]), flatpak("io.mpv.Mpv"));
        let xdg = [("PATH", "/usr/bin"), ("HOME", "/home/u"), ("XDG_DATA_HOME", "/data")];
        assert_eq!(system(Os::Linux, &xdg, &["/usr/bin/flatpak", "/data/flatpak/exports/bin/io.mpv.Mpv"], &[]), flatpak("io.mpv.Mpv"));
        // one on the PATH comes first; no flatpak program, no flatpak
        assert_eq!(system(Os::Linux, &env, &["/usr/bin/flatpak", "/var/lib/flatpak/exports/bin/io.mpv.Mpv", "/usr/bin/smplayer"], &[]), exe(Kind::Smplayer, "/usr/bin/smplayer"));
        assert_eq!(system(Os::Linux, &env, &["/var/lib/flatpak/exports/bin/io.mpv.Mpv"], &[]), None);
    }

    #[test]
    fn windows_looks_in_the_path_program_files_and_the_registry() {
        let path = [("PATH", r#"C:\Windows\system32;"C:\Tools\mpv";C:\Users\u\scoop\shims"#), ("ProgramFiles", r"C:\Program Files")];
        let pf_vlc = PathBuf::from(r"C:\Program Files").join(r"VideoLAN\VLC\vlc.exe");
        let pf_vlc = pf_vlc.to_str().unwrap();
        let tools_mpv = PathBuf::from(r"C:\Tools\mpv").join("mpv.exe");
        assert_eq!(system(Os::Windows, &path, &[tools_mpv.to_str().unwrap(), pf_vlc], &[]), exe(Kind::Mpv, tools_mpv.to_str().unwrap()));
        assert_eq!(system(Os::Windows, &path, &[pf_vlc], &[]), exe(Kind::Vlc, pf_vlc));
        let key = r"HKLM\SOFTWARE\VideoLAN\VLC";
        assert_eq!(system(Os::Windows, &path, &[r"D:\Apps\VLC\vlc.exe"], &[(key, r"D:\Apps\VLC\vlc.exe")]), exe(Kind::Vlc, r"D:\Apps\VLC\vlc.exe"));
        // a key left behind by an uninstalled player
        assert_eq!(system(Os::Windows, &path, &[], &[(key, r"D:\Apps\VLC\vlc.exe")]), None);
    }

    #[test]
    fn registry_answers_are_read_whatever_the_language() {
        let out = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\VideoLAN\\VLC\r\n    (Predeterminado)    REG_SZ    C:\\Program Files\\VideoLAN\\VLC\\vlc.exe\r\n\r\n";
        assert_eq!(reg_value(out), Some(PathBuf::from(r"C:\Program Files\VideoLAN\VLC\vlc.exe")));
        assert_eq!(reg_value("    (Default)    REG_SZ    \"C:\\mpv\\mpv.exe\"\n"), Some(PathBuf::from(r"C:\mpv\mpv.exe")));
        assert_eq!(reg_value("    (Default)    REG_SZ    \n"), None);
        assert_eq!(reg_value("ERROR: nothing here"), None);
    }

    #[test]
    fn macos_prefers_iina_then_vlc_then_mpv() {
        let env = [("PATH", "/usr/bin:/bin"), ("HOME", "/Users/u")];
        let all = ["/Applications/VLC.app/Contents/MacOS/VLC", "/Users/u/Applications/IINA.app/Contents/MacOS/iina-cli", "/opt/homebrew/bin/mpv"];
        assert_eq!(system(Os::Mac, &env, &all, &[]), exe(Kind::Iina, "/Users/u/Applications/IINA.app/Contents/MacOS/iina-cli"));
        assert_eq!(system(Os::Mac, &env, &all[..1], &[]), exe(Kind::Vlc, "/Applications/VLC.app/Contents/MacOS/VLC"));
        // Homebrew's, though the Finder's PATH doesn't have it
        assert_eq!(system(Os::Mac, &env, &all[2..], &[]), exe(Kind::Mpv, "/opt/homebrew/bin/mpv"));
        assert_eq!(
            system(Os::Mac, &env, &["/Applications/IINA.app/Contents/MacOS/IINA"], &[]),
            Some(Player { kind: Kind::Iina, how: How::OpenApp("/Applications/IINA.app".into()) })
        );
        assert_eq!(system(Os::Mac, &env, &[], &[]), None);
    }

    fn line(p: &Player, media: Media, title: &str) -> Vec<String> {
        line_with(p, media, title, Opts::default())
    }

    fn line_with(p: &Player, media: Media, title: &str, opts: Opts) -> Vec<String> {
        let (program, args) = command(p, media, title, opts);
        std::iter::once(program).chain(args).map(|a| a.into_string().unwrap()).collect()
    }

    #[test]
    fn each_player_gets_the_title_its_own_way() {
        let url = "https://musa.example/api/video/abc/p/tok/master.m3u8?single=1&max_height=1080";
        let mpv = Player { kind: Kind::Mpv, how: How::Exe("/usr/bin/mpv".into()) };
        assert_eq!(line(&mpv, Media::Url(url), "A title"), ["/usr/bin/mpv", "--force-window=yes", "--ytdl=no", "--hwdec=auto-safe", "--force-media-title=A title", url]);
        let vlc = Player { kind: Kind::Vlc, how: How::Exe(r"C:\Program Files\VideoLAN\VLC\vlc.exe".into()) };
        assert_eq!(line(&vlc, Media::Url(url), "A title"), [r"C:\Program Files\VideoLAN\VLC\vlc.exe", "--meta-title=A title", url]);
        let iina = Player { kind: Kind::Iina, how: How::Exe("/Applications/IINA.app/Contents/MacOS/iina-cli".into()) };
        assert_eq!(line(&iina, Media::Url(url), "A title")[1], "--mpv-force-media-title=A title");
        let haruna = Player { kind: Kind::Haruna, how: How::Exe("/usr/bin/haruna".into()) };
        assert_eq!(line(&haruna, Media::Url(url), "A title"), ["/usr/bin/haruna", url]);
        let open_app = Player { kind: Kind::Iina, how: How::OpenApp("/Applications/IINA.app".into()) };
        assert_eq!(line(&open_app, Media::Url(url), "A title"), ["open", "-a", "/Applications/IINA.app", url]);
        // no title, no title option
        assert_eq!(line(&vlc, Media::Url(url), "  "), [r"C:\Program Files\VideoLAN\VLC\vlc.exe", url]);
    }

    #[test]
    fn a_title_is_one_argument_whatever_it_holds() {
        let mpv = Player { kind: Kind::Mpv, how: How::Exe("mpv".into()) };
        let title = "Rock \"n\" roll's $HOME; it's 100% `true` = yes\nline two\t";
        let args = line(&mpv, Media::Url("http://x/m.m3u8"), title);
        assert_eq!(args.len(), 6);
        assert_eq!(args[4], "--force-media-title=Rock \"n\" roll's $HOME; it's 100% `true` = yes line two");
        assert_eq!(args[5], "http://x/m.m3u8");
    }

    #[test]
    fn a_flatpak_gets_a_file_through_the_portal() {
        let mpv = Player { kind: Kind::Mpv, how: How::Flatpak { flatpak: "/usr/bin/flatpak".into(), app: "io.mpv.Mpv" } };
        let file = Path::new("/home/u/Vídeos/My video.mp4");
        assert_eq!(
            line(&mpv, Media::File(file), "My video"),
            ["/usr/bin/flatpak", "run", "--file-forwarding", "io.mpv.Mpv", "--force-window=yes", "--ytdl=no", "--hwdec=auto-safe", "--force-media-title=My video", "@@", "/home/u/Vídeos/My video.mp4", "@@"]
        );
        let vlc = Player { kind: Kind::Vlc, how: How::Flatpak { flatpak: "/usr/bin/flatpak".into(), app: "org.videolan.VLC" } };
        assert_eq!(line(&vlc, Media::Url("https://x/m.m3u8"), ""), ["/usr/bin/flatpak", "run", "org.videolan.VLC", "https://x/m.m3u8"]);
    }

    #[test]
    fn a_video_starts_where_it_was_left_and_mpv_says_where_it_is() {
        let url = "https://x/m.m3u8";
        let opts = Opts { start: 754.9, ipc: Some("/run/user/1000/musa-mpv-1-1.sock") };
        let mpv = Player { kind: Kind::Mpv, how: How::Exe("/usr/bin/mpv".into()) };
        assert_eq!(
            line_with(&mpv, Media::Url(url), "T", opts),
            ["/usr/bin/mpv", "--force-window=yes", "--ytdl=no", "--hwdec=auto-safe", "--force-media-title=T", "--start=754", "--input-ipc-server=/run/user/1000/musa-mpv-1-1.sock", url]
        );
        let pipe = Opts { start: 0.0, ipc: Some(r"\\.\pipe\musa-mpv-1-1") };
        let win = Player { kind: Kind::Mpv, how: How::Exe(r"C:\mpv\mpv.exe".into()) };
        assert_eq!(line_with(&win, Media::Url(url), "", pipe), [r"C:\mpv\mpv.exe", "--force-window=yes", "--ytdl=no", "--hwdec=auto-safe", r"--input-ipc-server=\\.\pipe\musa-mpv-1-1", url]);
        let vlc = Player { kind: Kind::Vlc, how: How::Exe("/usr/bin/vlc".into()) };
        assert_eq!(line_with(&vlc, Media::Url(url), "T", opts), ["/usr/bin/vlc", "--meta-title=T", "--start-time=754", url]);
        let iina = Player { kind: Kind::Iina, how: How::Exe("/Applications/IINA.app/Contents/MacOS/iina-cli".into()) };
        assert_eq!(line_with(&iina, Media::Url(url), "T", opts)[2], "--mpv-start=754");
        // the others can't: they start at the beginning
        let haruna = Player { kind: Kind::Haruna, how: How::Exe("/usr/bin/haruna".into()) };
        assert_eq!(line_with(&haruna, Media::Url(url), "T", opts), ["/usr/bin/haruna", url]);
        assert!(resumes(&mpv) && resumes(&vlc) && resumes(&iina) && !resumes(&haruna));
        assert!(!resumes(&Player { kind: Kind::Iina, how: How::OpenApp("/Applications/IINA.app".into()) }));
        assert!(follows(&mpv) && !follows(&vlc) && !follows(&iina));
        // under a second is the start
        assert_eq!(line_with(&vlc, Media::Url(url), "", Opts { start: 0.6, ipc: None }), ["/usr/bin/vlc", url]);
    }

    /// 1.0.21 on NVIDIA + Hyprland: "wp_color_manager_v1: CM Surface already
    /// exists" and mpv gone a second in, for every video, saved ones too.
    #[test]
    fn mpv_opens_its_window_with_the_video_not_before() {
        let opts = Opts { start: 433.0, ipc: Some("/run/user/1000/musa-mpv-1-1.sock") };
        let players = [
            Player { kind: Kind::Mpv, how: How::Exe("/usr/bin/mpv".into()) },
            Player { kind: Kind::Mpv, how: How::Flatpak { flatpak: "/usr/bin/flatpak".into(), app: "io.mpv.Mpv" } },
        ];
        for p in &players {
            for media in [Media::Url("https://x/m.m3u8?single=1"), Media::File(Path::new("/home/u/v.mp4"))] {
                let args = line_with(p, media, "T", opts);
                let windows: Vec<&String> = args.iter().filter(|a| a.starts_with("--force-window")).collect();
                assert_eq!(windows, ["--force-window=yes"], "{args:?}");
            }
        }
    }

    #[test]
    fn the_stream_asks_for_one_variant() {
        assert_eq!(single("https://x/api/video/a/p/t/master.m3u8", 1080), "https://x/api/video/a/p/t/master.m3u8?single=1&max_height=1080");
        assert_eq!(single("https://x/m.m3u8?a=1", 480), "https://x/m.m3u8?a=1&single=1&max_height=480");
    }

    #[test]
    fn only_a_quality_on_offer_is_kept() {
        assert_eq!(quality(720), 720);
        assert_eq!(quality(0), 1080);
        assert_eq!(quality(4320), 1080);
    }

    #[test]
    fn only_the_qualities_a_video_has_are_offered() {
        // nothing known yet
        assert_eq!(offered(&[]), QUALITIES);
        assert_eq!(offered(&[2160, 1440, 1080, 720, 480, 360, 240, 144]), QUALITIES);
        assert_eq!(offered(&[720, 480, 360, 240, 144]), [720, 480, 360]);
        // an old one, smaller than any of them
        assert_eq!(offered(&[240, 144]), [240, 144]);
        assert_eq!(seen_in(2160, &[1080, 720]), 1080);
        assert_eq!(seen_in(1080, &[2160, 1440, 1080, 720]), 1080);
        assert_eq!(seen_in(360, &[720, 480]), 480);
        assert_eq!((quality_name(2160), quality_name(1440)), ("4K".into(), "1440p".into()));
    }

    #[test]
    fn a_player_started_from_the_appimage_gets_the_system_back() {
        let env: HashMap<&str, &str> = [
            ("LD_LIBRARY_PATH", "/tmp/.mount_x/usr/lib/:/tmp/.mount_x/usr/lib64/:/opt/cuda/lib"),
            ("PATH", "/tmp/.mount_x/usr/bin/:/tmp/.mount_x/bin/:/usr/local/bin:/usr/bin"),
            ("QT_PLUGIN_PATH", "/tmp/.mount_x/usr/lib/qt5/plugins/:"),
            ("XDG_DATA_DIRS", "/usr/local/share:/usr/share"),
            ("PYTHONHOME", "/tmp/.mount_x/usr/"),
            ("GST_PLUGIN_SYSTEM_PATH", "/tmp/.mount_xyz/gst"),
        ]
        .into_iter()
        .collect();
        let mut got = outside_appimage("/tmp/.mount_x", |k| env.get(k).map(|v| v.to_string()));
        got.sort();
        let mut want = vec![
            ("LD_LIBRARY_PATH", Some("/opt/cuda/lib".to_string())),
            ("PATH", Some("/usr/local/bin:/usr/bin".to_string())),
            ("QT_PLUGIN_PATH", None),
            ("PYTHONHOME", None),
            ("PYTHONDONTWRITEBYTECODE", None),
        ];
        want.sort();
        assert_eq!(got, want);
        assert!(outside_appimage("", |k| env.get(k).map(|v| v.to_string())).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_spawned_program_is_waited_for() {
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let mut ok = Command::new("sh");
        ok.args(["-c", "exit 0"]);
        let status = rt.block_on(spawn(ok).unwrap()).unwrap().unwrap();
        assert!(status.success());
        let mut bad = Command::new("sh");
        bad.args(["-c", "exit 2"]);
        assert_eq!(rt.block_on(spawn(bad).unwrap()).unwrap().unwrap().code(), Some(2));
        assert!(spawn(Command::new("/no/such/player")).is_err());
    }
}
