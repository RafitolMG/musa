//! Every row and card on screen belongs to a named list. The UI only holds
//! the drawn fields (`TrackItem`, `CardItem`); the full tracks and what a card
//! leads to stay here, so a click (`list`, `index`) finds them.

use crate::app::{App, Route};
use crate::model::{DailyMix, Track};
use crate::*;
use slint::{Model, ModelRc, SharedString, VecModel};
use std::rc::Rc;

#[derive(Clone, Debug)]
pub enum Target {
    /// A song in `List::tracks`, at the card's index.
    Track(usize),
    Mix(DailyMix),
    Artist(String),
    Playlist(String),
    Liked,
    Album(String),
    /// An album grouped from the library: its songs are `tracks[first..first + len]`.
    LocalAlbum { title: String, artist: String, first: usize, len: usize },
    Genre(String),
    YtmPlaylist(String),
    /// A collection saved on this computer (offline/): its copy.
    Offline(String),
}

#[derive(Default)]
pub struct List {
    pub tracks: Vec<Track>,
    pub targets: Vec<Target>,
    /// Where playback started, for the player's "playing from".
    pub label: String,
    pub from: Option<Route>,
    /// The rows on screen: all of them, or for a long list a window of `all`.
    pub rows: Option<Rc<VecModel<TrackItem>>>,
    pub all: Option<Vec<TrackItem>>,
    pub start: usize,
    pub cards: Option<Rc<VecModel<CardItem>>>,
    /// Track-menu extras for this list.
    pub menu: MenuOpts,
    /// What a click on a row plays, when it isn't this list's songs as they
    /// are.
    pub plays: Option<Plays>,
    /// Its rows aren't one list (search results): one still on YouTube
    /// Music plays by itself, a song here with the others here.
    pub alone: bool,
}

/// A queue that several lists on a page share, previews and all (an
/// artist's popular songs, then the rest of their catalog), or that goes on
/// in its own way: a row plays it from its own place, `offset` plus its
/// index.
#[derive(Clone, Default)]
pub struct Plays {
    pub queue: Vec<Track>,
    pub offset: usize,
    /// The artist the queue keeps to once it runs out (their YouTube Music
    /// channel, when known).
    pub artist_id: Option<String>,
    /// The playlist whose recommendations these are: the queue goes on with
    /// more of them.
    pub playlist_id: Option<String>,
}

#[derive(Default, Clone)]
pub struct MenuOpts {
    pub hide_album: bool,
    pub hide_artist: Option<String>,
    /// "Remove from this playlist" (playlist id).
    pub remove_from: Option<String>,
}

impl List {
    /// What a click on row `i` plays, and where in it: the list as it shows
    /// it, the songs here and the ones still on YouTube Music alike, or its
    /// `plays`; see `alone` for search results.
    pub fn queue_from(&self, i: usize) -> Option<(Vec<Track>, usize)> {
        if let Some(p) = &self.plays {
            return Some((p.queue.clone(), p.offset + i));
        }
        let t = resolved(self.tracks.get(i)?);
        if !self.alone {
            return Some((self.tracks.clone(), i));
        }
        if !t.playable() {
            return Some((vec![t], 0));
        }
        let mut at = 0;
        let mut queue = Vec::with_capacity(self.tracks.len());
        for (j, x) in self.tracks.iter().map(resolved).enumerate() {
            if x.playable() {
                if j == i {
                    at = queue.len();
                }
                queue.push(x);
            }
        }
        Some((queue, at))
    }
}

/// Rows built at a time for a long list (`TrackRows`): about two screens.
const WINDOW: usize = 64;

pub fn key(t: &Track) -> String {
    if t.playable() { format!("{}/{}/{}", t.video_id, t.codec, t.bitrate) } else { format!("{}/preview", t.video_id) }
}

/// A YouTube Music row with its catalog twin plays that instead.
pub fn resolved(t: &Track) -> Track {
    match &t.catalog {
        Some(c) if c.playable() => (**c).clone(),
        _ => t.clone(),
    }
}

