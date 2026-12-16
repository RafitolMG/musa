//! Home (pages/HomePage.tsx): greeting, quick tiles, shelves and activity.

use crate::app::{App, Route};
use crate::lists::{strings, Target};
use crate::model::DailyMix;
use crate::*;
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};
use std::rc::Rc;

/// Names per request, the server's cap.
const PHOTO_BATCH: usize = 60;
/// Asks per name while the server still looks it up.
const PHOTO_TRIES: u32 = 6;

fn greeting_key() -> &'static str {
    let h = crate::fmt::local_hour();
    if (6..13).contains(&h) {
        "home.morning"
    } else if (13..21).contains(&h) {
        "home.afternoon"
    } else {
        "home.evening"
    }
}

/// The equalizer under a daily mix's art: 14 bars from 5 to 16 px, always
/// the same for the same mix and the same as the web's (FNV-1a of its id,
/// then xorshift).
pub fn mix_bars(id: &str) -> Vec<i32> {
    let mut h = id.encode_utf16().fold(0x811c_9dc5_u32, |h, c| (h ^ c as u32).wrapping_mul(0x0100_0193));
    (0..14)
        .map(|_| {
            h ^= h << 13;
            h ^= h >> 17;
            h ^= h << 5;
            5 + (h % 12) as i32
        })
        .collect()
}

impl App {
    /// The server names mixes in English; the fixed kinds get the UI's words.
    pub fn mix_text(&self, m: &DailyMix) -> (String, String) {
        match m.kind.as_str() {
            "on_repeat" => (self.t("mix.onRepeat"), self.t("mix.onRepeatSub")),
            "deep_cuts" => (self.t("mix.deepCuts"), self.t("mix.deepCutsSub")),
            "rediscover" => (self.t("mix.rediscover"), self.t("mix.rediscoverSub")),
            "discovery" => (self.t("mix.discovery"), self.t("mix.discoverySub")),
            "cluster" => {
                let n: String = m.title.chars().rev().take_while(char::is_ascii_digit).collect::<Vec<_>>().into_iter().rev().collect();
                let title = if n.is_empty() { m.title.clone() } else { self.tp("mix.daily", &[("n", &n)]) };
                (title, m.subtitle.clone())
            }
            _ => (m.title.clone(), m.subtitle.clone()),
        }
    }

    pub fn mix_card(&self, m: &DailyMix) -> CardItem {
        let (title, sub) = self.mix_text(m);
        let covers: Vec<String> = if m.cover_urls.is_empty() { m.tracks.iter().map(|t| t.thumbnail_url.clone()).collect() } else { m.cover_urls.clone() };
        CardItem {
            kind: "mix".into(),
            id: m.id.clone().into(),
            title: title.clone().into(),
            sub: sub.into(),
            cover: SharedString::default(),
            covers: strings(&covers),
            label: title.into(),
            accent: match m.accent.as_str() { "hot" => 1, "cool" => 2, _ => 3 },
            bars: ModelRc::new(VecModel::from(mix_bars(&m.id))),
            key: SharedString::default(),
            playable: true,
            dl: 0,
            pct: 0,
            private: false,
        }
    }

    pub fn artist_card(&self, name: &str, sub: String) -> CardItem {
        let photo = self.artist_photos.borrow().get(name).cloned().flatten().unwrap_or_default();
        CardItem {
            kind: "artist".into(),
            id: name.into(),
            title: name.into(),
            sub: sub.into(),
            cover: photo.into(),
            covers: ModelRc::default(),
            label: name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default().into(),
            accent: 0,
            bars: ModelRc::default(),
            key: SharedString::default(),
            playable: false,
            dl: 0,
            pct: 0,
            private: false,
        }
    }

