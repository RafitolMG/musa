//! Wires the window's globals to the API, the session and navigation.

use crate::api::{Api, ApiError};
use crate::covers::Covers as CoverCache;
use crate::settings::Settings;
use crate::*;
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel, Weak};
use slint::winit_030::winit::event::{MouseButton, WindowEvent};
use slint::winit_030::{EventResult, WinitWindowAccessor};
use crate::lists::{List, Target};
use crate::player::cmd::{Load, PlayerCmd};
use crate::model::{DailyMix, ExploreOverview, PlaylistSummary, Track};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::rc::Rc;

/// Pages that sit at the root of the sidebar: no back button.
const ROOTS: [&str; 4] = ["home", "search", "library", "videos"];

/// A voice's hot, hot-ink and the play key's gradient from its light end to
/// its deep one. Magenta is the original look and anything unknown.
fn voice_colors(voice: &str) -> [u32; 4] {
    match voice {
        "cian" => [0x00f0ff, 0x7ff8ff, 0x7ff8ff, 0x00a8c8],
        "violeta" => [0xb537f2, 0xd47fff, 0xd27bff, 0x7a1fb0],
        _ => [0xff2975, 0xff73a5, 0xff5a94, 0xc2189b],
    }
}

#[derive(Clone, PartialEq, Eq, Hash, Debug, serde::Serialize, serde::Deserialize)]
pub struct Route {
    pub page: String,
    pub arg: String,
}

fn home() -> Route {
    Route { page: "home".into(), arg: String::new() }
}

/// Where a page that moved is now: the library's Vídeos tab is the videos
/// zone.
fn moved(route: Route) -> Route {
    if route.page == "library" && route.arg == "videos" {
        return Route { page: "videos".into(), arg: String::new() };
    }
    route
}

/// The pages you went through, like a browser's history: `stack` ends with
/// the one on screen, `ahead` holds what back left behind, for forward.
struct History {
    stack: Vec<Route>,
    ahead: Vec<Route>,
}

impl History {
    fn new() -> Self {
        History { stack: vec![home()], ahead: Vec::new() }
    }

    fn current(&self) -> Route {
        self.stack.last().cloned().unwrap_or_else(home)
    }

    /// A new page; what was ahead is gone. False if it's the one on screen.
    fn push(&mut self, route: Route) -> bool {
        if self.stack.last() == Some(&route) {
            return false;
        }
        self.stack.push(route);
        if self.stack.len() > 64 {
            self.stack.remove(0);
        }
        self.ahead.clear();
        true
    }

    fn replace(&mut self, route: Route) {
        self.stack.pop();
        if self.stack.last() != Some(&route) {
            self.stack.push(route);
        }
    }

    fn back(&mut self) {
        let Some(left) = self.stack.pop() else { return };
        if self.stack.is_empty() {
            self.stack.push(home());
        }
        if self.stack.last() != Some(&left) {
            self.ahead.push(left);
        }
    }

    /// False when there's nothing to go forward to.
    fn forward(&mut self) -> bool {
        let Some(route) = self.ahead.pop() else { return false };
        self.stack.push(route);
        true
    }

    fn clear(&mut self) {
        self.stack.clear();
        self.ahead.clear();
    }
}

pub struct App {
    pub ui: Weak<AppWindow>,
    pub api: RefCell<Api>,
    pub settings: RefCell<Settings>,
    pub covers: CoverCache,
    history: RefCell<History>,
    /// How far down each page was left (pages/scroll.rs).
    pub scrolls: RefCell<HashMap<Route, f32>>,
    pub toasts: Rc<VecModel<Toast>>,
    toast_id: Cell<i32>,
    lang: RefCell<String>,
    pub lists: RefCell<HashMap<String, List>>,
    /// Previews that got into the catalog this session, by video id: the
    /// songs they are now (lists.rs).
    pub landed: RefCell<HashMap<String, Track>>,
    /// Keys of the songs in your library: liked.
    pub liked: RefCell<HashSet<String>>,
    pub library: RefCell<Option<Vec<Track>>>,
    pub playlists: RefCell<Vec<PlaylistSummary>>,
    pub mixes: RefCell<Vec<DailyMix>>,
    pub explore: RefCell<Option<ExploreOverview>>,
    pub artist_photos: RefCell<HashMap<String, Option<String>>>,
    pub photo_tries: RefCell<HashMap<String, u32>>,
    pub photos_asking: RefCell<HashSet<String>>,
    pub home_listens: RefCell<i64>,
    pub mix_roll: Cell<u32>,
    pub suggest_roll: Cell<u32>,
    pub player: RefCell<crate::player::control::PlayerState>,
    pub connect: RefCell<crate::connect::Connect>,
    pub media: RefCell<Option<crate::player::media::Media>>,
    /// What the OS controls last got (track key | cover), to send it once.
    pub media_key: RefCell<String>,
    pub media_cover: RefCell<String>,
    /// A video frame's art for the system's controls, cut square: the
    /// frame's URL and the file's (empty while it's made).
    pub media_square: RefCell<(String, String)>,
    pub menu: RefCell<crate::menu::MenuState>,
    /// The songs selected on the page (select.rs).
    pub select: RefCell<crate::select::Selection>,
    pub downloads: RefCell<crate::downloads::Downloads>,
    pub coll: RefCell<crate::pages::collection::CollState>,
    /// The songs saved on this computer (pages/offline.rs).
    pub offline: RefCell<crate::pages::offline::OfflineState>,
    pub editing: RefCell<crate::pages::playlist::EditState>,
    /// The song a radio starts from, when known before the feed answers.
    pub radio_seed: RefCell<Option<Track>>,
    pub lib: RefCell<crate::pages::library::LibState>,
    pub search: RefCell<crate::pages::search::SearchState>,
    pub videos: RefCell<crate::pages::videos::VideosState>,
    pub watch: RefCell<crate::pages::watch::WatchState>,
    pub film: RefCell<crate::pages::film::FilmState>,
    /// Where the video in the window is painted.
    pub canvas: Rc<crate::easel::Canvas>,
    pub cap: RefCell<crate::pages::capture::Capture>,
    pub jobs: RefCell<crate::pages::jobs::JobsState>,
    pub import: RefCell<crate::pages::import::ImportState>,
    pub prefs: RefCell<crate::pages::prefs::PrefsState>,
    pub youtube: RefCell<crate::pages::youtube::YtState>,
    pub stats: RefCell<crate::pages::stats::StatsState>,
    pub admin: RefCell<crate::pages::admin::AdminState>,
    pub update: RefCell<crate::update::UpdateState>,
    pub clipboard: RefCell<Option<Option<arboard::Clipboard>>>,
    toast_actions: RefCell<HashMap<i32, Box<dyn Fn(&Rc<App>)>>>,
    /// Each toast's time on screen and its running clock (none while hovered).
    toast_clocks: RefCell<HashMap<i32, (u64, Option<slint::Timer>)>>,
    /// In without the server's word on the session (it couldn't be reached):
    /// `signed_in` is still owed.
    signed_in_blind: Cell<bool>,
    /// Goes up when the account changes: `fetch` drops what comes back for
    /// the one before.
    account_gen: Cell<u64>,
    /// While offline: the next look for the server, and how many went unanswered.
    reconnect: RefCell<Option<slint::Timer>>,
    reconnect_tries: Cell<usize>,
    reconnecting: Cell<bool>,
    /// When coming back last reloaded the page: a page whose own load
    /// takes the server down again isn't reloaded over and over.
    reconnect_reload: Cell<Option<std::time::Instant>>,
    /// When the library was last asked for, and the clock that asks again
    /// while the window has the focus: likes made on another device show.
    library_at: Cell<Option<std::time::Instant>>,
    library_clock: RefCell<Option<slint::Timer>>,
    /// Home's sources that failed last time: recent, mixes.
    pub home_failed: Cell<[bool; 2]>,
}

