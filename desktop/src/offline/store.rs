//! An account's offline directory on disk: the manifest read back (and what
//! to do when it can't be), written atomically, the listing, and the
//! cleaning after a stop halfway (the phone's storage.ts).

use super::manifest::{self, FileStat, Manifest, Pending, MANIFEST, MANIFEST_NEXT, PART, PENDING};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

/// `<base>/ytdl/offline/<uid>` (`offline.dev` for a run against another
/// server, whose accounts aren't these).
pub fn user_dir(base: &Path, uid: &str, dev: bool) -> PathBuf {
    base.join("ytdl").join(if dev { "offline.dev" } else { "offline" }).join(manifest::safe_name(uid))
}

fn mtime_ms(m: &std::fs::Metadata) -> Option<i64> {
    m.modified().ok()?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as i64)
}

/// The directory's files, or None when it can't be listed (it isn't there
/// yet, most likely).
pub fn list(dir: &Path) -> Option<Vec<FileStat>> {
    let rd = std::fs::read_dir(dir).ok()?;
    let mut out = vec![];
    for e in rd.flatten() {
        let Ok(meta) = e.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Some(name) = e.file_name().to_str().map(str::to_string) else { continue };
        out.push(FileStat { name, mtime: mtime_ms(&meta), size: meta.len() });
    }
    Some(out)
}

pub struct ReadBack {
    pub manifest: Manifest,
    /// When the manifest that was read was saved; None when there was none or
    /// it couldn't be read, and then nothing on disk is taken for a leftover.
    pub saved_at: Option<i64>,
    pub files: Option<Vec<FileStat>>,
    /// Copies set aside earlier and read back into `manifest`: to delete once
    /// it's saved.
    pub recovered: Vec<String>,
    /// A copy on disk couldn't be read at all (as opposed to read and found
    /// broken): what it lists may still be there, so nothing counts as unused.
    pub unreadable: bool,
}

enum Copy {
    Whole(Manifest),
    Broken,
    Unreadable,
}

fn read_copy(path: &Path) -> Copy {
    // a failed read can be a moment's trouble (an antivirus holding it): once more
    let bytes = std::fs::read(path).or_else(|_| {
        std::thread::sleep(Duration::from_millis(50));
        std::fs::read(path)
    });
    match bytes {
        Ok(b) => manifest::parse(&b).map(Copy::Whole).unwrap_or(Copy::Broken),
        Err(_) => Copy::Unreadable,
    }
}

pub fn read(dir: &Path, now_ms: i64) -> ReadBack {
    let files = list(dir);
    let stat = |name: &str| files.as_ref().and_then(|f| f.iter().find(|s| s.name == name).cloned());
    let mut found: Option<Manifest> = None;
    let mut saved_at = None;
    let mut unreadable = false;
    // A whole MANIFEST_NEXT is newer than MANIFEST: the rename after it
    // didn't happen.
    for name in [MANIFEST_NEXT, MANIFEST] {
        let Some(s) = stat(name) else { continue };
        match read_copy(&dir.join(name)) {
            Copy::Whole(m) => {
                found = Some(m);
                saved_at = s.mtime;
                break;
            }
            Copy::Unreadable => unreadable = true,
            Copy::Broken => {}
        }
    }
    if found.is_none() && stat(MANIFEST).is_some() {
        // Kept rather than overwritten by the next save: a later start reads
        // it back if it can.
        let _ = std::fs::rename(dir.join(MANIFEST), dir.join(manifest::broken_copy(now_ms)));
    }
    let mut recovered = vec![];
    // listed again: a copy may have just been set aside
    for f in list(dir).unwrap_or_default() {
        if !manifest::is_broken_copy(&f.name) {
            continue;
        }
        match read_copy(&dir.join(&f.name)) {
            Copy::Whole(copy) => {
                manifest::merge(found.get_or_insert_with(Manifest::default), copy);
                recovered.push(f.name);
            }
            Copy::Unreadable => unreadable = true,
            Copy::Broken => {}
        }
    }
    ReadBack { manifest: found.unwrap_or_default(), saved_at, files, recovered, unreadable }
}

