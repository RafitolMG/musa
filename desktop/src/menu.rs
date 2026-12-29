//! The track menu (⋯ or right-click on a song) and "add to playlist".

use crate::app::App;
use crate::lists::{MenuOpts, Target};
use crate::model::Track;
use crate::player::cmd::PlayerCmd;
use crate::*;
use serde_json::json;
use slint::{ComponentHandle, ModelRc, VecModel};
use std::rc::Rc;

/// What a menu entry does, kept until the pick.
#[derive(Clone)]
enum Action {
    PlayNext,
    Queue,
    Like,
    AddTo,
    Artist(String),
    Album,
    Radio,
    Share,
    Preview,
    Download,
    Remove(String),
    SaveOffline,
    RemoveOffline,
    /// Start selecting with it: its list, and its key there.
    Select(String, String),
}

/// What "add to playlist" is open for.
#[derive(Clone, Default)]
pub enum Adding {
    #[default]
    Song,
    /// The songs selected, or the same out of this playlist of yours.
    Selection,
    Move(String),
}

#[derive(Default)]
pub struct MenuState {
    track: Option<Track>,
    actions: Vec<(String, Action)>,
    /// Songs waiting for "add to playlist".
    adding: Vec<Track>,
    adding_for: Adding,
}

pub fn split_artists(artist: &str) -> Vec<String> {
    artist.split(',').map(|a| a.trim().to_string()).filter(|a| !a.is_empty()).collect()
}

fn entry(id: &str, icon: &str, text: String) -> MenuEntry {
    MenuEntry { id: id.into(), icon: icon.into(), text: text.into(), enabled: true, ..Default::default() }
}

fn divider() -> MenuEntry {
    MenuEntry { divider: true, ..Default::default() }
}

impl App {
    pub fn wire_menu(self: &Rc<Self>, ui: &AppWindow) {
        let app = Rc::downgrade(self);
        ui.global::<Act>().on_menu(move |list, i, x, y| {
            if let Some(app) = app.upgrade() {
                let t = app.lists.borrow().get(list.as_str()).and_then(|l| l.tracks.get(i as usize).cloned());
                let mut opts = app.lists.borrow().get(list.as_str()).map(|l| l.menu.clone()).unwrap_or_default();
                if let Some(t) = t {
                    opts.select = app.selectable(&list).then(|| (list.to_string(), crate::lists::key(&t)));
                    app.open_menu(t, opts, x, y);
                }
            }
        });
        let app = Rc::downgrade(self);
        ui.global::<Cards>().on_menu(move |list, i, x, y| {
            if let Some(app) = app.upgrade() {
                let t = {
                    let lists = app.lists.borrow();
                    let l = lists.get(list.as_str());
                    match l.and_then(|l| l.targets.get(i as usize)) {
                        Some(Target::Track(ti)) => l.and_then(|l| l.tracks.get(*ti).cloned()),
                        _ => None,
                    }
                };
                if let Some(t) = t {
                    app.open_menu(t, MenuOpts::default(), x, y);
                }
            }
        });
        let m = ui.global::<Menu>();
        let app = Rc::downgrade(self);
        m.on_close(move || {
            if let Some(app) = app.upgrade() {
                app.ui().global::<Menu>().set_open(false);
            }
        });
        let app = Rc::downgrade(self);
        m.on_pick(move |id| {
            if let Some(app) = app.upgrade() {
                app.ui().global::<Menu>().set_open(false);
                app.menu_pick(&id);
            }
        });
        let a = ui.global::<AddTo>();
        let app = Rc::downgrade(self);
        a.on_close(move || {
            if let Some(app) = app.upgrade() {
                app.ui().global::<AddTo>().set_open(false);
            }
        });
        let app = Rc::downgrade(self);
        a.on_pick(move |id| {
            if let Some(app) = app.upgrade() {
                let name = app.playlists.borrow().iter().find(|p| p.id == id.as_str()).map(|p| p.name.clone()).unwrap_or_default();
                app.add_to_playlist(id.to_string(), name);
            }
        });
        let app = Rc::downgrade(self);
        a.on_create(move |name| {
            if let Some(app) = app.upgrade() {
                app.create_and_add(name.trim().to_string());
            }
        });
    }

