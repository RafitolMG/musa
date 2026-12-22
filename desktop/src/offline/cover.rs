//! The cover saved with a song: which picture to fetch and how it's cut.
//!
//! YouTube Music's square art at 544 px when there is one: that's the size
//! Google keeps ready, and only other sizes are made on request and answered
//! with a 429 after a burst; a 429 all the same rests Google for a while.
//! Else the biggest frame i.ytimg.com has for the video, which serves static
//! files: maxresdefault, sddefault, hqdefault, skipping a size the video
//! lacks (a 404, or now and then a 200 with a grey 120×90 still). The phone
//! goes through the same frames (coverRefresh.ts).
//!
//! Saved cropped square, the 4:3 frames without their black bars, as JPEG:
//! every list and the system's media controls show it as it is.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Best first. hqdefault and sddefault are 4:3 with the 16:9 picture between
/// bars, so they give less of a square than their size says.
const FRAMES: [&str; 3] = ["maxresdefault", "sddefault", "hqdefault"];
/// What i.ytimg.com sends for a frame size a video doesn't have.
const PLACEHOLDER_WIDTH: u32 = 120;
/// After Google says no, its art isn't asked for this long.
const GOOGLE_REST: Duration = Duration::from_secs(600);
pub const TIMEOUT: Duration = Duration::from_secs(20);

static RESTING: Mutex<Option<Instant>> = Mutex::new(None);

fn google_ok() -> bool {
    RESTING.lock().map(|r| r.is_none_or(|at| at.elapsed() >= GOOGLE_REST)).unwrap_or(true)
}

fn rest_google() {
    if let Ok(mut r) = RESTING.lock() {
        *r = Some(Instant::now());
    }
}

fn is_google(url: &str) -> bool {
    url.contains("googleusercontent.com/")
}

fn is_frame(url: &str) -> bool {
    url.contains("i.ytimg.com/")
}

/// What to try, best first: the square art (`ytm`, from the server's
/// lookup, or the song's own thumbnail when it is that art), then the
/// video's frames, then its thumbnail as it is. `google`: whether Google may
/// be asked now.
pub fn candidates(video_id: &str, ytm: Option<&str>, thumbnail: &str, google: bool) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut push = |u: String| {
        if !u.is_empty() && !out.contains(&u) {
            out.push(u);
        }
    };
    if google {
        for u in ytm.into_iter().chain([thumbnail]).filter(|u| is_google(u)) {
            push(crate::covers::small(u));
        }
    }
    let id_ok = video_id.len() >= 6 && video_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if id_ok {
        for f in FRAMES {
            push(format!("https://i.ytimg.com/vi/{video_id}/{f}.jpg"));
        }
    }
    if !is_google(thumbnail) || google {
        push(if is_google(thumbnail) { crate::covers::small(thumbnail) } else { thumbnail.to_string() });
    }
    out
}

/// Side of the centred square to keep: a 4:3 frame's picture is the 16:9
/// band in its middle (the phone's squareSide).
pub fn square_side(w: u32, h: u32) -> u32 {
    let side = w.min(h);
    let four_three = (w as i64 * 3 - h as i64 * 4).unsigned_abs() <= (w / 40) as u64;
    if four_three { side.min(((w as f64) * 9.0 / 16.0).round() as u32) } else { side }
}

/// The picture at `url` (`bytes`) cut square, as JPEG, or None when it isn't
/// one: not an image, or i.ytimg's grey still for a size the video lacks.
pub fn squared(url: &str, bytes: &[u8]) -> Option<Vec<u8>> {
    let img = image::load_from_memory(bytes).ok()?;
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 || (is_frame(url) && w <= PLACEHOLDER_WIDTH) {
        return None;
    }
    let side = square_side(w, h);
    let sq = img.crop_imm((w - side) / 2, (h - side) / 2, side, side).to_rgb8();
    let mut out = vec![];
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90).encode_image(&sq).ok()?;
    Some(out)
}

/// What one try at a picture came to.
enum Got {
    Picture(Vec<u8>),
    /// No such picture, or one we don't want: the next one.
    Next,
}

async fn try_one(http: &reqwest::Client, url: &str) -> Got {
    let Ok(Ok(res)) = tokio::time::timeout(TIMEOUT, http.get(url).send()).await else { return Got::Next };
    let status = res.status();
    if status.as_u16() == 429 && is_google(url) {
        rest_google();
        return Got::Next;
    }
    if !status.is_success() {
        return Got::Next;
    }
    match tokio::time::timeout(TIMEOUT, res.bytes()).await {
        Ok(Ok(b)) => {
            let url = url.to_string();
            let b = b.to_vec();
            match tokio::task::spawn_blocking(move || squared(&url, &b)).await {
                Ok(Some(jpeg)) => Got::Picture(jpeg),
                _ => Got::Next,
            }
        }
        _ => Got::Next,
    }
}

