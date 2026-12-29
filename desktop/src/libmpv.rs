//! libmpv, the player as a library: loaded when a video is first watched, if
//! the system has it (nothing links to it, so the app runs without). Its
//! core lives in its own threads: what it's told never waits for an answer,
//! and what it says comes from a thread of ours that listens to it.

use libloading::Library;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

/// Version 2 of its interface, and the last of version 1: what's used here
/// is the same in both. Only Linux has it where a program can find it.
#[cfg(all(unix, not(target_os = "macos")))]
const NAMES: [&str; 2] = ["libmpv.so.2", "libmpv.so.1"];
#[cfg(not(all(unix, not(target_os = "macos"))))]
const NAMES: [&str; 0] = [];

const FORMAT_STRING: c_int = 1;
const FORMAT_FLAG: c_int = 3;
const FORMAT_INT64: c_int = 4;
const FORMAT_DOUBLE: c_int = 5;

const EVENT_SHUTDOWN: c_int = 1;
const EVENT_LOG: c_int = 2;
const EVENT_START_FILE: c_int = 6;
const EVENT_END_FILE: c_int = 7;
const EVENT_PROPERTY: c_int = 22;
const END_ERROR: c_int = 4;

#[repr(C)]
pub struct Event {
    id: c_int,
    error: c_int,
    userdata: u64,
    data: *mut c_void,
}

#[repr(C)]
struct EventProperty {
    name: *const c_char,
    format: c_int,
    data: *mut c_void,
}

#[repr(C)]
struct EventLog {
    prefix: *const c_char,
    level: *const c_char,
    text: *const c_char,
}

#[repr(C)]
struct EventEndFile {
    reason: c_int,
    error: c_int,
}

#[repr(C)]
pub struct Param {
    pub kind: c_int,
    pub data: *mut c_void,
}

pub type Handle = *mut c_void;
pub type Update = extern "C" fn(*mut c_void);

macro_rules! functions {
    ($($field:ident: $name:literal fn($($arg:ty),*) $(-> $ret:ty)?;)*) => {
        /// The functions used, for as long as the library is loaded.
        pub struct Lib {
            $(pub $field: unsafe extern "C" fn($($arg),*) $(-> $ret)?,)*
            _lib: Library,
        }
        impl Lib {
            fn open(lib: Library) -> Result<Lib, libloading::Error> {
                // SAFETY: the types are those of mpv's client.h and render.h
                unsafe { Ok(Lib { $($field: *lib.get(concat!($name, "\0").as_bytes())?,)* _lib: lib }) }
            }
        }
    };
}

functions! {
    create: "mpv_create" fn() -> Handle;
    initialize: "mpv_initialize" fn(Handle) -> c_int;
    destroy: "mpv_terminate_destroy" fn(Handle);
    set_option: "mpv_set_option_string" fn(Handle, *const c_char, *const c_char) -> c_int;
    command_async: "mpv_command_async" fn(Handle, u64, *const *const c_char) -> c_int;
    observe: "mpv_observe_property" fn(Handle, u64, *const c_char, c_int) -> c_int;
    log_level: "mpv_request_log_messages" fn(Handle, *const c_char) -> c_int;
    wait_event: "mpv_wait_event" fn(Handle, f64) -> *mut Event;
    error_string: "mpv_error_string" fn(c_int) -> *const c_char;
    render_create: "mpv_render_context_create" fn(*mut *mut c_void, Handle, *mut Param) -> c_int;
    render_on_update: "mpv_render_context_set_update_callback" fn(*mut c_void, Option<Update>, *mut c_void);
    render_update: "mpv_render_context_update" fn(*mut c_void) -> u64;
    render: "mpv_render_context_render" fn(*mut c_void, *mut Param) -> c_int;
    render_swapped: "mpv_render_context_report_swap" fn(*mut c_void);
    render_free: "mpv_render_context_free" fn(*mut c_void);
}

impl Lib {
    pub fn why(&self, error: c_int) -> String {
        // SAFETY: it answers any code with a string of its own
        unsafe { text((self.error_string)(error)) }
    }
}

