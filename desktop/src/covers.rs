//! Artwork cache behind the `Covers` global. A cover is fetched, cropped
//! square and scaled to the size it's drawn at once, then kept decoded; the
//! least recently used go when the cache passes its budget.
//!
//! Only covers on screen ask (`get` runs as they're drawn, and again each time
//! `Covers.rev` moves), so the queue serves the newest asks first and forgets
//! the ones that stopped asking: a page left behind doesn't hold up the next.

use crate::api::Api;
use slint::{Image, Rgba8Pixel, SharedPixelBuffer};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

const BUDGET: usize = 48 * 1024 * 1024;
const BUCKETS: [u32; 8] = [64, 96, 128, 192, 256, 384, 512, 768];
/// Downloads at once.
const PARALLEL: usize = 8;
/// Asks this close together count as the same frame, served top to bottom.
const FRAME: Duration = Duration::from_millis(200);
/// Not asked for in this long: off screen, out of the queue.
const STALE: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_secs(20);
/// A cover that failed is tried again after this, if it's still on screen.
const RETRY: Duration = Duration::from_secs(60);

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
    bytes: Cell<usize>,
    clock: Cell<u64>,
    start: Instant,
    rev_pending: Cell<bool>,
    on_rev: RefCell<Option<Box<dyn Fn()>>>,
}

/// i.ytimg.com frames are 16:9; slots are square. Small ones take the
/// bar-free 320×180 frame, big ones the 480×360 one (letterboxed: its 16:9
/// picture is the middle 270 rows). Anything else passes through.
fn source(url: &str, px: u32) -> (String, bool) {
    let rest = url.split_once("i.ytimg.com/vi/").or_else(|| url.split_once("i.ytimg.com/vi_webp/")).map(|(_, r)| r);
    if let Some(rest) = rest {
        if let Some(id) = rest.split('/').next() {
            return if px <= 192 {
                (format!("https://i.ytimg.com/vi/{id}/mqdefault.jpg"), false)
            } else {
                (format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg"), true)
            };
        }
    }
    (url.to_string(), false)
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

fn decode(bytes: &[u8], px: u32, letterboxed: bool) -> Option<SharedPixelBuffer<Rgba8Pixel>> {
    let img = image::load_from_memory(bytes).ok()?;
    let (w, h) = (img.width(), img.height());
    // Centre square; a letterboxed frame first loses its bars.
    let frame_h = if letterboxed { (w * 9 / 16).min(h) } else { h };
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
        let want = (logical.max(16) as f32 * self.0.scale.get()).ceil() as u32;
        let px = if logical == 0 { 0 } else { BUCKETS.iter().copied().find(|b| *b >= want).unwrap_or(*BUCKETS.last().unwrap()) };
        let key = (url.to_string(), px);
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

    fn fetch(&self, key: Key) {
        let api = self.0.api.borrow().clone();
        let (src, letterboxed) = source(&key.0, key.1);
        let px = key.1;
        let job = crate::rt().spawn(async move {
            let res = api.http.get(api.url(&src)).timeout(TIMEOUT).send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            let bytes = res.bytes().await.ok()?;
            tokio::task::spawn_blocking(move || decode(&bytes, px, letterboxed)).await.ok()?
        });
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
                    this.0.map.borrow_mut().insert(key, (img, size, tick));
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
            let oldest = map.iter().min_by_key(|(_, v)| v.2).map(|(k, _)| k.clone()).unwrap();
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
    use super::source;

    #[test]
    fn video_frames_take_the_small_stills() {
        assert_eq!(source("https://i.ytimg.com/vi_webp/abc/maxresdefault.webp", 96), ("https://i.ytimg.com/vi/abc/mqdefault.jpg".into(), false));
        assert_eq!(source("https://i.ytimg.com/vi/abc/maxresdefault.jpg", 384), ("https://i.ytimg.com/vi/abc/hqdefault.jpg".into(), true));
        let art = "https://yt3.googleusercontent.com/x=w544-h544-l90-rj";
        assert_eq!(source(art, 96), (art.into(), false));
    }
}
