//! One window. On Linux, opening MUSA again would start a second app with
//! its media controls fighting the first's for their D-Bus name; instead it
//! tells the one that's open to come to the front and leaves. Windows and
//! macOS manage without this.

#[cfg(target_os = "linux")]
mod unix {
    use std::fs::File;
    use std::io::{Read, Write};
    use std::os::fd::AsRawFd;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::Duration;

    extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }
    const LOCK_EX: i32 = 2;
    const LOCK_NB: i32 = 4;

    /// Locked while this process is the app; the system lets go of it
    /// however the process ends.
    static HELD: Mutex<Option<File>> = Mutex::new(None);

    fn paths() -> Option<(PathBuf, PathBuf)> {
        // a run against another server (YTDL_URL) is an app of its own
        let name = match std::env::var("YTDL_URL") {
            Ok(url) => {
                use std::hash::{Hash, Hasher};
                let mut h = std::collections::hash_map::DefaultHasher::new();
                url.hash(&mut h);
                format!("ytdl-dev-{:x}", h.finish())
            }
            Err(_) => "ytdl".to_string(),
        };
        let dir = dirs::runtime_dir()?;
        Some((dir.join(format!("{name}.lock")), dir.join(format!("{name}.sock"))))
    }

    pub fn claim() -> bool {
        let Some((lock, sock)) = paths() else { return true };
        let Ok(lock) = File::options().create(true).truncate(false).write(true).open(lock) else { return true };
        // SAFETY: a plain flock on a descriptor this function owns.
        if unsafe { flock(lock.as_raw_fd(), LOCK_EX | LOCK_NB) } != 0 {
            // Another one is the app. It may still be on its way to
            // listening: a moment to come up.
            for _ in 0..10 {
                if let Ok(mut open) = UnixStream::connect(&sock) {
                    let _ = open.write_all(b"raise\n");
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            return false;
        }
        // what's there is from one that has ended
        let _ = std::fs::remove_file(&sock);
        if let Ok(listener) = UnixListener::bind(&sock) {
            let _ = std::thread::Builder::new().name("ytdl-instance".into()).spawn(move || {
                for conn in listener.incoming() {
                    let Ok(mut conn) = conn else { continue };
                    let _ = conn.set_read_timeout(Some(Duration::from_secs(1)));
                    let mut buf = [0u8; 16];
                    let n = conn.read(&mut buf).unwrap_or(0);
                    if buf[..n].starts_with(b"raise") {
                        let _ = slint::invoke_from_event_loop(|| crate::player::control::with_app(|app| app.raise()));
                    }
                }
            });
        }
        *HELD.lock().unwrap_or_else(|e| e.into_inner()) = Some(lock);
        true
    }

    /// The app is no longer this process (it's closing, or handing over to
    /// a new version). Only once: the next one's socket isn't touched.
    pub fn release() {
        let held = HELD.lock().unwrap_or_else(|e| e.into_inner()).take();
        if held.is_some() {
            if let Some((_, sock)) = paths() {
                let _ = std::fs::remove_file(sock);
            }
        }
        // closing it lets go of the lock
        drop(held);
    }
}

#[cfg(target_os = "linux")]
pub use unix::{claim, release};

/// False when another one is open (and has been told to show).
#[cfg(not(target_os = "linux"))]
pub fn claim() -> bool {
    true
}

#[cfg(not(target_os = "linux"))]
pub fn release() {}
