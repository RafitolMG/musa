//! Artwork cache behind the `Covers` global. A cover is fetched, cropped
//! square and scaled to the size it's drawn at once, then kept decoded; the
//! least recently used go when the cache passes its budget.
//!
//! Only covers on screen ask (`get` runs as they're drawn, and again each time
//! `Covers.rev` moves), so the queue serves the newest asks first and forgets
//! the ones that stopped asking: a page left behind doesn't hold up the next.
//! Each image is downloaded once for all the sizes that want it.

use crate::api::Api;
use slint::{Image, Rgba8Pixel, SharedPixelBuffer};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Decoded covers kept. A 768 px slot holds a 720×720 frame, 2 MB: the
/// six-column grid filling a 4K screen at 1.6 shows 24 of them, 48 MB, so
/// this leaves as much again for what just scrolled away.
const BUDGET: usize = 96 * 1024 * 1024;
/// Sizes covers are made at. `HQ` is all the 480×360 still has: a slot up to
/// it never needs the big frame (a collage tile in a 4K grid is about 260 px).
const BUCKETS: [u32; 9] = [64, 96, 128, 192, 256, HQ, 384, 512, 768];
/// Downloads at once.
const PARALLEL: usize = 8;
/// Asks this close together count as the same frame, served top to bottom.
const FRAME: Duration = Duration::from_millis(200);
/// Not asked for in this long: off screen, out of the queue.
const STALE: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_secs(20);
/// A cover that failed is tried again after this, if it's still on screen.
const RETRY: Duration = Duration::from_secs(60);
/// Downloaded images kept to make other sizes from.
const ORIGINALS: usize = 24;
/// A video frame asked for whole (`Cover.wide`), not cropped square. A
/// fragment: never sent with the URL.
const WIDE: &str = "#16x9";
/// YT Music art bigger than 544 px is made on request, and a burst of those
/// gets a 429 from Google; only the now-playing view wants it. After one
/// fails, the 544 for this long.
const BIG: u32 = 768;
const BIG_REST: Duration = Duration::from_secs(600);
/// Rows of picture in the 480×360 still: a square slot bigger than this
/// takes the 1280×720 one.
const HQ: u32 = 270;

type Key = (String, u32);

#[derive(Clone)]
pub struct Covers(Rc<Inner>);

struct Inner {
    api: RefCell<Api>,
    scale: Cell<f32>,
    /// image, bytes, tick it was last asked for
    map: RefCell<HashMap<Key, (Image, usize, u64)>>,
    /// waiting for a slot: when and at which tick it was last asked for
    queue: RefCell<HashMap<Key, (Instant, u64)>>,
    /// downloading: tick it was last asked for
    running: RefCell<HashMap<Key, u64>>,
    failed: RefCell<HashMap<Key, Instant>>,
    /// Downloads on their way by source URL, with the sizes waiting for each.
    fetching: RefCell<HashMap<String, Vec<(Key, bool)>>>,
    originals: RefCell<VecDeque<(String, Arc<Vec<u8>>)>>,
    big_rest: Cell<Option<Instant>>,
    /// maxresdefault URLs the video doesn't have: the 480 one for them.
    no_maxres: RefCell<std::collections::HashSet<String>>,
    bytes: Cell<usize>,
    clock: Cell<u64>,
    start: Instant,
    rev_pending: Cell<bool>,
    on_rev: RefCell<Option<Box<dyn Fn()>>>,
}

/// The same YT Music art at `size` px (`=w1080-h1080` in its URL).
fn sized(url: &str, size: u32) -> Option<String> {
    if !url.contains("googleusercontent.com/") {
        return None;
    }
    let at = url.find("=w")?;
    let rest = &url[at + 2..];
    let w = rest.bytes().take_while(u8::is_ascii_digit).count();
    let rest = rest[w..].strip_prefix("-h").filter(|_| w > 0)?;
    let h = rest.bytes().take_while(u8::is_ascii_digit).count();
    (h > 0).then(|| format!("{}=w{size}-h{size}{}", &url[..at], &rest[h..]))
}

/// YT Music art at the size Google keeps ready; other URLs as they are.
pub fn small(url: &str) -> String {
    sized(url, 544).unwrap_or_else(|| url.to_string())
}

