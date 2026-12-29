//! An album: by YouTube Music id, or found from the library by title and
//! artist ("find\ntitle\nartist"). One tracklist mixes what plays now and
//! what's still to download; songs you own under another edition go below.

use crate::app::{App, Route};
use crate::lists::MenuOpts;
use crate::model::{AlbumDetail, Track};
use crate::pages::collection::{fold, LIST, REMOTE};
use crate::*;
use slint::ComponentHandle;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// Comparison key for a song title, as the backend's `normalize_title`:
/// no accents, no bracketed asides, punctuation flattened.
pub fn normalize_title(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0;
    for c in fold(s).chars() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' if depth > 0 => depth -= 1,
            _ if depth > 0 => {}
            c if c.is_alphanumeric() => out.push(c),
            _ => out.push(' '),
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn album_key(s: &str) -> String {
    s.trim().to_lowercase()
}

impl App {
    pub fn load_album(self: &Rc<Self>, route: &Route) {
        let gen = self.coll_begin(route);
        let (by_id, title, artist) = match route.arg.strip_prefix("find\n") {
            Some(rest) => {
                let mut it = rest.splitn(2, '\n');
                (false, it.next().unwrap_or("").to_string(), it.next().unwrap_or("").to_string())
            }
            None => (true, String::new(), String::new()),
        };
        let path = if by_id {
            format!("/api/albums/{}", api::enc(&route.arg))
        } else {
            let mut p = format!("/api/albums/resolve?title={}", api::enc(&title));
            if !artist.is_empty() {
                p.push_str(&format!("&artist={}", api::enc(&artist)));
            }
            p
        };
        {
            let ui = self.ui();
            let g = ui.global::<Coll>();
            g.set_kicker(self.t("entity.album").into());
            g.set_title(title.clone().into());
            g.set_accent("violet".into());
            g.set_head_skeleton(3);
            g.set_art(CardItem { kind: "album".into(), ..Default::default() });
            g.set_note(self.t("album.finding").into());
        }
        // What's already here shows while YouTube Music answers.
        if !by_id && self.library.borrow().is_some() {
            self.album_shown(gen, by_id, &title, &artist, None, None);
        }
        let api = self.api();
        let need_lib = self.library.borrow().is_none();
        self.fetch(
            async move {
                let detail = api.get::<AlbumDetail>(&path).await;
                let lib = if need_lib { api.library().await.ok().map(|l| l.items) } else { None };
                Ok((detail, lib))
            },
            move |app, r: Result<_, api::ApiError>| {
                if !app.coll_current(gen) {
                    return;
                }
                let Ok((detail, lib)) = r else { return };
                if let Some(items) = lib {
                    *app.liked.borrow_mut() = items.iter().map(crate::lists::key).collect();
                    *app.library.borrow_mut() = Some(items);
                }
                // no connection: its saved copy, when there is one
                if let Err(e) = &detail {
                    if app.offline_fallback(e) {
                        return;
                    }
                }
                let (detail, err) = match detail {
                    Ok(d) => (Some(d), None),
                    Err(e) => (None, Some(e)),
                };
                app.ui().global::<Coll>().set_note(Default::default());
                app.album_shown(gen, by_id, &title, &artist, detail, err);
            },
        );
    }

    /// The album on screen again from the library as it is now (a song
    /// liked, unliked or downloaded), without asking YouTube Music.
    pub fn album_refresh(self: &Rc<Self>) {
        let (gen, seen) = {
            let c = self.coll.borrow();
            (c.gen, c.album.clone())
        };
        if let Some((by_id, title, artist, detail)) = seen {
            self.album_shown(gen, by_id, &title, &artist, Some(detail), None);
        }
    }

    /// One of its previews got into the catalog: it's counted as here.
    pub fn album_landed(self: &Rc<Self>, track: &Track) {
        let shown = {
            let mut c = self.coll.borrow_mut();
            let here = c.route.as_ref() == Some(&self.current());
            let Some((.., d)) = c.album.as_mut() else { return };
            let has = |l: &[Track]| l.iter().any(|x| x.video_id == track.video_id);
            if !has(&d.tracks) || has(&d.db) {
                return;
            }
            d.db.push(track.clone());
            here
        };
        if shown {
            self.album_refresh();
        }
    }

    fn album_shown(self: &Rc<Self>, gen: u64, by_id: bool, find_title: &str, find_artist: &str, detail: Option<AlbumDetail>, err: Option<api::ApiError>) {
        if !self.coll_current(gen) {
            return;
        }
        if let Some(d) = &detail {
            self.coll.borrow_mut().album = Some((by_id, find_title.to_string(), find_artist.to_string(), d.clone()));
        }
        let loading = detail.is_none() && err.is_none();
        let lib = self.library.borrow().clone().unwrap_or_default();
        let title = detail.as_ref().map(|d| d.album.title.clone()).filter(|t| !t.is_empty()).unwrap_or_else(|| find_title.to_string());
        let remote: Vec<Track> = detail.as_ref().map(|d| d.tracks.clone()).unwrap_or_default();
        let ids: HashSet<&str> = remote.iter().map(|x| x.video_id.as_str()).collect();
        let k = album_key(&title);
        let owned: Vec<Track> = lib.iter().filter(|x| (!x.album.is_empty() && album_key(&x.album) == k) || ids.contains(x.video_id.as_str())).cloned().collect();
        let db: HashMap<String, Track> = detail.as_ref().map(|d| d.db.iter().map(|x| (x.video_id.clone(), x.clone())).collect()).unwrap_or_default();
        let mut by_title: HashMap<String, &Track> = HashMap::new();
        for o in &owned {
            let k = normalize_title(&o.title);
            if !k.is_empty() {
                by_title.entry(k).or_insert(o);
            }
        }
        let owned_match = |x: &Track| owned.iter().find(|o| o.video_id == x.video_id).or_else(|| by_title.get(&normalize_title(&x.title)).copied()).cloned();
        let matched = remote.iter().filter(|x| owned_match(x).is_some() || db.contains_key(&x.video_id)).count();
        let confident = !remote.is_empty() && (by_id || matched >= 1);

        let (rows, stray, missing): (Vec<Track>, Vec<Track>, Vec<Track>) = if !confident {
            (owned.clone(), vec![], vec![])
        } else {
            let mut used = HashSet::new();
            let rows: Vec<Track> = remote
                .iter()
                .map(|x| {
                    if let Some(hit) = db.get(&x.video_id) {
                        used.insert(crate::lists::key(hit));
                        hit.clone()
                    } else if let Some(mine) = owned_match(x) {
                        used.insert(crate::lists::key(&mine));
                        mine
                    } else {
                        x.clone()
                    }
                })
                .collect();
            let stray: Vec<Track> = owned.iter().filter(|o| !used.contains(&crate::lists::key(o))).cloned().collect();
            let missing = rows.iter().filter(|r| !r.playable()).cloned().collect();
            (rows, stray, missing)
        };
        let playable: Vec<Track> = rows.iter().filter(|r| r.playable()).chain(stray.iter()).cloned().collect();

        let album = detail.as_ref().map(|d| &d.album);
        let artist = album
            .map(|a| a.artist.clone())
            .filter(|a| !a.is_empty())
            .or_else(|| (!find_artist.is_empty()).then(|| find_artist.to_string()))
            .or_else(|| owned.first().map(|o| if o.album_artist.is_empty() { o.artist.clone() } else { o.album_artist.clone() }))
            .unwrap_or_default();
        let cover = album.map(|a| a.thumbnail.clone()).filter(|c| !c.is_empty()).or_else(|| owned.first().map(|o| o.thumbnail_url.clone())).unwrap_or_default();
        let year = owned.iter().find_map(|o| o.release_year);

        let ui = self.ui();
        let g = ui.global::<Coll>();
        if !loading && detail.is_none() && owned.is_empty() {
            g.set_loading(false);
            g.set_error(self.t("common.notFound").into());
            g.set_error_hint(err.map(|e| self.error_hint(&e)).unwrap_or_default().into());
            return;
        }
        g.set_title(title.clone().into());
        g.set_art(CardItem { kind: "album".into(), cover: cover.into(), ..Default::default() });
        let artists = crate::menu::split_artists(&artist);
        g.set_artists(crate::lists::strings(&artists));
        let mut meta = vec![];
        if let Some(y) = year {
            meta.push(y.to_string());
        }
        meta.push(if confident {
            self.tp("entity.ofTotal", &[("have", &(remote.len() - missing.len()).to_string()), ("total", &remote.len().to_string())])
        } else {
            self.tp("common.tracks", &[("n", &owned.len().to_string())])
        });
        meta.push(self.total_duration(&playable).unwrap_or_default());
        g.set_meta_cool(if missing.is_empty() { String::new() } else { self.tp("entity.missing", &[("n", &missing.len().to_string())]) }.into());
        let meta: Vec<String> = meta.into_iter().filter(|m| !m.is_empty()).collect();
        g.set_meta(crate::lists::strings(&meta));
        g.set_warn(if loading || confident {
            String::new()
        } else if err.as_ref().map(|e| e.status >= 500).unwrap_or(false) {
            self.t("album.ytmDown")
        } else if let Some(found) = album.map(|a| a.title.clone()).filter(|t| !t.is_empty()) {
            self.tp("album.otherEdition", &[("found", &found), ("n", &owned.len().to_string())])
        } else {
            self.tp("album.notOnYtm", &[("n", &owned.len().to_string())])
        }
        .into());

        // as the page lists them, the ones still to download as previews
        let queue: Vec<Track> = rows.iter().chain(&stray).cloned().collect();
        let menu = MenuOpts { hide_album: true, ..Default::default() };
        {
            let mut c = self.coll.borrow_mut();
            c.label = title.clone();
            c.queue = Some(queue.clone());
            c.rest = missing.clone();
            c.rest_label = (!owned.is_empty()).then(|| self.tp("entity.downloadMissing", &[("n", &missing.len().to_string())]));
            c.menu = menu.clone();
            c.tracks = rows.clone();
            c.shown = rows.clone();
        }
        // Its key here: by title and artist, those the page was opened with
        // (a library album's, so it's the same before YouTube Music answers
        // and with no connection), or YouTube Music's when it's opened by id.
        // One saved from the other page, or under an older key, is found.
        let by = album.map(|a| a.artist.clone()).unwrap_or_else(|| find_artist.to_string());
        let ytm = match (&detail, by_id) {
            (Some(_), true) => self.coll.borrow().route.as_ref().map(|r| r.arg.clone()),
            (Some(d), false) if confident => Some(d.album.album_id.clone()),
            _ => None,
        }
        .filter(|y| !y.is_empty());
        let names: Vec<(&str, &str)> = if by_id { vec![(title.as_str(), by.as_str())] } else { vec![(find_title, find_artist), (title.as_str(), by.as_str())] };
        let key = self.offline_album_key(&names, ytm.as_deref());
        if let Some(y) = &ytm {
            self.offline_album_ytm(&key, y);
        }
        {
            let mut c = self.coll.borrow_mut();
            c.offline = Some((key, title.clone()));
            c.offline_ytm = ytm;
        }
        let from = self.coll.borrow().route.clone();
        // The rows, then the strays, so a click plays everything here.
        let items = self.coll_items(&rows, false);
        let count = items.len();
        let model = self.set_long_rows(LIST, queue.clone(), items, title.clone(), from.clone(), menu.clone());
        g.set_rows(model);
        g.set_count(count as i32);
        g.set_total(count as i32);
        g.set_list(LIST.into());
        g.set_can_play(!queue.is_empty());
        g.set_preview(playable.is_empty());
        g.set_loading(loading && rows.is_empty());
        if stray.is_empty() {
            self.lists.borrow_mut().remove(REMOTE);
            g.set_remote_rows(Default::default());
        } else {
            let items = self.coll_items(&stray, false);
            let mut tracks = stray.clone();
            tracks.extend(rows.iter().cloned());
            g.set_remote_list(REMOTE.into());
            g.set_remote_rows(self.set_rows(REMOTE, tracks, items, title.clone(), from));
            g.set_remote_title(self.t("album.alsoOwned").into());
            g.set_remote_note(self.t("album.alsoOwnedNote").into());
            g.set_remote_numbered(false);
        }
        self.coll_rest_text();
        self.coll_sync_playing();
        self.coll_offline_sync();
    }
}
