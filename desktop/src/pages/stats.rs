//! Your stats: minutes listened over a calendar period against the one
//! before it, with the artists, songs, albums and genres behind them.

use crate::app::{App, Route};
use crate::lists::Target;
use crate::model::{Stats, Track};
use crate::*;
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};
use std::rc::Rc;

#[derive(Default)]
pub struct StatsState {
    period: String,
    offset: i64,
    gen: u64,
    data: Option<Stats>,
    failed: bool,
}

use crate::fmt::{MONTHS_EN, MONTHS_ES};
const MONTHS_SHORT_ES: [&str; 12] = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sept", "oct", "nov", "dic"];
const MONTHS_SHORT_EN: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS_ES: [&str; 7] = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
const DAYS_EN: [&str; 7] = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const DAYS_SHORT_ES: [&str; 7] = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"];
const DAYS_SHORT_EN: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/// A calendar day ("2026-12-08"): year, month (1-12), day and weekday (0 = Monday).
fn ymd(iso: &str) -> Option<(i64, usize, i64, usize)> {
    let mut p = iso.get(..10)?.split('-');
    let (y, m, d) = (p.next()?.parse().ok()?, p.next()?.parse::<usize>().ok()?, p.next()?.parse().ok()?);
    let days = fmt::epoch(&format!("{}T12:00:00", &iso[..10]))?.div_euclid(86400);
    // 1970-01-01 was a Thursday
    Some((y, m.clamp(1, 12), d, (days + 3).rem_euclid(7) as usize))
}

/// The day before `iso`.
fn day_before(iso: &str) -> String {
    let Some(t) = fmt::epoch(&format!("{}T12:00:00", iso.get(..10).unwrap_or(iso))) else { return iso.to_string() };
    let days = t.div_euclid(86400) - 1;
    // civil from days (Howard Hinnant)
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

struct Dates<'a> {
    en: bool,
    _lang: &'a str,
}

impl Dates<'_> {
    fn month(&self, m: usize) -> &'static str {
        if self.en { MONTHS_EN[m - 1] } else { MONTHS_ES[m - 1] }
    }
    fn month_year(&self, iso: &str) -> String {
        let Some((y, m, ..)) = ymd(iso) else { return iso.into() };
        if self.en { format!("{} {y}", self.month(m)) } else { format!("{} de {y}", self.month(m)) }
    }
    fn day_month(&self, iso: &str) -> String {
        let Some((_, m, d, _)) = ymd(iso) else { return iso.into() };
        if self.en { format!("{} {d}", MONTHS_SHORT_EN[m - 1]) } else { format!("{d} {}", MONTHS_SHORT_ES[m - 1]) }
    }
    fn full(&self, iso: &str) -> String {
        let Some((y, m, d, _)) = ymd(iso) else { return iso.into() };
        if self.en { format!("{} {d}, {y}", self.month(m)) } else { format!("{d} de {} de {y}", self.month(m)) }
    }
    fn weekday(&self, i: usize) -> &'static str {
        if self.en { DAYS_EN[i] } else { DAYS_ES[i] }
    }
    fn weekday_short(&self, i: usize) -> &'static str {
        if self.en { DAYS_SHORT_EN[i] } else { DAYS_SHORT_ES[i] }
    }
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

fn bars(items: Vec<(f64, String, String, String)>) -> ModelRc<BarItem> {
    let max = items.iter().map(|b| b.0).fold(1.0_f64, f64::max);
    let v: Vec<BarItem> = items
        .into_iter()
        .map(|(value, label, reading, tick)| BarItem {
            height: if value > 0.0 { (value / max).max(0.02) as f32 } else { 0.0 },
            label: label.into(),
            reading: reading.into(),
            tick: tick.into(),
        })
        .collect();
    ModelRc::new(VecModel::from(v))
}

impl App {
    pub fn wire_stats(self: &Rc<Self>, ui: &AppWindow) {
        let g = ui.global::<St>();
        let weak = Rc::downgrade(self);
        g.on_pick_period(move |p| {
            if let Some(app) = weak.upgrade() {
                {
                    let mut s = app.stats.borrow_mut();
                    s.period = p.to_string();
                    s.offset = 0;
                }
                app.stats_fetch();
            }
        });
        let weak = Rc::downgrade(self);
        g.on_step(move |d| {
            if let Some(app) = weak.upgrade() {
                {
                    let mut s = app.stats.borrow_mut();
                    s.offset = (s.offset + d as i64).max(0);
                }
                app.stats_fetch();
            }
        });
        let weak = Rc::downgrade(self);
        g.on_open_genre(move |i| {
            let Some(app) = weak.upgrade() else { return };
            let slug = app.stats.borrow().data.as_ref().and_then(|s| s.top_genres.get(i as usize)).map(|g| g.slug.clone());
            if let Some(slug) = slug {
                app.go("explore", &slug);
            }
        });
    }

