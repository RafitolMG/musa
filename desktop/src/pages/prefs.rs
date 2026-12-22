//! The Settings page: account, the YouTube account (pages/youtube.rs),
//! language, voice, playback, the YouTube Music sync (admins) and what the
//! app talks to.

use crate::app::App;
use crate::*;
use serde::Deserialize;
use serde_json::json;
use slint::ComponentHandle;
use std::rc::Rc;

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct YtmSync {
    available: bool,
    enabled: bool,
    interval_sec: i64,
    last_run_at: Option<String>,
    last_error: Option<String>,
    last_added: i64,
    total_added: i64,
}

#[derive(Default)]
pub struct PrefsState {
    ytm: Option<YtmSync>,
    /// The switch as asked, until the server answers
    wanted: Option<bool>,
    running: bool,
}

impl PrefsState {
    /// The sync's card, if it shows: without the server's cookies there's
    /// nothing to switch on, and it's the server's account, an admin's only.
    fn ytm_card(&self, admin: bool) -> Option<&YtmSync> {
        self.ytm.as_ref().filter(|s| s.available && admin)
    }
}

impl App {
    pub fn wire_prefs(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<Prefs>();
        let weak = Rc::downgrade(self);
        g.on_set_voice(move |v| {
            if let Some(app) = weak.upgrade() {
                app.set_voice(&v);
            }
        });
        let weak = Rc::downgrade(self);
        g.on_set_ytm(move |on| {
            let Some(app) = weak.upgrade() else { return };
            app.prefs.borrow_mut().wanted = Some(on);
            app.prefs_render();
            let api = app.api();
            app.fetch(async move { api.call(reqwest::Method::PUT, "/api/ytm-sync", Some(json!({ "enabled": on }))).await }, move |app, r| {
                app.prefs.borrow_mut().wanted = None;
                match r.map(|v| serde_json::from_value::<YtmSync>(v).unwrap_or_default()) {
                    Ok(s) => {
                        if on {
                            app.ytm_report(&s);
                        }
                        app.prefs.borrow_mut().ytm = Some(s);
                        app.poll_jobs();
                    }
                    Err(_) => app.toast_error(&app.t("common.error")),
                }
                app.prefs_render();
            });
        });
        let weak = Rc::downgrade(self);
        g.on_run_ytm(move || {
            let Some(app) = weak.upgrade() else { return };
            app.prefs.borrow_mut().running = true;
            app.prefs_render();
            let api = app.api();
            app.fetch(async move { api.post::<YtmSync>("/api/ytm-sync/run", json!({})).await }, |app, r| {
                app.prefs.borrow_mut().running = false;
                match r {
                    Ok(s) => {
                        app.ytm_report(&s);
                        app.prefs.borrow_mut().ytm = Some(s);
                        app.poll_jobs();
                    }
                    Err(_) => app.toast_error(&app.t("common.error")),
                }
                app.prefs_render();
            });
        });
    }

    fn ytm_report(self: &Rc<Self>, s: &YtmSync) {
        if let Some(e) = s.last_error.as_deref().filter(|e| !e.is_empty()) {
            self.toast_error(&self.tp("settings.ytmFailed", &[("error", e)]));
        } else if s.last_added > 0 {
            self.toast(&self.tp("settings.ytmQueued", &[("n", &s.last_added.to_string())]));
        } else {
            self.toast_info(&self.t("settings.ytmNothingNew"));
        }
    }

    pub fn load_settings(self: &Rc<Self>) {
        self.prefs_render();
        self.yt_load();
        if !self.ui().global::<Session>().get_admin() {
            return;
        }
        let api = self.api();
        self.fetch(async move { api.get::<YtmSync>("/api/ytm-sync").await }, |app, r| {
            if let Ok(s) = r {
                app.prefs.borrow_mut().ytm = Some(s);
                app.prefs_render();
            }
        });
    }

    pub fn prefs_render(self: &Rc<Self>) {
        self.yt_render();
        let ui = self.ui();
        let g = ui.global::<Prefs>();
        let lang = self.lang();
        g.set_lang_pref(self.settings.borrow().lang.clone().into());
        g.set_server(self.settings.borrow().server.clone().into());
        g.set_version(env!("CARGO_PKG_VERSION").into());
        let p = self.prefs.borrow();
        let Some(s) = p.ytm_card(ui.global::<Session>().get_admin()) else {
            g.set_ytm_shown(false);
            return;
        };
        g.set_ytm_shown(true);
        g.set_ytm_enabled(p.wanted.unwrap_or(s.enabled));
        g.set_ytm_busy(p.wanted.is_some() || p.running);
        g.set_ytm_running(p.running);
        g.set_ytm_last_run(s.last_run_at.as_deref().map(|t| fmt::relative(&lang, t)).filter(|t| !t.is_empty()).unwrap_or_else(|| "—".into()).into());
        g.set_ytm_added(fmt::number(&lang, s.total_added).into());
        g.set_ytm_error(s.last_error.as_deref().filter(|e| !e.is_empty()).map(|e| self.tp("settings.ytmFailed", &[("error", e)])).unwrap_or_default().into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sync_card_is_an_admins() {
        let p = PrefsState { ytm: Some(YtmSync { available: true, ..Default::default() }), ..Default::default() };
        assert!(p.ytm_card(true).is_some());
        // what an admin left loaded doesn't show to the next account
        assert!(p.ytm_card(false).is_none());
        let off = PrefsState { ytm: Some(YtmSync::default()), ..Default::default() };
        assert!(off.ytm_card(true).is_none());
    }
}