    pub fn load_home(self: &Rc<Self>, roll_mixes: bool, roll_suggestions: bool) {
        let ui = self.ui();
        let g = ui.global::<HomeState>();
        g.set_greeting(self.t(greeting_key()).into());
        g.set_name(ui.global::<Session>().get_first_name());
        let home = Some(Route { page: "home".into(), arg: String::new() });

        if !roll_mixes && !roll_suggestions {
            let api = self.api();
            self.fetch(async move { api.recent(20).await }, {
                let home = home.clone();
                move |app, r| {
                    let ui = app.ui();
                    let g = ui.global::<HomeState>();
                    app.home_failed(0, r.is_err());
                    match r {
                        Ok(r) => {
                            let cards = r.items.iter().enumerate().map(|(i, t)| (app.track_card(t, None), Target::Track(i))).collect();
                            g.set_recent(app.set_cards("home.recent", r.items.clone(), cards, app.t("home.recent"), home));
                            app.home_is_new();
                        }
                        Err(e) => app.api_error(&e),
                    }
                }
            });

            let api = self.api();
            self.fetch(async move { api.stats("days", 0).await }, {
                move |app, r| {
                    let Ok(s) = r else { return };
                    let ui = app.ui();
                    let g = ui.global::<HomeState>();
                    let lang = app.lang();
                    let artists: Vec<_> = s
                        .top_artists
                        .iter()
                        .map(|a| {
                            let sub = app.tp("stats.min", &[("n", &fmt::number(&lang, a.minutes.round() as i64))]);
                            (app.artist_card(&a.artist, sub), Target::Artist(a.artist.clone()))
                        })
                        .collect();
                    let names: Vec<String> = s.top_artists.iter().map(|a| a.artist.clone()).collect();
                    g.set_artists(app.set_cards("home.artists", vec![], artists, String::new(), None));
                    app.want_artist_photos(names);
                    let top = s.top_tracks.iter().enumerate().map(|(i, t)| (app.track_card(t, None), Target::Track(i))).collect();
                    g.set_top(app.set_cards("home.top", s.top_tracks.clone(), top, app.t("home.top"), Some(Route { page: "stats".into(), arg: String::new() })));
                    *app.home_listens.borrow_mut() = s.totals.listens;
                    app.home_is_new();
                }
            });

            let api = self.api();
            self.fetch(async move { api.explore().await }, move |app, r| {
                let Ok(x) = r else { return };
                app.set_explore(x);
            });

            let api = self.api();
            self.fetch(async move { api.activity(12).await }, {
                let home = home.clone();
                move |app, r| {
                    let Ok(r) = r else { return };
                    let lang = app.lang();
                    let items = r
                        .items
                        .iter()
                        .map(|t| {
                            let mut it = app.track_item(t, false);
                            let who = if t.username.is_empty() { String::new() } else { app.tp("home.activityBy", &[("user", &t.username)]) };
                            it.sub2 = format!(" · {who} {}", fmt::relative(&lang, &t.added_at)).into();
                            it
                        })
                        .collect();
                    let ui = app.ui();
                    ui.global::<HomeState>().set_activity(app.set_rows("home.activity", r.items, items, app.t("home.activity"), home));
                }
            });
        }

        if !roll_suggestions {
            let roll = if roll_mixes { self.mix_roll.get() + 1 } else { self.mix_roll.get() };
            self.mix_roll.set(roll);
            g.set_mixes_busy(true);
            let api = self.api();
            self.fetch(async move { api.daily_mixes(roll).await }, move |app, r| {
                let ui = app.ui();
                let g = ui.global::<HomeState>();
                g.set_mixes_busy(false);
                g.set_mixes_loading(false);
                app.home_failed(1, r.is_err());
                match r {
                    Ok(m) => {
                        g.set_personalized(m.personalized);
                        let cards = m.mixes.iter().map(|x| (app.mix_card(x), Target::Mix(x.clone()))).collect();
                        g.set_mixes(app.set_cards("home.mixes", vec![], cards, String::new(), None));
                        *app.mixes.borrow_mut() = m.mixes;
                        app.home_quick();
                    }
                    Err(e) => app.api_error(&e),
                }
            });
        }

        if !roll_mixes {
            let roll = if roll_suggestions { self.suggest_roll.get() + 1 } else { self.suggest_roll.get() };
            self.suggest_roll.set(roll);
            g.set_suggestions_busy(true);
            let api = self.api();
            self.fetch(async move { api.suggestions(18, roll).await }, move |app, r| {
                let ui = app.ui();
                let g = ui.global::<HomeState>();
                g.set_suggestions_busy(false);
                g.set_suggestions_loading(false);
                if let Ok(s) = r {
                    let cards = s.external.iter().enumerate().map(|(i, t)| (app.track_card(t, None), Target::Track(i))).collect();
                    g.set_suggestions(app.set_cards("home.suggestions", s.external.clone(), cards, app.t("home.suggestions"), None));
                }
            });
        }
        self.home_quick();
    }

