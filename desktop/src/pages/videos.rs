//! Videos: watching one, in its page (pages/film.rs) or in the system's
//! video player (and telling the server how far it got), the videos zone
//! (what's left halfway, the channels you follow, what you might like,
//! what's saved on this computer, what you watched), and the list of videos
//! saved here.

use crate::api::ApiError;
use crate::app::App;
use crate::player::cmd::PlayerCmd;
use crate::video::{self, Media, Opts, Player};
use crate::videos::{self, SavedVideo};
use crate::watching::{self, HistoryPage, VideoCard, Watched};
use crate::youtube::{self, ForYou, Link, Recommended, Upload, Uploads};
use crate::*;
use reqwest::Method;
use serde::Deserialize;
use slint::{ComponentHandle, ModelRc, VecModel};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::rc::Rc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

/// A player that quits this soon, and with an error, couldn't open it.
const EARLY_EXIT: Duration = Duration::from_secs(20);
/// The history's page.
const PAGE: usize = 50;
/// How long mpv may take to open its IPC server.
const IPC_WAIT: Duration = Duration::from_secs(30);
/// How often a playing mpv is looked at.
const LOOK_EVERY: Duration = Duration::from_secs(1);

#[derive(Default)]
pub struct VideosState {
    /// Read from disk the first time it's needed, for the account in
    /// `list_uid`.
    list: Option<Vec<SavedVideo>>,
    list_uid: String,
    /// The files of the saved rows on screen, in order.
    rows: Vec<String>,
    /// The video being looked up to watch.
    pub(crate) opening: Option<String>,
    /// The file the remove sheet is about.
    removing: Option<String>,
    /// The history as last heard, with this app's own reports since.
    pub(crate) history: Option<Vec<Watched>>,
    next: Option<String>,
    history_failed: bool,
    for_you: ForYou,
    /// The newest uploads of the channels the user follows on YouTube.
    subscriptions: Vec<Upload>,
    undismissing: bool,
    zone_gen: u64,
    /// Entries heard of one by one (a video's page), for those past the
    /// history's first page.
    single: HashMap<String, Watched>,
    /// What each of the zone's lists shows, in order.
    shown: HashMap<&'static str, Vec<VideoCard>>,
    /// Videos seen in some list, for their page.
    pub(crate) known: HashMap<String, VideoCard>,
    /// Each viewing's own number, for its IPC server.
    viewings: u64,
    /// The videos open in a player that says what it's showing, by id.
    playing: HashMap<String, Playing>,
}

/// A viewing followed over mpv's IPC.
struct Playing {
    viewing: u64,
    /// The picture's size, once there's one.
    size: Option<(u32, u32)>,
    /// The stream it plays, any quality; none for a file.
    hls: Option<String>,
    urls: mpsc::UnboundedSender<String>,
}

impl VideosState {
    /// Where that video was left, as far as this app knows.
    pub(crate) fn entry(&self, id: &str) -> Option<&Watched> {
        self.history.iter().flatten().find(|w| w.video_id == id).or_else(|| self.single.get(id))
    }

    /// The picture's size where that video is playing.
    pub(crate) fn playing_size(&self, id: &str) -> Option<(u32, u32)> {
        self.playing.get(id)?.size
    }

    /// One entry, as the server has it now.
    pub(crate) fn heard(&mut self, w: Watched) {
        if let Some(old) = self.history.iter_mut().flatten().find(|x| x.video_id == w.video_id) {
            *old = w.clone();
        }
        self.single.insert(w.video_id.clone(), w);
    }

    /// Someone else signs in: nothing of the last one's history, lists,
    /// saved videos or answers on their way stays. The files do, and the
    /// list of those, for when that account is back.
    pub(crate) fn forget_account(&mut self) {
        let (viewings, zone_gen) = (self.viewings, self.zone_gen + 1);
        *self = VideosState { viewings, zone_gen, ..Default::default() };
    }

    /// The history's first page, as the server has it now.
    pub(crate) fn set_history(&mut self, items: Vec<Watched>, next: Option<String>) {
        self.history = Some(items);
        self.next = next;
        self.history_failed = false;
    }
}

/// `GET /api/video/{id}`: only what the desktop uses.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub(crate) struct VideoInfo {
    #[serde(deserialize_with = "crate::model::null_default")]
    pub title: String,
    #[serde(deserialize_with = "crate::model::null_default")]
    pub channel: String,
    #[serde(deserialize_with = "crate::model::null_default")]
    pub thumbnail: String,
    pub duration_sec: Option<f64>,
    pub hls: Option<String>,
    pub progressive: Option<String>,
    /// The heights the stream comes in, best first.
    #[serde(deserialize_with = "crate::model::null_default")]
    pub qualities: Vec<u32>,
}

/// What's known of a video when it lands on disk.
pub struct VideoMeta {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub thumbnail: String,
    pub duration_sec: Option<f64>,
}

/// What a viewing says to the app while it goes on.
enum Viewed {
    /// A report went: where it was, and the video's length if known.
    At(f64, Option<f64>),
    /// The picture has this size.
    Sized((u32, u32)),
    /// The player is gone.
    Ended(Option<ExitStatus>),
}

