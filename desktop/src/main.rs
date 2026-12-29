#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod app;
mod awake;
mod backdrop;
mod connect;
mod covers;
mod downloads;
mod easel;
mod fmt;
mod i18n;
mod identicon;
mod instance;
mod libmpv;
mod lists;
mod menu;
mod model;
mod motion;
mod mpv;
mod offline;
mod pages;
mod player;
mod select;
mod settings;
#[cfg(all(unix, not(target_os = "macos")))]
mod touchpad;
mod update;
mod video;
mod videos;
mod warm;
mod watching;
mod youtube;

slint::include_modules!();

use std::sync::OnceLock;

/// Network and decoding run here; the UI thread only awaits their results.
pub fn rt() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(4)
            .thread_name("ytdl-net")
            .enable_all()
            .build()
            .expect("tokio runtime")
    })
}

/// A panic goes to crash.log next to the player's state, besides stderr:
/// started from the launcher (and on Windows, always) that is nowhere.
fn log_panics() {
    use std::io::Write;
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default(info);
        let Some(dir) = dirs::data_dir().map(|d| d.join("ytdl")) else { return };
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("crash.log");
        // the latest are what matter
        if std::fs::metadata(&path).is_ok_and(|m| m.len() > 256 * 1024) {
            let _ = std::fs::remove_file(&path);
        }
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        let line = format!("{} {} thread {thread}: {info}\n", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"), env!("CARGO_PKG_VERSION"));
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = f.write_all(line.as_bytes());
        }
    }));
}

fn main() {
    // What the updater asks a new version before it takes this one's place.
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return;
    }
    log_panics();
    // Open already: that window comes up instead of a second one.
    if !instance::claim() {
        eprintln!("MUSA is already open");
        return;
    }
    // After claiming: only a start that is going to show its window counts
    // as a try of a new version.
    update::after_swap();
    // On Wayland winit already waits for the compositor's frame callback before
    // each frame, and NVIDIA's driver waits for vblank again in the swap Slint
    // asks for: every frame took two refreshes (scrolling at 30 fps on a 60 Hz
    // screen). Without the driver's wait it keeps to the refresh rate, and
    // Wayland never tears. First thing, before any thread or GL context.
    #[cfg(all(unix, not(target_os = "macos")))]
    if std::env::var_os("WAYLAND_DISPLAY").is_some() && std::env::var_os("__GL_SYNC_TO_VBLANK").is_none() {
        std::env::set_var("__GL_SYNC_TO_VBLANK", "0");
    }
    // Asked meanwhile: on Linux it runs gsettings.
    let reduce_motion = std::thread::spawn(motion::reduced);
    // OpenGL when there is one; the software renderer when not (VMs, remote
    // sessions). SLINT_BACKEND still wins when set.
    if std::env::var_os("SLINT_BACKEND").is_none() {
        let gl = slint::BackendSelector::new().renderer_name("femtovg".into()).select();
        if gl.is_err() {
            let _ = slint::BackendSelector::new().renderer_name("software".into()).select();
        }
    }
    let ui = AppWindow::new().expect("window");
    ui.global::<Theme>().set_reduce_motion(reduce_motion.join().unwrap_or(false));
    // The start screen's lyre comes on once there's a window to see it in,
    // not while it's being made.
    // The video in the window is drawn from there too.
    let weak = ui.as_weak();
    let drawn = std::cell::Cell::new(false);
    let canvas = std::rc::Rc::new(easel::Canvas::default());
    let frames = canvas.clone();
    let notified = ui.window().set_rendering_notifier(move |state, api| match state {
        slint::RenderingState::BeforeRendering => {
            if let Some(ui) = weak.upgrade() {
                frames.before(&ui, api);
            }
        }
        slint::RenderingState::AfterRendering => {
            frames.after();
            if !drawn.replace(true) {
                let weak = weak.clone();
                slint::Timer::single_shot(std::time::Duration::ZERO, move || {
                    if let Some(ui) = weak.upgrade() {
                        ui.global::<Intro>().set_armed(true);
                    }
                });
            }
        }
        slint::RenderingState::RenderingTeardown => frames.teardown(),
        _ => {}
    });
    canvas.set_gl(notified.is_ok());
    if notified.is_err() {
        ui.global::<Intro>().set_armed(true);
    }
    // Wayland and X11 match the window to ytdl.desktop (and its icon) by
    // this; it needs the platform up, and goes in before the window is shown
    let _ = slint::set_xdg_app_id("ytdl");
    let app = app::App::start(&ui, canvas);
    // The OS media controls want the window up (Windows needs its handle).
    let weak = std::rc::Rc::downgrade(&app);
    slint::Timer::single_shot(std::time::Duration::from_millis(200), move || {
        if let Some(app) = weak.upgrade() {
            app.media_init();
        }
    });
    // The window has been up a while: a new version works.
    slint::Timer::single_shot(std::time::Duration::from_secs(2), update::swap_ok);
    // Windows asks PowerShell for the time zone: once, and not on the way to a page.
    #[cfg(windows)]
    drop(rt().spawn_blocking(|| fmt::timezone()));
    ui.run().expect("event loop");
    // where the video on was left, then what was playing, its listen too,
    // for the next start
    app.film_quit();
    app.save_on_close();
    // Closed before those two seconds: it did start, and the next one isn't
    // to undo it.
    update::swap_ok();
    instance::release();
}
