//! Videos: watching one in the system's video player (search's Videos tab,
//! a saved file), and the library's list of those saved on this computer.

use crate::api::ApiError;
use crate::app::App;
use crate::player::cmd::PlayerCmd;
use crate::video::{self, Media, Player};
use crate::videos::{self, SavedVideo};
use crate::*;
use serde::Deserialize;
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::rc::Rc;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

/// A player that quits this soon, and with an error, couldn't open it.
const EARLY_EXIT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct VideosState {
    /// Read from disk the first time it's needed.
    list: Option<Vec<SavedVideo>>,
    /// The files of the rows on screen, in order.
    rows: Vec<String>,
    /// The video being looked up to watch.
    opening: Option<String>,
    /// The file the remove sheet is about.
    removing: Option<String>,
}

/// `GET /api/video/{id}`: only what the desktop uses.
#[derive(Deserialize, Default)]
#[serde(default)]
struct VideoInfo {
    title: String,
    hls: Option<String>,
    progressive: Option<String>,
}

/// What's known of a video when it lands on disk.
pub struct VideoMeta {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub thumbnail: String,
    pub duration_sec: Option<f64>,
}

impl App {
    pub fn wire_videos(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Vids>();
        macro_rules! on {
            ($set:ident, |$app:ident $(, $arg:ident)*| $body:expr) => {{
                let weak = Rc::downgrade(self);
                g.$set(move |$($arg),*| {
                    if let Some($app) = weak.upgrade() {
                        $body;
                    }
                });
            }};
        }
        on!(on_play, |app, i| app.saved_play(i));
        on!(on_reveal, |app, i| app.saved_reveal(i));
        on!(on_remove, |app, i| app.saved_remove(i));
        on!(on_confirm_remove, |app, delete| app.saved_confirm_remove(delete));
        on!(on_close_remove, |app| {
            app.videos.borrow_mut().removing = None;
            app.ui().global::<Vids>().set_removing(false);
        });
    }

    fn with_saved<R>(&self, f: impl FnOnce(&mut Vec<SavedVideo>) -> R) -> R {
        let mut s = self.videos.borrow_mut();
        let list = s.list.get_or_insert_with(|| videos::file().map(|p| videos::load(&p)).unwrap_or_default());
        f(list)
    }

    fn saved_store(&self) {
        let Some(p) = videos::file() else { return };
        if let Err(e) = self.with_saved(|l| videos::store(&p, l)) {
            eprintln!("videos: couldn't write {}: {e}", p.display());
        }
    }

    /// The count the library's Vídeos tab shows by, and the list if it's on
    /// screen.
    fn saved_changed(self: &Rc<Self>) {
        let n = self.with_saved(|l| l.len());
        self.ui().global::<Vids>().set_count(n as i32);
        let route = self.current();
        if route.page == "library" && route.arg == "videos" {
            self.lib_render();
        }
    }

    /// The library is opening: its Vídeos tab is there if there's one, and
    /// files deleted meanwhile leave the list (off this thread: a drive can
    /// take its time to answer).
    pub fn saved_check(self: &Rc<Self>) {
        let n = self.with_saved(|l| l.len());
        self.ui().global::<Vids>().set_count(n as i32);
        let paths: Vec<String> = self.with_saved(|l| l.iter().map(|v| v.path.clone()).collect());
        if paths.is_empty() {
            return;
        }
        self.fetch(
            async move { Ok(tokio::task::spawn_blocking(move || videos::gone(&paths, |p| p.try_exists())).await.unwrap_or_default()) },
            |app, r| {
                let went = r.unwrap_or_default();
                if app.with_saved(|l| videos::drop_paths(l, &went)) {
                    app.saved_store();
                    app.saved_changed();
                }
            },
        );
    }

    /// A video was saved to `path`: into the list, and a way there.
    pub fn video_saved(self: &Rc<Self>, meta: VideoMeta, path: &str) {
        let v = SavedVideo {
            video_id: meta.video_id,
            title: meta.title,
            channel: meta.channel,
            thumbnail: meta.thumbnail,
            duration_sec: meta.duration_sec,
            path: path.to_string(),
            size: std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
            saved_at: chrono::Local::now().to_rfc3339(),
        };
        self.with_saved(|l| videos::add(l, v));
        self.saved_store();
        self.saved_changed();
        let text = format!("{} · {path}", self.t("capture.done"));
        self.toast_action(&text, &self.t("search.videos"), |app| app.go("library", "videos"));
    }