/// Rename `from` over `to`, trying again for a moment when it fails. On
/// Windows a rename over a file someone has open (an antivirus scanning it,
/// the search indexer) is refused for as long as they hold it.
pub fn rename_over(from: &Path, to: &Path, mut rename: impl FnMut(&Path, &Path) -> io::Result<()>) -> io::Result<()> {
    let mut wait = Duration::from_millis(10);
    let mut tries = 0;
    loop {
        match rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound || tries >= 6 => return Err(e),
            Err(_) => {
                std::thread::sleep(wait);
                wait *= 2;
                tries += 1;
            }
        }
    }
}

/// Through `<name>.next`, renamed over `<name>`: a stop halfway never
/// leaves half a file. If the rename keeps failing the `.next` stays, and
/// `read` takes a whole one before the main file.
pub fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let next = dir.join(format!("{name}.next"));
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&next)?;
        f.write_all(bytes)?;
        // on disk before it takes the main file's place
        f.sync_all()?;
    }
    rename_over(&next, &dir.join(name), |a, b| std::fs::rename(a, b))
}

/// A file of ours (a cover) into the directory as `name`, through
/// `<name>.part` so a stop halfway leaves no half picture under its name.
pub fn write_file(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let part = dir.join(format!("{name}{PART}"));
    std::fs::write(&part, bytes).and_then(|_| rename_over(&part, &dir.join(name), |a, b| std::fs::rename(a, b))).inspect_err(|_| {
        let _ = std::fs::remove_file(&part);
    })
}

pub fn write(dir: &Path, m: &Manifest) -> io::Result<()> {
    let bytes = serde_json::to_vec(m).map_err(io::Error::other)?;
    write_atomic(dir, MANIFEST, &bytes)
}

pub fn read_pending(dir: &Path) -> Pending {
    let read = |name: &str| std::fs::read(dir.join(name)).ok().and_then(|b| serde_json::from_slice::<Pending>(&b).ok());
    read(&format!("{PENDING}.next")).or_else(|| read(PENDING)).unwrap_or_default()
}

