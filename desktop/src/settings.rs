//! What the app keeps between runs, in the OS config dir: the server, the
//! language, the accent, the session and the player's volume.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

pub const DEFAULT_SERVER: &str = "https://musa.rafitolmg.dev";

/// The same server under the name it had before MUSA moved to its own domain.
/// Installs from then have it saved; they move over with their session, which
/// the server takes under either name.
const OLD_SERVERS: [&str; 1] = ["https://ytdl.rafitolmg.dev"];

fn moved(server: String) -> String {
    if OLD_SERVERS.contains(&server.trim_end_matches('/')) { DEFAULT_SERVER.into() } else { server }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct Settings {
    pub server: String,
    /// "auto", "es" or "en"
    pub lang: String,
    /// The `ytdl_session` cookie.
    pub session: Option<String>,
    /// Who signed in last, as the server said: shown when it can't be
    /// reached, and the queue kept is theirs.
    #[serde(default)]
    pub account: Option<crate::model::WhoAmI>,
    pub volume: f32,
    pub muted: bool,
    /// Liked songs: 0 recent, 1 title, 2 artist.
    #[serde(default)]
    pub liked_sort: usize,
    /// Library cards: 0 recent, 1 name, 2 count.
    #[serde(default)]
    pub library_sort: usize,
    /// From before these went by account (`by_account`): the first account
    /// signed in takes them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recent_searches: Vec<String>,
    /// The new version whose notice was closed: it isn't shown again.
    #[serde(default)]
    pub update_dismissed: String,
    /// The accent colour: "magenta", "cian" or "violeta" (the web's
    /// `ytdl.voice`). Only on this computer.
    pub voice: String,
    /// The best quality a video is streamed in (video::QUALITIES).
    pub video_quality: u32,
    /// The video's own volume in the window (0 to 1), apart from the music's.
    pub video_volume: f32,
    pub video_muted: bool,
    /// This install among the account's devices (MUSA Connect), made once.
    pub device_id: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    youtube_invite_hidden: bool,
    /// What each account keeps here, by its user id.
    #[serde(default)]
    pub by_account: HashMap<String, AccountPrefs>,
}

/// What's one account's own on this computer.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct AccountPrefs {
    pub recent_searches: Vec<String>,
    /// The videos zone's invitation to connect a YouTube account was hidden.
    pub youtube_invite_hidden: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            server: DEFAULT_SERVER.into(),
            lang: "auto".into(),
            session: None,
            account: None,
            volume: 1.0,
            muted: false,
            liked_sort: 0,
            library_sort: 0,
            recent_searches: vec![],
            update_dismissed: String::new(),
            voice: "magenta".into(),
            video_quality: crate::video::DEFAULT_QUALITY,
            video_volume: 1.0,
            video_muted: false,
            device_id: String::new(),
            youtube_invite_hidden: false,
            by_account: HashMap::new(),
        }
    }
}

/// YTDL_URL points a run at another server (a local backend); its settings
/// live apart so they never touch the real ones.
fn override_url() -> Option<String> {
    std::env::var("YTDL_URL").ok().map(|u| u.trim_end_matches('/').to_string()).filter(|u| !u.is_empty())
}

/// `<config>/ytdl/<stem>.json`, or `<stem>.dev.json` for a run against
/// another server.
pub fn file(stem: &str) -> Option<PathBuf> {
    let name = if override_url().is_some() { format!("{stem}.dev.json") } else { format!("{stem}.json") };
    Some(dirs::config_dir()?.join("ytdl").join(name))
}

fn path() -> Option<PathBuf> {
    file("settings")
}

/// Through `<name>.tmp`, so a crash halfway never leaves half a file; only
/// this user can read it.
pub fn write_atomic(p: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, p)
}

impl Settings {
    pub fn load() -> Settings {
        let mut s: Settings = path()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        s.server = moved(s.server);
        if let Some(url) = override_url() {
            if url != s.server {
                s.server = url;
                s.session = None;
                s.account = None;
            }
        }
        s.adopt_shared();
        s
    }

    fn uid(&self) -> &str {
        self.account.as_ref().map(|a| a.user_id.as_str()).unwrap_or_default()
    }

    /// The account's own: the one signed in, or the last one.
    pub fn mine(&self) -> AccountPrefs {
        self.by_account.get(self.uid()).cloned().unwrap_or_default()
    }

    /// To change the account's own.
    pub fn mine_mut(&mut self) -> &mut AccountPrefs {
        let uid = self.uid().to_string();
        self.adopt_shared();
        self.by_account.entry(uid).or_default()
    }

    /// What was everyone's goes to the account signed in now, once.
    pub fn adopt_shared(&mut self) {
        let uid = self.uid().to_string();
        if uid.is_empty() || (self.recent_searches.is_empty() && !self.youtube_invite_hidden) {
            return;
        }
        let mine = self.by_account.entry(uid).or_default();
        if mine.recent_searches.is_empty() {
            mine.recent_searches = std::mem::take(&mut self.recent_searches);
        }
        mine.youtube_invite_hidden |= std::mem::take(&mut self.youtube_invite_hidden);
        self.recent_searches.clear();
    }

    pub fn save(&self) {
        let Some(p) = path() else { return };
        let Ok(bytes) = serde_json::to_vec_pretty(self) else { return };
        let _ = write_atomic(&p, &bytes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_old_domain_moves_to_the_new_one() {
        assert_eq!(moved("https://ytdl.rafitolmg.dev".into()), DEFAULT_SERVER);
        assert_eq!(moved("https://ytdl.rafitolmg.dev/".into()), DEFAULT_SERVER);
        assert_eq!(moved("http://localhost:9877".into()), "http://localhost:9877");
        assert_eq!(moved(DEFAULT_SERVER.into()), DEFAULT_SERVER);
    }

    #[test]
    fn searches_and_the_invite_go_by_account() {
        let who = |id: &str| Some(crate::model::WhoAmI { user_id: id.into(), ..Default::default() });
        let mut s: Settings = serde_json::from_str(r#"{"recent_searches": ["rosalía", "bad bunny"], "youtube_invite_hidden": true}"#).unwrap();
        // the first account in takes what was shared
        s.account = who("a");
        s.adopt_shared();
        assert_eq!(s.mine(), AccountPrefs { recent_searches: vec!["rosalía".into(), "bad bunny".into()], youtube_invite_hidden: true });
        let saved = serde_json::to_value(&s).unwrap();
        assert!(saved.get("recent_searches").is_none() && saved.get("youtube_invite_hidden").is_none());
        // the next one starts with nothing of it
        s.account = who("b");
        assert_eq!(s.mine(), AccountPrefs::default());
        s.mine_mut().recent_searches.push("c. tangana".into());
        s.account = who("a");
        assert_eq!(s.mine().recent_searches, ["rosalía", "bad bunny"]);
        let back: Settings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back.by_account.len(), 2);
    }

    #[test]
    fn a_file_with_keys_from_before_still_loads() {
        let s: Settings = serde_json::from_str(r#"{"server": "http://localhost:9877", "session": "abc", "videos_dismissed": true}"#).unwrap();
        assert_eq!((s.server.as_str(), s.session.as_deref(), s.voice.as_str()), ("http://localhost:9877", Some("abc"), "magenta"));
    }
}