impl App {
    fn unknown(&self) -> String {
        self.t("common.unknownArtist")
    }

    pub fn track_item(&self, t: &Track, show_album: bool) -> TrackItem {
        let title = if t.title.is_empty() { t.video_id.clone() } else { t.title.clone() };
        let artist = if t.artist.is_empty() { self.unknown() } else { t.artist.clone() };
        let sub = if show_album && !t.album.is_empty() && t.playable() { format!("{artist} · {}", t.album) } else { artist };
        TrackItem {
            pos: 0,
            key: key(t).into(),
            id: t.video_id.clone().into(),
            title: title.into(),
            sub: sub.into(),
            sub2: SharedString::default(),
            cover: crate::offline::cover_for(t).into(),
            duration: fmt::opt_duration(t.duration_sec).into(),
            remote: !t.playable(),
            kept: t.keepable() && self.player.try_borrow().is_ok_and(|p| p.landed.contains(&t.video_id)),
            liked: t.playable() && self.is_liked(t),
            saved: crate::offline::is_saved(t),
            dl: 0,
            pct: 0,
            dl_error: SharedString::default(),
            tag: SharedString::default(),
            tag_kind: SharedString::default(),
            trail: SharedString::default(),
        }
    }

    pub fn track_card(&self, t: &Track, sub: Option<String>) -> CardItem {
        let title = if t.title.is_empty() { t.video_id.clone() } else { t.title.clone() };
        CardItem {
            kind: if t.playable() { "track".into() } else { "remote".into() },
            id: t.video_id.clone().into(),
            title: title.into(),
            sub: sub.unwrap_or_else(|| if t.artist.is_empty() { self.unknown() } else { t.artist.clone() }).into(),
            cover: crate::offline::cover_for(t).into(),
            covers: ModelRc::default(),
            label: SharedString::default(),
            accent: 0,
            bars: ModelRc::default(),
            key: key(t).into(),
            playable: true,
            dl: 0,
            pct: 0,
            private: false,
        }
    }

    /// Register rows (their first previews get warmed); returns the model the page shows.
    pub fn set_rows(&self, name: &str, tracks: Vec<Track>, mut items: Vec<TrackItem>, label: String, from: Option<Route>) -> ModelRc<TrackItem> {
        for (i, it) in items.iter_mut().enumerate() {
            it.pos = i as i32;
        }
        self.warm_list(name, &tracks, items.len());
        let model = Rc::new(VecModel::from(items));
        self.lists.borrow_mut().insert(
            name.to_string(),
            List { tracks, label, from, rows: Some(model.clone()), ..Default::default() },
        );
        ModelRc::from(model)
    }

    /// Like `set_rows` for a list of any length: the model holds a window.
    pub fn set_long_rows(&self, name: &str, tracks: Vec<Track>, mut items: Vec<TrackItem>, label: String, from: Option<Route>, menu: MenuOpts) -> ModelRc<TrackItem> {
        for (i, it) in items.iter_mut().enumerate() {
            it.pos = i as i32;
        }
        self.warm_list(name, &tracks, items.len());
        let model = Rc::new(VecModel::from(items[..items.len().min(WINDOW)].to_vec()));
        self.lists.borrow_mut().insert(
            name.to_string(),
            List { tracks, label, from, rows: Some(model.clone()), all: Some(items), menu, ..Default::default() },
        );
        ModelRc::from(model)
    }

    /// The list scrolled: rebuild its window around `first`.
    pub fn row_window(&self, name: &str, first: usize) {
        let mut lists = self.lists.borrow_mut();
        let Some(l) = lists.get_mut(name) else { return };
        let (Some(all), Some(rows)) = (&l.all, &l.rows) else { return };
        // A screen behind, the rest ahead; moved in steps so small scrolls
        // don't touch it.
        let start = (first.saturating_sub(16) / 8 * 8).min(all.len().saturating_sub(WINDOW));
        if start == l.start {
            return;
        }
        l.start = start;
        for i in 0..rows.row_count() {
            if let Some(r) = all.get(start + i) {
                rows.set_row_data(i, r.clone());
            }
        }
    }

