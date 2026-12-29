//! A playlist's own actions: its ⋯ menu, edit (name, description,
//! visibility, cover), new playlist, delete, reorder, export, and the songs
//! recommended to add to it.

use crate::app::{App, Route};
use crate::model::{Items, Track};
use crate::*;
use serde_json::json;
use slint::{ComponentHandle, Model, SharedString};
use std::rc::Rc;

/// The rows of a playlist's recommendations.
pub const RECS: &str = "coll-recs";

#[derive(Default)]
pub struct EditState {
    /// The playlist being edited; None while creating one.
    pub id: Option<String>,
    /// A picked cover as a JPEG data URL; `drop` removes the current one.
    pub cover: Option<String>,
    pub drop: bool,
}

/// A picked image as a square JPEG data URL of at most 1080 px (the API
/// takes up to a million characters), and a preview of it.
fn prepare_cover(bytes: &[u8]) -> Result<(String, slint::SharedPixelBuffer<slint::Rgba8Pixel>), String> {
    use base64::Engine;
    let img = image::load_from_memory(bytes).map_err(|e| e.to_string())?;
    let side = img.width().min(img.height());
    if side == 0 {
        return Err("empty image".into());
    }
    let sq = img.crop_imm((img.width() - side) / 2, (img.height() - side) / 2, side, side);
    let out = side.min(1080);
    let sq = if out < side { sq.resize_exact(out, out, image::imageops::FilterType::CatmullRom) } else { sq };
    let rgb = sq.to_rgb8();
    for quality in [88u8, 75, 60] {
        let mut buf = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality).encode_image(&rgb).map_err(|e| e.to_string())?;
        let data = format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(&buf));
        if data.len() <= 1_000_000 {
            let preview = sq.resize(224, 224, image::imageops::FilterType::Triangle).to_rgba8();
            let px = slint::SharedPixelBuffer::clone_from_slice(preview.as_raw(), preview.width(), preview.height());
            return Ok((data, px));
        }
    }
    Err("image too large".into())
}

impl App {
    pub fn wire_playlist(self: &Rc<Self>, ui: &AppWindow) {
        ui.global::<TextLimit>().on_clip(|text, n| text.chars().take(n.max(0) as usize).collect::<String>().into());
        let g = ui.global::<PlEdit>();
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
        on!(on_close, |app| app.ui().global::<PlEdit>().set_open(false));
        on!(on_close_delete, |app| app.ui().global::<PlEdit>().set_deleting(false));
        on!(on_save, |app| app.playlist_save());
        on!(on_pick_cover, |app| app.pick_cover());
        on!(on_drop_cover, |app| {
            let ui = app.ui();
            let g = ui.global::<PlEdit>();
            let mut e = app.editing.borrow_mut();
            if e.cover.is_some() {
                e.cover = None;
                g.set_has_draft(false);
            } else {
                e.drop = true;
                let mut art = g.get_art();
                art.cover = SharedString::default();
                g.set_art(art);
            }
        });
        on!(on_confirm_delete, |app| app.playlist_delete());
        let weak = Rc::downgrade(self);
        ui.global::<Lists>().on_new_playlist(move || {
            if let Some(app) = weak.upgrade() {
                app.open_edit(None);
            }
        });
        let c = ui.global::<Coll>();
        let weak = Rc::downgrade(self);
        c.on_move(move |from, to| {
            if let Some(app) = weak.upgrade() {
                app.playlist_move(from as usize, to as usize);
            }
        });
        let weak = Rc::downgrade(self);
        c.on_done_reorder(move || {
            if let Some(app) = weak.upgrade() {
                app.ui().global::<Coll>().set_reordering(false);
            }
        });
        let weak = Rc::downgrade(self);
        c.on_recs_reroll(move || {
            if let Some(app) = weak.upgrade() {
                app.load_recs(true);
            }
        });
        let weak = Rc::downgrade(self);
        c.on_recs_add(move |i| {
            if let Some(app) = weak.upgrade() {
                app.recs_add(i as usize);
            }
        });
    }

