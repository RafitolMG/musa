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
    /// "Select": the row's list and its key there.
    pub select: Option<(String, String)>,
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

    /// The songs it shows as rows: the first ones, all of them unless it's
    /// folded or goes on with another list's.
    pub fn shown(&self) -> &[Track] {
        let n = self.all.as_ref().map(Vec::len).or_else(|| self.rows.as_ref().map(|r| r.row_count())).unwrap_or(0);
        &self.tracks[..n.min(self.tracks.len())]
    }

    /// The rows' boxes, checked for the keys that are `on`; only the rows
    /// that change are touched.
    pub fn mark(&mut self, on: &dyn Fn(&str) -> bool) {
        for r in self.all.iter_mut().flatten() {
            r.selected = on(&r.key);
        }
        let Some(rows) = &self.rows else { return };
        for i in 0..rows.row_count() {
            let Some(mut r) = rows.row_data(i) else { continue };
            let sel = on(&r.key);
            if r.selected != sel {
                r.selected = sel;
                rows.set_row_data(i, r);
            }
        }
    }

    fn slide(&mut self, first: usize) {
        let (Some(all), Some(rows)) = (&self.all, &self.rows) else { return };
        // A screen behind, the rest ahead; moved in steps so small scrolls
        // don't touch it.
        let start = (first.saturating_sub(16) / 8 * 8).min(all.len().saturating_sub(WINDOW));
        if start == self.start {
            return;
        }
        self.start = start;
        for i in 0..rows.row_count() {
            if let Some(r) = all.get(start + i) {
                rows.set_row_data(i, r.clone());
            }
        }
    }

    /// `t` was a preview and is in the catalog now: its rows and cards here
    /// turn into the song's, in place, and so does what they play. `adds`: a
    /// playlist's recommendations, whose key keeps saying how adding it goes.
    fn land(&mut self, t: &Track, liked: bool, saved: bool, adds: bool) {
        if let Some(p) = self.plays.as_mut() {
            land_tracks(&mut p.queue, t);
        }
        let hits = land_tracks(&mut self.tracks, t);
        let song = |r: &mut TrackItem| {
            r.key = key(t).into();
            r.remote = false;
            r.liked = liked;
            r.saved = saved;
            if !adds {
                r.dl = 0;
                r.pct = 0;
                r.dl_error = SharedString::default();
            }
        };
        let start = if self.all.is_some() { self.start } else { 0 };
        for &i in &hits {
            if let Some(r) = self.all.as_mut().and_then(|all| all.get_mut(i)) {
                song(r);
            }
            if let (Some(rows), Some(at)) = (&self.rows, i.checked_sub(start)) {
                if let Some(mut r) = rows.row_data(at) {
                    song(&mut r);
                    rows.set_row_data(at, r);
                }
            }
        }
        let Some(cards) = &self.cards else { return };
        for (i, target) in self.targets.iter().enumerate() {
            if !matches!(target, Target::Track(ti) if hits.contains(ti)) {
                continue;
            }
            if let Some(mut c) = cards.row_data(i) {
                c.kind = "track".into();
                c.key = key(t).into();
                c.dl = 0;
                c.pct = 0;
                cards.set_row_data(i, c);
            }
        }
    }
}

