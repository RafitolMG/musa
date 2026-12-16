//! Wires the window's globals to the API, the session and navigation.

use crate::api::{Api, ApiError};
use crate::covers::Covers as CoverCache;
use crate::settings::Settings;
use crate::*;
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel, Weak};
use slint::winit_030::winit::event::{MouseButton, WindowEvent};
use slint::winit_030::{EventResult, WinitWindowAccessor};
use crate::lists::{List, Target};
use crate::model::{DailyMix, ExploreOverview, PlaylistSummary, Track};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::rc::Rc;

/// Pages that sit at the root of the sidebar: no back button.
const ROOTS: [&str; 3] = ["home", "search", "library"];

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
    pub media: RefCell<Option<crate::player::media::Media>>,
    /// What the OS controls last got (track key | cover), to send it once.
    pub media_key: RefCell<String>,
    pub media_cover: RefCell<String>,
    pub menu: RefCell<crate::menu::MenuState>,
    pub downloads: RefCell<crate::downloads::Downloads>,
    pub coll: RefCell<crate::pages::collection::CollState>,
    pub editing: RefCell<crate::pages::playlist::EditState>,
    /// The song a radio starts from, when known before the feed answers.
    pub radio_seed: RefCell<Option<Track>>,
    pub lib: RefCell<crate::pages::library::LibState>,
    pub search: RefCell<crate::pages::search::SearchState>,
    pub cap: RefCell<crate::pages::capture::Capture>,
    pub jobs: RefCell<crate::pages::jobs::JobsState>,
    pub import: RefCell<crate::pages::import::ImportState>,
    pub prefs: RefCell<crate::pages::prefs::PrefsState>,
    pub stats: RefCell<crate::pages::stats::StatsState>,
    pub admin: RefCell<crate::pages::admin::AdminState>,
    pub update: RefCell<crate::update::UpdateState>,
    pub clipboard: RefCell<Option<Option<arboard::Clipboard>>>,
    toast_actions: RefCell<HashMap<i32, Box<dyn Fn(&Rc<App>)>>>,
    /// Each toast's time on screen and its running clock (none while hovered).
    toast_clocks: RefCell<HashMap<i32, (u64, Option<slint::Timer>)>>,
}

/// How long a toast stays: the web's default, for errors too.
pub const TOAST_MS: u64 = 6000;
/// A quick confirmation (queued, link copied).
pub const TOAST_QUICK_MS: u64 = 1600;