/// The system's libmpv, if it has one. It brings some two hundred
/// libraries along: not for the UI thread.
pub fn load() -> Option<Arc<Lib>> {
    for name in NAMES {
        // SAFETY: loading it runs only what its libraries do as they load
        match unsafe { Library::new(name) }.and_then(Lib::open) {
            Ok(lib) => return Some(Arc::new(lib)),
            Err(e) => eprintln!("libmpv: {e}"),
        }
    }
    None
}

unsafe fn text(p: *const c_char) -> String {
    if p.is_null() { String::new() } else { CStr::from_ptr(p).to_string_lossy().into_owned() }
}

/// What it says as it plays.
#[derive(Clone, Debug, PartialEq)]
pub enum Said {
    /// What it has open now, as it was asked for: what follows is about it.
    Path(String),
    Pos(f64),
    /// How long the video is.
    Dur(f64),
    /// How far it has read ahead.
    Buffered(f64),
    Paused(bool),
    /// Playing, but with nothing to play yet.
    Waiting(bool),
    /// Stopped on the last frame.
    Ended(bool),
    /// The picture's size; 0 when there's none.
    Width(u32),
    Height(u32),
    /// It couldn't open it, or go on.
    Failed(String),
}

/// What's asked of every change, and how each is read.
const OBSERVED: [(&str, c_int); 10] = [
    ("path", FORMAT_STRING),
    ("time-pos", FORMAT_DOUBLE),
    ("duration", FORMAT_DOUBLE),
    ("demuxer-cache-time", FORMAT_DOUBLE),
    ("pause", FORMAT_FLAG),
    ("paused-for-cache", FORMAT_FLAG),
    ("seeking", FORMAT_FLAG),
    ("eof-reached", FORMAT_FLAG),
    ("width", FORMAT_INT64),
    ("height", FORMAT_INT64),
];

/// The position changes with every frame; what's shown, not so often.
const POS_STEP: f64 = 0.2;

/// Turns what it reports into what matters here.
#[derive(Default)]
struct Ear {
    path: String,
    pos: Option<f64>,
    for_cache: bool,
    seeking: bool,
}

/// A property's value, already out of its pointer.
#[derive(Clone, Debug, PartialEq)]
enum Val {
    None,
    Str(String),
    Flag(bool),
    Int(i64),
    Num(f64),
}

impl Ear {
    fn hear(&mut self, name: &str, v: Val) -> Option<Said> {
        match (name, v) {
            ("path", v) => {
                let path = if let Val::Str(p) = v { p } else { String::new() };
                *self = Ear { path: path.clone(), ..Default::default() };
                Some(Said::Path(path))
            }
            ("time-pos", Val::Num(p)) => {
                if self.pos.is_some_and(|old| (0.0..POS_STEP).contains(&(p - old))) {
                    return None;
                }
                self.pos = Some(p);
                Some(Said::Pos(p))
            }
            ("duration", Val::Num(d)) if d > 0.0 => Some(Said::Dur(d)),
            ("demuxer-cache-time", Val::Num(t)) => Some(Said::Buffered(t)),
            ("pause", Val::Flag(on)) => Some(Said::Paused(on)),
            ("paused-for-cache", Val::Flag(on)) => {
                self.for_cache = on;
                Some(Said::Waiting(self.for_cache || self.seeking))
            }
            ("seeking", Val::Flag(on)) => {
                self.seeking = on;
                // where it lands is news however near it is
                self.pos = None;
                Some(Said::Waiting(self.for_cache || self.seeking))
            }
            ("eof-reached", Val::Flag(on)) => Some(Said::Ended(on)),
            ("width", v) => Some(Said::Width(side(&v))),
            ("height", v) => Some(Said::Height(side(&v))),
            _ => None,
        }
    }
}

fn side(v: &Val) -> u32 {
    match v {
        Val::Int(n) => u32::try_from(*n).unwrap_or(0),
        _ => 0,
    }
}

unsafe fn value(p: &EventProperty) -> Val {
    if p.data.is_null() {
        return Val::None;
    }
    match p.format {
        FORMAT_STRING => Val::Str(text(*(p.data as *const *const c_char))),
        FORMAT_FLAG => Val::Flag(*(p.data as *const c_int) != 0),
        FORMAT_INT64 => Val::Int(*(p.data as *const i64)),
        FORMAT_DOUBLE => Val::Num(*(p.data as *const f64)),
        _ => Val::None,
    }
}