/// How long a toast stays: the web's default, for errors too.
pub const TOAST_MS: u64 = 6000;
/// A quick confirmation (queued, link copied).
pub const TOAST_QUICK_MS: u64 = 1600;

impl App {
    pub fn start(ui: &AppWindow, canvas: Rc<crate::easel::Canvas>) -> Rc<App> {
        let settings = Settings::load();
        let api = Api::new(&settings.server, settings.session.as_deref());
        let lang = if settings.lang == "auto" { i18n::detect().to_string() } else { settings.lang.clone() };
        let app = Rc::new(App {
            ui: ui.as_weak(),
            covers: CoverCache::new(api.clone()),
            api: RefCell::new(api),
            settings: RefCell::new(settings),
            history: RefCell::new(History::new()),
            scrolls: RefCell::default(),
            toasts: Rc::new(VecModel::default()),
            toast_id: Cell::new(0),
            lang: RefCell::new(lang.clone()),
            lists: RefCell::default(),
            landed: RefCell::default(),
            liked: RefCell::default(),
            library: RefCell::default(),
            playlists: RefCell::default(),
            mixes: RefCell::default(),
            explore: RefCell::default(),
            artist_photos: RefCell::default(),
            photo_tries: RefCell::default(),
            photos_asking: RefCell::default(),
            home_listens: RefCell::new(0),
            mix_roll: Cell::new(0),
            suggest_roll: Cell::new(0),
            player: RefCell::default(),
            connect: RefCell::default(),
            media: RefCell::new(None),
            media_key: RefCell::default(),
            media_cover: RefCell::default(),
            media_square: RefCell::default(),
            menu: RefCell::default(),
            select: RefCell::default(),
            downloads: RefCell::default(),
            coll: RefCell::default(),
            offline: RefCell::default(),
            editing: RefCell::default(),
            radio_seed: RefCell::default(),
            lib: RefCell::default(),
            search: RefCell::default(),
            videos: RefCell::default(),
            watch: RefCell::default(),
            film: RefCell::default(),
            canvas,
            cap: RefCell::default(),
            jobs: RefCell::default(),
            import: RefCell::default(),
            prefs: RefCell::default(),
            youtube: RefCell::default(),
            stats: RefCell::default(),
            admin: RefCell::default(),
            update: RefCell::default(),
            clipboard: RefCell::new(None),
            toast_actions: RefCell::default(),
            toast_clocks: RefCell::default(),
            signed_in_blind: Cell::new(false),
            account_gen: Cell::new(0),
            reconnect: RefCell::new(None),
            reconnect_tries: Cell::new(0),
            reconnecting: Cell::new(false),
            reconnect_reload: Cell::new(None),
            library_at: Cell::new(None),
            library_clock: RefCell::default(),
            home_failed: Cell::new([false; 2]),
        });
        ui.global::<T>().set_lang(lang.into());
        app.show_voice();
        app.wire_i18n(ui);
        app.wire_session(ui);
        app.wire_nav(ui);
        app.wire_toasts(ui);
        app.wire_covers(ui);
        app.wire_window(ui);
        app.wire_actions(ui);
        app.wire_warm(ui);
        app.wire_menu(ui);
        app.wire_select(ui);
        app.wire_coll(ui);
        app.wire_artist(ui);
        app.wire_playlist(ui);
        app.wire_downloads(ui);
        app.wire_library(ui);
        app.wire_offline(ui);
        app.wire_search(ui);
        app.wire_videos(ui);
        app.wire_capture(ui);
        app.wire_jobs(ui);
        app.wire_import(ui);
        app.wire_prefs(ui);
        app.wire_youtube(ui);
        app.wire_stats(ui);
        app.wire_admin(ui);
        app.wire_update(ui);
        app.wire_connect(ui);
        app.player_init();
        app.check_session();
        app
    }

