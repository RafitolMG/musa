//! Import into the library: a YouTube or YouTube Music playlist link, which is
//! downloaded as is, or a wishlist — a public Spotify playlist link, or a list
//! (Exportify CSV or "Artist - Title" lines) — whose songs the server finds on
//! YouTube Music one by one. Admins also get the playlists of the YouTube Music
//! account the server signs in with. Either way the job is followed over its
//! progress socket.

use crate::app::App;
use crate::*;
use serde::Deserialize;
use serde_json::{json, Value};
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};
use std::rc::Rc;

#[derive(Default)]
pub struct ImportState {
    gen: u64,
    phase: &'static str,
    error: String,
    playlist: String,
    capped: bool,
    total: i64,
    pct: f64,
    current: String,
    imported: i64,
    reused: i64,
    no_match: i64,
    skipped: i64,
    skips: Vec<(String, String)>,
    socket: Option<tokio::task::JoinHandle<()>>,
    /// The YouTube Music account's playlists; kept across imports.
    ytm: Vec<YtmPlaylist>,
    ytm_error: String,
}

#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct YtmPlaylist {
    id: String,
    title: String,
    count: Option<i64>,
    thumbnail: Option<String>,
    url: String,
    /// The in-app copy, when it was imported already.
    playlist_id: Option<String>,
}

/// A YouTube or YouTube Music playlist link, which is downloaded as is rather
/// than searched for track by track.
fn youtube_playlist_url(text: &str) -> Option<String> {
    let s = text.trim();
    if s.is_empty() || s.contains(char::is_whitespace) {
        return None;
    }
    let u = url::Url::parse(s).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let host = u.host_str()?.to_ascii_lowercase();
    let youtube = host == "youtu.be" || host == "youtube.com" || host.ends_with(".youtube.com");
    let list = u.query_pairs().any(|(k, v)| k == "list" && !v.is_empty());
    (youtube && list).then(|| s.to_string())
}

/// One http(s) link and nothing else (a Spotify playlist): the server names
/// the list after it, so it isn't sent a stand-in name.
fn is_link(text: &str) -> bool {
    let s = text.trim();
    let rest = s.strip_prefix("https://").or_else(|| s.strip_prefix("http://"));
    rest.is_some_and(|r| !r.is_empty() && !r.contains(char::is_whitespace))
}

/// Exportify names its files after the playlist, lowercased and with `_` for
/// spaces: "late_night_drive.csv" → "Late night drive".
fn name_from_file(file: &str) -> String {
    let base = file.rsplit_once('.').map(|(b, _)| b).unwrap_or(file);
    let base = base.split('_').filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    let mut c = base.trim().chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

/// The likes lists, which the server would name in English: YouTube Music's
/// (LM) and YouTube's (LL).
pub fn liked_list_name(list_id: &str) -> Option<&'static str> {
    match list_id {
        "LM" => Some("import.ytmLiked"),
        "LL" => Some("import.ytLiked"),
        _ => None,
    }
}

impl App {
    pub fn wire_import(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Imp>();
        let weak = Rc::downgrade(self);
        g.on_start(move || {
            if let Some(app) = weak.upgrade() {
                app.import_start();
            }
        });
        let weak = Rc::downgrade(self);
        g.on_upload(move || {
            let Some(app) = weak.upgrade() else { return };
            let title = app.t("import.uploadCsv");
            app.fetch(
                async move {
                    let file = rfd::AsyncFileDialog::new().set_title(&title).add_filter("CSV", &["csv", "txt"]).pick_file().await;
                    let Some(file) = file else { return Ok(None) };
                    let bytes = file.read().await;
                    Ok(Some((String::from_utf8_lossy(&bytes).into_owned(), file.file_name())))
                },
                |app, r| {
                    if let Ok(Some((text, file))) = r {
                        let ui = app.ui();
                        let g = ui.global::<Imp>();
                        g.set_source(text.into());
                        g.set_name(name_from_file(&file).into());
                    }
                },
            );
        });
        let weak = Rc::downgrade(self);
        g.on_ytm_import(move |i| {
            if let Some(app) = weak.upgrade() {
                app.import_account_playlist(i as usize);
            }
        });
    }