/// The previews of `t` among `tracks` are the catalog's song from now on.
/// Where they were.
pub fn land_tracks(tracks: &mut [Track], t: &Track) -> Vec<usize> {
    let mut hits = vec![];
    for (i, x) in tracks.iter_mut().enumerate() {
        if x.keepable() && x.video_id == t.video_id {
            *x = t.clone();
            hits.push(i);
        }
    }
    hits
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

    /// The song a preview became this session, once it got into the catalog
    /// (kept after its play, or downloaded).
    fn landed_twin(&self, t: &Track) -> Option<Track> {
        if t.keepable() { self.landed.borrow().get(&t.video_id).cloned() } else { None }
    }

    /// `t` as it plays: from the catalog when it's there, also since the
    /// list it comes from was made.
    pub fn here(&self, t: &Track) -> Track {
        let t = resolved(t);
        self.landed_twin(&t).unwrap_or(t)
    }

    /// `t` goes by `k`, as it is or as it plays.
    pub fn goes_by(&self, t: &Track, k: &str) -> bool {
        key(t) == k || key(&self.here(t)) == k
    }

    pub fn land_new(&self, mut tracks: Vec<Track>) -> Vec<Track> {
        for t in tracks.iter_mut() {
            if let Some(twin) = self.landed_twin(t) {
                *t = twin;
            }
        }
        tracks
    }

    pub fn track_item(&self, t: &Track, show_album: bool) -> TrackItem {
        let twin = self.landed_twin(t);
        let t = twin.as_ref().unwrap_or(t);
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
            liked: t.playable() && self.is_liked(t),
            saved: crate::offline::is_saved(t),
            selected: false,
            dl: 0,
            pct: 0,
            dl_error: SharedString::default(),
            tag: SharedString::default(),
            tag_kind: SharedString::default(),
            trail: SharedString::default(),
        }
    }

    pub fn track_card(&self, t: &Track, sub: Option<String>) -> CardItem {
        let twin = self.landed_twin(t);
        let t = twin.as_ref().unwrap_or(t);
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

    /// A list's new rows, with their place in it and in the selection.
    fn place_rows(&self, name: &str, items: &mut [TrackItem]) {
        let picked = self.select_marks(name);
        for (i, it) in items.iter_mut().enumerate() {
            it.pos = i as i32;
            it.selected = picked(&it.key);
        }
        drop(picked);
        if self.selectable(name) {
            self.select_due();
        }
    }

    /// Register rows (their first previews get warmed); returns the model the page shows.
    pub fn set_rows(&self, name: &str, tracks: Vec<Track>, mut items: Vec<TrackItem>, label: String, from: Option<Route>) -> ModelRc<TrackItem> {
        self.place_rows(name, &mut items);
        let tracks = self.land_new(tracks);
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
        self.place_rows(name, &mut items);
        let tracks = self.land_new(tracks);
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
        if let Some(l) = self.lists.borrow_mut().get_mut(name) {
            l.slide(first);
        }
    }

    pub fn set_menu(&self, name: &str, menu: MenuOpts) {
        if let Some(l) = self.lists.borrow_mut().get_mut(name) {
            l.menu = menu;
        }
    }

    pub fn set_plays(&self, name: &str, mut plays: Plays) {
        plays.queue = self.land_new(plays.queue);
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
        let tracks = self.land_new(tracks);
        self.warm_list(name, &tracks, items.len());
        let model = Rc::new(VecModel::from(items));
        self.lists.borrow_mut().insert(
            name.to_string(),
            List { tracks, targets, label, from, cards: Some(model.clone()), ..Default::default() },
        );
        ModelRc::from(model)
    }

    /// Light every visible ♥ of the keys that `hit` after a like or unlike.
    pub fn refresh_liked(&self, hit: impl Fn(&str) -> bool, liked: bool) {
        for list in self.lists.borrow_mut().values_mut() {
            if let Some(all) = list.all.as_mut() {
                for r in all.iter_mut().filter(|r| hit(&r.key)) {
                    r.liked = liked;
                }
            }
            if let Some(rows) = &list.rows {
                for i in 0..rows.row_count() {
                    let mut r = rows.row_data(i).unwrap();
                    if r.liked != liked && hit(&r.key) {
                        r.liked = liked;
                        rows.set_row_data(i, r);
                    }
                }
            }
        }
        self.select_due();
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
        self.select_due();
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
        self.select_due();
    }

    /// A preview got into the catalog as `t`: it's that song on every list.
    pub fn land_lists(&self, t: &Track) {
        let liked = self.is_liked(t);
        let saved = crate::offline::is_saved(t);
        self.select.borrow_mut().land(t);
        self.select_due();
        for (name, list) in self.lists.borrow_mut().iter_mut() {
            list.land(t, liked, saved, name == crate::pages::playlist::RECS);
        }
    }

    /// Download progress of a remote song on every row and card showing it.
    pub fn refresh_download(&self, video_id: &str, dl: i32, pct: i32, error: &str) {
        for (name, list) in self.lists.borrow_mut().iter_mut() {
            // a recommendation on its way into the playlist says so even
            // once the song is here
            let adds = name == crate::pages::playlist::RECS;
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
                    if (r.remote || adds) && r.id == video_id {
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

    fn row(x: &Track, i: usize) -> TrackItem {
        TrackItem { pos: i as i32, key: key(x).into(), id: x.video_id.as_str().into(), remote: !x.playable(), dl: 2, sub: "as it was".into(), ..Default::default() }
    }

    #[test]
    fn a_preview_that_landed_is_the_song_everywhere_on_its_list() {
        let tracks = vec![t("a", "mp3"), t("x", ""), t("b", "mp3"), Track { no_keep: true, ..t("x", "") }];
        let items: Vec<TrackItem> = tracks.iter().enumerate().map(|(i, x)| row(x, i)).collect();
        // scrolled: the window starts at the second row
        let rows = Rc::new(VecModel::from(items[1..].to_vec()));
        let plays = Plays { queue: tracks.clone(), ..Default::default() };
        let mut l = List { tracks, rows: Some(rows.clone()), all: Some(items), start: 1, plays: Some(plays), ..Default::default() };
        l.land(&t("x", "mp3"), true, false, false);
        // a plain video of the same id stays one
        let want = ["a/mp3/320", "x/mp3/320", "b/mp3/320", "x/preview"];
        assert_eq!(keys(&l.tracks), want);
        assert_eq!(keys(&l.plays.as_ref().unwrap().queue), want);
        for r in [l.all.as_ref().unwrap()[1].clone(), rows.row_data(0).unwrap()] {
            assert_eq!((r.pos, r.key.as_str(), r.remote, r.liked, r.dl, r.sub.as_str()), (1, "x/mp3/320", false, true, 0, "as it was"));
        }
        assert!(rows.row_data(2).unwrap().remote && !rows.row_data(1).unwrap().liked);
        // it plays from the same place
        assert_eq!(l.queue_from(1).map(|(q, at)| key(&q[at])).as_deref(), Some("x/mp3/320"));
    }

    #[test]
    fn a_selection_lives_through_scrolling() {
        let tracks: Vec<Track> = (0..200).map(|i| t(&i.to_string(), "mp3")).collect();
        let items: Vec<TrackItem> = tracks.iter().enumerate().map(|(i, x)| row(x, i)).collect();
        let rows = Rc::new(VecModel::from(items[..WINDOW].to_vec()));
        let mut l = List { tracks, rows: Some(rows.clone()), all: Some(items), ..Default::default() };
        let shown = |rows: &VecModel<TrackItem>| rows.iter().filter(|r| r.selected).map(|r| r.pos).collect::<Vec<_>>();
        // the second one is out of the window
        l.mark(&|k| k == "3/mp3/320" || k == "150/mp3/320");
        assert_eq!(shown(&rows), [3]);
        l.slide(150);
        assert_eq!(shown(&rows), [150]);
        l.mark(&|k| k == "3/mp3/320");
        assert!(shown(&rows).is_empty());
        l.slide(0);
        assert_eq!(shown(&rows), [3]);
    }

    #[test]
    fn only_the_rows_a_list_shows_are_for_selecting() {
        // an album's: what comes after is the other list's
        let tracks = vec![t("a", "mp3"), t("b", "mp3"), t("x", "")];
        let items: Vec<TrackItem> = tracks[..2].iter().enumerate().map(|(i, x)| row(x, i)).collect();
        let mut l = List { tracks, rows: Some(Rc::new(VecModel::from(items.clone()))), ..Default::default() };
        assert_eq!(keys(l.shown()), ["a/mp3/320", "b/mp3/320"]);
        l.all = Some(items[..1].to_vec());
        assert_eq!(keys(l.shown()), ["a/mp3/320"]);
        // cards, or a page still loading
        assert!(List { tracks: vec![t("a", "mp3")], ..Default::default() }.shown().is_empty());
    }

    #[test]
    fn a_recommendation_that_landed_keeps_how_adding_it_goes() {
        let tracks = vec![t("x", "")];
        let rows = Rc::new(VecModel::from(vec![row(&tracks[0], 0)]));
        let mut l = List { tracks, rows: Some(rows.clone()), ..Default::default() };
        l.land(&t("x", "mp3"), false, false, true);
        let r = rows.row_data(0).unwrap();
        assert_eq!((r.dl, r.remote), (2, false));
        assert!(l.tracks[0].playable());
    }

    #[test]
    fn a_card_that_landed_is_a_song_card() {
        let tracks = vec![t("a", "mp3"), t("x", "")];
        let card = |x: &Track| CardItem { kind: if x.playable() { "track" } else { "remote" }.into(), key: key(x).into(), dl: 1, ..Default::default() };
        let cards = Rc::new(VecModel::from(vec![CardItem::default(), card(&tracks[0]), card(&tracks[1])]));
        let targets = vec![Target::Liked, Target::Track(0), Target::Track(1)];
        let mut l = List { tracks, targets, cards: Some(cards.clone()), ..Default::default() };
        l.land(&t("x", "mp3"), false, false, false);
        let c = cards.row_data(2).unwrap();
        assert_eq!((c.kind.as_str(), c.key.as_str(), c.dl), ("track", "x/mp3/320", 0));
        assert_eq!(cards.row_data(1).unwrap().dl, 1);
    }
}