    /// Songs like the ones in your playlist, to add to it; `next` asks for
    /// another batch. The rows on screen stay until the new ones land.
    pub fn load_recs(self: &Rc<Self>, next: bool) {
        let (id, page, gen, roll, empty) = {
            let mut c = self.coll.borrow_mut();
            let c = &mut *c;
            let Some(p) = c.playlist.as_ref().filter(|p| p.is_owner && !c.tracks.is_empty()) else { return };
            let id = p.id.clone();
            if next {
                c.recs_roll += 1;
            }
            c.recs_gen += 1;
            (id, c.gen, c.recs_gen, c.recs_roll, c.recs.is_empty())
        };
        let ui = self.ui();
        let g = ui.global::<Coll>();
        if empty {
            g.set_recs_loading(true);
        } else {
            g.set_recs_busy(true);
        }
        let api = self.api();
        let path = format!("/api/playlists/{}/recommendations?limit=10&refresh={roll}", api::enc(&id));
        self.fetch(async move { api.get::<Items<Track>>(&path).await }, move |app, r| {
            if !app.coll_current(page) || app.coll.borrow().recs_gen != gen {
                return;
            }
            let ui = app.ui();
            let g = ui.global::<Coll>();
            g.set_recs_loading(false);
            g.set_recs_busy(false);
            match r {
                Ok(r) => {
                    app.coll.borrow_mut().recs = r.items;
                    app.recs_trim(false);
                    // a new batch: its rows come in one after another
                    g.set_recs_batch(g.get_recs_batch() + 1);
                }
                // the first batch failing just leaves the section out
                Err(e) if next || e.status == 401 => app.api_error(&e),
                Err(_) => {}
            }
        });
    }

    /// Drop the recommendations already in the playlist and draw the rest;
    /// with `refill`, ask for more once none are left.
    pub fn recs_trim(self: &Rc<Self>, refill: bool) {
        let (recs, adding, from, id) = {
            let mut c = self.coll.borrow_mut();
            let have: std::collections::HashSet<String> = c.tracks.iter().map(|t| t.video_id.clone()).collect();
            c.recs.retain(|t| !have.contains(&t.video_id));
            (c.recs.clone(), c.recs_adding.clone(), c.route.clone(), c.playlist.as_ref().map(|p| p.id.clone()))
        };
        let mut items = self.coll_items(&recs, false);
        for (it, t) in items.iter_mut().zip(&recs) {
            if adding.contains(&t.video_id) {
                it.dl = 1;
            }
        }
        let empty = recs.is_empty();
        // "Playing from" says what these are, and leads back to the list
        let model = self.set_rows(RECS, recs.clone(), items, self.t("playlist.recommended"), from);
        // played from here, the queue goes on with more of them
        self.set_plays(RECS, crate::lists::Plays { queue: recs, playlist_id: id, ..Default::default() });
        let ui = self.ui();
        let g = ui.global::<Coll>();
        g.set_recs_list(RECS.into());
        g.set_recs(model);
        if refill && empty && !g.get_recs_loading() && !g.get_recs_busy() {
            self.load_recs(true);
        }
    }

    /// A catalog recommendation's key while it goes in.
    fn recs_mark(&self, video_id: &str, dl: i32) {
        let rows = self.lists.borrow().get(RECS).and_then(|l| l.rows.clone());
        let Some(rows) = rows else { return };
        for i in 0..rows.row_count() {
            let Some(mut r) = rows.row_data(i) else { continue };
            if r.id == video_id {
                r.dl = dl;
                rows.set_row_data(i, r);
            }
        }
    }