/// The best cover there is for the song, square, as JPEG; None when none of
/// them came (no network): the song is saved without one.
pub async fn fetch(http: &reqwest::Client, video_id: &str, ytm: Option<&str>, thumbnail: &str) -> Option<Vec<u8>> {
    for url in candidates(video_id, ytm, thumbnail, google_ok()) {
        // Google may have said no to the one before
        if is_google(&url) && !google_ok() {
            continue;
        }
        if let Got::Picture(p) = try_one(http, &url).await {
            return Some(p);
        }
    }
    None
}

/// A playlist's own cover as the server keeps it (square already, JPEG);
/// None when it didn't come or isn't a picture.
pub async fn list_cover(http: &reqwest::Client, url: &str) -> Option<Vec<u8>> {
    let res = tokio::time::timeout(TIMEOUT, http.get(url).send()).await.ok()?.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let bytes = tokio::time::timeout(TIMEOUT, res.bytes()).await.ok()?.ok()?.to_vec();
    is_picture(&bytes).then_some(bytes)
}

/// Reads as an image, not an error page.
fn is_picture(bytes: &[u8]) -> bool {
    let size = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().ok().and_then(|r| r.into_dimensions().ok());
    size.is_some_and(|(w, h)| w > 0 && h > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg(w: u32, h: u32, f: impl Fn(u32, u32) -> [u8; 3]) -> Vec<u8> {
        let img = image::RgbImage::from_fn(w, h, |x, y| image::Rgb(f(x, y)));
        let mut out = vec![];
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 95).encode_image(&img).unwrap();
        out
    }

    fn size(bytes: &[u8]) -> (u32, u32) {
        let i = image::load_from_memory(bytes).unwrap();
        (i.width(), i.height())
    }

    #[test]
    fn square_art_first_then_the_biggest_frame() {
        let art = "https://lh3.googleusercontent.com/abc=w1080-h1080-l90-rj";
        let got = candidates("dQw4w9WgXcQ", Some(art), "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", true);
        assert_eq!(
            got,
            [
                "https://lh3.googleusercontent.com/abc=w544-h544-l90-rj",
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg",
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            ]
        );
        // the song's own thumbnail is the art: the same 544
        let got = candidates("dQw4w9WgXcQ", None, "https://lh3.googleusercontent.com/x=w226-h226", true);
        assert_eq!(got[0], "https://lh3.googleusercontent.com/x=w544-h544");
        assert_eq!(got.len(), 4);
    }

    #[test]
    fn google_resting_never_gets_asked() {
        let got = candidates("dQw4w9WgXcQ", Some("https://lh3.googleusercontent.com/abc=w1080-h1080"), "https://lh3.googleusercontent.com/x=w226-h226", false);
        assert!(got.iter().all(|u| !u.contains("googleusercontent")));
        assert_eq!(got.len(), 3);
        // no video id to go by: its thumbnail as it is, nothing at all from Google
        assert_eq!(candidates("", None, "https://example.com/t.jpg", false), ["https://example.com/t.jpg"]);
        assert!(candidates("", None, "https://lh3.googleusercontent.com/x=w226-h226", false).is_empty());
        assert!(candidates("", None, "", true).is_empty());
    }

    #[test]
    fn a_frame_loses_its_bars() {
        assert_eq!(square_side(1280, 720), 720);
        // 4:3 with the 16:9 picture between bars
        assert_eq!(square_side(480, 360), 270);
        assert_eq!(square_side(640, 480), 360);
        assert_eq!(square_side(544, 544), 544);
        assert_eq!(square_side(320, 180), 180);
    }

    #[test]
    fn covers_are_saved_square() {
        let wide = jpeg(1280, 720, |_, _| [200, 30, 90]);
        let sq = squared("https://i.ytimg.com/vi/x/maxresdefault.jpg", &wide).unwrap();
        assert_eq!(size(&sq), (720, 720));
        // hqdefault: black bars top and bottom, the picture in the middle
        let hq = jpeg(480, 360, |_, y| if (45..315).contains(&y) { [250, 250, 250] } else { [0, 0, 0] });
        let sq = squared("https://i.ytimg.com/vi/x/hqdefault.jpg", &hq).unwrap();
        assert_eq!(size(&sq), (270, 270));
        let px = image::load_from_memory(&sq).unwrap().to_rgb8();
        // no bar left at the top or the bottom
        assert!(px.get_pixel(135, 1).0[0] > 200 && px.get_pixel(135, 268).0[0] > 200);
        let art = jpeg(544, 544, |_, _| [10, 20, 30]);
        assert_eq!(size(&squared("https://lh3.googleusercontent.com/a=w544-h544", &art).unwrap()), (544, 544));
    }

    #[test]
    fn the_grey_still_and_what_isnt_a_picture_are_skipped() {
        let grey = jpeg(120, 90, |_, _| [128, 128, 128]);
        assert!(squared("https://i.ytimg.com/vi/x/maxresdefault.jpg", &grey).is_none());
        // the same size elsewhere is a picture like any other
        assert!(squared("https://example.com/small.jpg", &grey).is_some());
        assert!(squared("https://i.ytimg.com/vi/x/maxresdefault.jpg", b"<html>404</html>").is_none());
    }
}