/// One player, idle until it's told to load something; it lasts as long as
/// the app does.
pub struct Mpv {
    pub lib: Arc<Lib>,
    pub handle: Handle,
    /// Told to go: nothing else is asked of it.
    quitting: AtomicBool,
    /// Hears when its events' thread is through, and it with it.
    gone: Mutex<Option<mpsc::Receiver<()>>>,
}

// SAFETY: every function of client.h can be called from any thread
unsafe impl Send for Mpv {}
unsafe impl Sync for Mpv {}

/// How it's set up. Nothing of the user's own mpv: no config, no scripts,
/// no keys.
const OPTIONS: [(&str, &str); 17] = [
    ("config", "no"),
    ("terminal", "no"),
    ("osc", "no"),
    ("input-default-bindings", "no"),
    ("load-scripts", "no"),
    // no yt-dlp on a URL that's MUSA's own
    ("ytdl", "no"),
    ("vo", "libmpv"),
    // the graphics card, where it's known to work: 4K is too much without
    ("hwdec", "auto-safe"),
    ("idle", "yes"),
    // stays on the last frame
    ("keep-open", "yes"),
    // the UI thread draws the frames and can't wait for their time
    ("video-timing-offset", "0"),
    ("audio-client-name", "MUSA"),
    ("sub-auto", "no"),
    ("audio-file-auto", "no"),
    ("cache", "yes"),
    // about 20 s ahead in 4K, a minute and a half in 1080p
    ("demuxer-max-bytes", "64MiB"),
    ("demuxer-max-back-bytes", "24MiB"),
];

impl Mpv {
    /// `said` hears it from a thread of its own.
    pub fn new(lib: Arc<Lib>, said: impl Fn(Said) + Send + 'static) -> Result<Arc<Mpv>, String> {
        // SAFETY: the handle is checked before it's used, and outlives the
        // thread, which ends with it
        unsafe {
            let handle = (lib.create)();
            if handle.is_null() {
                return Err("mpv_create".into());
            }
            let (done, gone) = mpsc::channel();
            let mpv = Arc::new(Mpv { lib, handle, quitting: AtomicBool::new(false), gone: Mutex::new(Some(gone)) });
            for (name, v) in OPTIONS {
                let (n, v) = (CString::new(name).unwrap_or_default(), CString::new(v).unwrap_or_default());
                // an older one may not know them all
                let r = (mpv.lib.set_option)(handle, n.as_ptr(), v.as_ptr());
                if r < 0 {
                    eprintln!("libmpv: {name}: {}", mpv.lib.why(r));
                }
            }
            let r = (mpv.lib.initialize)(handle);
            if r < 0 {
                let why = mpv.lib.why(r);
                (mpv.lib.destroy)(handle);
                return Err(why);
            }
            // MUSA_MPV_LOG=info (or v, debug): what it's doing, to look into
            // a video that won't play
            let level = std::env::var("MUSA_MPV_LOG").ok().and_then(|l| CString::new(l).ok()).unwrap_or_else(|| c"error".into());
            (mpv.lib.log_level)(handle, level.as_ptr());
            for (i, (name, format)) in OBSERVED.iter().enumerate() {
                let n = CString::new(*name).unwrap_or_default();
                (mpv.lib.observe)(handle, i as u64 + 1, n.as_ptr(), *format);
            }
            let ours = mpv.clone();
            std::thread::Builder::new()
                .name("mpv events".into())
                .spawn(move || {
                    ours.listen(said);
                    let _ = done.send(());
                })
                .map_err(|e| e.to_string())?;
            Ok(mpv)
        }
    }