    fn import_start(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Imp>();
        let source = g.get_source().trim().to_string();
        let name = g.get_name().trim().to_string();
        if source.is_empty() {
            return;
        }
        let (path, body) = match youtube_playlist_url(&source) {
            Some(url) => ("/api/download-playlist", json!({ "url": url, "name": (!name.is_empty()).then_some(name) })),
            None => {
                // A pasted list has no name of its own, and the server's stand-in is English.
                let name = if !name.is_empty() {
                    Some(name)
                } else if !is_link(&source) {
                    Some(self.t("import.defaultName"))
                } else {
                    None
                };
                ("/api/import/tracklist", json!({ "source": source, "name": name }))
            }
        };
        self.import_run(path, body, String::new());
    }

    fn import_account_playlist(self: &Rc<Self>, index: usize) {
        let Some(p) = self.import.borrow().ytm.get(index).cloned() else { return };
        let title = self.ytm_title(&p);
        self.import_run("/api/download-playlist", json!({ "url": p.url, "name": title }), title);
    }

    fn ytm_title(&self, p: &YtmPlaylist) -> String {
        liked_list_name(&p.id).map(|k| self.t(k)).unwrap_or_else(|| p.title.clone())
    }

    /// Starts an import job and follows it; `title` shows until the server
    /// names the playlist.
    fn import_run(self: &Rc<Self>, path: &'static str, body: Value, title: String) {
        if self.import.borrow().phase == "running" {
            return;
        }
        let gen = {
            let mut s = self.import.borrow_mut();
            if let Some(h) = s.socket.take() {
                h.abort();
            }
            let gen = s.gen + 1;
            let ytm = std::mem::take(&mut s.ytm);
            let ytm_error = std::mem::take(&mut s.ytm_error);
            *s = ImportState { gen, phase: "running", playlist: title, ytm, ytm_error, ..Default::default() };
            gen
        };
        self.import_render();
        let api = self.api();
        self.fetch(async move { api.post::<Value>(path, body).await }, move |app, r| {
            if app.import.borrow().gen != gen {
                return;
            }
            match r.map(|v| v.get("job_id").and_then(Value::as_str).map(str::to_string)) {
                Ok(Some(id)) => {
                    app.import_follow(&id, gen);
                    app.poll_jobs();
                }
                Ok(None) => app.import_failed(gen, String::new()),
                Err(e) => app.import_failed(gen, app.error_text(&e)),
            }
        });
    }

    fn import_failed(self: &Rc<Self>, gen: u64, msg: String) {
        if self.import.borrow().gen != gen {
            return;
        }
        {
            let mut s = self.import.borrow_mut();
            s.phase = "error";
            if s.error.is_empty() {
                s.error = msg;
            }
        }
        self.import_render();
    }

    fn import_follow(self: &Rc<Self>, id: &str, gen: u64) {
        let (task, mut rx) = self.job_socket(id);
        self.import.borrow_mut().socket = Some(task);
        let weak = Rc::downgrade(self);
        let _ = slint::spawn_local(async move {
            let mut ended = false;
            let mut lost = false;
            let mut snapshot = String::new();
            while let Some(ev) = rx.recv().await {
                let Some(app) = weak.upgrade() else { return };
                if app.import.borrow().gen != gen {
                    return;
                }
                if ev.get("type").and_then(Value::as_str) == Some(crate::downloads::SOCKET_LOST) {
                    lost = true;
                    continue;
                }
                if let Some(s) = ev.get("job").and_then(|j| j.get("status")).and_then(Value::as_str) {
                    snapshot = s.to_string();
                }
                if app.import_event(&ev) {
                    ended = true;
                    break;
                }
            }
            let Some(app) = weak.upgrade() else { return };
            if ended || app.import.borrow().gen != gen {
                return;
            }
            // the socket closed without a last word
            if snapshot == "done" {
                {
                    let mut s = app.import.borrow_mut();
                    s.pct = 100.0;
                    s.phase = "done";
                }
                app.import_landed();
                app.import_render();
                return;
            }
            // still running on the server, we just can't follow it
            let msg = app.t(if lost { "import.lostConnection" } else { "import.maybeRunning" });
            app.import_failed(gen, msg);
        });
    }