/// What the player opens: a stream comes in several qualities.
pub(crate) enum Source {
    Hls(String),
    Url(String),
    File(PathBuf),
}

/// Where a video was left, from the server's history: none if it isn't
/// there, or if the history can't be read (it starts from the beginning).
pub(crate) async fn lookup(api: &api::Api, id: &str) -> Option<Watched> {
    let w = api.get::<Watched>(&format!("/api/video/history/{}", api::enc(id))).await.ok()?;
    (w.video_id == id).then_some(w)
}

/// One viewing, off the UI thread: the reports to the server (with no
/// complaint: a saved video watched offline must not; the last position
/// that couldn't go is kept for `uid` and sent when the server is back),
/// and what the app is told. Followed over mpv's IPC when there's one, which
/// is also told to play the `urls` that come; otherwise one report as it
/// opens.
#[allow(clippy::too_many_arguments)]
async fn view(
    api: api::Api,
    uid: String,
    card: VideoCard,
    start: f64,
    ipc: Option<String>,
    urls: mpsc::UnboundedReceiver<String>,
    mut exit: oneshot::Receiver<Option<ExitStatus>>,
    tx: mpsc::UnboundedSender<Viewed>,
) {
    let path = format!("/api/video/history/{}", api::enc(&card.video_id));
    // a file saved with no id is no video of the server's
    let reports = watching::is_video_id(&card.video_id);
    let report = |pos: f64, dur: Option<f64>| {
        if !reports {
            return;
        }
        let body = watching::report_body(&card, dur, pos);
        let report = crate::player::owed::Owed::put(&path, body, crate::offline::now_ms());
        let (api, uid) = (api.clone(), uid.clone());
        tokio::spawn(async move {
            if let Err(e) = crate::player::owed::deliver(api, uid, report).await {
                eprintln!("video history: {e}");
            }
        });
        let _ = tx.send(Viewed::At(pos, dur));
    };
    let mut ended: Option<Option<ExitStatus>> = None;
    let mut followed = false;
    if let Some(ipc) = &ipc {
        let since = Instant::now();
        let link = loop {
            if let Ok(link) = crate::mpv::connect(ipc).await {
                break Some(link);
            }
            if since.elapsed() > IPC_WAIT {
                break None;
            }
            tokio::select! {
                status = &mut exit => {
                    ended = Some(status.ok().flatten());
                    break None;
                }
                _ = tokio::time::sleep(Duration::from_millis(250)) => {}
            }
        };
        if let Some(mut link) = link {
            followed = true;
            let sized = |size| drop(tx.send(Viewed::Sized(size)));
            crate::mpv::follow(&mut link, LOOK_EVERY, urls, &report, sized).await;
        }
    }
    if !followed {
        report(start, None);
    }
    let status = match ended {
        Some(s) => s,
        None => exit.await.ok().flatten(),
    };
    if let Some(ipc) = &ipc {
        crate::mpv::cleanup(ipc);
    }
    let _ = tx.send(Viewed::Ended(status));
}

/// Where a viewing's mpv takes requests (mpv.rs).
fn ipc_endpoint(p: &Player, viewing: u64) -> Option<String> {
    let tag = format!("{}-{viewing}", std::process::id());
    let runtime = dirs::runtime_dir();
    let path = crate::mpv::endpoint(video::Os::here(), &p.how, runtime.as_deref(), &std::env::temp_dir(), &tag)?;
    // the flatpak's share of the runtime dir is made when it first runs
    if matches!(p.how, video::How::Flatpak { .. }) {
        std::fs::create_dir_all(Path::new(&path).parent()?).ok()?;
    }
    Some(path)
}

impl App {
    pub fn wire_videos(self: &Rc<Self>, ui: &AppWindow) {
        macro_rules! on {
            ($g:expr, $set:ident, |$app:ident $(, $arg:ident)*| $body:expr) => {{
                let weak = Rc::downgrade(self);
                $g.$set(move |$($arg),*| {
                    if let Some($app) = weak.upgrade() {
                        $body;
                    }
                });
            }};
        }
        let g = ui.global::<Vids>();
        on!(g, on_play, |app, i| app.saved_play(i));
        on!(g, on_reveal, |app, i| app.saved_reveal(i));
        on!(g, on_remove, |app, i| app.saved_remove(i));
        on!(g, on_confirm_remove, |app, delete| app.saved_confirm_remove(delete));
        on!(g, on_close_remove, |app| {
            app.videos.borrow_mut().removing = None;
            app.ui().global::<Vids>().set_removing(false);
        });
        let z = ui.global::<Vz>();
        on!(z, on_open, |app, list, i| app.zone_open(&list, i));
        on!(z, on_forget, |app, i| app.zone_forget(i));
        on!(z, on_more, |app| app.zone_more());
        on!(z, on_ask_clear, |app| app.ui().global::<Vz>().set_clearing(true));
        on!(z, on_close_clear, |app| app.ui().global::<Vz>().set_clearing(false));
        on!(z, on_confirm_clear, |app| app.zone_clear());
        on!(z, on_search, |app| app.search_videos());
        on!(z, on_dismiss, |app, i| {
            let id = app.videos.borrow().shown.get("for-you").and_then(|l| l.get(usize::try_from(i).ok()?)).map(|c| c.video_id.clone());
            if let Some(id) = id {
                app.zone_dismiss(&id);
            }
        });
        on!(z, on_card_menu, |app, i, x, y| app.zone_card_menu(i, x, y));
        on!(z, on_undismiss, |app| app.zone_undismiss());
        on!(z, on_hide_invite, |app| {
            {
                let mut s = app.settings.borrow_mut();
                s.mine_mut().youtube_invite_hidden = true;
                s.save();
            }
            app.zone_render();
        });
        self.wire_watch(ui);
        self.wire_film(ui);
    }

