//! The OS media controls: media keys, the MPRIS player on Linux, the
//! Windows overlay and macOS "Now Playing", through souvlaki.

use super::cmd::PlayerCmd;
use crate::app::App;
use souvlaki::{MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig, SeekDirection};
use std::rc::Rc;
use std::time::Duration;

pub struct Media(MediaControls);

#[cfg(windows)]
fn hwnd(ui: &crate::AppWindow) -> Option<*mut std::ffi::c_void> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use slint::ComponentHandle;
    match ui.window().window_handle().window_handle().ok()?.as_raw() {
        RawWindowHandle::Win32(h) => Some(h.hwnd.get() as *mut std::ffi::c_void),
        _ => None,
    }
}

impl App {
    /// Once the window exists (Windows needs its handle).
    pub fn media_init(self: &Rc<Self>) {
        #[cfg(windows)]
        let hwnd = hwnd(&self.ui());
        #[cfg(not(windows))]
        let hwnd = None;
        // MPRIS's way to tell a second player of the same app apart: only a
        // run against another server is one (main.rs keeps it to one window)
        let dbus_name = if std::env::var_os("YTDL_URL").is_some() { format!("ytdl.instance{}", std::process::id()) } else { "ytdl".to_string() };
        let config = PlatformConfig { display_name: "MUSA", dbus_name: &dbus_name, hwnd };
        let mut controls = match MediaControls::new(config) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("media controls: {e:?}");
                return;
            }
        };
        let attached = controls.attach(|event| {
            let _ = slint::invoke_from_event_loop(move || super::control::with_app(|app| app.media_event(event)));
        });
        if let Err(e) = attached {
            eprintln!("media controls: {e:?}");
            return;
        }
        *self.media.borrow_mut() = Some(Media(controls));
        self.media_sync();
    }

    fn media_event(self: &Rc<Self>, event: MediaControlEvent) {
        // signed out: the keys don't bring back the last account's queue
        if !self.can_play_local() && starts_sound(&event) {
            return;
        }
        let cmd = match event {
            MediaControlEvent::Play => PlayerCmd::Play,
            MediaControlEvent::Pause => PlayerCmd::Pause,
            MediaControlEvent::Toggle => PlayerCmd::Toggle,
            MediaControlEvent::Next => PlayerCmd::Next,
            MediaControlEvent::Previous => PlayerCmd::Prev,
            MediaControlEvent::Stop => PlayerCmd::Stop,
            MediaControlEvent::Seek(d) => PlayerCmd::SeekBy(if d == SeekDirection::Forward { 10.0 } else { -10.0 }),
            MediaControlEvent::SeekBy(d, by) => {
                let s = by.as_secs_f64();
                PlayerCmd::SeekBy(if d == SeekDirection::Forward { s } else { -s })
            }
            MediaControlEvent::SetPosition(MediaPosition(at)) => PlayerCmd::Seek(at.as_secs_f64()),
            MediaControlEvent::SetVolume(v) => PlayerCmd::Volume(v as f32),
            MediaControlEvent::Raise => return self.raise(),
            _ => return,
        };
        // it shows this device's player, so it drives this one
        self.player_cmd_here(cmd);
    }

    /// Push what's playing to the OS: metadata on a new track, state always.
    pub fn media_sync(&self) {
        let mut media = self.media.borrow_mut();
        let Some(Media(controls)) = media.as_mut() else { return };
        let p = self.player.borrow();
        let Some(t) = p.queue.current().filter(|_| self.can_play_local()) else {
            // nothing of the last song stays on the system's controls
            if !self.media_key.borrow().is_empty() {
                let _ = controls.set_metadata(MediaMetadata::default());
                self.media_key.borrow_mut().clear();
            }
            let _ = controls.set_playback(MediaPlayback::Stopped);
            return;
        };
        let key = crate::lists::key(t);
        // the size Google keeps cached: the shell shows it small; a saved
        // song's from its file, as each system takes a file
        let cover = self.media_cover.borrow().clone();
        let cover = if cover.starts_with("file:") { crate::offline::media_art(&cover, cfg!(windows)) } else { crate::covers::small(&cover) };
        let stamp = format!("{key}|{cover}");
        if *self.media_key.borrow() != stamp {
            let dur = p.duration();
            let _ = controls.set_metadata(MediaMetadata {
                title: Some(if t.title.is_empty() { &t.video_id } else { &t.title }),
                artist: (!t.artist.is_empty()).then_some(t.artist.as_str()),
                album: (!t.album.is_empty()).then_some(t.album.as_str()),
                cover_url: (!cover.is_empty()).then_some(cover.as_str()),
                duration: (dur > 0.0).then(|| Duration::from_secs_f64(dur)),
            });
            *self.media_key.borrow_mut() = stamp;
        }
        drop(p);
        let progress = Some(MediaPosition(Duration::from_secs_f64(self.position())));
        let state = if self.player.borrow().is_playing() { MediaPlayback::Playing { progress } } else { MediaPlayback::Paused { progress } };
        let _ = controls.set_playback(state);
    }
}

/// What would make the player sound (or move in what it plays).
fn starts_sound(event: &MediaControlEvent) -> bool {
    use MediaControlEvent::*;
    matches!(event, Play | Toggle | Next | Previous | Seek(_) | SeekBy(..) | SetPosition(_))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_out_the_keys_only_quiet_it() {
        assert!(starts_sound(&MediaControlEvent::Play));
        assert!(starts_sound(&MediaControlEvent::Toggle));
        assert!(starts_sound(&MediaControlEvent::Next));
        assert!(starts_sound(&MediaControlEvent::SetPosition(MediaPosition(Duration::from_secs(3)))));
        assert!(!starts_sound(&MediaControlEvent::Pause));
        assert!(!starts_sound(&MediaControlEvent::Stop));
        assert!(!starts_sound(&MediaControlEvent::Raise));
    }
}