    /// One live event; true when the import has ended.
    fn import_event(self: &Rc<Self>, ev: &Value) -> bool {
        let str_of = |k: &str| ev.get(k).and_then(Value::as_str).map(str::to_string);
        let num = |k: &str| ev.get(k).and_then(Value::as_i64).unwrap_or(0);
        let kind = ev.get("type").and_then(Value::as_str).unwrap_or_default();
        let mut end = false;
        {
            let mut s = self.import.borrow_mut();
            match kind {
                "snapshot" => {
                    let j = &ev["job"];
                    if let Some(t) = j.get("playlist_title").and_then(Value::as_str) {
                        s.playlist = t.to_string();
                    }
                    if let Some(n) = j.get("playlist_count").and_then(Value::as_i64).filter(|n| *n > 0) {
                        s.total = n;
                    }
                }
                "metadata" => {
                    s.playlist = str_of("title").unwrap_or_default();
                    s.total = num("count");
                    s.capped = ev.get("capped").and_then(Value::as_bool).unwrap_or(false);
                }
                "track" => s.current = str_of("title").unwrap_or_default(),
                "progress" => s.pct = ev.get("value").and_then(Value::as_f64).unwrap_or(0.0),
                "track_skipped" => {
                    let message = str_of("message").unwrap_or_default();
                    // a server from before `reason` only said so in English
                    let reason = str_of("reason").unwrap_or_else(|| if message.contains("no match") { "no_match".into() } else { String::new() });
                    if reason == "no_match" {
                        s.no_match += 1;
                    } else {
                        s.skipped += 1;
                    }
                    s.skips.push((str_of("title").unwrap_or_else(|| "?".into()), api::event_says(&self.lang(), &reason, &message)));
                }
                "done" => {
                    s.imported = num("imported");
                    s.reused = num("reused");
                    s.no_match = num("no_match");
                    s.skipped = num("skipped");
                    s.pct = 100.0;
                    s.current.clear();
                    s.phase = "done";
                    end = true;
                }
                "error" => {
                    s.error = str_of("message").map(|m| api::event_says(&self.lang(), &str_of("reason").unwrap_or_default(), &m)).unwrap_or_else(|| self.t("import.failed"));
                    s.phase = "error";
                    end = true;
                }
                "cancelled" => {
                    s.phase = "idle";
                    end = true;
                }
                _ => return false,
            }
        }
        if self.import.borrow().phase == "done" {
            self.import_landed();
        }
        if end {
            if let Some(h) = self.import.borrow_mut().socket.take() {
                h.abort();
            }
        }
        self.import_render();
        end
    }

    /// The new songs and the playlist show up everywhere.
    fn import_landed(self: &Rc<Self>) {
        self.refresh_library();
        self.refresh_lists();
        self.poll_jobs();
        self.load_ytm_playlists();
    }

    /// The account's playlists, for admins. Hidden when the server has no
    /// cookies (409) or predates the list (404).
    pub fn load_ytm_playlists(self: &Rc<Self>) {
        if !self.ui().global::<Session>().get_admin() {
            {
                let mut s = self.import.borrow_mut();
                s.ytm.clear();
                s.ytm_error.clear();
            }
            self.ytm_render();
            return;
        }
        let api = self.api();
        self.fetch(async move { api.get::<Vec<YtmPlaylist>>("/api/ytm/playlists").await }, |app, r| {
            {
                let mut s = app.import.borrow_mut();
                match r {
                    Ok(list) => {
                        s.ytm = list;
                        s.ytm_error.clear();
                    }
                    Err(e) if e.status == 404 || e.status == 409 => {
                        s.ytm.clear();
                        s.ytm_error.clear();
                    }
                    Err(e) => {
                        s.ytm.clear();
                        s.ytm_error = app.error_text(&e);
                    }
                }
            }
            app.ytm_render();
        });
    }