pub fn write_pending(dir: &Path, p: &Pending) -> io::Result<()> {
    if p.jobs.is_empty() {
        for name in [PENDING.to_string(), format!("{PENDING}.next")] {
            match std::fs::remove_file(dir.join(name)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        return Ok(());
    }
    let bytes = serde_json::to_vec(p).map_err(io::Error::other)?;
    write_atomic(dir, PENDING, &bytes)
}

/// Deletes what's there of `names`; one already gone is no failure.
pub fn delete(dir: &Path, names: &[String]) {
    for n in names {
        // only names of this directory, never a path out of it
        if n.contains(['/', '\\']) || n.starts_with('.') {
            continue;
        }
        let _ = std::fs::remove_file(dir.join(n));
    }
}

/// Transfers a stop cut short: never finished, never recorded.
pub fn clean_parts(dir: &Path) -> usize {
    let parts: Vec<String> = list(dir).unwrap_or_default().into_iter().map(|f| f.name).filter(|n| n.ends_with(PART)).collect();
    delete(dir, &parts);
    parts.len()
}

/// What a folder and everything in it take.
pub fn dir_size(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .map(|e| match e.metadata() {
            Ok(m) if m.is_dir() => dir_size(&e.path()),
            Ok(m) => m.len(),
            Err(_) => 0,
        })
        .sum()
}

/// The other accounts' folders next to `mine`, with what each takes.
pub fn others(mine: &Path) -> Vec<(PathBuf, u64)> {
    let Some(parent) = mine.parent() else { return vec![] };
    let Ok(rd) = std::fs::read_dir(parent) else { return vec![] };
    rd.flatten()
        .filter(|e| e.path() != mine && e.metadata().is_ok_and(|m| m.is_dir()))
        .map(|e| (e.path(), dir_size(&e.path())))
        .filter(|(_, n)| *n > 0)
        .collect()
}

/// The disk (or the account's quota on it) is full.
pub fn disk_full(e: &io::Error) -> bool {
    if e.kind() == io::ErrorKind::StorageFull {
        return true;
    }
    // what each system calls it, in case the kind isn't mapped
    #[cfg(windows)]
    let codes: &[i32] = &[39, 112]; // ERROR_HANDLE_DISK_FULL, ERROR_DISK_FULL
    #[cfg(target_os = "macos")]
    let codes: &[i32] = &[28, 69]; // ENOSPC, EDQUOT
    #[cfg(all(unix, not(target_os = "macos")))]
    let codes: &[i32] = &[28, 122]; // ENOSPC, EDQUOT
    #[cfg(not(any(windows, unix)))]
    let codes: &[i32] = &[];
    e.raw_os_error().is_some_and(|c| codes.contains(&c))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::offline::manifest::{audio_name, Collection, Entry, Job};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("musa-offline-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample() -> Manifest {
        let t = crate::model::Track { video_id: "a".into(), codec: "mp3".into(), bitrate: "320".into(), ..Default::default() };
        let mut m = Manifest { tracks: vec![Entry::new(&t, audio_name("a", "mp3", "320"), None, 3, "p1")], ..Default::default() };
        m.playlists.insert("p1".into(), Collection { name: "Tren".into(), id: Some("p1".into()), ..Default::default() });
        m
    }

    #[test]
    fn folder_names_hold_on_every_system() {
        let base = Path::new("data");
        assert_eq!(user_dir(base, "42", false), Path::new("data").join("ytdl").join("offline").join("42"));
        assert_eq!(user_dir(base, "42", true), Path::new("data").join("ytdl").join("offline.dev").join("42"));
        // whatever the id, one folder under offline/, never out of it
        for uid in ["..", "../../etc", "..\\..\\x/y", "C:\\Users", "con", ""] {
            let d = user_dir(base, uid, false);
            assert_eq!(d.parent(), Some(Path::new("data").join("ytdl").join("offline").as_path()), "{uid}");
            assert!(d.file_name().unwrap().to_str().unwrap().chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        }
    }

    #[test]
    fn written_whole_and_read_back() {
        let dir = scratch("write");
        let m = sample();
        write(&dir, &m).unwrap();
        assert!(!dir.join(MANIFEST_NEXT).exists());
        let r = read(&dir, 1);
        assert_eq!(r.manifest, m);
        assert!(r.saved_at.is_some() && r.recovered.is_empty() && !r.unreadable);
        // written again over it (on Windows, a rename over a file)
        let mut m2 = m.clone();
        m2.tracks[0].bytes = 99;
        write(&dir, &m2).unwrap();
        assert_eq!(read(&dir, 1).manifest, m2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_whole_next_is_newer_than_the_main_file() {
        let dir = scratch("next");
        write(&dir, &sample()).unwrap();
        let mut newer = sample();
        newer.tracks[0].bytes = 7;
        std::fs::write(dir.join(MANIFEST_NEXT), serde_json::to_vec(&newer).unwrap()).unwrap();
        assert_eq!(read(&dir, 1).manifest, newer);
        // a half-written .next isn't: the main file stands
        std::fs::write(dir.join(MANIFEST_NEXT), b"{\"tracks\": [").unwrap();
        assert_eq!(read(&dir, 1).manifest, sample());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_manifest_is_set_aside_not_overwritten() {
        let dir = scratch("broken");
        std::fs::write(dir.join(MANIFEST), b"{ not json").unwrap();
        let r = read(&dir, 1700);
        assert_eq!(r.manifest, Manifest::default());
        assert_eq!(r.saved_at, None);
        assert!(!dir.join(MANIFEST).exists());
        assert!(dir.join("manifest.json.1700.broken").exists());
        // a copy set aside that does read is merged back in
        std::fs::write(dir.join("manifest.json.1600.broken"), serde_json::to_vec(&sample()).unwrap()).unwrap();
        let r = read(&dir, 1800);
        assert_eq!(r.manifest, sample());
        assert_eq!(r.recovered, ["manifest.json.1600.broken"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rename_refused_for_a_moment_goes_through() {
        let (a, b) = (Path::new("a"), Path::new("b"));
        // as Windows does while someone holds the file
        let mut calls = 0;
        let r = rename_over(a, b, |_, _| {
            calls += 1;
            if calls < 3 { Err(io::Error::from(io::ErrorKind::PermissionDenied)) } else { Ok(()) }
        });
        assert!(r.is_ok());
        assert_eq!(calls, 3);
        // held for good: it gives up, and says why
        let mut calls = 0;
        let r = rename_over(a, b, |_, _| {
            calls += 1;
            Err(io::Error::from_raw_os_error(32))
        });
        assert!(r.is_err());
        assert_eq!(calls, 7);
        // nothing to rename: at once
        let mut calls = 0;
        assert!(rename_over(a, b, |_, _| {
            calls += 1;
            Err(io::Error::from(io::ErrorKind::NotFound))
        })
        .is_err());
        assert_eq!(calls, 1);
    }

    #[test]
    fn saves_cut_short_are_kept_until_they_end() {
        let dir = scratch("pending");
        assert_eq!(read_pending(&dir), Pending::default());
        let p = Pending { jobs: vec![Job { id: "p1".into(), name: "Tren".into(), tracks: vec![crate::model::Track { video_id: "a".into(), ..Default::default() }], ..Default::default() }] };
        write_pending(&dir, &p).unwrap();
        assert_eq!(read_pending(&dir), p);
        // an album's, with its YouTube Music id; and one written before that was kept
        let album = Pending { jobs: vec![Job { id: "album:x|y".into(), ytm_id: Some("MPREb_1".into()), ..Default::default() }] };
        write_pending(&dir, &album).unwrap();
        assert_eq!(read_pending(&dir), album);
        std::fs::write(dir.join(PENDING), br#"{"jobs": [{"id": "p1", "name": "Tren", "tracks": []}]}"#).unwrap();
        assert_eq!(read_pending(&dir).jobs[0].ytm_id, None);
        write_pending(&dir, &Pending::default()).unwrap();
        assert!(!dir.join(PENDING).exists());
        assert_eq!(read_pending(&dir), Pending::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleaning_up_after_a_stop() {
        let dir = scratch("clean");
        std::fs::write(dir.join("a__mp3__320.mp3.part"), b"half").unwrap();
        std::fs::write(dir.join("b__mp3__320.mp3"), b"whole").unwrap();
        assert_eq!(clean_parts(&dir), 1);
        let names: Vec<String> = list(&dir).unwrap().into_iter().map(|f| f.name).collect();
        assert_eq!(names, ["b__mp3__320.mp3"]);
        // never a path out of the folder
        let outside = dir.parent().unwrap().join(format!("musa-outside-{}", std::process::id()));
        std::fs::write(&outside, b"x").unwrap();
        delete(&dir, &[format!("../{}", outside.file_name().unwrap().to_str().unwrap()), "missing.mp3".into()]);
        assert!(outside.exists());
        let _ = std::fs::remove_file(&outside);
        assert!(list(&dir.join("nope")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn other_accounts_folders_and_their_size() {
        let root = scratch("others");
        let mine = root.join("1");
        let theirs = root.join("2");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::create_dir_all(&theirs).unwrap();
        std::fs::create_dir_all(root.join("3")).unwrap();
        std::fs::write(mine.join("a.mp3"), vec![0; 10]).unwrap();
        std::fs::write(theirs.join("b.mp3"), vec![0; 25]).unwrap();
        assert_eq!(others(&mine), [(theirs, 25)]);
        assert_eq!(dir_size(&root), 35);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_full_disk_reads_as_one() {
        assert!(disk_full(&io::Error::from(io::ErrorKind::StorageFull)));
        #[cfg(all(unix, not(target_os = "macos")))]
        assert!(disk_full(&io::Error::from_raw_os_error(28)));
        #[cfg(windows)]
        assert!(disk_full(&io::Error::from_raw_os_error(112)));
        assert!(!disk_full(&io::Error::from(io::ErrorKind::PermissionDenied)));
    }
}
