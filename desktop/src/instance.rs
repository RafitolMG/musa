//! One window. On Linux, opening MUSA again would start a second app with
//! its media controls fighting the first's for their D-Bus name; instead it
//! tells the one that's open to come to the front and leaves. Windows and
//! macOS manage without this.

#[cfg(target_os = "linux")]
mod unix {
    use std::io::{Read, Write};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::time::Duration;

    fn path() -> Option<PathBuf> {
        // a run against another server (YTDL_URL) is an app of its own
        let name = match std::env::var("YTDL_URL") {
            Ok(url) => {
                use std::hash::{Hash, Hasher};
                let mut h = std::collections::hash_map::DefaultHasher::new();
                url.hash(&mut h);
                format!("ytdl-dev-{:x}.sock", h.finish())
            }
            Err(_) => "ytdl.sock".to_string(),
        };
        Some(dirs::runtime_dir()?.join(name))
    }

    pub fn claim() -> bool {
        let Some(path) = path() else { return true };
        if let Ok(mut open) = UnixStream::connect(&path) {
            let _ = open.write_all(b"raise\n");
            return false;
        }
        // nobody there: what's left is from one that didn't close
        let _ = std::fs::remove_file(&path);
        let Ok(listener) = UnixListener::bind(&path) else { return true };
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
        true
    }

    /// The name goes before this one does: the version an update starts
    /// takes it.
    pub fn release() {
        if let Some(path) = path() {
            let _ = std::fs::remove_file(path);
        }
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