    /// Liked, the five most recent of your playlists, then mixes up to 8 tiles.
    /// The notice of a part that didn't load, from how each part went last.
    fn home_failed(&self, part: usize, failed: bool) {
        let mut parts = self.home_failed.get();
        parts[part] = failed;
        self.home_failed.set(parts);
        self.ui().global::<HomeState>().set_some_failed(parts.iter().any(|f| *f));
    }

    pub fn home_quick(self: &Rc<Self>) {
        let mut tiles: Vec<(CardItem, Target)> = vec![];
        tiles.push((
            CardItem { kind: "liked".into(), title: self.t("playlist.liked").into(), ..Default::default() },
            Target::Liked,
        ));
        let mut mine: Vec<_> = self.playlists.borrow().iter().filter(|p| p.is_owner).cloned().collect();
        mine.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        for p in mine.iter().take(5) {
            let card = CardItem {
                kind: "playlist".into(),
                id: p.id.clone().into(),
                title: p.name.clone().into(),
                cover: p.cover_url.clone().into(),
                covers: strings(&p.cover_urls),
                ..Default::default()
            };
            tiles.push((card, Target::Playlist(p.id.clone())));
        }
        let room = 7usize.saturating_sub(mine.len().min(5));
        for m in self.mixes.borrow().iter().take(room) {
            let (title, _) = self.mix_text(m);
            let art = m.cover_urls.first().cloned().or_else(|| m.tracks.first().map(|t| t.thumbnail_url.clone())).unwrap_or_default();
            let card = CardItem { kind: "mix".into(), id: m.id.clone().into(), title: title.into(), cover: art.into(), ..Default::default() };
            tiles.push((card, Target::Mix(m.clone())));
        }
        let ui = self.ui();
        ui.global::<HomeState>().set_quick(self.set_cards("home.quick", vec![], tiles, String::new(), None));
        self.home_is_new();
    }

    fn home_is_new(&self) {
        let ui = self.ui();
        let g = ui.global::<HomeState>();
        let recent_empty = self.lists.borrow().get("home.recent").map(|l| l.tracks.is_empty()).unwrap_or(false);
        let mine = self.playlists.borrow().iter().filter(|p| p.is_owner).count();
        g.set_is_new(recent_empty && *self.home_listens.borrow() == 0 && mine == 0);
    }

    pub fn set_explore(self: &Rc<Self>, x: model::ExploreOverview) {
        let ui = self.ui();
        let lang = self.lang();
        let yours: Vec<_> = x.yours.iter().filter_map(|s| x.genres.iter().find(|g| &g.slug == s)).cloned().collect();
        let cards = yours
            .iter()
            .enumerate()
            .map(|(i, g)| {
                let title = if lang == "en" && !g.title_en.is_empty() { g.title_en.clone() } else { g.title.clone() };
                let card = CardItem {
                    kind: "genre".into(),
                    id: g.slug.clone().into(),
                    title: if g.artists.is_empty() { title.clone() } else { g.artists.join(", ") }.into(),
                    sub: self.tp("explore.mine", &[("n", &g.mine.to_string())]).into(),
                    covers: strings(&g.covers),
                    label: title.into(),
                    accent: [1, 2, 3][i % 3],
                    ..Default::default()
                };
                (card, Target::Genre(g.slug.clone()))
            })
            .collect();
        ui.global::<HomeState>().set_genres(self.set_cards("home.genres", vec![], cards, String::new(), None));
        let pending = x.pending > 0;
        *self.explore.borrow_mut() = Some(x);
        if self.current().page == "search" {
            self.search_browse();
        }
        // YouTube Music pages still loading upstream: ask again shortly.
        if pending {
            let app = Rc::downgrade(self);
            slint::Timer::single_shot(std::time::Duration::from_millis(2500), move || {
                let Some(app) = app.upgrade() else { return };
                let api = app.api();
                app.fetch(async move { api.explore().await }, |app, r| {
                    if let Ok(x) = r {
                        app.set_explore(x);
                    }
                });
            });
        }
    }

