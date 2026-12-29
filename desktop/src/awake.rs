//! The screen stays on while a video plays in the window: the system can't
//! know someone is looking at it. For as long as an `Awake` is kept.

#[cfg(not(all(unix, not(target_os = "macos"))))]
mod here {
    /// The players of the other systems see to it themselves.
    pub struct Awake;

    pub fn hold(_: &slint::Window) -> Option<Awake> {
        None
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod here {
    use raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawDisplayHandle, RawWindowHandle};
    use std::sync::mpsc;
    use wayland_client::backend::{Backend, ObjectId};
    use wayland_client::globals::{registry_queue_init, GlobalListContents};
    use wayland_client::protocol::{wl_registry::WlRegistry, wl_surface::WlSurface};
    use wayland_client::{delegate_noop, Connection, Dispatch, EventQueue, Proxy, QueueHandle};
    use wayland_protocols::wp::idle_inhibit::zv1::client::zwp_idle_inhibit_manager_v1::ZwpIdleInhibitManagerV1;
    use wayland_protocols::wp::idle_inhibit::zv1::client::zwp_idle_inhibitor_v1::ZwpIdleInhibitorV1;

    pub enum Awake {
        /// The compositor knows, and only minds while the window is in sight.
        Wayland { inhibitor: ZwpIdleInhibitorV1, conn: Connection, _queue: EventQueue<Nothing> },
        /// The desktop was told over D-Bus; its thread takes it back once
        /// this end is gone.
        Desktop { _end: mpsc::Sender<()> },
    }

    pub struct Nothing;

    impl Dispatch<WlRegistry, GlobalListContents> for Nothing {
        fn event(_: &mut Self, _: &WlRegistry, _: <WlRegistry as Proxy>::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
    }
    delegate_noop!(Nothing: ZwpIdleInhibitManagerV1);
    delegate_noop!(Nothing: ZwpIdleInhibitorV1);

    impl Drop for Awake {
        fn drop(&mut self) {
            if let Awake::Wayland { inhibitor, conn, .. } = self {
                inhibitor.destroy();
                let _ = conn.flush();
            }
        }
    }

    pub fn hold(window: &slint::Window) -> Option<Awake> {
        wayland(window).or_else(|| Some(desktop()))
    }

    fn wayland(window: &slint::Window) -> Option<Awake> {
        let handle = window.window_handle();
        let RawDisplayHandle::Wayland(display) = handle.display_handle().ok()?.as_raw() else { return None };
        let RawWindowHandle::Wayland(surface) = handle.window_handle().ok()?.as_raw() else { return None };
        // SAFETY: both are the window's own, which is there while a video
        // plays in it; what's made with them here has a queue of its own
        let (conn, id) = unsafe {
            let conn = Connection::from_backend(Backend::from_foreign_display(display.display.as_ptr().cast()));
            let id = ObjectId::from_ptr(WlSurface::interface(), surface.surface.as_ptr().cast()).ok()?;
            (conn, id)
        };
        let surface = WlSurface::from_id(&conn, id).ok()?;
        let (globals, queue) = registry_queue_init::<Nothing>(&conn).ok()?;
        let qh = queue.handle();
        let manager: ZwpIdleInhibitManagerV1 = globals.bind(&qh, 1..=1, ()).ok()?;
        let inhibitor = manager.create_inhibitor(&surface, &qh, ());
        manager.destroy();
        conn.flush().ok()?;
        Some(Awake::Wayland { inhibitor, conn, _queue: queue })
    }

    fn desktop() -> Awake {
        const NAME: &str = "org.freedesktop.ScreenSaver";
        const PATH: &str = "/org/freedesktop/ScreenSaver";
        let (end, ended) = mpsc::channel();
        let _ = std::thread::Builder::new().name("awake".into()).spawn(move || {
            let Ok(bus) = zbus::blocking::Connection::session() else { return };
            let Ok(answer) = bus.call_method(Some(NAME), PATH, Some(NAME), "Inhibit", &("MUSA", "Video")) else { return };
            let Ok(cookie) = answer.body().deserialize::<u32>() else { return };
            let _ = ended.recv();
            let _ = bus.call_method(Some(NAME), PATH, Some(NAME), "UnInhibit", &(cookie,));
        });
        Awake::Desktop { _end: end }
    }
}

pub use here::{hold, Awake};