    /// The library's Vídeos tab, filtered (`f` folded, `q` as typed).
    pub fn saved_render(self: &Rc<Self>, f: &str, q: &str) {
        let ui = self.ui();
        let g = ui.global::<Lib>();
        let all = self.with_saved(|l| l.clone());
        let shown: Vec<&SavedVideo> = all.iter().filter(|v| f.is_empty() || videos::matches(v, f)).collect();
        if all.is_empty() {
            g.set_notice(self.t("videos.empty").into());
            g.set_notice_hint(self.t("videos.emptyHint").into());
        } else if shown.is_empty() {
            g.set_notice(self.tp("search.noResults", &[("q", q)]).into());
        }
        let lang = self.lang();
        let items: Vec<SavedVideoItem> = shown
            .iter()
            .map(|v| {
                let size = (v.size > 0).then(|| fmt::size(&lang, v.size));
                let sub = [Some(v.channel.clone()).filter(|c| !c.is_empty()), size].into_iter().flatten().collect::<Vec<_>>().join(" · ");
                SavedVideoItem {
                    title: if v.title.is_empty() { file_name(&v.path) } else { v.title.clone() }.into(),
                    sub: sub.into(),
                    thumb: v.thumbnail.clone().into(),
                    duration: fmt::opt_duration(v.duration_sec).into(),
                }
            })
            .collect();
        self.videos.borrow_mut().rows = shown.iter().map(|v| v.path.clone()).collect();
        ui.global::<Vids>().set_items(ModelRc::new(VecModel::from(items)));
    }

    fn saved_row(&self, i: i32) -> Option<SavedVideo> {
        let path = self.videos.borrow().rows.get(usize::try_from(i).ok()?).cloned()?;
        self.with_saved(|l| l.iter().find(|v| v.path == path).cloned())
    }

    /// Its file is gone after all: out of the list, and said.
    fn saved_gone(self: &Rc<Self>, path: &str) {
        self.with_saved(|l| videos::drop_paths(l, &[path.to_string()]));
        self.saved_store();
        self.saved_changed();
        self.toast_info(&self.t("videos.gone"));
    }

    fn saved_play(self: &Rc<Self>, i: i32) {
        if let Some(v) = self.saved_row(i) {
            self.play_file(v);
        }
    }

    /// A saved video, in the player found (the system's default app without one).
    fn play_file(self: &Rc<Self>, v: SavedVideo) {
        self.fetch(async move { Ok(tokio::task::spawn_blocking(video::find_here).await.ok().flatten()) }, move |app, r| {
            let path = PathBuf::from(&v.path);
            if !path.exists() {
                return app.saved_gone(&v.path);
            }
            let player: Option<Player> = r.ok().flatten();
            let started = match &player {
                Some(p) => video::launch(p, Media::File(&path), &v.title).map(|exit| app.watch_exit(exit)),
                None => video::open_default(path.as_os_str()),
            };
            match started {
                Ok(()) => app.pause_for_video(),
                Err(e) => {
                    eprintln!("video: couldn't open {}: {e}", v.path);
                    app.toast_error(&app.t("video.openFailed"));
                }
            }
        });
    }

    fn saved_reveal(self: &Rc<Self>, i: i32) {
        let Some(v) = self.saved_row(i) else { return };
        let path = v.path.clone();
        self.fetch(
            async move {
                let p = PathBuf::from(&v.path);
                let r = tokio::task::spawn_blocking(move || if p.exists() { video::reveal(&p).map(|()| true) } else { Ok(false) }).await;
                Ok(r.unwrap_or_else(|e| Err(std::io::Error::other(e))))
            },
            move |app, r| match r {
                Ok(Ok(true)) => {}
                Ok(Ok(false)) => app.saved_gone(&path),
                _ => app.toast_error(&app.t("videos.revealFailed")),
            },
        );
    }

    fn saved_remove(self: &Rc<Self>, i: i32) {
        let Some(v) = self.saved_row(i) else { return };
        let title = if v.title.is_empty() { file_name(&v.path) } else { v.title.clone() };
        self.videos.borrow_mut().removing = Some(v.path);
        let ui = self.ui();
        let g = ui.global::<Vids>();
        g.set_remove_title(title.into());
        g.set_removing(true);
    }