    /// The add key on a recommendation: a catalog song goes in now, one from
    /// YouTube Music downloads into your library and the job adds it.
    fn recs_add(self: &Rc<Self>, i: usize) {
        let Some(t) = self.lists.borrow().get(RECS).and_then(|l| l.tracks.get(i).cloned()) else { return };
        let Some((id, name)) = self.coll.borrow().playlist.as_ref().map(|p| (p.id.clone(), p.name.clone())) else { return };
        if !t.playable() {
            self.download_into(&t, false, Some(id));
            return;
        }
        if !self.coll.borrow_mut().recs_adding.insert(t.video_id.clone()) {
            return;
        }
        self.recs_mark(&t.video_id, 1);
        let api = self.api();
        let path = format!("/api/playlists/{}/tracks", api::enc(&id));
        let key = json!({ "video_id": t.video_id, "codec": t.codec, "bitrate": t.bitrate });
        self.fetch(async move { api.call(reqwest::Method::POST, &path, Some(key)).await }, move |app, r| {
            app.coll.borrow_mut().recs_adding.remove(&t.video_id);
            let here = app.playlist_shown(&id);
            match r {
                Ok(r) => {
                    let added = r.get("added").and_then(|v| v.as_bool()).unwrap_or(true);
                    // the playlist lighting up in the sidebar says it
                    if !added || !app.playlist_lit(&id, 1) {
                        app.toast(&app.tp(if added { "track.addedTo" } else { "track.alreadyIn" }, &[("name", &name)]));
                    }
                    if here {
                        // its row folds away first (RowList), then goes
                        app.recs_mark(&t.video_id, 2);
                        let weak = Rc::downgrade(app);
                        slint::Timer::single_shot(std::time::Duration::from_millis(200), move || {
                            let Some(app) = weak.upgrade() else { return };
                            if app.playlist_shown(&id) {
                                app.coll.borrow_mut().recs.retain(|x| x.video_id != t.video_id);
                                app.recs_trim(true);
                                app.playlist_refresh(&id);
                            }
                        });
                    }
                    app.refresh_lists();
                    app.refresh_library();
                }
                Err(e) => {
                    if here {
                        app.recs_mark(&t.video_id, 0);
                    }
                    app.playlist_error(&e);
                }
            }
        });
    }

    /// The ⋯ key on a playlist page.
    pub fn playlist_menu(self: &Rc<Self>, x: f32, y: f32) {
        let n = self.coll.borrow().tracks.len();
        let mut entries: Vec<MenuEntry> = vec![];
        let add = |entries: &mut Vec<MenuEntry>, id: &str, icon: &str, text: String, danger: bool| {
            entries.push(MenuEntry { id: id.into(), icon: icon.into(), text: text.into(), enabled: true, danger, ..Default::default() });
        };
        let Some(p) = self.coll.borrow().playlist.clone() else {
            // Me gusta
            add(&mut entries, "pl-select", "list-checks", self.t("select.songs"), false);
            return self.open_menu_entries(entries, x, y);
        };
        if p.is_owner {
            add(&mut entries, "pl-edit", "pencil", self.t("playlist.edit"), false);
        }
        if n > 0 {
            add(&mut entries, "pl-select", "list-checks", self.t("select.songs"), false);
        }
        if p.is_owner && n > 1 {
            add(&mut entries, "pl-reorder", "arrow-up-down", self.t("playlist.reorder"), false);
        }
        if p.visibility == "public" {
            add(&mut entries, "pl-link", "share-2", self.t("common.copyLink"), false);
        }
        if n > 0 {
            add(&mut entries, "pl-export", "file-down", self.t("playlist.export"), false);
        }
        if p.is_owner {
            entries.push(MenuEntry { divider: true, ..Default::default() });
            add(&mut entries, "pl-delete", "trash-2", self.t("playlist.delete"), true);
        }
        self.open_menu_entries(entries, x, y);
    }

    pub fn playlist_action(self: &Rc<Self>, id: &str) {
        if id == "pl-select" {
            return self.select_start();
        }
        let Some(p) = self.coll.borrow().playlist.clone() else { return };
        match id {
            "pl-edit" => self.open_edit(Some(&p)),
            "pl-reorder" => {
                self.select_end();
                let ui = self.ui();
                let g = ui.global::<Coll>();
                g.set_filter(SharedString::default());
                self.coll.borrow_mut().filter.clear();
                self.coll_render();
                g.set_reordering(true);
            }
            "pl-link" => {
                let base = self.settings.borrow().server.trim_end_matches('/').to_string();
                self.copy_link(&format!("{base}/playlists/{}", p.id));
            }
            "pl-export" => self.playlist_export(),
            "pl-delete" => {
                let ui = self.ui();
                let g = ui.global::<PlEdit>();
                g.set_delete_name(p.name.clone().into());
                g.set_delete_busy(false);
                g.set_deleting(true);
            }
            _ => {}
        }
    }

    pub fn open_edit(self: &Rc<Self>, p: Option<&model::PlaylistDetail>) {
        *self.editing.borrow_mut() = EditState { id: p.map(|p| p.id.clone()), ..Default::default() };
        let ui = self.ui();
        let g = ui.global::<PlEdit>();
        g.set_creating(p.is_none());
        g.set_name(p.map(|p| p.name.clone()).unwrap_or_default().into());
        g.set_description(p.map(|p| p.description.clone()).unwrap_or_default().into());
        g.set_public(p.map(|p| p.visibility == "public").unwrap_or(false));
        g.set_art(ui.global::<Coll>().get_art());
        g.set_has_draft(false);
        g.set_busy(false);
        g.set_picking(false);
        g.set_open(true);
    }