impl App {
    pub fn start(ui: &AppWindow) -> Rc<App> {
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
            media: RefCell::new(None),
            media_key: RefCell::default(),
            media_cover: RefCell::default(),
            menu: RefCell::default(),
            downloads: RefCell::default(),
            coll: RefCell::default(),
            editing: RefCell::default(),
            radio_seed: RefCell::default(),
            lib: RefCell::default(),
            search: RefCell::default(),
            cap: RefCell::default(),
            jobs: RefCell::default(),
            import: RefCell::default(),
            prefs: RefCell::default(),
            stats: RefCell::default(),
            admin: RefCell::default(),
            update: RefCell::default(),
            clipboard: RefCell::new(None),
            toast_actions: RefCell::default(),
            toast_clocks: RefCell::default(),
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
        app.wire_coll(ui);
        app.wire_playlist(ui);
        app.wire_downloads(ui);
        app.wire_library(ui);
        app.wire_search(ui);
        app.wire_capture(ui);
        app.wire_jobs(ui);
        app.wire_import(ui);
        app.wire_prefs(ui);
        app.wire_stats(ui);
        app.wire_admin(ui);
        app.wire_update(ui);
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
        let _ = slint::spawn_local(async move {
            let r = match rt().spawn(fut).await {
                Ok(r) => r,
                Err(e) => Err(ApiError { status: 0, message: e.to_string() }),
            };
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
        // what Settings shows from Rust (the YouTube Music sync)
        if self.current().page == "settings" {
            self.prefs_render();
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
        g.on_login(move |user, pass| {
            if let Some(app) = app.upgrade() {
                app.login(user.to_string(), pass.to_string());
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
        let app = self.clone();
        let api = self.api();
        let has_session = self.settings.borrow().session.is_some();
        let _ = slint::spawn_local(async move {
            let res = rt().spawn(async move { api.whoami().await }).await.unwrap();
            match res {
                Ok(me) => app.signed_in(me),
                // Offline with a session: go in, pages say they can't load.
                Err(e) if e.offline() && has_session => {
                    let ui = app.ui();
        let g = ui.global::<Session>();
                    g.set_checking(false);
                    g.set_signed_in(true);
                    app.ui().global::<Lists>().set_offline(true);
                }
                Err(_) => app.signed_out(),
            }
        });
    }

    fn signed_in(self: &Rc<Self>, me: model::WhoAmI) {
        let ui = self.ui();
        let g = ui.global::<Session>();
        g.set_face(crate::identicon::face(&me.username, me.avatar_url.as_deref()));
        g.set_display_name(me.display_name().into());
        g.set_first_name(me.first_name().into());
        g.set_email(me.email.clone().unwrap_or_default().into());
        // keys and the raw date: Settings words them in the language shown
        g.set_two_step(match me.mfa_enabled {
            Some(true) => "settings.twoStepOn".into(),
            Some(false) => "settings.twoStepOff".into(),
            None => SharedString::default(),
        });
        g.set_member_since(me.member_since.clone().unwrap_or_default().into());
        g.set_username(me.username.into());
        g.set_admin(me.role == "ADMIN");
        // Where the account is edited: HomeAuth's own page.
        let api = self.api();
        let w = self.ui.clone();
        let _ = slint::spawn_local(async move {
            if let Ok(Ok(cfg)) = rt().spawn(async move { api.auth_config().await }).await {
                if let Some(u) = w.upgrade() {
                    u.global::<Session>().set_account_url(cfg.account_url.unwrap_or_default().into());
                }
            }
        });
        g.set_checking(false);
        g.set_signed_in(true);
        g.set_busy(false);
        g.set_error(SharedString::default());
        let session = self.api().session();
        if session.is_some() {
            let mut s = self.settings.borrow_mut();
            if s.session != session {
                s.session = session;
                s.save();
            }
        }
        self.report_version();
        self.refresh_lists();
        self.refresh_library();
        self.history.borrow_mut().clear();
        self.go("home", "");
    }

    /// Your library: what's liked.
    pub fn refresh_library(self: &Rc<Self>) {
        let api = self.api();
        self.fetch(async move { api.library().await }, |app, r| {
            if let Ok(lib) = r {
                *app.liked.borrow_mut() = lib.items.iter().map(crate::lists::key).collect();
                *app.library.borrow_mut() = Some(lib.items);
                app.refresh_all_liked();
                app.library_changed();
                // a link just downloaded can be played now
                if app.ui().global::<Cap>().get_open() {
                    app.cap_render();
                }
            }
        });
    }

    pub fn is_liked(&self, t: &Track) -> bool {
        if self.library.borrow().is_some() {
            self.liked.borrow().contains(&crate::lists::key(t))
        } else {
            t.is_owned
        }
    }

    fn signed_out(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<Session>();
        g.set_checking(false);
        g.set_signed_in(false);
        g.set_busy(false);
        let api = self.api();
        let w = self.ui.clone();
        let _ = slint::spawn_local(async move {
            if let Ok(Ok(cfg)) = rt().spawn(async move { api.auth_config().await }).await {
                if let Some(u) = w.upgrade() {
                    u.global::<Session>().set_register_url(cfg.register_url.unwrap_or_default().into());
                }
            }
        });
    }

    fn login(self: &Rc<Self>, user: String, pass: String) {
        let ui = self.ui();
        let g = ui.global::<Session>();
        g.set_busy(true);
        g.set_error(SharedString::default());
        let api = self.api();
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let res = rt().spawn(async move { api.login(user.trim(), &pass).await }).await.unwrap();
            match res {
                Ok(me) => app.signed_in(me),
                Err(e) => {
                    let msg = match e.status {
                        401 => app.t("login.failed"),
                        503 => app.t("login.unreachable"),
                        0 => app.t("login.unreachable"),
                        _ if e.message.is_empty() => app.t("login.error"),
                        _ => e.message.clone(),
                    };
                    let ui = app.ui();
        let g = ui.global::<Session>();
                    g.set_busy(false);
                    g.set_error(msg.into());
                }
            }
        });
    }

    fn logout(self: &Rc<Self>) {
        self.stop_player();
        let api = self.api();
        rt().spawn(async move { api.logout().await });
        {
            let mut s = self.settings.borrow_mut();
            s.session = None;
            s.save();
        }
        let server = self.settings.borrow().server.clone();
        let api = Api::new(&server, None);
        self.covers.set_api(api.clone());
        *self.api.borrow_mut() = api;
        self.signed_out();
    }

    /// The sidebar's playlists and the liked count.
    pub fn refresh_lists(self: &Rc<Self>) {
        let api = self.api();
        let app = self.clone();
        let _ = slint::spawn_local(async move {
            let res = rt().spawn(async move { api.my_playlists().await }).await.unwrap();
            match res {
                Ok(r) => {
                    let ui = app.ui();
                    let g = ui.global::<Lists>();
                    g.set_offline(false);
                    let mine: Vec<PlaylistCard> = r.items.iter().filter(|p| p.is_owner).map(playlist_card).collect();
                    g.set_mine(ModelRc::new(VecModel::from(mine)));
                    g.set_liked_count(r.liked_count.unwrap_or(-1) as i32);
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

    /// A request failed: offline flag, sign-out on 401, a toast otherwise.
    pub fn api_error(self: &Rc<Self>, e: &ApiError) {
        let ui = self.ui();
        if e.offline() {
            ui.global::<Lists>().set_offline(true);
        } else if e.status == 401 {
            self.signed_out();
        } else {
            self.toast_error(&e.message);
        }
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
        let route = Route { page: page.into(), arg: arg.into() };
        self.keep_scroll();
        if self.history.borrow_mut().push(route) {
            self.sync_nav();
            self.show_scroll(false);
        }
    }

    /// Swap the page on screen for another (after deleting what it showed).
    pub fn replace_route(self: &Rc<Self>, route: Route) {
        self.history.borrow_mut().replace(route);
        self.sync_nav();
        self.show_scroll(false);
    }

    pub fn back(self: &Rc<Self>) {
        self.keep_scroll();
        self.history.borrow_mut().back();
        self.sync_nav();
        self.show_scroll(true);
    }

    pub fn forward(self: &Rc<Self>) {
        self.keep_scroll();
        if self.history.borrow_mut().forward() {
            self.sync_nav();
            self.show_scroll(true);
        }
    }

    pub fn current(&self) -> Route {
        self.history.borrow().current()
    }

    fn sync_nav(self: &Rc<Self>) {
        let route = self.current();
        let ui = self.ui();
        let g = ui.global::<Nav>();
        g.set_page(route.page.clone().into());
        g.set_arg(route.arg.clone().into());
        g.set_can_back(!ROOTS.contains(&route.page.as_str()));
        self.load_page(&route);
    }

    fn load_page(self: &Rc<Self>, route: &Route) {
        match route.page.as_str() {
            "home" => self.load_home(false, false),
            "liked" => self.load_liked(route),
            "playlist" => self.load_playlist(route),
            "album" => self.load_album(route),
            "artist" => self.load_artist(route),
            "mix" => self.load_mix(route),
            "radio" => self.load_radio(route, 0),
            "library" => self.load_library(route),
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
            _ => {}
        }
    }

    /// Fetch the page on screen again (after a download lands, say).
    pub fn reload_page(self: &Rc<Self>) {
        let route = self.current();
        match route.page.as_str() {
            "playlist" if self.playlist_shown(&route.arg) => self.playlist_refresh(&route.arg),
            "liked" | "playlist" | "album" | "artist" | "mix" | "library" => self.load_page(&route),
            "home" => self.load_home(false, false),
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
                self.play_tracks(tracks, 0, title.clone(), Some(Route { page: "album".into(), arg: format!("find\n{title}\n{artist}") }));
            }
            _ => self.open_card(list, i),
        }
    }

    pub fn play_mix(self: &Rc<Self>, m: &DailyMix) {
        let tracks = if m.tracks.is_empty() { m.external.clone() } else { m.tracks.clone() };
        let (label, _) = self.mix_text(m);
        self.play_tracks(tracks, 0, label, Some(Route { page: "mix".into(), arg: m.id.clone() }));
    }

    /// A row clicked: a song that's here plays along with the others here
    /// in the list; one still on YouTube Music is previewed on its own.
    pub fn play_list(self: &Rc<Self>, list: &str, i: usize) {
        let found = self.lists.borrow().get(list).map(|l| (l.tracks.clone(), l.label.clone(), l.from.clone()));
        let Some((tracks, label, from)) = found else { return };
        let Some(t) = tracks.get(i).map(crate::lists::resolved) else { return };
        if !t.playable() {
            return self.play_tracks(vec![t], 0, label, from);
        }
        let mut at = 0;
        let mut queue = Vec::with_capacity(tracks.len());
        for (j, x) in tracks.iter().enumerate() {
            let x = crate::lists::resolved(x);
            if x.playable() {
                if j == i {
                    at = queue.len();
                }
                queue.push(x);
            }
        }
        self.play_tracks(queue, at, label, from);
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
        self.refresh_liked(&key, like);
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
                        app.refresh_liked(&key, !like);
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
    fn wire_window(self: &Rc<Self>, ui: &AppWindow) {
        let w = ui.as_weak();
        let covers = self.covers.clone();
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
}