    /// Out of the list; the file deleted too if asked. A file that won't go
    /// stays listed, so it can be tried again.
    fn saved_confirm_remove(self: &Rc<Self>, delete: bool) {
        let Some(path) = self.videos.borrow_mut().removing.take() else { return };
        self.ui().global::<Vids>().set_removing(false);
        let file = PathBuf::from(&path);
        let unlist = move |app: &Rc<App>| {
            app.with_saved(|l| videos::drop_paths(l, std::slice::from_ref(&path)));
            app.saved_store();
            app.saved_changed();
        };
        if !delete {
            return unlist(self);
        }
        self.fetch(
            async move {
                let r = tokio::task::spawn_blocking(move || match std::fs::remove_file(&file) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                    _ => Ok(()),
                })
                .await;
                Ok(r.unwrap_or_else(|e| Err(std::io::Error::other(e))))
            },
            move |app, r| match r {
                Ok(Ok(())) => unlist(app),
                Ok(Err(e)) => {
                    eprintln!("videos: couldn't delete: {e}");
                    app.toast_error(&app.t("videos.deleteFailed"));
                }
                Err(_) => app.toast_error(&app.t("videos.deleteFailed")),
            },
        );
    }

    /// Search's Videos tab: the video's stream through MUSA in the system's
    /// player. One saved here plays from its file.
    pub fn watch_video(self: &Rc<Self>, id: String, title: String) {
        let saved = self.with_saved(|l| l.iter().find(|v| v.video_id == id && Path::new(&v.path).exists()).cloned());
        if let Some(v) = saved {
            return self.play_file(v);
        }
        if self.videos.borrow().opening.as_deref() == Some(id.as_str()) {
            return;
        }
        self.videos.borrow_mut().opening = Some(id.clone());
        self.ui().global::<Srch>().set_opening_video(id.clone().into());
        let api = self.api();
        let path = format!("/api/video/{}", api::enc(&id));
        self.fetch(
            async move {
                let info = api.get::<VideoInfo>(&path).await?;
                let player = tokio::task::spawn_blocking(video::find_here).await.ok().flatten();
                Ok((info, player))
            },
            move |app, r| {
                // a later click took over
                if app.videos.borrow().opening.as_deref() != Some(id.as_str()) {
                    return;
                }
                app.videos.borrow_mut().opening = None;
                app.ui().global::<Srch>().set_opening_video(SharedString::default());
                match r {
                    Ok((info, player)) => app.watch_stream(info, player, &title),
                    Err(e) => app.video_error(&e),
                }
            },
        );
    }

    fn watch_stream(self: &Rc<Self>, info: VideoInfo, player: Option<Player>, title: &str) {
        let api = self.api();
        let title = if info.title.is_empty() { title } else { info.title.as_str() };
        let started = match (player, info.hls, info.progressive) {
            (Some(p), Some(hls), _) => video::launch(&p, Media::Url(&video::single(&api.url(&hls))), title).map(|exit| self.watch_exit(exit)),
            (Some(p), None, Some(mp4)) => video::launch(&p, Media::Url(&api.url(&mp4)), title).map(|exit| self.watch_exit(exit)),
            // no player: the browser plays the 360p MP4
            (None, _, Some(mp4)) => video::open_default(std::ffi::OsStr::new(&api.url(&mp4))).map(|()| self.toast_info(&self.t("video.inBrowser"))),
            (None, Some(_), None) => return self.toast_error(&self.t("video.noPlayer")),
            (_, None, None) => return self.toast_error(&self.t("video.openFailed")),
        };
        match started {
            Ok(()) => self.pause_for_video(),
            Err(e) => {
                eprintln!("video: couldn't start the player: {e}");
                self.toast_error(&self.t("video.openFailed"));
            }
        }
    }

    fn video_error(self: &Rc<Self>, e: &ApiError) {
        if e.offline() || e.unavailable() || e.status == 401 {
            return self.api_error(e);
        }
        let key = match e.status {
            404 => "video.unavailable",
            422 => "video.live",
            429 | 503 => "video.busy",
            _ => "video.openFailed",
        };
        self.toast_error(&self.t(key));
    }

    /// The music here stops for the video; another device's isn't this
    /// one's to stop.
    fn pause_for_video(self: &Rc<Self>) {
        if !self.elsewhere() && self.player.borrow().wants_play() {
            self.player_cmd_here(PlayerCmd::Pause);
        }
    }

    /// A player that ends with an error right away couldn't open it (mpv
    /// on a stream it can't read); one that ends well was just closed.
    fn watch_exit(self: &Rc<Self>, exit: oneshot::Receiver<Option<ExitStatus>>) {
        let started = Instant::now();
        let weak = Rc::downgrade(self);
        let _ = slint::spawn_local(async move {
            let Ok(Some(status)) = exit.await else { return };
            if status.success() || started.elapsed() > EARLY_EXIT {
                return;
            }
            if let Some(app) = weak.upgrade() {
                eprintln!("video: the player ended with {status}");
                app.toast_error(&app.t("video.playerFailed"));
            }
        });
    }
}

fn file_name(path: &str) -> String {
    Path::new(path).file_stem().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path.to_string())
}