/// i.ytimg.com frames are 16:9; slots are square. Small ones take the
/// bar-free 320×180 frame, bigger ones the 480×360 one (letterboxed: its 16:9
/// picture is the middle 270 rows), and past those 270 px the 1280×720 one,
/// whose middle 720×720 is the art, where the video has one (`maxres`). A
/// whole frame (`wide`, `px` across) takes the 320 one up to its width, and
/// the 1280×720 one drawn big. YT Music art comes at 544 px but where it's
/// drawn bigger. Anything else passes through.
fn source(url: &str, px: u32, big: bool, wide: bool, maxres: bool) -> (String, bool) {
    if !(big && px >= BIG) {
        if let Some(s) = sized(url, 544) {
            return (s, false);
        }
    }
    let rest = url.split_once("i.ytimg.com/vi/").or_else(|| url.split_once("i.ytimg.com/vi_webp/")).map(|(_, r)| r);
    if let Some(rest) = rest {
        if let Some(id) = rest.split('/').next() {
            return if px <= if wide { 320 } else { 192 } {
                (format!("https://i.ytimg.com/vi/{id}/mqdefault.jpg"), false)
            } else if maxres && if wide { px >= BIG } else { px > HQ } {
                (format!("https://i.ytimg.com/vi/{id}/maxresdefault.jpg"), false)
            } else {
                (format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg"), true)
            };
        }
    }
    (url.to_string(), false)
}

/// i.ytimg.com answers a size the video doesn't have with a 404 and a grey
/// 120×90 still. Should that still ever come with a 200, it isn't the frame
/// either, and neither is something that won't read as an image.
fn no_frame(src: &str, bytes: &[u8]) -> bool {
    if !src.ends_with("/maxresdefault.jpg") {
        return false;
    }
    let size = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().ok().and_then(|r| r.into_dimensions().ok());
    !size.is_some_and(|(w, _)| w > 120)
}

/// Physical px a cover drawn `logical` px across is made at.
fn bucket(logical: i32, scale: f32) -> u32 {
    if logical == 0 {
        return 0;
    }
    let want = (logical.max(16) as f32 * scale).ceil() as u32;
    BUCKETS.iter().copied().find(|b| *b >= want).unwrap_or(*BUCKETS.last().unwrap())
}

/// Size 0 is the now-playing backdrop: a few pixels of the art, blurred
/// and saturated, for the GPU to stretch over the window.
fn backdrop(sq: image::DynamicImage) -> image::RgbaImage {
    use image::imageops::FilterType;
    let tiny = sq.resize_exact(12, 12, FilterType::Triangle).to_rgba8();
    let up = image::imageops::resize(&tiny, 96, 96, FilterType::Triangle);
    let mut out = image::imageops::blur(&up, 6.0);
    for p in out.pixels_mut() {
        let [r, g, b, _] = p.0.map(|c| c as f32);
        let l = 0.299 * r + 0.587 * g + 0.114 * b;
        let sat = |c: f32| (l + (c - l) * 1.4).clamp(0.0, 255.0) as u8;
        p.0 = [sat(r), sat(g), sat(b), 255];
    }
    out
}

fn decode(bytes: &[u8], px: u32, letterboxed: bool, wide: bool) -> Option<SharedPixelBuffer<Rgba8Pixel>> {
    let img = image::load_from_memory(bytes).ok()?;
    let (w, h) = (img.width(), img.height());
    // Centre square; a letterboxed frame first loses its bars.
    let frame_h = if letterboxed { (w * 9 / 16).min(h) } else { h };
    if wide {
        let fw = w.min(frame_h * 16 / 9);
        let fh = (fw * 9 / 16).min(frame_h);
        let frame = img.crop_imm((w - fw) / 2, (h - fh) / 2, fw, fh);
        let out = if fw > px { frame.resize_exact(px, (px * 9 / 16).max(1), image::imageops::FilterType::Triangle) } else { frame };
        let rgba = out.to_rgba8();
        return Some(SharedPixelBuffer::clone_from_slice(rgba.as_raw(), rgba.width(), rgba.height()));
    }
    let side = w.min(frame_h);
    let x = (w - side) / 2;
    let y = (h - side) / 2;
    let sq = img.crop_imm(x, y, side, side);
    if px == 0 {
        let b = backdrop(sq);
        return Some(SharedPixelBuffer::clone_from_slice(b.as_raw(), b.width(), b.height()));
    }
    let out = if side > px { sq.resize_exact(px, px, image::imageops::FilterType::Triangle) } else { sq };
    let rgba = out.to_rgba8();
    Some(SharedPixelBuffer::clone_from_slice(rgba.as_raw(), rgba.width(), rgba.height()))
}

impl Covers {
    pub fn new(api: Api) -> Covers {
        Covers(Rc::new(Inner {
            api: RefCell::new(api),
            scale: Cell::new(1.0),
            map: RefCell::default(),
            queue: RefCell::default(),
            running: RefCell::default(),
            failed: RefCell::default(),
            fetching: RefCell::default(),
            originals: RefCell::default(),
            big_rest: Cell::new(None),
            no_maxres: RefCell::default(),
            bytes: Cell::new(0),
            clock: Cell::new(0),
            start: Instant::now(),
            rev_pending: Cell::new(false),
            on_rev: RefCell::new(None),
        }))
    }

    pub fn set_api(&self, api: Api) {
        *self.0.api.borrow_mut() = api;
    }

    pub fn set_scale(&self, s: f32) {
        self.0.scale.set(s.max(1.0));
    }

    /// Called (coalesced) when new covers are in, to bump `Covers.rev`.
    pub fn on_rev(&self, f: impl Fn() + 'static) {
        *self.0.on_rev.borrow_mut() = Some(Box::new(f));
    }

    pub fn get(&self, url: &str, logical: i32) -> Image {
        if url.is_empty() {
            return Image::default();
        }
        let key = (url.to_string(), bucket(logical, self.0.scale.get()));
        let tick = self.0.clock.get() + 1;
        self.0.clock.set(tick);
        if let Some(e) = self.0.map.borrow_mut().get_mut(&key) {
            e.2 = tick;
            return e.0.clone();
        }
        if let Some(t) = self.0.running.borrow_mut().get_mut(&key) {
            *t = tick;
            return Image::default();
        }
        if self.0.failed.borrow().get(&key).is_some_and(|at| at.elapsed() < RETRY) {
            return Image::default();
        }
        self.0.queue.borrow_mut().insert(key, (Instant::now(), tick));
        self.pump();
        Image::default()
    }

    /// Fill the free slots: the latest frame's asks first, top to bottom.
    fn pump(&self) {
        while self.0.running.borrow().len() < PARALLEL {
            let next = {
                let mut queue = self.0.queue.borrow_mut();
                queue.retain(|_, (at, _)| at.elapsed() < STALE);
                let frame = |at: &Instant| at.duration_since(self.0.start).as_millis() / FRAME.as_millis();
                let best = queue.iter().max_by_key(|(_, (at, tick))| (frame(at), std::cmp::Reverse(*tick))).map(|(k, _)| k.clone());
                best.and_then(|k| queue.remove_entry(&k))
            };
            let Some((key, (_, tick))) = next else { return };
            self.0.running.borrow_mut().insert(key.clone(), tick);
            self.fetch(key);
        }
    }

    fn big_ok(&self) -> bool {
        self.0.big_rest.get().is_none_or(|at| at.elapsed() >= BIG_REST)
    }

    fn fetch(&self, key: Key) {
        let (url, wide) = match key.0.strip_suffix(WIDE) {
            Some(u) => (u, true),
            None => (key.0.as_str(), false),
        };
        let (mut src, mut letterboxed) = source(url, key.1, self.big_ok(), wide, true);
        if self.0.no_maxres.borrow().contains(&src) {
            (src, letterboxed) = source(url, key.1, self.big_ok(), wide, false);
        }
        let kept = self.0.originals.borrow().iter().find(|(u, _)| *u == src).map(|(_, b)| b.clone());
        if let Some(bytes) = kept {
            return self.make(key, bytes, letterboxed);
        }
        if let Some(waiting) = self.0.fetching.borrow_mut().get_mut(&src) {
            waiting.push((key, letterboxed));
            return;
        }
        self.0.fetching.borrow_mut().insert(src.clone(), vec![(key, letterboxed)]);
        let api = self.0.api.borrow().clone();
        let url = src.clone();
        let job = crate::rt().spawn(async move {
            let res = api.http.get(api.url(&url)).timeout(TIMEOUT).send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            let bytes = res.bytes().await.ok()?.to_vec();
            (!no_frame(&url, &bytes)).then(|| Arc::new(bytes))
        });
        let this = self.clone();
        let _ = slint::spawn_local(async move {
            let bytes = job.await.ok().flatten();
            let waiting = this.0.fetching.borrow_mut().remove(&src).unwrap_or_default();
            match bytes {
                Some(bytes) => {
                    {
                        let mut kept = this.0.originals.borrow_mut();
                        kept.push_back((src, bytes.clone()));
                        while kept.len() > ORIGINALS {
                            kept.pop_front();
                        }
                    }
                    for (key, letterboxed) in waiting {
                        this.make(key, bytes.clone(), letterboxed);
                    }
                }
                None => {
                    // the big YT Music art refused: the 544 at once, and for a while
                    let big = waiting.first().is_some_and(|(k, _)| sized(&k.0, 544).is_some_and(|s| s != src));
                    if big {
                        this.0.big_rest.set(Some(Instant::now()));
                    }
                    // a video with no big frame: the 480 one, at once and
                    // for every slot and URL of that video
                    let no_maxres = src.ends_with("/maxresdefault.jpg");
                    if no_maxres {
                        this.0.no_maxres.borrow_mut().insert(src);
                    }
                    for (key, _) in waiting {
                        let tick = this.0.running.borrow_mut().remove(&key).unwrap_or_default();
                        if big || no_maxres {
                            this.0.queue.borrow_mut().insert(key, (Instant::now(), tick));
                        } else {
                            this.0.failed.borrow_mut().insert(key, Instant::now());
                        }
                    }
                    this.pump();
                }
            }
        });
    }

    /// One size of an image that's here.
    fn make(&self, key: Key, bytes: Arc<Vec<u8>>, letterboxed: bool) {
        let px = key.1;
        let wide = key.0.ends_with(WIDE);
        let job = crate::rt().spawn_blocking(move || decode(&bytes, px, letterboxed, wide));
        let this = self.clone();
        let _ = slint::spawn_local(async move {
            let buf = job.await.ok().flatten();
            let tick = this.0.running.borrow_mut().remove(&key).unwrap_or_default();
            match buf {
                Some(buf) => {
                    this.0.failed.borrow_mut().remove(&key);
                    let size = (buf.width() * buf.height() * 4) as usize;
                    let img = Image::from_rgba8(buf);
                    // Aged by when it was asked for, not when it came: what
                    // scrolled away while loading is the first to go.
                    if let Some((_, old, _)) = this.0.map.borrow_mut().insert(key, (img, size, tick)) {
                        this.0.bytes.set(this.0.bytes.get() - old);
                    }
                    this.0.bytes.set(this.0.bytes.get() + size);
                    this.evict();
                    this.bump();
                }
                None => {
                    this.0.failed.borrow_mut().insert(key, Instant::now());
                }
            }
            this.pump();
        });
    }

    fn evict(&self) {
        let mut map = self.0.map.borrow_mut();
        while self.0.bytes.get() > BUDGET && !map.is_empty() {
            let Some(oldest) = map.iter().min_by_key(|(_, v)| v.2).map(|(k, _)| k.clone()) else { break };
            if let Some((_, size, _)) = map.remove(&oldest) {
                self.0.bytes.set(self.0.bytes.get() - size);
            }
        }
    }

    fn bump(&self) {
        if self.0.rev_pending.replace(true) {
            return;
        }
        let this = self.clone();
        slint::Timer::single_shot(std::time::Duration::from_millis(40), move || {
            this.0.rev_pending.set(false);
            if let Some(f) = this.0.on_rev.borrow().as_ref() {
                f();
            }
        });
    }

    /// Forget every size of the covers whose URL starts with `prefix`.
    pub fn forget_prefix(&self, prefix: &str) {
        let urls: Vec<String> = self.0.map.borrow().keys().filter(|k| k.0.contains(prefix)).map(|k| k.0.clone()).collect();
        for u in urls {
            self.forget(&u);
        }
    }

    /// Forget an uploaded cover so its new version loads.
    pub fn forget(&self, url: &str) {
        self.0.originals.borrow_mut().retain(|(u, _)| u != url);
        let mut map = self.0.map.borrow_mut();
        let keys: Vec<_> = map.keys().filter(|k| k.0 == url).cloned().collect();
        for k in keys {
            if let Some((_, size, _)) = map.remove(&k) {
                self.0.bytes.set(self.0.bytes.get() - size);
            }
        }
        self.0.failed.borrow_mut().retain(|k, _| k.0 != url);
    }
}

#[cfg(test)]
mod tests {
    use super::{bucket, decode, no_frame, small, source};

    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut out = std::io::Cursor::new(vec![]);
        image::RgbaImage::new(w, h).write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    fn jpeg(w: u32, h: u32) -> Vec<u8> {
        let mut out = std::io::Cursor::new(vec![]);
        image::RgbImage::from_pixel(w, h, image::Rgb([204, 204, 204])).write_to(&mut out, image::ImageFormat::Jpeg).unwrap();
        out.into_inner()
    }

    #[test]
    fn video_frames_take_the_small_stills() {
        let mq = ("https://i.ytimg.com/vi/abc/mqdefault.jpg".to_string(), false);
        assert_eq!(source("https://i.ytimg.com/vi_webp/abc/maxresdefault.webp", 96, true, false, true), mq);
        assert_eq!(source("https://i.ytimg.com/vi/abc/maxresdefault.jpg", 192, true, false, true), mq);
        // the now-playing backdrop
        assert_eq!(source("https://i.ytimg.com/vi/abc/maxresdefault.jpg", 0, true, false, true), mq);
        // up to the 270 rows the 480 still has
        let hq = ("https://i.ytimg.com/vi/abc/hqdefault.jpg".to_string(), true);
        assert_eq!(source("https://i.ytimg.com/vi/abc/maxresdefault.jpg", 256, true, false, true), hq);
        assert_eq!(source("https://i.ytimg.com/vi/abc/maxresdefault.jpg", 270, true, false, true), hq);
        let art = "https://yt3.googleusercontent.com/x=w544-h544-l90-rj";
        assert_eq!(source(art, 96, true, false, true), (art.into(), false));
    }

    #[test]
    fn a_big_square_takes_the_big_frame() {
        let max = ("https://i.ytimg.com/vi/vashJEQx5fE/maxresdefault.jpg".to_string(), false);
        for px in [384, 512, 768] {
            assert_eq!(source("https://i.ytimg.com/vi/vashJEQx5fE/maxresdefault.jpg", px, true, false, true), max);
            assert_eq!(source("https://i.ytimg.com/vi/vashJEQx5fE/hqdefault.jpg?sqp=x", px, true, false, true), max);
            // nothing to do with Google's 429s
            assert_eq!(source("https://i.ytimg.com/vi_webp/vashJEQx5fE/maxresdefault.webp", px, false, false, true), max);
            // the video has none that big
            let hq = source("https://i.ytimg.com/vi/vashJEQx5fE/maxresdefault.jpg", px, true, false, false);
            assert_eq!(hq, ("https://i.ytimg.com/vi/vashJEQx5fE/hqdefault.jpg".into(), true));
        }
    }

    #[test]
    fn sizes_round_up_to_a_bucket() {
        // now playing at 1.6, a shelf card, a collage tile in the six-column grid
        assert_eq!(bucket(480, 1.6), 768);
        assert_eq!(bucket(192, 1.6), 384);
        assert_eq!(bucket(163, 1.6), 270);
        assert_eq!(bucket(192, 1.25), 256);
        assert_eq!(bucket(40, 1.0), 64);
        assert_eq!(bucket(2000, 1.0), 768);
        assert_eq!(bucket(0, 1.6), 0);
    }

    #[test]
    fn a_whole_frame_takes_the_still_as_wide_as_its_drawn() {
        let url = "https://i.ytimg.com/vi/abc/hqdefault.jpg?sqp=x";
        assert_eq!(source(url, 256, true, true, true), ("https://i.ytimg.com/vi/abc/mqdefault.jpg".into(), false));
        assert_eq!(source(url, 270, true, true, true), ("https://i.ytimg.com/vi/abc/mqdefault.jpg".into(), false));
        assert_eq!(source(url, 384, true, true, true), ("https://i.ytimg.com/vi/abc/hqdefault.jpg".into(), true));
        assert_eq!(source(url, 512, true, true, true), ("https://i.ytimg.com/vi/abc/hqdefault.jpg".into(), true));
        assert_eq!(source(url, 768, true, true, true), ("https://i.ytimg.com/vi/abc/maxresdefault.jpg".into(), false));
        // the video has none that big
        assert_eq!(source(url, 768, true, true, false), ("https://i.ytimg.com/vi/abc/hqdefault.jpg".into(), true));
    }

    #[test]
    fn a_whole_frame_keeps_its_shape() {
        // 480×360 with bars: its 480×270 picture, down to 256 across
        let frame = decode(&png(480, 360), 256, true, true).unwrap();
        assert_eq!((frame.width(), frame.height()), (256, 144));
        // smaller than asked: as it is
        let frame = decode(&png(320, 180), 512, false, true).unwrap();
        assert_eq!((frame.width(), frame.height()), (320, 180));
        let square = decode(&png(320, 180), 96, false, false).unwrap();
        assert_eq!((square.width(), square.height()), (96, 96));
    }

    #[test]
    fn the_big_frame_gives_its_middle_square() {
        let square = decode(&jpeg(1280, 720), 768, false, false).unwrap();
        assert_eq!((square.width(), square.height()), (720, 720));
        let square = decode(&jpeg(1280, 720), 384, false, false).unwrap();
        assert_eq!((square.width(), square.height()), (384, 384));
        // what the 480 still gave before
        let square = decode(&jpeg(480, 360), 768, true, false).unwrap();
        assert_eq!((square.width(), square.height()), (270, 270));
    }

    #[test]
    fn the_grey_still_is_no_big_frame() {
        let max = "https://i.ytimg.com/vi/abc/maxresdefault.jpg";
        assert!(no_frame(max, &jpeg(120, 90)));
        assert!(no_frame(max, &png(120, 90)));
        assert!(no_frame(max, b"<html>nope</html>"));
        assert!(no_frame(max, &[]));
        assert!(!no_frame(max, &jpeg(1280, 720)));
        // only the big one is checked
        assert!(!no_frame("https://i.ytimg.com/vi/abc/hqdefault.jpg", &jpeg(120, 90)));
        assert!(!no_frame("https://lh3.googleusercontent.com/abc=w120-h120", &jpeg(120, 90)));
    }

    #[test]
    fn music_art_is_big_only_where_drawn_big() {
        let big = "https://lh3.googleusercontent.com/abc=w1080-h1080-l90-rj";
        let at544 = "https://lh3.googleusercontent.com/abc=w544-h544-l90-rj";
        assert_eq!(source(big, 96, true, false, true).0, at544);
        assert_eq!(source(big, 0, true, false, true).0, at544);
        assert_eq!(source(big, 384, true, false, true).0, at544);
        assert_eq!(source(big, 512, true, false, true).0, at544);
        assert_eq!(source(big, 768, true, false, true).0, big);
        // after Google said no to a big one
        assert_eq!(source(big, 768, false, false, true).0, at544);
        assert_eq!(small(big), at544);
        assert_eq!(small("https://lh3.googleusercontent.com/abc=s120"), "https://lh3.googleusercontent.com/abc=s120");
        assert_eq!(small("https://example.com/a=w1080-h1080"), "https://example.com/a=w1080-h1080");
        assert_eq!(small(""), "");
        // the media controls keep the big frame the server has
        let frame = "https://i.ytimg.com/vi/vashJEQx5fE/maxresdefault.jpg";
        assert_eq!(small(frame), frame);
    }
}