    pub fn open_menu(self: &Rc<Self>, t: Track, opts: MenuOpts, x: f32, y: f32) {
        let t = self.here(&t);
        let mut items = vec![];
        let mut actions = vec![];
        let mut add = |items: &mut Vec<MenuEntry>, e: MenuEntry, a: Action| {
            actions.push((e.id.to_string(), a));
            items.push(e);
        };
        let artists: Vec<String> = split_artists(&t.artist).into_iter().filter(|a| Some(a) != opts.hide_artist.as_ref()).collect();
        let artist_items = |items: &mut Vec<MenuEntry>, add: &mut dyn FnMut(&mut Vec<MenuEntry>, MenuEntry, Action)| {
            for (n, a) in artists.iter().enumerate() {
                let mut e = if artists.len() > 1 {
                    entry(&format!("artist{n}"), "mic-vocal", self.t("track.goToArtist"))
                } else {
                    entry(&format!("artist{n}"), "mic-vocal", format!("{} · {a}", self.t("track.goToArtist")))
                };
                if artists.len() > 1 {
                    e.hint = a.clone().into();
                }
                add(items, e, Action::Artist(a.clone()));
            }
        };
        if t.playable() {
            let liked = self.is_liked(&t);
            add(&mut items, entry("next", "list-start", self.t("track.playNext")), Action::PlayNext);
            add(&mut items, entry("queue", "list-end", self.t("track.addToQueue")), Action::Queue);
            items.push(divider());
            add(&mut items, entry("like", if liked { "heart-off" } else { "heart" }, self.t(if liked { "track.unlike" } else { "track.like" })), Action::Like);
            add(&mut items, entry("add", "list-plus", self.t("track.addToPlaylist")), Action::AddTo);
            // on this computer, to play with no connection
            if crate::offline::is_saved(&t) {
                add(&mut items, entry("offline", "circle-check", self.t("track.removeOffline")), Action::RemoveOffline);
            } else if self.offline_ready() {
                add(&mut items, entry("offline", "arrow-down-to-line", self.t("track.saveOffline")), Action::SaveOffline);
            }
            if let Some((list, key)) = opts.select {
                add(&mut items, entry("select", "list-checks", self.t("select.start")), Action::Select(list, key));
            }
            items.push(divider());
            artist_items(&mut items, &mut add);
            if !t.album.is_empty() && !opts.hide_album {
                add(&mut items, entry("album", "disc-3", self.t("track.goToAlbum")), Action::Album);
            }
            add(&mut items, entry("radio", "radio", self.t("track.radio")), Action::Radio);
            add(&mut items, entry("share", "link-2", self.t("common.share")), Action::Share);
            if let Some(id) = opts.remove_from {
                items.push(divider());
                let mut e = entry("remove", "trash-2", self.t("track.removeFromPlaylist"));
                e.danger = true;
                add(&mut items, e, Action::Remove(id));
            }
        } else {
            add(&mut items, entry("preview", "play", self.t("track.preview")), Action::Preview);
            add(&mut items, entry("queue", "list-end", self.t("track.addToQueue")), Action::Queue);
            let done = self.download_state(&t.video_id) == 2;
            let busy = self.download_state(&t.video_id) == 1;
            let mut e = entry("download", "cloud-download", self.t(if done { "track.downloaded" } else { "track.download" }));
            e.enabled = !done && !busy;
            add(&mut items, e, Action::Download);
            if let Some((list, key)) = opts.select {
                add(&mut items, entry("select", "list-checks", self.t("select.start")), Action::Select(list, key));
            }
            items.push(divider());
            artist_items(&mut items, &mut add);
            add(&mut items, entry("radio", "radio", self.t("track.radio")), Action::Radio);
            add(&mut items, entry("share", "link-2", self.t("common.share")), Action::Share);
        }
        {
            let mut m = self.menu.borrow_mut();
            m.track = Some(t);
            m.actions = actions;
        }
        let ui = self.ui();
        let g = ui.global::<Menu>();
        g.set_items(ModelRc::new(VecModel::from(items)));
        g.set_x(x);
        g.set_y(y);
        g.set_open(true);
    }