    pub fn set_menu(&self, name: &str, menu: MenuOpts) {
        if let Some(l) = self.lists.borrow_mut().get_mut(name) {
            l.menu = menu;
        }
    }

    pub fn set_plays(&self, name: &str, plays: Plays) {
        if let Some(l) = self.lists.borrow_mut().get_mut(name) {
            l.plays = Some(plays);
        }
    }

    pub fn set_alone(&self, name: &str) {
        if let Some(l) = self.lists.borrow_mut().get_mut(name) {
            l.alone = true;
        }
    }

    /// Register cards; `tracks` holds the songs `Target::Track` points at.
    pub fn set_cards(&self, name: &str, tracks: Vec<Track>, cards: Vec<(CardItem, Target)>, label: String, from: Option<Route>) -> ModelRc<CardItem> {
        let (items, targets): (Vec<_>, Vec<_>) = cards.into_iter().unzip();
        self.warm_list(name, &tracks, items.len());
        let model = Rc::new(VecModel::from(items));
        self.lists.borrow_mut().insert(
            name.to_string(),
            List { tracks, targets, label, from, cards: Some(model.clone()), ..Default::default() },
        );
        ModelRc::from(model)
    }

    /// Light every visible ♥ for `key` after a like or unlike.
    pub fn refresh_liked(&self, key: &str, liked: bool) {
        for list in self.lists.borrow_mut().values_mut() {
            if let Some(all) = list.all.as_mut() {
                for r in all.iter_mut().filter(|r| r.key == key) {
                    r.liked = liked;
                }
            }
            if let Some(rows) = &list.rows {
                for i in 0..rows.row_count() {
                    let mut r = rows.row_data(i).unwrap();
                    if r.key == key && r.liked != liked {
                        r.liked = liked;
                        rows.set_row_data(i, r);
                    }
                }
            }
        }
    }

    /// Every ♥ on every list again from `liked`, in one pass (after the
    /// library loads).
    pub fn refresh_all_liked(&self) {
        let liked = self.liked.borrow();
        for list in self.lists.borrow_mut().values_mut() {
            if let Some(all) = list.all.as_mut() {
                for r in all.iter_mut() {
                    r.liked = !r.remote && liked.contains(r.key.as_str());
                }
            }
            if let Some(rows) = &list.rows {
                for i in 0..rows.row_count() {
                    let Some(mut r) = rows.row_data(i) else { continue };
                    let on = !r.remote && liked.contains(r.key.as_str());
                    if r.liked != on {
                        r.liked = on;
                        rows.set_row_data(i, r);
                    }
                }
            }
        }
    }

    /// Which rows are saved on this computer, on every list, after a save
    /// or a removal. A row whose song left takes its own cover back.
    pub fn refresh_saved(&self) {
        let saved = crate::offline::saved_row_keys();
        let fix = |r: &mut TrackItem, t: Option<&Track>| -> bool {
            let on = !r.remote && saved.contains(r.key.as_str());
            if r.saved == on {
                return false;
            }
            r.saved = on;
            if !on && r.cover.starts_with("file:") {
                if let Some(t) = t {
                    r.cover = t.thumbnail_url.clone().into();
                }
            }
            true
        };
        for list in self.lists.borrow_mut().values_mut() {
            let tracks = &list.tracks;
            if let Some(all) = list.all.as_mut() {
                for (i, r) in all.iter_mut().enumerate() {
                    fix(r, tracks.get(i));
                }
            }
            if let Some(rows) = &list.rows {
                let start = if list.all.is_some() { list.start } else { 0 };
                for i in 0..rows.row_count() {
                    let Some(mut r) = rows.row_data(i) else { continue };
                    if fix(&mut r, tracks.get(start + i)) {
                        rows.set_row_data(i, r);
                    }
                }
            }
        }
    }