    fn pick_cover(self: &Rc<Self>) {
        self.ui().global::<PlEdit>().set_picking(true);
        let title = self.t("playlist.cover");
        let images = self.t("desktop.playlist.coverFiles");
        self.fetch(
            async move {
                let file = rfd::AsyncFileDialog::new().set_title(&title).add_filter(&images, &["jpg", "jpeg", "png", "webp", "gif", "bmp"]).pick_file().await;
                let Some(file) = file else { return Ok(None) };
                let bytes = file.read().await;
                Ok(Some(tokio::task::spawn_blocking(move || prepare_cover(&bytes)).await.map_err(|e| api::ApiError { status: 0, message: e.to_string() })?))
            },
            |app, r| {
                let ui = app.ui();
                let g = ui.global::<PlEdit>();
                g.set_picking(false);
                match r {
                    Ok(Some(Ok((data, px)))) => {
                        app.editing.borrow_mut().cover = Some(data);
                        g.set_draft(slint::Image::from_rgba8(px));
                        g.set_has_draft(true);
                    }
                    Ok(Some(Err(_))) => app.toast_error(&app.t("playlist.coverBad")),
                    _ => {}
                }
            },
        );
    }

    fn playlist_save(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<PlEdit>();
        let name = g.get_name().trim().to_string();
        if name.is_empty() {
            return;
        }
        let description = g.get_description().trim().to_string();
        let visibility = if g.get_public() { "public" } else { "private" };
        let (id, cover, drop) = {
            let e = self.editing.borrow();
            (e.id.clone(), e.cover.clone(), e.drop)
        };
        g.set_busy(true);
        let api = self.api();
        match id {
            None => self.fetch(
                async move {
                    let body = json!({ "name": name, "description": if description.is_empty() { None } else { Some(description) }, "visibility": visibility });
                    let r = api.call(reqwest::Method::POST, "/api/playlists", Some(body)).await?;
                    Ok(r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string())
                },
                |app, r| {
                    app.ui().global::<PlEdit>().set_busy(false);
                    match r {
                        Ok(id) => {
                            app.ui().global::<PlEdit>().set_open(false);
                            app.toast_for(&app.t("playlist.created"), ToastKind::Success, 1800);
                            app.refresh_lists();
                            app.go("playlist", &id);
                        }
                        Err(e) => app.api_error(&e),
                    }
                },
            ),
            Some(id) => self.fetch(
                async move {
                    let path = format!("/api/playlists/{}", api::enc(&id));
                    if let Some(image) = cover {
                        api.call(reqwest::Method::PUT, &format!("{path}/cover"), Some(json!({ "image": image }))).await?;
                    } else if drop {
                        api.call(reqwest::Method::DELETE, &format!("{path}/cover"), None).await?;
                    }
                    let body = json!({ "name": name, "description": if description.is_empty() { None } else { Some(description) }, "visibility": visibility });
                    api.call(reqwest::Method::PATCH, &path, Some(body)).await?;
                    Ok(id)
                },
                |app, r| {
                    app.ui().global::<PlEdit>().set_busy(false);
                    match r {
                        Ok(id) => {
                            app.ui().global::<PlEdit>().set_open(false);
                            app.toast(&app.t("playlist.saved"));
                            app.covers.forget_prefix(&format!("/api/playlists/{id}/cover"));
                            app.refresh_lists();
                            app.playlist_changed(&id);
                        }
                        Err(e) => app.playlist_error(&e),
                    }
                },
            ),
        }
    }

    fn playlist_delete(self: &Rc<Self>) {
        let Some(id) = self.coll.borrow().playlist.as_ref().map(|p| p.id.clone()) else { return };
        self.ui().global::<PlEdit>().set_delete_busy(true);
        let api = self.api();
        let pid = id.clone();
        self.fetch(async move { api.call(reqwest::Method::DELETE, &format!("/api/playlists/{}", api::enc(&id)), None).await }, move |app, r| {
            let ui = app.ui();
            let g = ui.global::<PlEdit>();
            g.set_delete_busy(false);
            match r {
                Ok(_) => {
                    g.set_deleting(false);
                    app.toast(&app.t("playlist.deleted"));
                    // its copy on this computer goes with it
                    app.offline_remove(vec![pid.clone()]);
                    app.refresh_lists();
                    app.replace_route(Route { page: "library".into(), arg: String::new() });
                }
                Err(e) => app.playlist_error(&e),
            }
        });
    }