    /// A menu that isn't about a song (a playlist's ⋯): `menu_pick` hands
    /// its ids to the page.
    pub fn open_menu_entries(self: &Rc<Self>, items: Vec<MenuEntry>, x: f32, y: f32) {
        {
            let mut m = self.menu.borrow_mut();
            m.track = None;
            m.actions.clear();
        }
        let ui = self.ui();
        let g = ui.global::<Menu>();
        g.set_items(ModelRc::new(VecModel::from(items)));
        g.set_x(x);
        g.set_y(y);
        g.set_open(true);
    }

    fn menu_pick(self: &Rc<Self>, id: &str) {
        if id.starts_with("pl-") {
            return self.playlist_action(id);
        }
        if id.starts_with("lib-") {
            return self.library_action(id);
        }
        if id.starts_with("vz-") {
            return self.videos_action(id);
        }
        if id.starts_with("sel-") {
            return self.select_act(id);
        }
        let (t, action) = {
            let m = self.menu.borrow();
            let a = m.actions.iter().find(|(k, _)| k == id).map(|(_, a)| a.clone());
            (m.track.clone(), a)
        };
        let (Some(t), Some(action)) = (t, action) else { return };
        match action {
            Action::PlayNext => self.player_cmd(PlayerCmd::Enqueue { track: Box::new(t), next: true }),
            Action::Queue => self.player_cmd(PlayerCmd::Enqueue { track: Box::new(t), next: false }),
            Action::Like => self.toggle_like(&t),
            Action::AddTo => self.open_add_to(vec![t]),
            Action::Artist(a) => self.go("artist", &a),
            Action::Album => {
                let artist = if t.album_artist.is_empty() { &t.artist } else { &t.album_artist };
                self.go("album", &format!("find\n{}\n{}", t.album, artist));
            }
            Action::Radio => {
                *self.radio_seed.borrow_mut() = Some(t.clone());
                self.go("radio", &t.video_id);
            }
            Action::Share => self.copy_link(&format!("https://music.youtube.com/watch?v={}", t.video_id)),
            Action::Preview => self.player_cmd(PlayerCmd::load(vec![t], 0, String::new(), None)),
            Action::Download => self.download_track(&t, self.owns_downloads()),
            Action::Remove(id) => self.remove_from_playlist(&id, &t),
            Action::SaveOffline => self.offline_save_song(&t),
            Action::RemoveOffline => self.offline_remove_song(&t),
            Action::Select(list, key) => self.select_from(&list, &key),
        }
    }

    pub fn copy_link(self: &Rc<Self>, url: &str) {
        let copied = self.clipboard.borrow_mut().get_or_insert_with(|| arboard::Clipboard::new().ok()).as_mut().map(|c| c.set_text(url.to_string()).is_ok()).unwrap_or(false);
        if copied {
            self.toast_for(&self.t("common.linkCopied"), ToastKind::Success, crate::app::TOAST_QUICK_MS);
        } else {
            self.toast_info(url);
        }
    }

    pub fn open_add_to(self: &Rc<Self>, tracks: Vec<Track>) {
        self.open_add_to_for(tracks, Adding::Song);
    }

    pub fn open_add_to_for(self: &Rc<Self>, tracks: Vec<Track>, what: Adding) {
        let ui = self.ui();
        let a = ui.global::<AddTo>();
        a.set_moving(matches!(what, Adding::Move(_)));
        {
            let mut m = self.menu.borrow_mut();
            m.adding = tracks;
            m.adding_for = what;
        }
        a.set_creating(false);
        a.set_name("".into());
        a.set_busy(false);
        a.set_lists(self.own_playlist_cards());
        a.set_loading(self.playlists.borrow().is_empty());
        a.set_open(true);
        // Fresh names and counts, and the ones made elsewhere.
        self.refresh_lists();
    }