    /// Run `fut` on the network runtime, then `done` back on the UI thread.
    pub fn fetch<T: Send + 'static>(
        self: &Rc<Self>,
        fut: impl Future<Output = api::Result<T>> + Send + 'static,
        done: impl FnOnce(&Rc<App>, api::Result<T>) + 'static,
    ) {
        let app = self.clone();
        let gen = self.account_gen.get();
        let _ = slint::spawn_local(async move {
            let r = match rt().spawn(fut).await {
                Ok(r) => r,
                Err(e) => Err(ApiError { status: 0, message: e.to_string() }),
            };
            // the server answered: whatever said it couldn't be reached is past
            if r.is_ok() && app.ui().global::<Lists>().get_offline() {
                if app.signed_in_blind.get() {
                    // the account is still to be filled in
                    app.try_reconnect();
                } else {
                    app.set_offline(false);
                }
            }
            // the last account's: nothing of it belongs on this one's pages
            if app.account_gen.get() != gen {
                return;
            }
            done(&app, r);
        });
    }

    pub fn lang(&self) -> String {
        self.lang.borrow().clone()
    }

    pub fn ui(&self) -> AppWindow {
        self.ui.upgrade().expect("window alive")
    }

    pub fn api(&self) -> Api {
        self.api.borrow().clone()
    }

    pub fn t(&self, key: &str) -> String {
        i18n::t(&self.lang.borrow(), key, &[])
    }

    pub fn tp(&self, key: &str, params: &[(&str, &str)]) -> String {
        i18n::t(&self.lang.borrow(), key, params)
    }

    // ── i18n ──
    fn wire_i18n(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<T>();
        // Reading `lang` inside the handlers ties every translated binding to it.
        let w = ui.as_weak();
        g.on_tr(move |key| {
            let lang = w.upgrade().map(|u| u.global::<T>().get_lang()).unwrap_or_default();
            i18n::t(&lang, &key, &[]).into()
        });
        let w = ui.as_weak();
        g.on_n(move |key, n| {
            let lang = w.upgrade().map(|u| u.global::<T>().get_lang()).unwrap_or_default();
            i18n::t(&lang, &key, &[("n", &n.to_string())]).into()
        });
        let w = ui.as_weak();
        g.on_p(move |key, k, v| {
            let lang = w.upgrade().map(|u| u.global::<T>().get_lang()).unwrap_or_default();
            i18n::t(&lang, &key, &[(&k, &v)]).into()
        });
        let w = ui.as_weak();
        g.on_p2(move |key, k1, v1, k2, v2| {
            let lang = w.upgrade().map(|u| u.global::<T>().get_lang()).unwrap_or_default();
            i18n::t(&lang, &key, &[(&k1, &v1), (&k2, &v2)]).into()
        });
        g.on_glyph_words(|s| {
            let words: Vec<SharedString> = i18n::glyph_words(&s).into_iter().map(Into::into).collect();
            ModelRc::new(VecModel::from(words))
        });
    }

    pub fn set_lang(self: &Rc<Self>, pref: &str) {
        let lang = if pref == "auto" { i18n::detect().to_string() } else { pref.to_string() };
        *self.lang.borrow_mut() = lang.clone();
        self.ui().global::<T>().set_lang(lang.into());
        {
            let mut s = self.settings.borrow_mut();
            s.lang = pref.to_string();
            s.save();
        }
        self.ui().global::<Prefs>().set_lang_pref(pref.into());
        // the YouTube Music lines and the account details are worded in Rust
        if self.current().page == "settings" {
            self.prefs_render();
        }
        let account = self.settings.borrow().account.clone();
        if let Some(me) = account {
            self.show_account(&me);
        }
    }

    /// The accent picked in Settings, saved here only.
    pub fn set_voice(&self, voice: &str) {
        {
            let mut s = self.settings.borrow_mut();
            s.voice = voice.to_string();
            s.save();
        }
        self.show_voice();
    }

    fn show_voice(&self) {
        let voice = self.settings.borrow().voice.clone();
        let [hot, ink, hi, lo] = voice_colors(&voice).map(|c| slint::Color::from_argb_encoded(0xff00_0000 | c));
        let ui = self.ui();
        let theme = ui.global::<Theme>();
        theme.set_hot(hot);
        theme.set_hot_ink(ink);
        theme.set_hot_hi(hi);
        theme.set_hot_lo(lo);
        ui.global::<Prefs>().set_voice(voice.into());
    }

    // ── session ──
    fn wire_session(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Session>();
        let app = Rc::downgrade(self);
        g.on_login(move |user, pass, code| {
            if let Some(app) = app.upgrade() {
                let code = code.trim().to_string();
                app.login(user.to_string(), pass.to_string(), (!code.is_empty()).then_some(code));
            }
        });
        let app = Rc::downgrade(self);
        g.on_logout(move || {
            if let Some(app) = app.upgrade() {
                app.logout();
            }
        });
        let app = Rc::downgrade(self);
        g.on_set_lang(move |l| {
            if let Some(app) = app.upgrade() {
                app.set_lang(&l);
            }
        });
        g.on_open_url(|u| {
            let _ = open::that_detached(u.as_str());
        });
    }

    fn check_session(self: &Rc<Self>) {
        let api = self.api();
        let has_session = self.settings.borrow().session.is_some();
        self.fetch(async move { api.whoami().await }, move |app, r| match r {
            Ok(me) => app.signed_in(me),
            // The server can't be reached with a session kept: in, with what
            // was known of the account; pages say they can't load, and the
            // server is asked again until it answers.
            Err(e) if has_session && (e.offline() || e.unavailable()) => app.signed_in_offline(),
            Err(e) if e.status == 401 => app.session_expired(),
            Err(_) => app.signed_out(),
        });
    }

    /// The server no longer takes the session (it ran out or was revoked):
    /// it's dropped, so the next start with no connection doesn't open as
    /// that account, and the login comes up. The account stays the last one
    /// here: its downloads still play from their files.
    fn session_expired(self: &Rc<Self>) {
        let had = self.settings.borrow_mut().session.take().is_some();
        if had {
            self.settings.borrow().save();
        }
        let server = self.settings.borrow().server.clone();
        let api = Api::new(&server, None);
        self.covers.set_api(api.clone());
        *self.api.borrow_mut() = api;
        self.signed_out();
    }

    fn signed_in_offline(self: &Rc<Self>) {
        let account = self.settings.borrow().account.clone();
        if let Some(me) = &account {
            self.show_account(me);
        }
        self.signed_in_blind.set(true);
        let ui = self.ui();
        let g = ui.global::<Session>();
        g.set_checking(false);
        g.set_signed_in(true);
        self.set_offline(true);
        self.history.borrow_mut().clear();
        self.go("home", "");
        // what was saved here plays with no connection
        let uid = account.map(|a| a.user_id).unwrap_or_default();
        crate::videos::adopt_shared(&uid);
        self.offline_open(&uid);
    }

    /// The offline notice, and while it's up, a look for the server now and
    /// then (10 s, 30 s, then every minute).
    pub fn set_offline(self: &Rc<Self>, offline: bool) {
        let was = self.ui().global::<Lists>().get_offline();
        self.ui().global::<Lists>().set_offline(offline);
        if !offline {
            // what failed meanwhile, the player's cover too, loads now; the
            // queue asks the engine for more again
            if was {
                self.covers.retry_failed();
                self.player.borrow_mut().dry_at = None;
                self.offline_resume();
                self.send_owed();
            }
            self.reconnect.borrow_mut().take();
            self.reconnect_tries.set(0);
            return;
        }
        if !was {
            self.select_end();
        }
        // a saved song's art from its file again
        self.ui().global::<Player>().set_cover_big(SharedString::default());
        if self.reconnect.borrow().is_some() {
            return;
        }
        let wait = [10, 30, 60][self.reconnect_tries.get().min(2)];
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, std::time::Duration::from_secs(wait), move || {
            if let Some(app) = app.upgrade() {
                app.reconnect.borrow_mut().take();
                app.try_reconnect();
            }
        });
        *self.reconnect.borrow_mut() = Some(timer);
    }

    fn try_reconnect(self: &Rc<Self>) {
        if !self.ui().global::<Session>().get_signed_in() || self.reconnecting.replace(true) {
            return;
        }
        let api = self.api();
        let app = self.clone();
        // not `fetch`: its clearing the notice would come before this knows
        let _ = slint::spawn_local(async move {
            let r = rt().spawn(async move { api.whoami().await }).await.unwrap_or_else(|e| Err(ApiError { status: 0, message: e.to_string() }));
            app.reconnecting.set(false);
            match r {
                Ok(me) => {
                    app.set_offline(false);
                    if app.signed_in_blind.get() {
                        app.signed_in_again(me);
                    } else {
                        app.refresh_lists();
                        app.refresh_library();
                        let recent = app.reconnect_reload.get().is_some_and(|at| at.elapsed() < std::time::Duration::from_secs(120));
                        if !recent {
                            app.reconnect_reload.set(Some(std::time::Instant::now()));
                            app.reload_page();
                        }
                    }
                }
                Err(e) if e.status == 401 => app.session_expired(),
                // the session is still to be filled in: whatever the
                // answer, it's asked again in a while
                Err(e) if e.offline() || e.unavailable() || app.signed_in_blind.get() => {
                    app.reconnect_tries.set(app.reconnect_tries.get() + 1);
                    app.set_offline(true);
                }
                // it answers, with something else to say: not offline
                Err(_) => app.set_offline(false),
            }
        });
    }

    fn signed_in(self: &Rc<Self>, me: model::WhoAmI) {
        self.begin_session(me);
        self.history.borrow_mut().clear();
        self.go("home", "");
    }

    /// The server answered after starting offline: the page on screen stays.
    fn signed_in_again(self: &Rc<Self>, me: model::WhoAmI) {
        self.begin_session(me);
        self.reload_page();
    }

    fn begin_session(self: &Rc<Self>, me: model::WhoAmI) {
        // someone else on this computer: nothing of the last one's stays
        let last = self.settings.borrow().account.clone();
        if last.is_some_and(|a| !same_account(&a, &me)) {
            // what the last one was hearing counts for them, when they're back
            self.owe_listen();
            self.connect_stop();
            self.reset_account();
        }
        self.signed_in_blind.set(false);
        self.show_account(&me);
        let ui = self.ui();
        let g = ui.global::<Session>();
        // Where the account is edited: HomeAuth's own page, for this user
        // (the browser may be signed in to HomeAuth as someone else).
        let api = self.api();
        let w = self.ui.clone();
        let uid = me.user_id.clone();
        let _ = slint::spawn_local(async move {
            if let Ok(Ok(cfg)) = rt().spawn(async move { api.auth_config().await }).await {
                if let Some(u) = w.upgrade() {
                    let url = cfg.account_url.map(|a| for_user(&a, &uid)).unwrap_or_default();
                    u.global::<Session>().set_account_url(url.into());
                }
            }
        });
        g.set_checking(false);
        g.set_signed_in(true);
        g.set_busy(false);
        g.set_mfa(false);
        g.set_error(SharedString::default());
        let session = self.api().session();
        let uid = me.user_id.clone();
        {
            let mut s = self.settings.borrow_mut();
            if session.is_some() {
                s.session = session;
            }
            s.account = Some(me);
            s.adopt_shared();
            s.save();
        }
        crate::videos::adopt_shared(&uid);
        self.offline_open(&uid);
        self.report_version();
        self.send_owed();
        self.refresh_lists();
        self.refresh_library();
        if self.downloads.borrow().by_video.values().any(|d| d.phase == 1) {
            self.poll_jobs();
        }
        self.connect_start();
    }

    fn show_account(&self, me: &model::WhoAmI) {
        let ui = self.ui();
        let g = ui.global::<Session>();
        let lang = self.lang();
        g.set_face(crate::identicon::face(&me.username, me.avatar_url.as_deref()));
        g.set_display_name(me.display_name().into());
        g.set_first_name(me.first_name().into());
        g.set_email(me.email.clone().unwrap_or_default().into());
        g.set_two_step(match me.mfa_enabled {
            Some(true) => self.t("settings.twoStepOn").into(),
            Some(false) => self.t("settings.twoStepOff").into(),
            None => SharedString::default(),
        });
        g.set_member_since(me.member_since.as_deref().map(|d| fmt::long_date(&lang, d)).unwrap_or_default().into());
        g.set_username(me.username.clone().into());
        g.set_admin(me.role == "ADMIN");
    }

    /// Your library: what's liked.
    pub fn refresh_library(self: &Rc<Self>) {
        self.library_at.set(Some(std::time::Instant::now()));
        let api = self.api();
        self.fetch(async move { api.library().await }, |app, r| {
            if let Ok(lib) = r {
                *app.liked.borrow_mut() = lib.items.iter().map(crate::lists::key).collect();
                *app.library.borrow_mut() = Some(lib.items);
                app.refresh_all_liked();
                // the heart of what's shown: another device's song has no
                // ownership of its own to go by until now
                app.sync_player();
                app.library_changed();
                // a link just downloaded can be played now
                if app.ui().global::<Cap>().get_open() {
                    app.cap_render();
                }
            }
        });
    }

    /// The window has the focus (or lost it): the library is asked for
    /// again on coming back, and every few minutes while it's here, never
    /// closer together than a minute.
    fn focus_changed(self: &Rc<Self>, focused: bool) {
        if !focused {
            self.library_clock.borrow_mut().take();
            return;
        }
        self.yt_focused();
        self.library_if_due();
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::Repeated, LIBRARY_EVERY, move || {
            if let Some(app) = app.upgrade() {
                app.library_if_due();
            }
        });
        *self.library_clock.borrow_mut() = Some(timer);
    }

    fn library_if_due(self: &Rc<Self>) {
        let ui = self.ui();
        let ready = ui.global::<Session>().get_signed_in() && !ui.global::<Lists>().get_offline() && !self.signed_in_blind.get();
        if ready && library_due(self.library_at.get(), std::time::Instant::now()) {
            self.refresh_library();
        }
    }

    pub fn is_liked(&self, t: &Track) -> bool {
        if self.library.borrow().is_some() {
            self.liked.borrow().contains(&crate::lists::key(t))
        } else {
            // no library (no connection): Me gusta as saved here, when it is
            crate::offline::liked(t).unwrap_or(t.is_owned)
        }
    }

    fn signed_out(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Session>();
        let was_in = g.get_signed_in();
        self.select_end();
        g.set_checking(false);
        g.set_signed_in(false);
        g.set_busy(false);
        g.set_mfa(false);
        self.signed_in_blind.set(false);
        self.set_offline(false);
        self.yt_reset();
        // Nothing to ask the server for until someone signs in. The queue
        // stays, paused where it was, for when the session comes back; a
        // song from its file plays on, the last account's own.
        self.downloads.borrow_mut().stop_polling();
        if was_in && !(self.can_play_local() && self.playing_from_disk()) {
            self.pause_for_login();
        } else if was_in {
            self.save_snapshot();
        }
        // the last account's downloads, which play without a session
        let last = self.settings.borrow().account.as_ref().map(|a| a.user_id.clone());
        if let Some(uid) = last {
            self.offline_open(&uid);
        }
        self.media_sync();
        self.connect_stop();
        let api = self.api();
        let w = self.ui.clone();
        let _ = slint::spawn_local(async move {
            if let Ok(Ok(cfg)) = rt().spawn(async move { api.auth_config().await }).await {
                if let Some(u) = w.upgrade() {
                    let g = u.global::<Session>();
                    g.set_register_url(cfg.register_url.unwrap_or_default().into());
                    g.set_forgot_url(cfg.forgot_url.unwrap_or_default().into());
                }
            }
        });
    }

    /// `code`: the second step's, when the account has one.
    fn login(self: &Rc<Self>, user: String, pass: String, code: Option<String>) {
        let ui = self.ui();
        let g = ui.global::<Session>();
        g.set_busy(true);
        g.set_error(SharedString::default());
        let api = self.api();
        self.fetch(async move { api.login(user.trim(), &pass, code.as_deref()).await }, |app, r| match r {
            Ok(me) => app.signed_in(me),
            Err(e) => {
                let ui = app.ui();
                let g = ui.global::<Session>();
                g.set_busy(false);
                let msg = match login_failure(&e) {
                    Login::AskCode => {
                        g.set_mfa(true);
                        String::new()
                    }
                    Login::WrongCode => app.t("login.codeInvalid"),
                    Login::WrongPassword => {
                        g.set_mfa(false);
                        app.t("login.failed")
                    }
                    Login::Unreachable => app.t("login.unreachable"),
                    Login::TooMany => app.t("desktop.login.tooMany"),
                    Login::Other if e.detail().is_empty() => app.t("login.error"),
                    Login::Other => app.error_text(&e),
                };
                g.set_error(msg.into());
            }
        });
    }

    fn logout(self: &Rc<Self>) {
        // the song playing counts, with the session it was heard in
        let listen = self.send_listen();
        let api = self.api();
        rt().spawn(async move {
            if let Some(listen) = listen {
                let _ = listen.await;
            }
            api.logout().await
        });
        self.reset_account();
        {
            let mut s = self.settings.borrow_mut();
            s.session = None;
            s.account = None;
            s.save();
        }
        let server = self.settings.borrow().server.clone();
        let api = Api::new(&server, None);
        self.covers.set_api(api.clone());
        *self.api.borrow_mut() = api;
        self.signed_out();
    }

    /// What the app holds for the account that was in: the player and its
    /// queue, downloads, lists and pages. Gone on sign-out, and when someone
    /// else signs in.
    fn reset_account(self: &Rc<Self>) {
        self.account_gen.set(self.account_gen.get() + 1);
        self.select_end();
        self.film_close();
        self.stop_player();
        self.new_listening_session();
        self.save_snapshot();
        // the songs saved here stay, for when that account is back
        self.offline_close();
        *self.downloads.borrow_mut() = Default::default();
        self.liked.borrow_mut().clear();
        self.landed.borrow_mut().clear();
        *self.library.borrow_mut() = None;
        self.playlists.borrow_mut().clear();
        self.mixes.borrow_mut().clear();
        *self.home_listens.borrow_mut() = 0;
        self.home_failed.set([false; 2]);
        self.lists.borrow_mut().clear();
        *self.coll.borrow_mut() = Default::default();
        *self.lib.borrow_mut() = Default::default();
        *self.jobs.borrow_mut() = Default::default();
        *self.import.borrow_mut() = Default::default();
        *self.stats.borrow_mut() = Default::default();
        *self.admin.borrow_mut() = Default::default();
        *self.prefs.borrow_mut() = Default::default();
        *self.search.borrow_mut() = Default::default();
        // the genres say how many of each are yours
        *self.explore.borrow_mut() = None;
        // the videos zone is the account's, and so is the list of the
        // videos saved here (the files stay)
        self.videos.borrow_mut().forget_account();
        self.yt_reset();
        let ui = self.ui();
        ui.global::<Srch>().set_text(SharedString::default());
        self.search_edited(String::new());
        let l = ui.global::<Lists>();
        l.set_mine(ModelRc::default());
        l.set_liked_count(-1);
        l.set_active_jobs(0);
        let h = ui.global::<HomeState>();
        h.set_some_failed(false);
        h.set_quick(ModelRc::default());
        h.set_recent(ModelRc::default());
        h.set_mixes(ModelRc::default());
        h.set_mixes_loading(true);
        h.set_artists(ModelRc::default());
        h.set_top(ModelRc::default());
        h.set_activity(ModelRc::default());
        h.set_suggestions(ModelRc::default());
        h.set_suggestions_loading(true);
        h.set_genres(ModelRc::default());
    }

    /// The sidebar's playlists and the liked count.
    pub fn refresh_lists(self: &Rc<Self>) {
        let api = self.api();
        self.fetch(async move { api.my_playlists().await }, |app, res| {
            match res {
                Ok(r) => {
                    let ui = app.ui();
                    let g = ui.global::<Lists>();
                    let mine: Vec<PlaylistCard> = r.items.iter().filter(|p| p.is_owner).map(playlist_card).collect();
                    g.set_mine(ModelRc::new(VecModel::from(mine)));
                    g.set_liked_count(r.liked_count.unwrap_or(-1) as i32);
                    app.offline_list_covers(r.items.iter().map(|p| (p.id.clone(), p.cover_url.clone())));
                    app.offline_lists_loaded(r.items.iter().map(|p| p.id.clone()).collect());
                    *app.playlists.borrow_mut() = r.items;
                    let a = ui.global::<AddTo>();
                    if a.get_open() {
                        a.set_lists(app.own_playlist_cards());
                        a.set_loading(false);
                    }
                    if app.current().page == "home" {
                        app.home_quick();
                    }
                }
                Err(e) => {
                    // "add to playlist" with nothing cached: not loading forever
                    app.ui().global::<AddTo>().set_loading(false);
                    app.api_error(&e);
                }
            }
        });
    }

    /// Songs went into playlist `id`: its count goes up now and the sidebar
    /// lights it (AnadirPlaylist). True when that's on screen to say it, so
    /// no toast has to.
    pub fn playlist_lit(&self, id: &str, added: i64) -> bool {
        let ui = self.ui();
        let g = ui.global::<Lists>();
        let mine = g.get_mine();
        let mut there = false;
        for i in 0..mine.row_count() {
            let Some(mut p) = mine.row_data(i) else { continue };
            if p.id == id {
                p.tracks += added as i32;
                mine.set_row_data(i, p);
                there = true;
            }
        }
        g.set_lit(id.into());
        g.set_lit_gen(g.get_lit_gen() + 1);
        let theme = ui.global::<Theme>();
        there && theme.get_md() && !theme.get_short() && !theme.get_reduce_motion() && !ui.global::<Player>().get_now_open()
    }

    /// A request failed: offline flag, sign-out on 401, a toast otherwise.
    pub fn api_error(self: &Rc<Self>, e: &ApiError) {
        if e.offline() || e.unavailable() {
            self.set_offline(true);
        } else if e.status == 401 {
            if self.ui().global::<Session>().get_signed_in() {
                self.session_expired();
            }
        } else if e.status == api::UNREADABLE {
            self.toast_error(&self.t("common.loadError"));
        } else {
            self.toast_error(&self.error_text(e));
        }
    }

    /// A failed request in the person's words (`ApiError::says`).
    pub fn error_text(&self, e: &ApiError) -> String {
        e.says(&self.lang())
    }

    /// The line under a page that couldn't load: none when it would only
    /// say the title again.
    pub fn error_hint(&self, e: &ApiError) -> String {
        if e.status == 404 { String::new() } else { self.error_text(e) }
    }

    // ── navigation ──
    fn wire_nav(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Nav>();
        let app = Rc::downgrade(self);
        g.on_go(move |page, arg| {
            if let Some(app) = app.upgrade() {
                app.go(&page, &arg);
            }
        });
        let app = Rc::downgrade(self);
        g.on_back(move || {
            if let Some(app) = app.upgrade() {
                app.back();
            }
        });
        // The mouse's side buttons. Slint would hand them to whatever
        // TouchArea is under the pointer (a row, a card) and it would eat
        // them, so they're taken from winit before that, anywhere in the
        // window. Both press and release are kept from Slint.
        let app = Rc::downgrade(self);
        ui.window().on_winit_window_event(move |_, ev| {
            // back in the window: from the browser, maybe, with a YouTube
            // account just linked (asked after this event is through)
            if let WindowEvent::Focused(focused) = *ev {
                let app = app.clone();
                slint::Timer::single_shot(std::time::Duration::ZERO, move || {
                    if let Some(app) = app.upgrade() {
                        app.focus_changed(focused);
                    }
                });
                return EventResult::Propagate;
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            if let WindowEvent::MouseWheel { delta, phase, .. } = ev {
                let Some(app) = app.upgrade() else { return EventResult::Propagate };
                return crate::touchpad::scrolled(&app.ui, delta, *phase);
            }
            let WindowEvent::MouseInput { state, button, .. } = ev else { return EventResult::Propagate };
            let forward = match button {
                MouseButton::Back => false,
                MouseButton::Forward => true,
                _ => {
                    // before Slint sees the press (see `refocus`)
                    if state.is_pressed() {
                        if let Some(ui) = app.upgrade().and_then(|a| a.ui.upgrade()) {
                            ui.invoke_refocus();
                        }
                    }
                    return EventResult::Propagate;
                }
            };
            // on release, as Windows does
            if !state.is_pressed() {
                if let Some(app) = app.upgrade() {
                    app.mouse_nav(forward);
                }
            }
            EventResult::PreventDefault
        });
    }

    /// Back where the top bar has its arrow (not on the root pages);
    /// forward to where back came from.
    pub fn mouse_nav(self: &Rc<Self>, forward: bool) {
        if !self.ui().global::<Session>().get_signed_in() {
            return;
        }
        if forward {
            self.forward();
        } else if !ROOTS.contains(&self.current().page.as_str()) {
            self.back();
        }
    }

    pub fn go(self: &Rc<Self>, page: &str, arg: &str) {
        // Going somewhere from the now-playing view (a menu's "go to
        // artist") shows the page.
        self.ui().global::<Player>().set_now_open(false);
        let route = moved(Route { page: page.into(), arg: arg.into() });
        self.keep_scroll();
        if self.history.borrow_mut().push(route) {
            self.ui().global::<Nav>().set_backward(false);
            self.sync_nav();
            self.show_scroll(false);
        }
    }

    /// Swap the page on screen for another (after deleting what it showed).
    pub fn replace_route(self: &Rc<Self>, route: Route) {
        self.history.borrow_mut().replace(route);
        self.ui().global::<Nav>().set_backward(false);
        self.sync_nav();
        self.show_scroll(false);
    }

    pub fn back(self: &Rc<Self>) {
        self.keep_scroll();
        self.history.borrow_mut().back();
        self.ui().global::<Nav>().set_backward(true);
        self.sync_nav();
        self.show_scroll(true);
    }

    pub fn forward(self: &Rc<Self>) {
        self.keep_scroll();
        if self.history.borrow_mut().forward() {
            self.ui().global::<Nav>().set_backward(false);
            self.sync_nav();
            self.show_scroll(true);
        }
    }

    pub fn current(&self) -> Route {
        self.history.borrow().current()
    }

    fn sync_nav(self: &Rc<Self>) {
        self.select_end();
        let route = self.current();
        let ui = self.ui();
        let g = ui.global::<Nav>();
        g.set_page(route.page.clone().into());
        g.set_arg(route.arg.clone().into());
        g.set_can_back(!ROOTS.contains(&route.page.as_str()));
        self.load_page(&route);
    }

    fn load_page(self: &Rc<Self>, route: &Route) {
        self.film_route(route);
        match route.page.as_str() {
            "home" => self.load_home(false, false),
            "liked" => self.load_liked(route),
            "playlist" => self.load_playlist(route),
            "album" => self.load_album(route),
            "artist" => self.load_artist(route),
            "mix" => self.load_mix(route),
            "radio" => self.load_radio(route, 0),
            "library" => self.load_library(route),
            "offline" => self.load_offline_copy(route),
            "explore-playlist" => self.load_ytm_playlist(route),
            "search" => self.load_search(route),
            "explore" => self.load_explore(route),
            "downloads" => self.load_downloads(),
            "import" => {
                self.import_render();
                self.load_ytm_playlists();
            }
            "settings" => self.load_settings(),
            "stats" => self.load_stats(),
            "admin" => self.load_admin(),
            "videos" => self.load_videos(),
            "video" => self.load_watch(route),
            _ => {}
        }
    }

    /// Fetch the page on screen again (after a download lands, say).
    pub fn reload_page(self: &Rc<Self>) {
        let route = self.current();
        match route.page.as_str() {
            "playlist" if self.playlist_shown(&route.arg) => self.playlist_refresh(&route.arg),
            "liked" | "playlist" | "album" | "artist" | "mix" | "library" | "offline" | "videos" | "video" => self.load_page(&route),
            "home" => self.load_home(false, false),
            "settings" => self.load_settings(),
            _ => {}
        }
    }

    // ── rows and cards ──
    fn wire_actions(self: &Rc<Self>, ui: &AppWindow) {
        let app = Rc::downgrade(self);
        ui.global::<Cards>().on_open(move |list, i| {
            if let Some(app) = app.upgrade() {
                app.open_card(&list, i as usize);
            }
        });
        let app = Rc::downgrade(self);
        ui.global::<Cards>().on_play(move |list, i| {
            if let Some(app) = app.upgrade() {
                app.play_card(&list, i as usize);
            }
        });
        let app = Rc::downgrade(self);
        ui.global::<Act>().on_play(move |list, i| {
            if let Some(app) = app.upgrade() {
                app.play_list(&list, i as usize);
            }
        });
        let app = Rc::downgrade(self);
        ui.global::<Act>().on_like(move |list, i| {
            if let Some(app) = app.upgrade() {
                let t = app.lists.borrow().get(list.as_str()).and_then(|l| l.tracks.get(i as usize).cloned());
                if let Some(t) = t {
                    app.toggle_like(&t);
                }
            }
        });
        let g = ui.global::<HomeState>();
        let app = Rc::downgrade(self);
        g.on_reroll_mixes(move || {
            if let Some(app) = app.upgrade() {
                app.load_home(true, false);
            }
        });
        let app = Rc::downgrade(self);
        g.on_reroll_suggestions(move || {
            if let Some(app) = app.upgrade() {
                app.load_home(false, true);
            }
        });
    }

    fn open_card(self: &Rc<Self>, list: &str, i: usize) {
        let target = self.lists.borrow().get(list).and_then(|l| l.targets.get(i).cloned());
        match target {
            Some(Target::Track(_)) => self.play_card(list, i),
            Some(Target::Mix(m)) => self.go("mix", &m.id),
            Some(Target::Artist(a)) => self.go("artist", &a),
            Some(Target::Playlist(id)) => self.go("playlist", &id),
            Some(Target::Liked) => self.go("liked", ""),
            Some(Target::Album(id)) => self.go("album", &id),
            Some(Target::LocalAlbum { title, artist, .. }) => self.go("album", &format!("find\n{title}\n{artist}")),
            Some(Target::Genre(slug)) => self.go("explore", &slug),
            Some(Target::YtmPlaylist(id)) => self.go("explore-playlist", &id),
            Some(Target::Offline(id)) => self.go("offline", &id),
            None => {}
        }
    }

    fn play_card(self: &Rc<Self>, list: &str, i: usize) {
        let target = self.lists.borrow().get(list).and_then(|l| l.targets.get(i).cloned());
        match target {
            Some(Target::Track(t)) => self.play_list(list, t),
            Some(Target::Mix(m)) => self.play_mix(&m),
            Some(Target::LocalAlbum { title, artist, first, len }) => {
                let tracks: Vec<Track> = self.lists.borrow().get(list).map(|l| l.tracks.iter().skip(first).take(len).cloned().collect()).unwrap_or_default();
                self.player_cmd(PlayerCmd::load(tracks, 0, title.clone(), Some(Route { page: "album".into(), arg: format!("find\n{title}\n{artist}") })));
            }
            Some(Target::Offline(id)) => self.play_offline_copy(&id),
            _ => self.open_card(list, i),
        }
    }

    pub fn play_mix(self: &Rc<Self>, m: &DailyMix) {
        let (label, _) = self.mix_text(m);
        self.player_cmd(PlayerCmd::load(m.queue(), 0, label, Some(Route { page: "mix".into(), arg: m.id.clone() })));
    }

    /// A row clicked: its list plays from it (`List::queue_from`), the songs
    /// still on YouTube Music as previews.
    pub fn play_list(self: &Rc<Self>, list: &str, i: usize) {
        let found = self.lists.borrow().get(list).and_then(|l| {
            let (queue, at) = l.queue_from(i)?;
            let p = l.plays.as_ref();
            Some((queue, at, l.label.clone(), l.from.clone(), p.and_then(|p| p.artist_id.clone()), p.and_then(|p| p.playlist_id.clone())))
        });
        let Some((queue, at, label, from, artist_id, playlist_id)) = found else { return };
        self.player_cmd(PlayerCmd::Load(Load { tracks: queue, start: at, label, from, artist_id, playlist_id }));
    }

    pub fn toggle_like(self: &Rc<Self>, t: &Track) {
        // as the ♥ shows it (its own flag while the library hasn't loaded)
        let like = !self.is_liked(t);
        self.set_like(t, like);
    }

    /// Like or unlike a song now, undone if the server says no. Unliking
    /// offers to undo it, as on the web.
    pub fn set_like(self: &Rc<Self>, t: &Track, like: bool) {
        let key = crate::lists::key(t);
        if like {
            self.liked.borrow_mut().insert(key.clone());
        } else {
            self.liked.borrow_mut().remove(&key);
        }
        self.refresh_liked(|k| k == key, like);
        self.player_liked(&key, like);
        let before = self.library_like(t, like);
        let api = self.api();
        let track = t.clone();
        self.fetch(
            async move { if like { api.adopt(&track).await } else { api.unown(&track).await } },
            {
                let track = t.clone();
                move |app, r| match r {
                    Ok(_) => {
                        if like {
                            app.toast_for(&app.t("track.liked"), ToastKind::Success, 1800);
                        } else {
                            app.toast_action(&app.t("track.unliked"), &app.t("playlist.undo"), move |app| {
                                if !app.liked.borrow().contains(&crate::lists::key(&track)) {
                                    app.set_like(&track, true);
                                }
                            });
                        }
                        app.refresh_lists();
                        // without it the ♥ goes by each song's own flag
                        if app.library.borrow().is_none() {
                            app.refresh_library();
                        }
                    }
                    Err(_) => {
                        if like {
                            app.liked.borrow_mut().remove(&key);
                        } else {
                            app.liked.borrow_mut().insert(key.clone());
                        }
                        app.refresh_liked(|k| k == key, !like);
                        app.player_liked(&key, !like);
                        app.library_restore(before);
                        app.toast_error(&app.t("track.likeFailed"));
                    }
                }
            },
        );
    }

    // ── toasts ──
    fn wire_toasts(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Toasts>();
        g.set_items(ModelRc::from(self.toasts.clone()));
        let app = Rc::downgrade(self);
        g.on_dismiss(move |id| {
            if let Some(app) = app.upgrade() {
                app.drop_toast(id);
            }
        });
        let app = Rc::downgrade(self);
        g.on_act(move |id| {
            if let Some(app) = app.upgrade() {
                let f = app.toast_actions.borrow_mut().remove(&id);
                app.drop_toast(id);
                if let Some(f) = f {
                    f(&app);
                }
            }
        });
        // Hovering a toast stops its clock, so an undo can't go from under
        // the pointer; leaving starts it again from the top, like the web.
        let app = Rc::downgrade(self);
        g.on_hold(move |id, held| {
            if let Some(app) = app.upgrade() {
                if held {
                    if let Some(c) = app.toast_clocks.borrow_mut().get_mut(&id) {
                        c.1 = None;
                    }
                } else {
                    app.wind_toast(id);
                }
            }
        });
    }

    /// A toast with a key (undo...): a success with a way back.
    pub fn toast_action(self: &Rc<Self>, text: &str, action: &str, f: impl Fn(&Rc<App>) + 'static) {
        let id = self.push_toast(text, ToastKind::Success, action, TOAST_MS);
        self.toast_actions.borrow_mut().insert(id, Box::new(f));
    }

    /// Something done: a success.
    pub fn toast(self: &Rc<Self>, text: &str) {
        self.push_toast(text, ToastKind::Success, "", TOAST_MS);
    }

    /// A question with its answer as the key (delete this?), as the web's
    /// undo-style confirmations.
    pub fn toast_confirm(self: &Rc<Self>, text: &str, action: &str, f: impl Fn(&Rc<App>) + 'static) {
        let id = self.push_toast(text, ToastKind::Info, action, TOAST_MS);
        self.toast_actions.borrow_mut().insert(id, Box::new(f));
    }

    /// Something to know that isn't a success (nothing new, already there).
    pub fn toast_info(self: &Rc<Self>, text: &str) {
        self.push_toast(text, ToastKind::Info, "", TOAST_MS);
    }

    pub fn toast_error(self: &Rc<Self>, text: &str) {
        self.push_toast(text, ToastKind::Error, "", TOAST_MS);
    }

    /// Any kind for its own time, as the web's quick confirmations (1.6 s).
    pub fn toast_for(self: &Rc<Self>, text: &str, kind: ToastKind, ms: u64) {
        self.push_toast(text, kind, "", ms);
    }

    fn push_toast(self: &Rc<Self>, text: &str, kind: ToastKind, action: &str, ms: u64) -> i32 {
        let id = self.toast_id.get() + 1;
        self.toast_id.set(id);
        self.toasts.push(Toast { id, text: text.into(), kind, action: action.into() });
        // three at most: the oldest goes
        while self.toasts.row_count() > 3 {
            let gone = self.toasts.row_data(0).map(|t| t.id);
            if let Some(gone) = gone {
                self.drop_toast(gone);
            } else {
                self.toasts.remove(0);
            }
        }
        self.toast_clocks.borrow_mut().insert(id, (ms, None));
        self.wind_toast(id);
        id
    }

    /// Starts a toast's clock over.
    fn wind_toast(self: &Rc<Self>, id: i32) {
        let Some(ms) = self.toast_clocks.borrow().get(&id).map(|c| c.0) else { return };
        let timer = slint::Timer::default();
        let app = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, std::time::Duration::from_millis(ms), move || {
            if let Some(app) = app.upgrade() {
                app.drop_toast(id);
            }
        });
        if let Some(c) = self.toast_clocks.borrow_mut().get_mut(&id) {
            c.1 = Some(timer);
        }
    }

    fn drop_toast(&self, id: i32) {
        if let Some(i) = self.toasts.iter().position(|t| t.id == id) {
            self.toasts.remove(i);
        }
        self.toast_actions.borrow_mut().remove(&id);
        // its clock goes with it (taken out first: it may be the one running)
        let clock = self.toast_clocks.borrow_mut().remove(&id);
        drop(clock);
    }

    // ── covers ──
    fn wire_covers(self: &Rc<Self>, ui: &AppWindow) {
        let cache = self.covers.clone();
        ui.global::<Covers>().on_get(move |url, px, _rev| cache.get(&url, px));
        let w = ui.as_weak();
        self.covers.on_rev(move || {
            if let Some(ui) = w.upgrade() {
                let g = ui.global::<Covers>();
                g.set_rev(g.get_rev() + 1);
            }
        });
    }

    // ── window ──
    /// To the front, as far as the window system lets an app do that itself.
    pub fn raise(&self) {
        let ui = self.ui();
        let _ = ui.show();
        ui.window().with_winit_window(|w| {
            w.set_minimized(false);
            w.focus_window();
        });
    }

    fn wire_window(self: &Rc<Self>, ui: &AppWindow) {
        let w = ui.as_weak();
        let covers = self.covers.clone();
        let app = Rc::downgrade(self);
        ui.on_resized(move || {
            let Some(ui) = w.upgrade() else { return };
            let size = ui.window().size().to_logical(ui.window().scale_factor());
            covers.set_scale(ui.window().scale_factor());
            let g = backdrop::grid(size.width, size.height);
            let b = ui.global::<Backdrop>();
            let rows = ui.window().size().height.max(1);
            let lines = slint::SharedPixelBuffer::<slint::Rgba8Pixel>::clone_from_slice(&backdrop::scanlines(rows, ui.window().scale_factor()), 1, rows);
            b.set_scanlines(slint::Image::from_rgba8(lines));
            b.set_grid_h(g.horizontal.into());
            b.set_grid_v(g.vertical.into());
            b.set_grid_top(g.top);
            b.set_grid_solid(g.solid);
            if let Some(app) = app.upgrade() {
                app.film_resized();
            }
        });
        // `changed width` only fires on a change: lay the grid once now.
        let w = ui.as_weak();
        slint::Timer::single_shot(std::time::Duration::ZERO, move || {
            if let Some(ui) = w.upgrade() {
                ui.invoke_resized();
            }
        });
    }
}

