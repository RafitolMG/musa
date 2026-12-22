//! Settings → Cuenta de YouTube, and connecting it from anywhere (the videos
//! zone's invitation too): HomeAuth's page in the system's browser, then the
//! server asked every 2 s until it's linked (youtube.rs says when).

use crate::app::App;
use crate::youtube::{self, AuthUrl, Heard, Link, LinkStatus, LinkWatch};
use crate::*;
use reqwest::Method;
use serde_json::json;
use slint::ComponentHandle;
use std::rc::Rc;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// While it syncs, the link is looked at this often, as many times as this.
const SYNC_EVERY: Duration = Duration::from_secs(3);
const SYNC_LOOKS: u32 = 40;

#[derive(Default)]
pub struct YtState {
    /// What the server said last; none until it has.
    pub status: Option<LinkStatus>,
    watch: LinkWatch,
    /// The watch's clock, while it asks every 2 s.
    clock: Option<slint::Timer>,
    connecting: bool,
    syncing: bool,
    /// Each load's number: an answer to an older one, or from before
    /// something changed here, is dropped.
    gen: u64,
    /// The next look while it syncs, and how many went.
    sync_look: Option<slint::Timer>,
    sync_looks: u32,
}

/// Seconds on a clock that only goes on, for the watch.
fn now() -> f64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64()
}

impl App {
    pub fn wire_youtube(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<YtLink>();
        macro_rules! on {
            ($set:ident, |$app:ident| $body:expr) => {{
                let weak = Rc::downgrade(self);
                g.$set(move || {
                    if let Some($app) = weak.upgrade() {
                        $body;
                    }
                });
            }};
        }
        on!(on_connect, |app| app.yt_connect());
        on!(on_sync, |app| app.yt_sync());
        on!(on_ask_disconnect, |app| app.ui().global::<YtLink>().set_disconnecting(true));
        on!(on_close_disconnect, |app| app.ui().global::<YtLink>().set_disconnecting(false));
        on!(on_confirm_disconnect, |app| app.yt_disconnect());
    }

    pub fn link(&self) -> Link {
        youtube::link(self.youtube.borrow().status.as_ref())
    }

    /// Nothing of the last account's link stays, nor its watch.
    pub fn yt_reset(self: &Rc<Self>) {
        // taken out before it drops: the clock may be the one running this;
        // its count goes on, so an answer still on its way is known as old
        let old = std::mem::take(&mut *self.youtube.borrow_mut());
        self.youtube.borrow_mut().gen = old.gen + 1;
        drop(old);
        let ui = self.ui();
        let g = ui.global::<YtLink>();
        g.set_disconnecting(false);
        g.set_disconnect_busy(false);
        self.yt_render();
    }

    /// What the server says of the link now; Settings and the zone follow.
    pub fn yt_load(self: &Rc<Self>) {
        let gen = {
            let mut y = self.youtube.borrow_mut();
            y.gen += 1;
            y.gen
        };
        let api = self.api();
        self.fetch(async move { api.get::<LinkStatus>("/api/youtube/link").await }, move |app, r| {
            if app.youtube.borrow().gen != gen {
                return;
            }
            match r {
                Ok(s) => app.yt_set(s),
                // a server from before this has nothing to show
                Err(e) if e.status == 404 => app.yt_set(LinkStatus::default()),
                Err(e) if !e.offline() => eprintln!("youtube link: {e}"),
                Err(_) => {}
            }
        });
    }

    /// The link as it is now.
    fn yt_set(self: &Rc<Self>, s: LinkStatus) {
        let before = self.link();
        {
            let mut y = self.youtube.borrow_mut();
            y.status = Some(s);
            if youtube::link(y.status.as_ref()) != Link::Syncing {
                y.sync_looks = 0;
            }
        }
        let after = self.link();
        self.yt_render();
        match self.current().page.as_str() {
            // a sync that ends has new uploads and new recommendations
            "videos" if before == Link::Syncing && after != Link::Syncing => self.zone_feeds(),
            "videos" => self.zone_render(),
            _ => {}
        }
        if after == Link::Syncing {
            self.yt_follow_sync();
        }
    }