    /// Artist photos by name, in batches the server takes, each name asked
    /// again a few times while the server looks it up (as the web does).
    pub fn want_artist_photos(self: &Rc<Self>, names: Vec<String>) {
        let missing: Vec<String> = {
            let photos = self.artist_photos.borrow();
            let mut asking = self.photos_asking.borrow_mut();
            names.into_iter().filter(|n| !photos.contains_key(n) && asking.insert(n.clone())).collect()
        };
        for batch in missing.chunks(PHOTO_BATCH) {
            let api = self.api();
            let names = batch.to_vec();
            let ask = names.clone();
            self.fetch(async move { api.artist_images(&ask).await }, move |app, r| {
                {
                    let mut asking = app.photos_asking.borrow_mut();
                    for n in &names {
                        asking.remove(n);
                    }
                }
                let Ok(r) = r else { return };
                let mut again = vec![];
                {
                    let mut photos = app.artist_photos.borrow_mut();
                    for (name, url) in r.images {
                        photos.insert(name, url);
                    }
                    let mut tries = app.photo_tries.borrow_mut();
                    for name in r.pending {
                        let n = tries.entry(name.clone()).or_insert(0);
                        *n += 1;
                        if *n < PHOTO_TRIES {
                            again.push(name);
                        } else {
                            photos.insert(name, None);
                        }
                    }
                }
                app.refresh_artist_photos();
                if !again.is_empty() {
                    let weak = Rc::downgrade(app);
                    slint::Timer::single_shot(std::time::Duration::from_millis(2500), move || {
                        if let Some(app) = weak.upgrade() {
                            app.want_artist_photos(again);
                        }
                    });
                }
            });
        }
    }

    /// Put arrived photos on every artist card on screen, the search's top
    /// result and the artist page.
    fn refresh_artist_photos(&self) {
        use slint::Model;
        let photos = self.artist_photos.borrow();
        let photo = |name: &str| photos.get(name).cloned().flatten();
        for list in self.lists.borrow().values() {
            let Some(cards) = &list.cards else { continue };
            for i in 0..cards.row_count() {
                let mut c = cards.row_data(i).unwrap();
                if c.kind == "artist" && c.cover.is_empty() {
                    if let Some(url) = photo(c.id.as_str()) {
                        c.cover = url.into();
                        cards.set_row_data(i, c);
                    }
                }
            }
        }
        let ui = self.ui();
        let srch = ui.global::<Srch>();
        let mut top = srch.get_top();
        if top.kind == "artist" && top.cover.is_empty() {
            if let Some(url) = photo(top.id.as_str()) {
                top.cover = url.into();
                srch.set_top(top);
            }
        }
        let shown = self.coll.borrow().artist.as_ref().map(|a| a.name.clone());
        if let Some(url) = shown.and_then(|name| photo(&name)) {
            let coll = ui.global::<Coll>();
            let mut art = coll.get_art();
            if art.kind == "artist" && art.cover.is_empty() {
                art.cover = url.into();
                coll.set_art(art);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::mix_bars;

    #[test]
    fn mix_bars_are_steady_and_in_range() {
        let a = mix_bars("daily-3");
        assert_eq!(a.len(), 14);
        assert!(a.iter().all(|h| (5..=16).contains(h)));
        assert_eq!(a, mix_bars("daily-3"));
        assert_ne!(a, mix_bars("daily-4"));
    }
}