    fn listen(&self, said: impl Fn(Said)) {
        let mut ear = Ear::default();
        loop {
            // SAFETY: what it points at is good until the next call, and
            // only this thread makes it
            unsafe {
                let ev = &*(self.lib.wait_event)(self.handle, -1.0);
                match ev.id {
                    EVENT_SHUTDOWN => {
                        if self.quitting.load(Ordering::SeqCst) {
                            (self.lib.destroy)(self.handle);
                        }
                        return;
                    }
                    EVENT_LOG => {
                        let m = &*(ev.data as *const EventLog);
                        eprint!("mpv: {}: {}", text(m.prefix), hide_token(&text(m.text)));
                    }
                    // the same one opened again is no change of path
                    EVENT_START_FILE => said(Said::Path(ear.path.clone())),
                    EVENT_END_FILE => {
                        let end = &*(ev.data as *const EventEndFile);
                        if end.reason == END_ERROR {
                            said(Said::Failed(self.lib.why(end.error)));
                        }
                    }
                    EVENT_PROPERTY => {
                        let p = &*(ev.data as *const EventProperty);
                        if let Some(s) = ear.hear(&text(p.name), value(p)) {
                            said(s);
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    /// Asked, not waited for.
    pub fn command(&self, args: &[&str]) {
        if self.quitting.load(Ordering::SeqCst) {
            return;
        }
        self.send(args);
    }

    fn send(&self, args: &[&str]) {
        let owned: Vec<CString> = args.iter().map(|a| CString::new(*a).unwrap_or_default()).collect();
        let mut list: Vec<*const c_char> = owned.iter().map(|a| a.as_ptr()).collect();
        list.push(std::ptr::null());
        // SAFETY: it copies the arguments before it returns
        let r = unsafe { (self.lib.command_async)(self.handle, 0, list.as_ptr()) };
        if r < 0 {
            eprintln!("libmpv: {}: {}", args.first().unwrap_or(&""), self.lib.why(r));
        }
    }

    pub fn set(&self, name: &str, v: &str) {
        self.command(&["set", name, v]);
    }

    /// Taken down as the app closes, once nothing paints with it: left to
    /// the end of the process, its threads would be running while the
    /// libraries they're in are unloaded.
    pub fn quit(&self) {
        if self.quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        self.send(&["quit"]);
        let gone = self.gone.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(gone) = gone {
            let _ = gone.recv_timeout(Duration::from_secs(2));
        }
    }
}

/// A stream's URL carries what lets it be watched: not for the log.
fn hide_token(line: &str) -> String {
    let Some(at) = line.find("/p/") else { return line.to_string() };
    let rest = &line[at + 3..];
    let end = rest.find(['/', ' ', '\n']).unwrap_or(rest.len());
    format!("{}…{}", &line[..at + 3], &rest[end..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_position_is_said_now_and_then_and_after_every_jump() {
        let mut ear = Ear::default();
        let mut said = vec![];
        for i in 0..60 {
            said.extend(ear.hear("time-pos", Val::Num(f64::from(i) / 60.0)));
        }
        assert_eq!(said.len(), 5, "{said:?}");
        // back a little
        assert_eq!(ear.hear("time-pos", Val::Num(0.9)), None);
        assert_eq!(ear.hear("time-pos", Val::Num(0.7)), Some(Said::Pos(0.7)));
        assert_eq!(ear.hear("time-pos", Val::Num(0.75)), None);
        // a jump that lands a hair further
        ear.hear("seeking", Val::Flag(true));
        ear.hear("seeking", Val::Flag(false));
        assert_eq!(ear.hear("time-pos", Val::Num(0.76)), Some(Said::Pos(0.76)));
        // nothing open
        assert_eq!(ear.hear("time-pos", Val::None), None);
    }

    #[test]
    fn it_waits_for_the_network_or_for_a_jump() {
        let mut ear = Ear::default();
        assert_eq!(ear.hear("seeking", Val::Flag(true)), Some(Said::Waiting(true)));
        assert_eq!(ear.hear("paused-for-cache", Val::Flag(true)), Some(Said::Waiting(true)));
        assert_eq!(ear.hear("seeking", Val::Flag(false)), Some(Said::Waiting(true)));
        assert_eq!(ear.hear("paused-for-cache", Val::Flag(false)), Some(Said::Waiting(false)));
    }

    #[test]
    fn the_log_doesnt_have_the_streams_token() {
        assert_eq!(hide_token("Failed to open http://x/api/video/abc/p/eyJ.x-y/master.m3u8?single=1.\n"), "Failed to open http://x/api/video/abc/p/…/master.m3u8?single=1.\n");
        assert_eq!(hide_token("no such thing"), "no such thing");
    }
}