/// What a failed login means for the form.
#[derive(Debug, PartialEq)]
enum Login {
    /// Right password; the account wants its second step.
    AskCode,
    WrongCode,
    WrongPassword,
    Unreachable,
    TooMany,
    Other,
}

fn login_failure(e: &ApiError) -> Login {
    match (e.status, e.detail()) {
        (401, "mfa_required") => Login::AskCode,
        (401, "mfa_invalid") => Login::WrongCode,
        (401, _) => Login::WrongPassword,
        (0 | 500..=599, _) => Login::Unreachable,
        (429, _) => Login::TooMany,
        _ => Login::Other,
    }
}

/// How often the library is asked for while the window has the focus, and
/// the least time between two asks.
const LIBRARY_EVERY: std::time::Duration = std::time::Duration::from_secs(5 * 60);
const LIBRARY_GAP: std::time::Duration = std::time::Duration::from_secs(60);

fn library_due(last: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    last.is_none_or(|at| now.saturating_duration_since(at) >= LIBRARY_GAP)
}

/// Accounts go by id: a username can be changed in HomeAuth. One saved
/// before the id was kept goes by its username.
fn same_account(last: &model::WhoAmI, me: &model::WhoAmI) -> bool {
    if last.user_id.is_empty() || me.user_id.is_empty() { last.username == me.username } else { last.user_id == me.user_id }
}