    fn with_saved<R>(&self, f: impl FnOnce(&mut Vec<SavedVideo>) -> R) -> R {
        let uid = self.account_uid();
        let mut s = self.videos.borrow_mut();
        if s.list_uid != uid {
            s.list = None;
            s.list_uid = uid;
        }
        let file = videos::file_for(&s.list_uid);
        let list = s.list.get_or_insert_with(|| file.map(|p| videos::load(&p)).unwrap_or_default());
        f(list)
    }

    fn saved_store(&self) {
        let Some(p) = videos::file_for(&self.account_uid()) else { return };
        if let Err(e) = self.with_saved(|l| videos::store(&p, l)) {
            eprintln!("videos: couldn't write {}: {e}", p.display());
        }
    }

    /// The saved video of that id whose file is still listed.
    pub(crate) fn saved_video(&self, id: &str) -> Option<SavedVideo> {
        self.with_saved(|l| l.iter().find(|v| v.video_id == id).cloned())
    }

    /// The list changed: the pages that show it.
    fn saved_changed(self: &Rc<Self>) {
        let n = self.with_saved(|l| l.len());
        self.ui().global::<Vids>().set_count(n as i32);
        match self.current().page.as_str() {
            "videos" => {
                self.saved_render();
                self.zone_render();
            }
            "video" => self.watch_sync(),
            _ => {}
        }
    }