    pub fn load_stats(self: &Rc<Self>) {
        if self.stats.borrow().period.is_empty() {
            self.stats.borrow_mut().period = "month".into();
        }
        self.stats_fetch();
    }

    fn stats_fetch(self: &Rc<Self>) {
        let (period, offset, gen) = {
            let mut s = self.stats.borrow_mut();
            s.gen += 1;
            (s.period.clone(), s.offset, s.gen)
        };
        self.ui().global::<St>().set_period(period.clone().into());
        let api = self.api();
        self.fetch(async move { api.stats(&period, offset).await }, move |app, r| {
            if app.stats.borrow().gen != gen {
                return;
            }
            {
                let mut s = app.stats.borrow_mut();
                match r {
                    Ok(d) => {
                        s.data = Some(d);
                        s.failed = false;
                    }
                    Err(_) => s.failed = true,
                }
            }
            app.stats_render();
        });
    }

    fn stats_render(self: &Rc<Self>) {
        let ui = self.ui();
        let g = ui.global::<St>();
        let lang = self.lang();
        let dates = Dates { en: lang == "en", _lang: &lang };
        let st = self.stats.borrow();
        g.set_period(st.period.clone().into());
        let Some(s) = st.data.clone() else {
            g.set_loading(!st.failed);
            g.set_error(st.failed);
            return;
        };
        drop(st);
        g.set_loading(false);
        g.set_error(false);
        g.set_empty(!s.has_listens);
        if !s.has_listens {
            return;
        }
        let num = |n: f64| fmt::number(&lang, n.round() as i64);
        let min = |n: f64| self.tp("stats.min", &[("n", &num(n))]);

        let title = match s.period.as_str() {
            "month" => dates.month_year(&s.start),
            "year" => s.start.get(..4).unwrap_or_default().to_string(),
            "all" => self.tp("stats.since", &[("date", &dates.month_year(&s.start))]),
            _ => format!("{} – {}", dates.day_month(&s.start), dates.day_month(&day_before(&s.end))),
        };
        g.set_title(capitalize(&title).into());
        g.set_can_prev(s.has_previous);
        g.set_can_next(s.has_next);
        g.set_minutes(num(s.totals.minutes).into());

        let prev_name = match s.period.as_str() {
            "month" => ymd(&s.start).map(|(_, m, ..)| dates.month(if m == 1 { 12 } else { m - 1 }).to_string()).unwrap_or_default(),
            "year" => s.start.get(..4).and_then(|y| y.parse::<i64>().ok()).map(|y| (y - 1).to_string()).unwrap_or_default(),
            _ => self.t("stats.prevWeek"),
        };
        let (mut delta, mut delta_text, mut delta_none, mut up) = (String::new(), String::new(), String::new(), true);
        if let Some(p) = &s.previous {
            if p.minutes == 0.0 {
                delta_none = self.tp("stats.vsNone", &[("prev", &prev_name)]);
            } else {
                let pct = ((s.totals.minutes - p.minutes) / p.minutes * 100.0).round() as i64;
                let sign = if pct > 0 { "+" } else if pct < 0 { "−" } else { "±" };
                up = pct >= 0;
                delta = format!("{sign}{}", fmt::percent(&lang, fmt::number(&lang, pct.abs())));
                delta_text = self.tp(if p.partial { "stats.vsPartial" } else { "stats.vs" }, &[("prev", &prev_name)]);
            }
        }
        g.set_delta(delta.into());
        g.set_delta_text(delta_text.into());
        g.set_delta_none(delta_none.into());
        g.set_delta_up(up);
        let readings = [
            (self.t("stats.listens"), s.totals.listens),
            (self.t("stats.songs"), s.totals.tracks),
            (self.t("stats.artists"), s.totals.artists),
            (self.t("stats.days"), s.totals.days),
        ]
        .into_iter()
        .map(|(label, v)| Reading { value: fmt::number(&lang, v).into(), label: label.into() })
        .collect::<Vec<_>>();
        g.set_readings(ModelRc::new(VecModel::from(readings)));
        g.set_estimated(if s.estimated_until.is_empty() { String::new() } else { self.tp("stats.estimated", &[("date", &dates.full(&s.estimated_until))]) }.into());
        g.set_empty_period(s.totals.minutes == 0.0);

        // the timeline, by day, month or year
        let n = s.timeline.len();
        let timeline: Vec<(f64, String, String, String)> = s
            .timeline
            .iter()
            .enumerate()
            .map(|(i, b)| match s.unit.as_str() {
                "day" => {
                    let tick = match ymd(&b.bucket) {
                        Some((.., wd)) if n <= 7 => dates.weekday_short(wd).to_string(),
                        Some((_, _, d, _)) if i == 0 || (i + 1) % 5 == 0 => d.to_string(),
                        _ => String::new(),
                    };
                    (b.minutes, dates.day_month(&b.bucket), min(b.minutes), tick)
                }
                "month" => {
                    let iso = format!("{}-01", b.bucket);
                    let tick = ymd(&iso).map(|(_, m, ..)| dates.month(m).chars().next().unwrap_or(' ').to_uppercase().to_string()).unwrap_or_default();
                    (b.minutes, dates.month_year(&iso), min(b.minutes), tick)
                }
                _ => (b.minutes, b.bucket.clone(), min(b.minutes), b.bucket.clone()),
            })
            .collect();
        g.set_timeline(bars(timeline));

        let from = Some(Route { page: "stats".into(), arg: String::new() });
        let artists: Vec<(CardItem, Target)> = s.top_artists.iter().map(|a| (self.artist_card(&a.artist, min(a.minutes)), Target::Artist(a.artist.clone()))).collect();
        self.want_artist_photos(s.top_artists.iter().map(|a| a.artist.clone()).collect());
        g.set_artists(self.set_cards("stats.artists", vec![], artists, String::new(), None));

        let top_items: Vec<TrackItem> = s
            .top_tracks
            .iter()
            .map(|t| {
                let mut it = self.track_item(t, true);
                it.trail = min(t.minutes.unwrap_or(0.0)).into();
                it
            })
            .collect();
        g.set_top(self.set_rows("stats.top", s.top_tracks.clone(), top_items, self.t("stats.topSongs"), from.clone()));

        let albums: Vec<(CardItem, Target)> = s
            .top_albums
            .iter()
            .map(|a| {
                let sub = [a.artist.clone(), min(a.minutes)].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ");
                let card = CardItem {
                    kind: "album".into(),
                    id: a.album.clone().into(),
                    title: a.album.clone().into(),
                    sub: sub.into(),
                    cover: a.thumbnail_url.clone().into(),
                    playable: false,
                    ..Default::default()
                };
                (card, Target::LocalAlbum { title: a.album.clone(), artist: a.artist.clone(), first: 0, len: 0 })
            })
            .collect();
        g.set_albums(self.set_cards("stats.albums", vec![], albums, String::new(), None));

        let genres: Vec<GenreItem> = s
            .top_genres
            .iter()
            .map(|x| GenreItem {
                title: if dates.en { x.title_en.clone() } else { x.title.clone() }.into(),
                share: x.share as f32,
                pct: fmt::percent(&lang, (x.share * 100.0).round() as i64).into(),
            })
            .collect();
        g.set_genres(ModelRc::new(VecModel::from(genres)));

        match s.discoveries.as_ref().filter(|d| d.artist_count > 0 || d.track_count > 0) {
            Some(d) => {
                g.set_disc_note(
                    format!("{} · {}", self.tp("stats.newArtists", &[("n", &d.artist_count.to_string())]), self.tp("stats.newSongs", &[("n", &d.track_count.to_string())])).into(),
                );
                let cards: Vec<(CardItem, Target)> = d.artists.iter().map(|a| (self.artist_card(&a.artist, min(a.minutes)), Target::Artist(a.artist.clone()))).collect();
                self.want_artist_photos(d.artists.iter().map(|a| a.artist.clone()).collect());
                g.set_disc_artists(self.set_cards("stats.disc-artists", vec![], cards, String::new(), None));
                let items: Vec<TrackItem> = d.tracks.iter().map(|t: &Track| self.track_item(t, true)).collect();
                g.set_disc(self.set_rows("stats.disc", d.tracks.clone(), items, self.t("stats.discoveries"), from.clone()));
            }
            None => {
                g.set_disc_note(SharedString::default());
                g.set_disc_artists(ModelRc::default());
                g.set_disc(ModelRc::default());
            }
        }

        let hours: Vec<(f64, String, String, String)> =
            s.clock.hours.iter().enumerate().map(|(h, m)| (*m, format!("{h}:00"), min(*m), if h % 6 == 0 { h.to_string() } else { String::new() })).collect();
        g.set_hours(bars(hours));
        let weekdays: Vec<(f64, String, String, String)> = s
            .clock
            .weekdays
            .iter()
            .enumerate()
            .map(|(i, m)| (*m, dates.weekday(i % 7).to_string(), min(*m), dates.weekday_short(i % 7).to_string()))
            .collect();
        g.set_weekdays(bars(weekdays));
    }
}