    fn ytm_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Imp>();
        let s = self.import.borrow();
        let rows: Vec<YtmRow> = s
            .ytm
            .iter()
            .map(|p| YtmRow {
                title: self.ytm_title(p).into(),
                count: p.count.map(|n| self.tp("common.tracks", &[("n", &n.to_string())])).unwrap_or_default().into(),
                cover: p.thumbnail.clone().unwrap_or_default().into(),
                playlist: p.playlist_id.clone().unwrap_or_default().into(),
            })
            .collect();
        g.set_ytm(ModelRc::new(VecModel::from(rows)));
        g.set_ytm_error(s.ytm_error.clone().into());
    }

    pub fn import_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Imp>();
        let s = self.import.borrow();
        g.set_phase(if s.phase.is_empty() { "idle" } else { s.phase }.into());
        g.set_error(s.error.clone().into());
        g.set_playlist(s.playlist.clone().into());
        g.set_capped(if s.capped { self.tp("import.capped", &[("n", &s.total.to_string())]) } else { String::new() }.into());
        g.set_total(if s.total > 0 { self.tp("common.tracks", &[("n", &s.total.to_string())]) } else { String::new() }.into());
        g.set_pct(s.pct as f32);
        g.set_current(s.current.clone().into());
        let count = |k: &str, n: i64| if n > 0 { self.tp(k, &[("n", &n.to_string())]) } else { String::new() };
        g.set_new_text(self.tp("import.new", &[("n", &s.imported.to_string())]).into());
        g.set_reused_text(count("import.reused", s.reused).into());
        g.set_no_match_text(count("import.noMatch", s.no_match).into());
        g.set_skipped_text(count("import.skipped", s.skipped).into());
        g.set_problems(count("import.problems", s.skips.len() as i64).into());
        let skips: Vec<ImportSkip> = s.skips.iter().map(|(t, m)| ImportSkip { title: SharedString::from(t.as_str()), message: SharedString::from(m.as_str()) }).collect();
        g.set_skips(ModelRc::new(VecModel::from(skips)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_likes_lists_are_named_in_the_apps_language() {
        assert_eq!(liked_list_name("LM"), Some("import.ytmLiked"));
        assert_eq!(liked_list_name("LL"), Some("import.ytLiked"));
        assert_eq!(liked_list_name("PLabc"), None);
        assert_eq!(crate::i18n::t("es", "import.ytLiked", &[]), "Vídeos que te gustan");
    }

    #[test]
    fn youtube_playlist_links_are_told_apart_from_lists() {
        let ok = [
            "https://music.youtube.com/playlist?list=PLabc",
            " https://www.youtube.com/playlist?list=LM ",
            "https://www.youtube.com/watch?v=abc&list=PLabc",
            "https://youtu.be/abc?list=PLabc",
        ];
        for u in ok {
            assert_eq!(youtube_playlist_url(u).as_deref(), Some(u.trim()), "{u}");
        }
        let no = [
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
            "https://www.youtube.com/watch?v=abc",
            "https://music.youtube.com/playlist?list=",
            "https://notyoutube.com/playlist?list=PLabc",
            "Quevedo - Columbia",
            "https://music.youtube.com/playlist?list=PLabc\nRosalía - Despechá",
        ];
        for u in no {
            assert_eq!(youtube_playlist_url(u), None, "{u}");
        }
    }

    #[test]
    fn only_a_lone_link_goes_without_a_name() {
        assert!(is_link("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"));
        assert!(is_link("  http://example.com/x \n"));
        for no in ["Quevedo - Columbia", "https://a.com/x\nRosalía - Despechá", "https://", "title,artist\nA,B", "ftp://x"] {
            assert!(!is_link(no), "{no}");
        }
    }
}