    /// Files deleted meanwhile leave the list (off this thread: a drive can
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
        self.toast_action(&text, &self.t("nav.videos"), |app| app.go("videos", ""));
    }

    /// The zone's Descargados.
    fn saved_render(self: &Rc<Self>) {
        let ui = self.ui();
        let all = self.with_saved(|l| l.clone());
        let lang = self.lang();
        let items: Vec<SavedVideoItem> = all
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
        self.videos.borrow_mut().rows = all.iter().map(|v| v.path.clone()).collect();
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
            self.watch_video(saved_card(&v));
        }
    }

    fn saved_reveal(self: &Rc<Self>, i: i32) {
        if let Some(v) = self.saved_row(i) {
            self.reveal_saved(v);
        }
    }

    pub(crate) fn reveal_saved(self: &Rc<Self>, v: SavedVideo) {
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

    // ── watching ──

    /// What's known of a video: from a list it was in, the history, or a
    /// file saved here; at least its id.
    pub(crate) fn video_card(&self, id: &str) -> VideoCard {
        let s = self.videos.borrow();
        if let Some(c) = s.known.get(id) {
            return c.clone();
        }
        if let Some(w) = s.entry(id) {
            return w.card();
        }
        drop(s);
        if let Some(v) = self.saved_video(id) {
            return saved_card(&v);
        }
        VideoCard { video_id: id.to_string(), ..Default::default() }
    }

    /// Its page, remembering what it is.
    pub(crate) fn open_video(self: &Rc<Self>, card: VideoCard) {
        let id = card.video_id.clone();
        self.videos.borrow_mut().known.insert(id.clone(), card);
        self.go("video", &id);
    }

    /// Watch it from where it was left, in its page or, where that can't
    /// be, in the system's player: from its file if it's saved here, else
    /// the stream through MUSA.
    pub(crate) fn watch_video(self: &Rc<Self>, card: VideoCard) {
        let id = card.video_id.clone();
        if self.videos.borrow().opening.as_deref() == Some(id.as_str()) {
            return;
        }
        self.videos.borrow_mut().opening = Some(id.clone());
        self.watch_sync();
        let api = self.api();
        let saved = self.saved_video(&id).map(|v| PathBuf::from(v.path));
        let known = self.videos.borrow().entry(&id).cloned();
        let valid = watching::is_video_id(&id);
        let from = self.current();
        let finder = self.film_finder();
        self.fetch(
            async move {
                let file = match saved {
                    Some(p) => tokio::task::spawn_blocking(move || p.exists().then_some(p)).await.ok().flatten(),
                    None => None,
                };
                // a file with no id has no page to play in
                let film = async {
                    if !valid {
                        return None;
                    }
                    tokio::task::spawn_blocking(move || finder.find()).await.ok().flatten()
                };
                let player = async { tokio::task::spawn_blocking(video::find_here).await.ok().flatten() };
                // a file here doesn't wait long for a server that may not
                // be there; a stream is being looked up meanwhile anyway
                let wait = Duration::from_secs(if file.is_some() { 3 } else { 30 });
                let left = async {
                    if !valid {
                        return None;
                    }
                    tokio::time::timeout(wait, lookup(&api, &id)).await.ok().flatten()
                };
                let info = async {
                    match (&file, valid) {
                        (None, true) => api.get::<VideoInfo>(&format!("/api/video/{}", api::enc(&id))).await.map(Some),
                        _ => Ok(None),
                    }
                };
                let (left, info, film, player) = tokio::join!(left, info, film, player);
                Ok((file, player, film, left, info))
            },
            move |app, r| {
                let id = card.video_id.clone();
                let r = r.map(|(file, player, film, left, info)| (file, player, if valid { app.film_found(film) } else { None }, left, info));
                // a later click took over
                if app.videos.borrow().opening.as_deref() != Some(id.as_str()) {
                    return;
                }
                app.videos.borrow_mut().opening = None;
                app.watch_sync();
                let (file, player, film, left, info) = match r {
                    Ok((file, player, film, left, Ok(info))) => (file, player, film, left, info),
                    Ok((.., Err(e))) | Err(e) => return app.video_error(&e),
                };
                // the server's word on it when there is one, then what the list said
                let card = match &info {
                    Some(i) => VideoCard {
                        title: if i.title.is_empty() { card.title } else { i.title.clone() },
                        channel: if i.channel.is_empty() { card.channel } else { i.channel.clone() },
                        thumbnail: if card.thumbnail.is_empty() { i.thumbnail.clone() } else { card.thumbnail },
                        duration_sec: i.duration_sec.or(card.duration_sec),
                        video_id: id,
                    },
                    None => card,
                };
                // what this app knows comes after the server's, which may
                // not have been reachable
                let start = watching::resume_at(left.as_ref().or(known.as_ref()));
                let stream = info.as_ref().and_then(|i| i.hls.as_ref()).map(|hls| Source::Hls(app.api().url(hls)));
                if let (Some(film), Some(src)) = (film, file.clone().map(Source::File).or(stream)) {
                    let page = crate::app::Route { page: "video".into(), arg: card.video_id.clone() };
                    if app.current() != page {
                        // left for another page while it was looked up
                        if app.current() != from {
                            return;
                        }
                        app.open_video(card.clone());
                    }
                    let qualities = info.as_ref().map(|i| i.qualities.clone()).unwrap_or_default();
                    let same = card.clone();
                    app.film_open(film, card, src, qualities, start, move |app| app.watch_outside(same, file, info, player, start));
                    return;
                }
                app.watch_outside(card, file, info, player, start);
            },
        );
    }

    /// In the system's player.
    fn watch_outside(self: &Rc<Self>, card: VideoCard, file: Option<PathBuf>, info: Option<VideoInfo>, player: Option<Player>, start: f64) {
        match (file, info) {
            (Some(f), _) => {
                self.start_viewing(card, player, Source::File(f), start);
            }
            (None, Some(info)) => self.watch_stream(card, info, player, start),
            // a saved video whose file is gone
            (None, None) => {
                if let Some(v) = self.saved_video(&card.video_id) {
                    self.saved_gone(&v.path);
                }
            }
        }
    }

    fn watch_stream(self: &Rc<Self>, card: VideoCard, info: VideoInfo, player: Option<Player>, start: f64) {
        let api = self.api();
        match (player, info.hls, info.progressive) {
            (Some(p), Some(hls), _) => {
                self.start_viewing(card, Some(p), Source::Hls(api.url(&hls)), start);
            }
            (Some(p), None, Some(mp4)) => {
                self.start_viewing(card, Some(p), Source::Url(api.url(&mp4)), start);
            }
            // no player: the browser plays the 360p MP4
            (None, _, Some(mp4)) => {
                if self.start_viewing(card, None, Source::Url(api.url(&mp4)), start) {
                    self.toast_info(&self.t("video.inBrowser"));
                }
            }
            (None, Some(_), None) => self.toast_error(&self.t("video.noPlayer")),
            (_, None, None) => self.toast_error(&self.t("video.openFailed")),
        }
    }

    /// The player on it, followed from here; without one, the system's
    /// default app (the browser, for a URL). True if it started.
    fn start_viewing(self: &Rc<Self>, card: VideoCard, player: Option<Player>, src: Source, start: f64) -> bool {
        let start = match &player {
            Some(p) if video::resumes(p) => start,
            _ => 0.0,
        };
        let viewing = {
            let mut s = self.videos.borrow_mut();
            s.viewings += 1;
            s.viewings
        };
        let ipc = player.as_ref().filter(|p| video::follows(p)).and_then(|p| ipc_endpoint(p, viewing));
        let (src, hls) = match src {
            Source::Hls(hls) => (Source::Url(video::single(&hls, self.video_quality())), Some(hls)),
            src => (src, None),
        };
        let media = match &src {
            Source::Hls(u) | Source::Url(u) => Media::Url(u),
            Source::File(f) => Media::File(f),
        };
        let started = match &player {
            Some(p) => video::launch(p, media, &card.title, Opts { start, ipc: ipc.as_deref() }).map(Some),
            None => {
                let target = match &src {
                    Source::Hls(u) | Source::Url(u) => std::ffi::OsStr::new(u.as_str()),
                    Source::File(f) => f.as_os_str(),
                };
                video::open_default(target).map(|()| None)
            }
        };
        let exit = match started {
            Ok(exit) => exit,
            Err(e) => {
                eprintln!("video: couldn't start the player: {e}");
                self.toast_error(&self.t("video.openFailed"));
                return false;
            }
        };
        self.pause_for_video();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (exit, waits) = match exit {
            Some(rx) => (rx, true),
            // nothing to wait for: it's ended for us as it opens
            None => {
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(None);
                (rx, false)
            }
        };
        let (urls, asked) = mpsc::unbounded_channel();
        if ipc.is_some() {
            self.videos.borrow_mut().playing.insert(card.video_id.clone(), Playing { viewing, size: None, hls, urls });
        }
        rt().spawn(view(self.api(), self.account_uid(), card.clone(), start, ipc, asked, exit, tx));
        let weak = Rc::downgrade(self);
        let opened = Instant::now();
        let _ = slint::spawn_local(async move {
            while let Some(ev) = rx.recv().await {
                let Some(app) = weak.upgrade() else { return };
                match ev {
                    Viewed::At(pos, dur) => app.viewed(&card, pos, dur),
                    Viewed::Sized(size) => {
                        if let Some(p) = app.videos.borrow_mut().playing.get_mut(&card.video_id).filter(|p| p.viewing == viewing) {
                            p.size = Some(size);
                        }
                        app.watch_sync();
                    }
                    // a player that ends with an error right away couldn't
                    // open it (mpv on a stream it can't read); one that ends
                    // well was just closed
                    Viewed::Ended(status) => {
                        // the same video may be open again since
                        app.videos.borrow_mut().playing.retain(|_, p| p.viewing != viewing);
                        app.watch_sync();
                        if let Some(status) = status.filter(|s| waits && !s.success() && opened.elapsed() < EARLY_EXIT) {
                            eprintln!("video: the player ended with {status}");
                            app.toast_error(&app.t("video.playerFailed"));
                        }
                    }
                }
            }
        });
        true
    }

    /// The quality videos are streamed in, on this computer.
    pub(crate) fn video_quality(&self) -> u32 {
        video::quality(self.settings.borrow().video_quality)
    }

    /// Another one, kept; the video `id` goes on in it if it's playing.
    pub(crate) fn set_video_quality(self: &Rc<Self>, id: &str, quality: u32) {
        if quality == self.video_quality() {
            return;
        }
        {
            let mut s = self.settings.borrow_mut();
            s.video_quality = quality;
            s.save();
        }
        self.film_quality(id, quality);
        if let Some(Playing { hls: Some(hls), urls, .. }) = self.videos.borrow().playing.get(id) {
            let _ = urls.send(video::single(hls, quality));
        }
        self.watch_sync();
    }

    /// A report went: the history here has it, and what shows it follows.
    pub(crate) fn viewed(self: &Rc<Self>, card: &VideoCard, pos: f64, dur: Option<f64>) {
        {
            let now = chrono::Utc::now().to_rfc3339();
            let mut s = self.videos.borrow_mut();
            if let Some(h) = s.history.as_mut() {
                watching::record(h, card, dur, pos, &now);
            }
            let mut one: Vec<Watched> = s.single.remove(&card.video_id).into_iter().collect();
            watching::record(&mut one, card, dur, pos, &now);
            s.single.extend(one.into_iter().map(|w| (w.video_id.clone(), w)));
        }
        match self.current().page.as_str() {
            "videos" => self.zone_render(),
            "video" => self.watch_sync(),
            _ => {}
        }
    }

    pub(crate) fn video_error(self: &Rc<Self>, e: &ApiError) {
        if e.offline() || e.unavailable() || e.status == 401 {
            return self.api_error(e);
        }
        let key = match e.status {
            404 => "video.unavailable",
            422 => "desktop.video.live",
            429 | 503 => "video.busy",
            _ => "video.openFailed",
        };
        self.toast_error(&self.t(key));
    }

    /// The music here stops for the video; another device's isn't this
    /// one's to stop.
    pub(crate) fn pause_for_video(self: &Rc<Self>) {
        if !self.elsewhere() && self.player.borrow().wants_play() {
            self.player_cmd_here(PlayerCmd::Pause);
        }
    }

    // ── the zone ──

    pub fn load_videos(self: &Rc<Self>) {
        let gen = {
            let mut s = self.videos.borrow_mut();
            s.zone_gen += 1;
            s.zone_gen
        };
        self.saved_check();
        self.saved_render();
        let cached = self.videos.borrow().history.is_some();
        self.ui().global::<Vz>().set_loading(!cached);
        self.ui().global::<Vz>().set_clearing(false);
        if cached {
            self.zone_render();
        }
        let api = self.api();
        self.fetch(async move { api.get::<HistoryPage>(&format!("/api/video/history?limit={PAGE}")).await }, move |app, r| {
            if app.videos.borrow().zone_gen != gen {
                return;
            }
            match r {
                Ok(page) => {
                    let (items, next) = watching::history(page);
                    app.videos.borrow_mut().set_history(items, next);
                }
                Err(e) => {
                    app.videos.borrow_mut().history_failed = true;
                    if !e.offline() {
                        eprintln!("video history: {e}");
                    }
                }
            }
            app.ui().global::<Vz>().set_loading(false);
            app.zone_render();
        });
        self.zone_recommended(gen);
        self.zone_subscriptions(gen);
        self.yt_load();
    }

    /// Para ti and Suscripciones again (the YouTube account changed, or
    /// finished syncing).
    pub(crate) fn zone_feeds(self: &Rc<Self>) {
        let gen = self.videos.borrow().zone_gen;
        self.zone_recommended(gen);
        self.zone_subscriptions(gen);
    }

    fn zone_recommended(self: &Rc<Self>, gen: u64) {
        let api = self.api();
        let asked = self.videos.borrow().for_you.asking();
        self.fetch(async move { api.get::<Recommended>("/api/video/recommended?limit=24").await }, move |app, r| {
            if app.videos.borrow().zone_gen != gen {
                return;
            }
            {
                let mut s = app.videos.borrow_mut();
                let watched = s.history.as_ref().is_some_and(|h| !h.is_empty());
                match r {
                    Ok(r) => {
                        s.for_you.heard_dismissed(r.dismissed, asked);
                        s.for_you.answer(watching::cards(watching::CardList { items: r.items }), watched);
                    }
                    // Nothing to recommend, or no way to: the section stays hidden.
                    Err(_) => s.for_you.answer(vec![], watched),
                }
            }
            app.zone_render();
        });
    }

    /// Empty when there's no YouTube account linked, or no server that
    /// knows of them.
    fn zone_subscriptions(self: &Rc<Self>, gen: u64) {
        let api = self.api();
        self.fetch(async move { api.get::<Uploads>("/api/video/subscriptions?limit=30").await }, move |app, r| {
            if app.videos.borrow().zone_gen != gen {
                return;
            }
            match r {
                Ok(list) => app.videos.borrow_mut().subscriptions = youtube::uploads(list),
                Err(e) if e.status == 404 => app.videos.borrow_mut().subscriptions.clear(),
                // what was there stays
                Err(e) => {
                    if !e.offline() {
                        eprintln!("video subscriptions: {e}");
                    }
                }
            }
            app.zone_render();
        });
    }

    fn video_item(&self, c: &VideoCard, sub: String, progress: f32) -> VideoItem {
        VideoItem {
            id: c.video_id.clone().into(),
            title: c.title.clone().into(),
            sub: sub.into(),
            thumb: thumb_of(c).into(),
            duration: length(c.duration_sec).into(),
            progress,
            ..Default::default()
        }
    }

    pub(crate) fn zone_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Vz>();
        let (history, next, failed, recommended, subs) = {
            let s = self.videos.borrow();
            (s.history.clone(), s.next.clone(), s.history_failed, s.for_you.items().to_vec(), s.subscriptions.clone())
        };
        let saved = self.with_saved(|l| l.len());
        let lang = self.lang();
        let hist = history.clone().unwrap_or_default();
        let cont = watching::continue_watching(&hist);
        let item_of = |w: &Watched, when: bool| {
            let at = when.then(|| fmt::relative(&lang, &w.watched_at)).filter(|s| !s.is_empty());
            let sub = [Some(w.channel.clone()).filter(|c| !c.is_empty()), at].into_iter().flatten().collect::<Vec<_>>().join(" · ");
            self.video_item(&w.card(), sub, watching::progress(w))
        };
        g.set_continue_items(ModelRc::new(VecModel::from(cont.iter().map(|w| item_of(w, false)).collect::<Vec<_>>())));
        let upload = |u: &Upload| {
            let at = Some(fmt::relative(&lang, &u.published_at)).filter(|s| !s.is_empty());
            let sub = [Some(u.card.channel.clone()).filter(|c| !c.is_empty()), at].into_iter().flatten().collect::<Vec<_>>().join(" · ");
            self.video_item(&u.card, sub, 0.0)
        };
        g.set_subscriptions(ModelRc::new(VecModel::from(subs.iter().map(upload).collect::<Vec<_>>())));
        g.set_for_you(ModelRc::new(VecModel::from(recommended.iter().map(|c| self.video_item(c, c.channel.clone(), 0.0)).collect::<Vec<_>>())));
        let hidden = self.settings.borrow().mine().youtube_invite_hidden;
        g.set_invite(self.link() == Link::NotLinked && !hidden);
        let all_dismissed = {
            let s = self.videos.borrow();
            g.set_dismissed(s.for_you.any_dismissed());
            g.set_undismiss_busy(s.undismissing);
            s.for_you.all_dismissed()
        };
        g.set_all_dismissed(all_dismissed);
        g.set_history(ModelRc::new(VecModel::from(hist.iter().map(|w| item_of(w, true)).collect::<Vec<_>>())));
        g.set_has_more(next.is_some());
        let error = failed && history.is_none();
        g.set_error(if error { self.t("common.loadError") } else { String::new() }.into());
        g.set_empty(!error && history.is_some() && hist.is_empty() && saved == 0 && subs.is_empty() && recommended.is_empty() && !all_dismissed);
        let mut s = self.videos.borrow_mut();
        s.shown.insert("continue", cont.iter().map(Watched::card).collect());
        s.shown.insert("subscriptions", subs.into_iter().map(|u| u.card).collect());
        s.shown.insert("for-you", recommended);
        s.shown.insert("history", hist.iter().map(Watched::card).collect());
    }

    fn zone_open(self: &Rc<Self>, list: &str, i: i32) {
        let card = self.videos.borrow().shown.get(list).and_then(|l| l.get(usize::try_from(i).ok()?).cloned());
        if let Some(card) = card {
            self.open_video(card);
        }
    }

    /// Out of the history at once; back if the server says no.
    fn zone_forget(self: &Rc<Self>, i: i32) {
        let Some(card) = self.videos.borrow().shown.get("history").and_then(|l| l.get(usize::try_from(i).ok()?).cloned()) else { return };
        if let Some(h) = self.videos.borrow_mut().history.as_mut() {
            h.retain(|w| w.video_id != card.video_id);
        }
        self.zone_render();
        let api = self.api();
        let path = format!("/api/video/history/{}", api::enc(&card.video_id));
        self.fetch(async move { api.call(Method::DELETE, &path, None).await }, |app, r| {
            if let Err(e) = r {
                app.toast_error(&app.t("videos.forgetFailed"));
                eprintln!("video history: {e}");
                if app.current().page == "videos" {
                    app.load_videos();
                }
            }
        });
    }

    fn zone_more(self: &Rc<Self>) {
        let Some(next) = self.videos.borrow().next.clone() else { return };
        let ui = self.ui();
        let g = ui.global::<Vz>();
        if g.get_more_busy() {
            return;
        }
        g.set_more_busy(true);
        let api = self.api();
        let gen = self.videos.borrow().zone_gen;
        let path = format!("/api/video/history?limit={PAGE}&before={}", api::enc(&next));
        self.fetch(async move { api.get::<HistoryPage>(&path).await }, move |app, r| {
            app.ui().global::<Vz>().set_more_busy(false);
            if app.videos.borrow().zone_gen != gen {
                return;
            }
            match r {
                Ok(page) => {
                    let (items, next) = watching::history(page);
                    let mut s = app.videos.borrow_mut();
                    let h = s.history.get_or_insert_with(Vec::new);
                    for w in items {
                        if !h.iter().any(|x| x.video_id == w.video_id) {
                            h.push(w);
                        }
                    }
                    s.next = next;
                }
                Err(e) => app.api_error(&e),
            }
            app.zone_render();
        });
    }

    /// The whole history, on every device: Seguir viendo goes with it, and
    /// Para ti, which partly came from it, is asked for again.
    fn zone_clear(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Vz>();
        if g.get_clear_busy() {
            return;
        }
        g.set_clear_busy(true);
        let api = self.api();
        self.fetch(async move { api.call(Method::DELETE, "/api/video/history", None).await }, |app, r| {
            let ui = app.ui();
            let g = ui.global::<Vz>();
            g.set_clear_busy(false);
            match r {
                Ok(_) => {
                    g.set_clearing(false);
                    {
                        let mut s = app.videos.borrow_mut();
                        s.history = Some(vec![]);
                        s.next = None;
                        s.for_you.set(vec![]);
                    }
                    app.zone_render();
                    app.zone_feeds();
                }
                Err(e) => {
                    eprintln!("video history: {e}");
                    app.toast_error(&app.t("videos.clearFailed"));
                }
            }
        });
    }

    /// "No me interesa": out of Para ti at once; back, and said, if the
    /// server says no.
    pub(crate) fn zone_dismiss(self: &Rc<Self>, id: &str) {
        let Some(undo) = self.videos.borrow_mut().for_you.dismiss(id) else { return };
        self.zone_render();
        let api = self.api();
        let path = format!("/api/video/recommended/{}/dismiss", api::enc(id));
        self.fetch(async move { api.call(Method::POST, &path, None).await }, move |app, r| {
            match r {
                Ok(_) => app.videos.borrow_mut().for_you.took(),
                Err(e) => {
                    eprintln!("video dismiss: {e}");
                    app.videos.borrow_mut().for_you.undo(undo);
                    app.toast_error(&app.t("desktop.videos.dismissFailed"));
                }
            }
            if app.current().page == "videos" {
                app.zone_render();
            }
        });
    }

    /// A right click on a card of Para ti.
    fn zone_card_menu(self: &Rc<Self>, i: i32, x: f32, y: f32) {
        let card = self.videos.borrow().shown.get("for-you").and_then(|l| l.get(usize::try_from(i).ok()?).cloned());
        let Some(card) = card else { return };
        let entry = MenuEntry { id: format!("vz-dismiss:{}", card.video_id).into(), icon: "eye-off".into(), text: self.t("videos.notInterested").into(), enabled: true, ..Default::default() };
        self.open_menu_entries(vec![entry], x, y);
    }

    /// What the menu above picked, or the one of a video's page.
    pub(crate) fn videos_action(self: &Rc<Self>, id: &str) {
        if let Some(quality) = id.strip_prefix("vz-quality:").and_then(|q| q.parse().ok()) {
            return self.watch_quality(quality);
        }
        if let Some(video) = id.strip_prefix("vz-dismiss:") {
            self.zone_dismiss(video);
        }
    }

    /// Every "No me interesa" forgotten, on every device: they can come back.
    fn zone_undismiss(self: &Rc<Self>) {
        if std::mem::replace(&mut self.videos.borrow_mut().undismissing, true) {
            return;
        }
        self.zone_render();
        let api = self.api();
        self.fetch(async move { api.call(Method::DELETE, "/api/video/recommended/dismissed", None).await }, |app, r| {
            app.videos.borrow_mut().undismissing = false;
            match r {
                Ok(_) => {
                    app.videos_forgot_dismissals();
                    app.toast(&app.t("desktop.videos.undismissed"));
                    if app.current().page == "videos" {
                        app.zone_feeds();
                    }
                }
                Err(e) => {
                    eprintln!("video dismissals: {e}");
                    app.toast_error(&app.t("videos.undismissFailed"));
                }
            }
            if app.current().page == "videos" {
                app.zone_render();
            }
        });
    }

    /// The server has no "No me interesa" of this user any more.
    pub(crate) fn videos_forgot_dismissals(&self) {
        self.videos.borrow_mut().for_you.cleared();
    }

    /// Search, on its Videos tab, ready to type.
    fn search_videos(self: &Rc<Self>) {
        self.search.borrow_mut().tab = "videos".into();
        let ui = self.ui();
        ui.global::<Srch>().set_tab("videos".into());
        self.go("search", "");
        let nav = ui.global::<Nav>();
        nav.set_search_focus(nav.get_search_focus() + 1);
    }
}

