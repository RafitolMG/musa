//! The videos this app saved on this computer, a list for each account
//! (videos-<id>.json, next to the settings), for the videos zone. Only
//! what's needed to show and open them: the file itself is the person's.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct SavedVideo {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub thumbnail: String,
    pub duration_sec: Option<f64>,
    /// Absolute.
    pub path: String,
    pub size: u64,
    /// RFC 3339, local time.
    pub saved_at: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Stored {
    videos: Vec<SavedVideo>,
}

/// The account's list.
pub fn file_for(uid: &str) -> Option<PathBuf> {
    if uid.is_empty() {
        return None;
    }
    crate::settings::file(&format!("videos-{}", crate::offline::manifest::safe_name(uid)))
}

/// Before the lists went by account, there was one for everyone: the
/// account signed in at the first start since takes it (the files stay
/// where they are).
pub fn adopt_shared(uid: &str) {
    if let (Some(shared), Some(mine)) = (crate::settings::file("videos"), file_for(uid)) {
        adopt(&shared, &mine);
    }
}

fn adopt(shared: &Path, mine: &Path) {
    if shared.exists() && !mine.exists() {
        if let Err(e) = std::fs::rename(shared, mine) {
            eprintln!("videos: couldn't move {}: {e}", shared.display());
        }
    }
}

/// Nothing (or something unreadable) there is an empty list.
pub fn load(path: &Path) -> Vec<SavedVideo> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<Stored>(&b).ok()).map(|s| s.videos).unwrap_or_default()
}

pub fn store(path: &Path, videos: &[SavedVideo]) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(&Stored { videos: videos.to_vec() }).map_err(std::io::Error::other)?;
    crate::settings::write_atomic(path, &bytes)
}

/// Newest first; saved again over the same file, it moves up.
pub fn add(videos: &mut Vec<SavedVideo>, v: SavedVideo) {
    videos.retain(|x| x.path != v.path);
    videos.insert(0, v);
}

/// The files that are surely gone. One that can't be looked at (a drive
/// that's slow to answer, no permission) stays: it may come back.
pub fn gone(paths: &[String], exists: impl Fn(&Path) -> std::io::Result<bool>) -> Vec<String> {
    paths.iter().filter(|p| matches!(exists(Path::new(p)), Ok(false))).cloned().collect()
}

/// True if any went.
pub fn drop_paths(videos: &mut Vec<SavedVideo>, paths: &[String]) -> bool {
    let before = videos.len();
    videos.retain(|v| !paths.contains(&v.path));
    videos.len() != before
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video(id: &str, path: &str) -> SavedVideo {
        SavedVideo { video_id: id.into(), title: format!("Video {id}"), path: path.into(), size: 10, ..Default::default() }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("musa-videos-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_list_survives_a_restart() {
        let dir = scratch("store");
        let file = dir.join("sub").join("videos.json");
        assert!(load(&file).is_empty());
        let mut list = vec![];
        add(&mut list, video("a", "/v/a.mp4"));
        add(&mut list, SavedVideo { channel: "Chan".into(), thumbnail: "https://i.ytimg.com/vi/b/hq.jpg".into(), duration_sec: Some(61.5), saved_at: "2026-12-19T17:00:00+01:00".into(), ..video("b", "/v/b.mp4") });
        store(&file, &list).unwrap();
        assert_eq!(load(&file), list);
        assert!(!file.with_extension("json.tmp").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // a broken file is an empty list, not a crash
        std::fs::write(&file, b"{ not json").unwrap();
        assert!(load(&file).is_empty());
        // fields it doesn't know yet, or lacks, don't lose the rest
        std::fs::write(&file, br#"{"videos":[{"video_id":"c","path":"/v/c.mp4","later":1}]}"#).unwrap();
        assert_eq!(load(&file), vec![SavedVideo { video_id: "c".into(), path: "/v/c.mp4".into(), ..Default::default() }]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_shared_list_goes_to_the_first_account() {
        let dir = scratch("adopt");
        let (shared, a, b) = (dir.join("videos.json"), dir.join("videos-a.json"), dir.join("videos-b.json"));
        store(&shared, &[video("x", "/v/x.mp4")]).unwrap();
        adopt(&shared, &a);
        assert_eq!(load(&a), [video("x", "/v/x.mp4")]);
        assert!(!shared.exists());
        // the next account starts with a list of its own
        adopt(&shared, &b);
        assert!(load(&b).is_empty());
        // one already there isn't overwritten
        store(&shared, &[video("y", "/v/y.mp4")]).unwrap();
        adopt(&shared, &a);
        assert_eq!(load(&a), [video("x", "/v/x.mp4")]);
        assert!(file_for("").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn newest_first_and_one_entry_per_file() {
        let mut list = vec![];
        add(&mut list, video("a", "/v/a.mp4"));
        add(&mut list, video("b", "/v/b.mp4"));
        // the same video saved twice, to two files: both are there
        add(&mut list, video("a", "/v/a (1).mp4"));
        // saved again over a file: it comes up, once
        add(&mut list, SavedVideo { size: 99, ..video("b", "/v/b.mp4") });
        let order: Vec<(&str, u64)> = list.iter().map(|v| (v.path.as_str(), v.size)).collect();
        assert_eq!(order, [("/v/b.mp4", 99), ("/v/a (1).mp4", 10), ("/v/a.mp4", 10)]);
    }

    #[test]
    fn files_that_are_gone_leave_the_list() {
        let dir = scratch("prune");
        let here = dir.join("here.mp4");
        std::fs::write(&here, b"x").unwrap();
        let mut list = vec![video("a", here.to_str().unwrap()), video("b", dir.join("deleted.mp4").to_str().unwrap()), video("c", "/unreadable/c.mp4")];
        let paths: Vec<String> = list.iter().map(|v| v.path.clone()).collect();
        let exists = |p: &Path| if p.starts_with("/unreadable") { Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)) } else { p.try_exists() };
        let went = gone(&paths, exists);
        assert_eq!(went, [dir.join("deleted.mp4").to_str().unwrap()]);
        assert!(drop_paths(&mut list, &went));
        assert_eq!(list.iter().map(|v| v.video_id.as_str()).collect::<Vec<_>>(), ["a", "c"]);
        assert!(!drop_paths(&mut list, &went));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