    /// Download progress of a remote song on every row and card showing it.
    /// A preview of this song was kept: its rows say so.
    pub fn refresh_kept(&self, video_id: &str) {
        for list in self.lists.borrow_mut().values_mut() {
            if let Some(all) = list.all.as_mut() {
                for r in all.iter_mut().filter(|r| r.remote && r.id == video_id) {
                    r.kept = true;
                }
            }
            if let Some(rows) = &list.rows {
                for i in 0..rows.row_count() {
                    let mut r = rows.row_data(i).unwrap();
                    if r.remote && r.id == video_id && !r.kept {
                        r.kept = true;
                        rows.set_row_data(i, r);
                    }
                }
            }
        }
    }

    pub fn refresh_download(&self, video_id: &str, dl: i32, pct: i32, error: &str) {
        for list in self.lists.borrow_mut().values_mut() {
            if let Some(all) = list.all.as_mut() {
                for r in all.iter_mut().filter(|r| r.remote && r.id == video_id) {
                    r.dl = dl;
                    r.pct = pct;
                    r.dl_error = error.into();
                }
            }
            if let Some(rows) = &list.rows {
                for i in 0..rows.row_count() {
                    let mut r = rows.row_data(i).unwrap();
                    if r.remote && r.id == video_id {
                        r.dl = dl;
                        r.pct = pct;
                        r.dl_error = error.into();
                        rows.set_row_data(i, r);
                    }
                }
            }
            if let Some(cards) = &list.cards {
                for i in 0..cards.row_count() {
                    let mut c = cards.row_data(i).unwrap();
                    if c.kind == "remote" && c.id == video_id {
                        c.dl = dl;
                        c.pct = pct;
                        cards.set_row_data(i, c);
                    }
                }
            }
        }
    }
}

pub fn strings(v: &[String]) -> ModelRc<SharedString> {
    ModelRc::new(VecModel::from(v.iter().map(SharedString::from).collect::<Vec<_>>()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str, codec: &str) -> Track {
        Track { video_id: id.into(), codec: codec.into(), bitrate: if codec.is_empty() { "" } else { "320" }.into(), ..Default::default() }
    }

    /// What plays, as the player resolves it.
    fn keys(queue: &[Track]) -> Vec<String> {
        queue.iter().map(|x| key(&resolved(x))).collect()
    }

    #[test]
    fn a_row_plays_its_whole_list_previews_and_all() {
        let twin = Track { catalog: Some(Box::new(t("c", "mp3"))), ..t("y", "") };
        let l = List { tracks: vec![t("a", "mp3"), t("x", ""), twin, t("b", "opus")], ..Default::default() };
        let (queue, at) = l.queue_from(1).unwrap();
        assert_eq!(at, 1);
        assert_eq!(keys(&queue), ["a/mp3/320", "x/preview", "c/mp3/320", "b/opus/320"]);
        assert!(l.queue_from(4).is_none());
    }

    #[test]
    fn a_search_result_from_youtube_music_plays_by_itself() {
        let l = List { tracks: vec![t("a", "mp3"), t("x", ""), t("b", "mp3")], alone: true, ..Default::default() };
        let (queue, at) = l.queue_from(2).unwrap();
        assert_eq!((keys(&queue), at), (vec!["a/mp3/320".to_string(), "b/mp3/320".to_string()], 1));
        assert_eq!(keys(&l.queue_from(1).unwrap().0), ["x/preview"]);
    }

    #[test]
    fn lists_sharing_a_queue_play_it_from_their_own_place() {
        let queue = vec![t("a", "mp3"), t("b", "mp3"), t("x", ""), t("y", "")];
        let l = List { tracks: vec![t("x", ""), t("y", "")], plays: Some(Plays { queue, offset: 2, ..Default::default() }), ..Default::default() };
        let (queue, at) = l.queue_from(1).unwrap();
        assert_eq!((keys(&queue).len(), at), (4, 3));
    }
}