/// A saved video as a card.
fn saved_card(v: &SavedVideo) -> VideoCard {
    VideoCard {
        video_id: v.video_id.clone(),
        title: if v.title.is_empty() { file_name(&v.path) } else { v.title.clone() },
        channel: v.channel.clone(),
        duration_sec: v.duration_sec,
        thumbnail: v.thumbnail.clone(),
    }
}

/// A video's length on its thumbnail: none when it isn't known (an upload
/// read from its channel's feed has none).
pub(crate) fn length(sec: Option<f64>) -> String {
    fmt::opt_duration(sec.filter(|s| *s > 0.0))
}

/// Its thumbnail; YouTube has one for every id.
pub(crate) fn thumb_of(c: &VideoCard) -> String {
    if !c.thumbnail.is_empty() || !watching::is_video_id(&c.video_id) {
        return c.thumbnail.clone();
    }
    format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", c.video_id)
}

fn file_name(path: &str) -> String {
    Path::new(path).file_stem().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_length_only_when_known() {
        assert_eq!(length(Some(754.0)), "12:34");
        assert_eq!(length(None), "");
        assert_eq!(length(Some(0.0)), "");
    }

    #[test]
    fn a_video_with_no_thumbnail_gets_youtubes() {
        let card = VideoCard { video_id: "abcDEF12345".into(), ..Default::default() };
        assert_eq!(thumb_of(&card), "https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg");
        let own = VideoCard { thumbnail: "https://i.ytimg.com/vi/abcDEF12345/mqdefault.jpg".into(), ..card };
        assert_eq!(thumb_of(&own), "https://i.ytimg.com/vi/abcDEF12345/mqdefault.jpg");
        // a file saved with no id has nothing to show
        assert_eq!(thumb_of(&VideoCard::default()), "");
    }

    #[test]
    fn another_account_starts_the_zone_over() {
        let card = VideoCard { video_id: "abcDEF12345".into(), ..Default::default() };
        let saved = SavedVideo { video_id: card.video_id.clone(), path: "/v.mp4".into(), ..Default::default() };
        let mut s = VideosState { list: Some(vec![saved]), list_uid: "u1".into(), rows: vec!["/v.mp4".into()], zone_gen: 3, viewings: 2, ..Default::default() };
        s.set_history(vec![Watched { video_id: card.video_id.clone(), ..Default::default() }], Some("next".into()));
        s.for_you.set(vec![card.clone()]);
        s.known.insert(card.video_id.clone(), card);
        s.forget_account();
        assert!(s.history.is_none() && s.next.is_none() && s.known.is_empty() && s.for_you.items().is_empty());
        // answers to the last account's requests are dropped
        assert_eq!(s.zone_gen, 4);
        // the saved videos are the account's: the next one's are read anew
        assert!(s.list.is_none() && s.rows.is_empty() && s.list_uid.is_empty());
        assert_eq!(s.viewings, 2);
    }
}