/// One of HomeAuth's pages for this user: told who MUSA sent (MUSA's user
/// id is HomeAuth's), it offers to switch rather than show another account
/// the browser is signed in to (homeAuthUrl.ts). Older HomeAuth builds
/// ignore it.
fn for_user(url: &str, user_id: &str) -> String {
    let Ok(mut u) = url::Url::parse(url) else { return url.to_string() };
    if user_id.is_empty() {
        return url.to_string();
    }
    let rest: Vec<(String, String)> = u.query_pairs().filter(|(k, _)| k != "user").map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    u.query_pairs_mut().clear().extend_pairs(rest).append_pair("user", user_id);
    u.to_string()
}

pub fn playlist_card(p: &model::PlaylistSummary) -> PlaylistCard {
    PlaylistCard {
        id: p.id.clone().into(),
        name: p.name.clone().into(),
        cover: p.cover_url.clone().into(),
        covers: ModelRc::new(VecModel::from(p.cover_urls.iter().map(SharedString::from).collect::<Vec<_>>())),
        tracks: p.track_count as i32,
        owner: p.is_owner,
        public: p.visibility == "public",
        description: p.description.clone().into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(page: &str) -> Route {
        Route { page: page.into(), arg: String::new() }
    }

    #[test]
    fn a_failed_login_says_what_to_do() {
        let e = |status, message: &str| ApiError { status, message: message.into() };
        assert_eq!(login_failure(&e(401, "401: mfa_required")), Login::AskCode);
        assert_eq!(login_failure(&e(401, "401: mfa_invalid")), Login::WrongCode);
        assert_eq!(login_failure(&e(401, "401: invalid credentials")), Login::WrongPassword);
        assert_eq!(login_failure(&e(502, "502: Bad Gateway")), Login::Unreachable);
        assert_eq!(login_failure(&e(503, "503: auth unavailable")), Login::Unreachable);
        assert_eq!(login_failure(&e(0, "connection refused")), Login::Unreachable);
        assert_eq!(login_failure(&e(429, "429: too many attempts")), Login::TooMany);
        assert_eq!(login_failure(&e(400, "400: bad request")), Login::Other);
    }

    #[test]
    fn the_library_isnt_asked_for_in_bursts() {
        let t0 = std::time::Instant::now();
        assert!(library_due(None, t0));
        assert!(!library_due(Some(t0), t0 + std::time::Duration::from_secs(20)));
        assert!(library_due(Some(t0), t0 + LIBRARY_GAP));
        assert!(library_due(Some(t0), t0 + LIBRARY_EVERY));
    }

    #[test]
    fn an_account_is_told_by_its_id() {
        let who = |id: &str, name: &str| model::WhoAmI { user_id: id.into(), username: name.into(), ..Default::default() };
        assert!(same_account(&who("u1", "ana"), &who("u1", "ana.g")));
        assert!(!same_account(&who("u1", "ana"), &who("u2", "ana")));
        assert!(same_account(&who("", "ana"), &who("u1", "ana")));
        assert!(!same_account(&who("", "ana"), &who("u2", "bea")));
    }

    #[test]
    fn homeauths_pages_name_the_user() {
        assert_eq!(for_user("https://auth.example/account", "u-1"), "https://auth.example/account?user=u-1");
        assert_eq!(for_user("https://auth.example/account?tab=x&user=old", "u 2"), "https://auth.example/account?tab=x&user=u+2");
        assert_eq!(for_user("not a url", "u-1"), "not a url");
        assert_eq!(for_user("https://auth.example/account", ""), "https://auth.example/account");
    }

    #[test]
    fn back_then_forward() {
        let mut h = History::new();
        h.push(r("playlist"));
        h.push(r("artist"));
        assert!(!h.forward());
        h.back();
        assert_eq!(h.current(), r("playlist"));
        h.back();
        assert_eq!(h.current(), r("home"));
        assert!(h.forward());
        assert_eq!(h.current(), r("playlist"));
        assert!(h.forward());
        assert_eq!(h.current(), r("artist"));
        assert!(!h.forward());
    }

    #[test]
    fn a_new_page_drops_forward() {
        let mut h = History::new();
        h.push(r("playlist"));
        h.back();
        // the page on screen again changes nothing
        assert!(!h.push(r("home")));
        assert!(h.push(r("album")));
        assert!(!h.forward());
        assert_eq!(h.current(), r("album"));
    }

    #[test]
    fn back_at_the_start_stays_home() {
        let mut h = History::new();
        h.back();
        assert_eq!(h.current(), r("home"));
        assert!(!h.forward());
        // the oldest page kept, when it isn't home
        h.clear();
        h.push(r("playlist"));
        h.back();
        assert_eq!(h.current(), r("home"));
        assert!(h.forward());
        assert_eq!(h.current(), r("playlist"));
    }

    #[test]
    fn replace_keeps_forward() {
        let mut h = History::new();
        h.push(r("library"));
        h.push(r("playlist"));
        h.back();
        h.replace(Route { page: "library".into(), arg: "albums".into() });
        assert!(h.forward());
        assert_eq!(h.current(), r("playlist"));
        h.back();
        assert_eq!(h.current().arg, "albums");
    }

    #[test]
    fn keeps_64() {
        let mut h = History::new();
        for i in 0..100 {
            h.push(Route { page: "playlist".into(), arg: i.to_string() });
        }
        assert_eq!(h.stack.len(), 64);
        assert_eq!(h.current().arg, "99");
    }

    #[test]
    fn the_librarys_videos_are_the_videos_zone_now() {
        assert_eq!(moved(Route { page: "library".into(), arg: "videos".into() }), r("videos"));
        assert_eq!(moved(Route { page: "library".into(), arg: "albums".into() }), Route { page: "library".into(), arg: "albums".into() });
        assert_eq!(moved(r("videos")), r("videos"));
    }
}