    /// A change to a playlist that didn't go through: the web's generic
    /// text rather than the server's, unless the session or the network is
    /// what failed.
    pub fn playlist_error(self: &Rc<Self>, e: &api::ApiError) {
        if e.offline() || e.status == 401 {
            self.api_error(e);
        } else {
            self.toast_error(&self.t("common.error"));
        }
    }

    fn playlist_move(self: &Rc<Self>, from: usize, to: usize) {
        let (id, next) = {
            let mut c = self.coll.borrow_mut();
            let n = c.tracks.len();
            if from >= n || to >= n || from == to {
                return;
            }
            let t = c.tracks.remove(from);
            c.tracks.insert(to, t);
            (c.playlist.as_ref().map(|p| p.id.clone()), c.tracks.clone())
        };
        self.coll_render();
        let Some(id) = id else { return };
        let order: Vec<_> = next.iter().map(|x| json!({ "video_id": x.video_id, "codec": x.codec, "bitrate": x.bitrate })).collect();
        let api = self.api();
        let path = format!("/api/playlists/{}/order", api::enc(&id));
        self.fetch(async move { api.call(reqwest::Method::PATCH, &path, Some(json!({ "order": order }))).await }, move |app, r| {
            if r.is_err() {
                app.toast_error(&app.t("common.error"));
                app.reload_page();
                return;
            }
            // a saved copy takes the new order
            let shown = {
                let c = app.coll.borrow();
                c.playlist.as_ref().filter(|p| p.id == id).map(|p| (p.name.clone(), c.tracks.clone()))
            };
            if let Some((name, tracks)) = shown {
                app.offline_mirror(&id, &name, &tracks);
            }
        });
    }

    fn playlist_export(self: &Rc<Self>) {
        let Some(p) = self.coll.borrow().playlist.clone() else { return };
        let tracks = self.coll.borrow().tracks.clone();
        let data = json!({
            "name": p.name,
            "description": if p.description.is_empty() { None } else { Some(&p.description) },
            "tracks": tracks.iter().map(|x| json!({ "video_id": x.video_id, "codec": x.codec, "bitrate": x.bitrate, "title": x.title, "artist": x.artist })).collect::<Vec<_>>(),
        });
        let file = format!("{}.json", export_name(&p.name));
        let text = serde_json::to_string_pretty(&data).unwrap_or_default();
        self.fetch(
            async move {
                let mut dialog = rfd::AsyncFileDialog::new().set_file_name(&file).add_filter("JSON", &["json"]);
                if let Some(dir) = dirs::download_dir() {
                    dialog = dialog.set_directory(dir);
                }
                let Some(handle) = dialog.save_file().await else { return Ok(None) };
                handle.write(text.as_bytes()).await.map_err(|e| api::ApiError { status: 0, message: e.to_string() })?;
                Ok(Some(handle.path().display().to_string()))
            },
            |app, r| match r {
                Ok(Some(path)) => app.toast(&app.tp("playlist.exported", &[("where", &path)])),
                Ok(None) => {}
                Err(e) => app.toast_error(&e.message),
            },
        );
    }
}

/// The export's file name: the playlist's, safe on any disk. Cut by
/// characters, since a name in Spanish or Japanese isn't one byte each.
fn export_name(name: &str) -> String {
    let name: String = name.chars().map(|c| if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }).take(80).collect();
    if name.trim_matches('_').is_empty() { "playlist".into() } else { name }
}

#[cfg(test)]
mod tests {
    use super::export_name;

    #[test]
    fn export_name_cuts_by_characters() {
        let long = "Verano en Málaga, ñ ".repeat(10);
        assert_eq!(export_name(&long).chars().count(), 80);
        let cjk = "漢".repeat(100);
        assert_eq!(export_name(&cjk), "漢".repeat(80));
        assert_eq!(export_name("Mis favoritas"), "Mis_favoritas");
        assert_eq!(export_name("!!!"), "playlist");
    }
}