    pub fn yt_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<YtLink>();
        let lang = self.lang();
        let y = self.youtube.borrow();
        let link = youtube::link(y.status.as_ref());
        g.set_state(link.as_str().into());
        g.set_waiting(y.watch.waiting());
        g.set_connect_busy(y.connecting);
        g.set_sync_busy(y.syncing);
        let Some(s) = y.status.as_ref() else { return };
        let channel = s.channel.clone().unwrap_or_default();
        g.set_channel(if channel.title.is_empty() { "YouTube".into() } else { channel.title.into() });
        g.set_avatar(channel.thumbnail.into());
        g.set_subscriptions(fmt::number(&lang, s.subscriptions).into());
        g.set_likes(fmt::number(&lang, s.likes).into());
        let synced = if link == Link::Syncing {
            self.t("settings.youtubeSyncing")
        } else {
            s.synced_at.as_deref().map(|t| fmt::relative(&lang, t)).filter(|t| !t.is_empty()).unwrap_or_else(|| "—".into())
        };
        g.set_synced(synced.into());
        g.set_failed(s.sync_failed());
    }

    /// While it syncs and a page that shows it is on screen, a look every
    /// few seconds until it's done.
    fn yt_follow_sync(self: &Rc<Self>) {
        let page = self.current().page;
        if page != "settings" && page != "videos" {
            return;
        }
        {
            let mut y = self.youtube.borrow_mut();
            if y.sync_look.is_some() || y.sync_looks >= SYNC_LOOKS {
                return;
            }
            y.sync_looks += 1;
        }
        let timer = slint::Timer::default();
        let weak = Rc::downgrade(self);
        timer.start(slint::TimerMode::SingleShot, SYNC_EVERY, move || {
            let Some(app) = weak.upgrade() else { return };
            let look = app.youtube.borrow_mut().sync_look.take();
            drop(look);
            let page = app.current().page;
            if app.link() == Link::Syncing && (page == "settings" || page == "videos") {
                app.yt_load();
            }
        });
        self.youtube.borrow_mut().sync_look = Some(timer);
    }

    /// «Conectar con Google»: HomeAuth's page in the browser, then the server
    /// asked until it's linked. Again while waiting, it starts over (the tab
    /// may have been closed).
    pub fn yt_connect(self: &Rc<Self>) {
        if std::mem::replace(&mut self.youtube.borrow_mut().connecting, true) {
            return;
        }
        self.yt_render();
        let api = self.api();
        // the page the browser ends on speaks the app's language
        let body = json!({ "return": "app", "lang": self.lang() });
        self.fetch(async move { api.post::<AuthUrl>("/api/youtube/link", body).await }, |app, r| {
            app.youtube.borrow_mut().connecting = false;
            match r {
                Ok(a) if youtube::auth_url_ok(&a.url) => match open::that_detached(&a.url) {
                    Ok(()) => {
                        app.youtube.borrow_mut().watch.start(now());
                        app.yt_clock();
                    }
                    Err(e) => {
                        eprintln!("youtube link: couldn't open the browser: {e}");
                        app.toast_error(&app.t("youtube.browserFailed"));
                    }
                },
                Ok(a) => {
                    eprintln!("youtube link: not a web page: {:?}", a.url);
                    app.toast_error(&app.t("youtube.connectFailed"));
                }
                Err(e) if e.offline() || e.unavailable() || e.status == 401 => app.api_error(&e),
                Err(e) => {
                    eprintln!("youtube link: {e}");
                    app.toast_error(&app.t("youtube.connectFailed"));
                    // 404: no longer set up on the server
                    if e.status == 404 {
                        app.yt_load();
                    }
                }
            }
            app.yt_render();
        });
    }

    fn yt_clock(self: &Rc<Self>) {
        if self.youtube.borrow().clock.is_some() {
            return;
        }
        let timer = slint::Timer::default();
        let weak = Rc::downgrade(self);
        timer.start(slint::TimerMode::Repeated, Duration::from_millis(500), move || {
            if let Some(app) = weak.upgrade() {
                app.yt_tick();
            }
        });
        self.youtube.borrow_mut().clock = Some(timer);
        self.yt_render();
    }

    fn yt_tick(self: &Rc<Self>) {
        let (ask, waiting) = {
            let mut y = self.youtube.borrow_mut();
            (y.watch.tick(now()), y.watch.waiting())
        };
        if ask {
            self.yt_ask();
        }
        // five minutes on, only the window coming back asks
        if !waiting {
            let clock = self.youtube.borrow_mut().clock.take();
            drop(clock);
            self.yt_render();
        }
    }

    /// The window has the focus again: back from the browser, maybe.
    pub fn yt_focused(self: &Rc<Self>) {
        let ask = self.youtube.borrow_mut().watch.focused(now());
        if ask {
            self.yt_ask();
        }
    }

    /// One question of the watch.
    fn yt_ask(self: &Rc<Self>) {
        let api = self.api();
        self.fetch(async move { api.get::<LinkStatus>("/api/youtube/link").await }, |app, r| {
            let heard = app.youtube.borrow_mut().watch.heard(r.as_ref().ok());
            match (heard, r) {
                (Heard::Linked, Ok(s)) => {
                    app.youtube.borrow_mut().gen += 1;
                    app.toast(&app.t("youtube.linked"));
                    app.yt_set(s);
                    // its shelves and Para ti are the account's now
                    if app.current().page == "videos" {
                        app.zone_feeds();
                    }
                }
                (Heard::Off | Heard::Waiting, Ok(s)) => app.yt_set(s),
                (_, Err(e)) if e.status == 401 => app.api_error(&e),
                _ => {}
            }
            app.yt_render();
        });
    }

    /// «Sincronizar»: the server takes it from here (once a minute at most),
    /// right after its 202. Syncing is shown until a look says otherwise.
    fn yt_sync(self: &Rc<Self>) {
        if std::mem::replace(&mut self.youtube.borrow_mut().syncing, true) {
            return;
        }
        self.yt_render();
        let api = self.api();
        self.fetch(async move { api.call(Method::POST, "/api/youtube/sync", Some(json!({}))).await }, |app, r| {
            app.youtube.borrow_mut().syncing = false;
            match r {
                Ok(_) => {
                    let status = {
                        let mut y = app.youtube.borrow_mut();
                        y.gen += 1;
                        y.status.clone().filter(|s| s.usable()).map(|s| LinkStatus { state: "syncing".into(), ..s })
                    };
                    match status {
                        Some(s) => app.yt_set(s),
                        None => app.yt_load(),
                    }
                }
                Err(e) if e.offline() || e.unavailable() || e.status == 401 => app.api_error(&e),
                Err(e) => {
                    eprintln!("youtube sync: {e}");
                    app.toast_error(&app.t("desktop.youtube.syncFailed"));
                    // 409, 404: not linked, or not set up, any more
                    app.yt_load();
                }
            }
            app.yt_render();
        });
    }

    /// «Desconectar»: the token goes, and everything synced with it, the
    /// "No me interesa" too.
    fn yt_disconnect(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<YtLink>();
        if g.get_disconnect_busy() {
            return;
        }
        g.set_disconnect_busy(true);
        let api = self.api();
        self.fetch(async move { api.call(Method::DELETE, "/api/youtube/link", None).await }, |app, r| {
            let ui = app.ui();
            let g = ui.global::<YtLink>();
            g.set_disconnect_busy(false);
            match r {
                Ok(_) => {
                    g.set_disconnecting(false);
                    {
                        let mut y = app.youtube.borrow_mut();
                        y.gen += 1;
                        y.watch.stop();
                    }
                    app.toast(&app.t("youtube.unlinked"));
                    app.videos_forgot_dismissals();
                    app.yt_set(LinkStatus::unlinked());
                    if app.current().page == "videos" {
                        app.zone_feeds();
                    }
                }
                Err(e) if e.offline() || e.unavailable() || e.status == 401 => app.api_error(&e),
                Err(e) => {
                    eprintln!("youtube unlink: {e}");
                    app.toast_error(&app.t("youtube.disconnectFailed"));
                }
            }
        });
    }
}