    fn add_to_playlist(self: &Rc<Self>, id: String, name: String) {
        let (tracks, what) = {
            let m = self.menu.borrow();
            (m.adding.clone(), m.adding_for.clone())
        };
        if tracks.is_empty() {
            return;
        }
        match what {
            Adding::Song => {}
            Adding::Selection => return self.select_add_to(id, name, tracks),
            Adding::Move(from) => return self.select_move_to(&from, id, name, tracks),
        }
        self.ui().global::<AddTo>().set_busy(true);
        let api = self.api();
        let keys: Vec<_> = tracks.iter().map(|t| json!({ "video_id": t.video_id, "codec": t.codec, "bitrate": t.bitrate })).collect();
        let pid = id.clone();
        self.fetch(
            async move {
                if keys.len() == 1 {
                    let r = api.call(reqwest::Method::POST, &format!("/api/playlists/{}/tracks", api::enc(&pid)), Some(keys[0].clone())).await?;
                    Ok(r.get("added").and_then(|v| v.as_bool()).map(|b| b as i64).unwrap_or(0))
                } else {
                    let r = api.call(reqwest::Method::POST, &format!("/api/playlists/{}/tracks/bulk", api::enc(&pid)), Some(json!({ "tracks": keys }))).await?;
                    Ok(r.get("added").and_then(|v| v.as_i64()).unwrap_or(0))
                }
            },
            move |app, r| {
                let ui = app.ui();
                let a = ui.global::<AddTo>();
                a.set_busy(false);
                match r {
                    Ok(added) => {
                        a.set_open(false);
                        let text = app.tp(if added > 0 { "track.addedTo" } else { "track.alreadyIn" }, &[("name", &name)]);
                        // the playlist lighting up in the sidebar says it
                        if added == 0 {
                            app.toast_info(&text);
                        } else if !app.playlist_lit(&id, added) {
                            app.toast(&text);
                        }
                        app.refresh_lists();
                        app.playlist_changed(&id);
                    }
                    Err(e) => app.api_error(&e),
                }
            },
        );
    }

    fn create_and_add(self: &Rc<Self>, name: String) {
        if name.is_empty() {
            return;
        }
        self.ui().global::<AddTo>().set_busy(true);
        let api = self.api();
        let n = name.clone();
        self.fetch(
            async move {
                let r = api.call(reqwest::Method::POST, "/api/playlists", Some(json!({ "name": n, "visibility": "private" }))).await?;
                Ok(r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string())
            },
            move |app, r| match r {
                // Made: from now on it's one of the list, so if adding fails
                // trying again adds to it instead of making another.
                Ok(id) if !id.is_empty() => {
                    let made = crate::model::PlaylistSummary { id: id.clone(), name: name.clone(), visibility: "private".into(), is_owner: true, ..Default::default() };
                    app.playlists.borrow_mut().insert(0, made);
                    let ui = app.ui();
                    let a = ui.global::<AddTo>();
                    a.set_creating(false);
                    a.set_name("".into());
                    a.set_lists(app.own_playlist_cards());
                    a.set_loading(false);
                    app.add_to_playlist(id, name);
                }
                Ok(_) => app.ui().global::<AddTo>().set_busy(false),
                Err(e) => {
                    app.ui().global::<AddTo>().set_busy(false);
                    app.api_error(&e);
                }
            },
        );
    }

    /// The playlists "add to playlist" lists: the ones you own, without the
    /// one the songs move out of.
    pub fn own_playlist_cards(&self) -> ModelRc<PlaylistCard> {
        let from = match &self.menu.borrow().adding_for {
            Adding::Move(from) => from.clone(),
            _ => String::new(),
        };
        let cards: Vec<PlaylistCard> = self.playlists.borrow().iter().filter(|p| p.is_owner && p.id != from).map(crate::app::playlist_card).collect();
        ModelRc::new(VecModel::from(cards))
    }
}
