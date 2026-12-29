//! Where the video in the window is painted: libmpv draws each frame into an
//! OpenGL texture of the window's own context, and Slint shows it as any
//! other image. Everything here runs inside the window's rendering notifier,
//! the only place where that context is current.

use crate::libmpv::{Mpv, Param};
use glow::HasContext;
use slint::ComponentHandle;
use std::cell::{Cell, RefCell};
use std::ffi::{c_char, c_int, c_void, CStr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const API_TYPE: c_int = 1;
const GL_INIT: c_int = 2;
const GL_FBO: c_int = 3;
const FLIP_Y: c_int = 4;
const X11_DISPLAY: c_int = 8;
const WL_DISPLAY: c_int = 9;
const BLOCK_FOR_TIME: c_int = 12;
/// `mpv_render_context_update`: there's a new frame.
const NEW_FRAME: u64 = 1;

/// The most pixels on a side: a texture's, on any card of these years.
const MAX_SIDE: u32 = 8192;

#[repr(C)]
struct GlInit {
    get: extern "C" fn(*mut c_void, *const c_char) -> *mut c_void,
    ctx: *mut c_void,
}

#[repr(C)]
struct Fbo {
    fbo: c_int,
    w: c_int,
    h: c_int,
    format: c_int,
}

type GetProc<'a> = &'a dyn Fn(&CStr) -> *const c_void;

extern "C" fn get_proc(ctx: *mut c_void, name: *const c_char) -> *mut c_void {
    // SAFETY: `ctx` is the GetProc of `Easel::new`, still on its stack: mpv
    // only asks while the context is being created
    unsafe { (*(ctx as *const GetProc))(CStr::from_ptr(name)) as *mut c_void }
}

/// The connection to the display server, for the video decoders that hand
/// their frames over through it (VA-API).
#[derive(Clone, Copy)]
pub enum Display {
    Wayland(*mut c_void),
    X11(*mut c_void),
    Other,
}

/// A frame's texture, and the framebuffer that draws into it.
struct Sheet {
    texture: glow::Texture,
    fbo: glow::Framebuffer,
}

pub struct Easel {
    mpv: Arc<Mpv>,
    ctx: *mut c_void,
    gl: glow::Context,
    /// It has sampler objects.
    samplers: bool,
    /// Two, in turns: another texture is what tells Slint there's a new
    /// frame, and the one on screen isn't drawn over.
    sheets: Vec<Sheet>,
    next: usize,
    size: (u32, u32),
    max_side: u32,
}

impl Easel {
    /// `changed(data)` is called from any of mpv's threads when there may
    /// be something new to paint.
    pub fn new(mpv: Arc<Mpv>, get_proc_address: GetProc, display: Display, changed: extern "C" fn(*mut c_void), data: *mut c_void) -> Result<Easel, String> {
        // SAFETY: called with the window's context current
        unsafe {
            let gl = glow::Context::from_loader_function_cstr(|s| get_proc_address(s));
            let version = gl.version();
            if version.major < 3 {
                return Err(format!("OpenGL {}.{}", version.major, version.minor));
            }
            let samplers = version.is_embedded || (version.major, version.minor) >= (3, 3);
            let mut init = GlInit { get: get_proc, ctx: &get_proc_address as *const GetProc as *mut c_void };
            let mut params = vec![
                Param { kind: API_TYPE, data: c"opengl".as_ptr() as *mut c_void },
                Param { kind: GL_INIT, data: &mut init as *mut GlInit as *mut c_void },
            ];
            match display {
                Display::Wayland(d) => params.push(Param { kind: WL_DISPLAY, data: d }),
                Display::X11(d) => params.push(Param { kind: X11_DISPLAY, data: d }),
                Display::Other => {}
            }
            params.push(Param { kind: 0, data: std::ptr::null_mut() });
            let mut ctx = std::ptr::null_mut();
            clean(&gl, samplers);
            let r = (mpv.lib.render_create)(&mut ctx, mpv.handle, params.as_mut_ptr());
            if r < 0 {
                return Err(mpv.lib.why(r));
            }
            (mpv.lib.render_on_update)(ctx, Some(changed), data);
            let max_side = u32::try_from(gl.get_parameter_i32(glow::MAX_TEXTURE_SIZE)).unwrap_or(0).clamp(1024, MAX_SIDE);
            Ok(Easel { mpv, ctx, gl, samplers, sheets: vec![], next: 0, size: (0, 0), max_side })
        }
    }

    /// The frame to show in a space of that many pixels, if it's another
    /// one than the last time.
    pub fn paint(&mut self, size: (u32, u32)) -> Option<slint::Image> {
        let size = (size.0.min(self.max_side), size.1.min(self.max_side));
        // SAFETY: called with the window's context current; the textures
        // are of that context and live as long as this
        unsafe {
            let new = (self.mpv.lib.render_update)(self.ctx) & NEW_FRAME != 0;
            if size.0 < 2 || size.1 < 2 || (!new && size == self.size) {
                return None;
            }
            let gl = &self.gl;
            let before = gl.get_parameter_framebuffer(glow::DRAW_FRAMEBUFFER_BINDING);
            clean(gl, self.samplers);
            if size != self.size {
                let sheets = [sheet(gl, size), sheet(gl, size)].into_iter().collect::<Result<Vec<_>, _>>();
                match sheets {
                    Ok(new) => {
                        // the one on screen until now is still in the
                        // window's image: gone after the next one is there
                        for old in std::mem::replace(&mut self.sheets, new) {
                            gl.delete_framebuffer(old.fbo);
                            gl.delete_texture(old.texture);
                        }
                        self.size = size;
                    }
                    Err(e) => {
                        eprintln!("video: no texture of {}x{}: {e}", size.0, size.1);
                        gl.bind_framebuffer(glow::FRAMEBUFFER, before);
                        return None;
                    }
                }
            }
            self.next = (self.next + 1) % self.sheets.len();
            let to = &self.sheets[self.next];
            let mut fbo = Fbo { fbo: to.fbo.0.get() as c_int, w: size.0 as c_int, h: size.1 as c_int, format: 0 };
            // its rows from the top, as Slint reads them; and at once: this
            // is the UI's thread
            let mut no: c_int = 0;
            let no = &mut no as *mut c_int as *mut c_void;
            let mut params = [
                Param { kind: GL_FBO, data: &mut fbo as *mut Fbo as *mut c_void },
                Param { kind: FLIP_Y, data: no },
                Param { kind: BLOCK_FOR_TIME, data: no },
                Param { kind: 0, data: std::ptr::null_mut() },
            ];
            (self.mpv.lib.render)(self.ctx, params.as_mut_ptr());
            gl.bind_framebuffer(glow::FRAMEBUFFER, before);
            Some(slint::BorrowedOpenGLTextureBuilder::new_gl_2d_rgba_texture(to.texture.0, size.into()).build())
        }
    }

    /// Nothing on it any more: the textures go (some 60 MB at 4K).
    fn rest(&mut self) {
        self.size = (0, 0);
        for s in self.sheets.drain(..) {
            // SAFETY: called with the window's context current, once no
            // image of the window is theirs
            unsafe {
                self.gl.delete_framebuffer(s.fbo);
                self.gl.delete_texture(s.texture);
            }
        }
    }

    /// The window showed what was painted.
    pub fn shown(&self) {
        // SAFETY: the render context is alive
        unsafe { (self.mpv.lib.render_swapped)(self.ctx) }
    }
}

impl Drop for Easel {
    fn drop(&mut self) {
        // SAFETY: dropped in the notifier's teardown, the context current
        unsafe {
            (self.mpv.lib.render_on_update)(self.ctx, None, std::ptr::null_mut());
            (self.mpv.lib.render_free)(self.ctx);
        }
        self.rest();
    }
}

unsafe fn sheet(gl: &glow::Context, (w, h): (u32, u32)) -> Result<Sheet, String> {
    let texture = gl.create_texture()?;
    gl.bind_texture(glow::TEXTURE_2D, Some(texture));
    gl.tex_image_2d(glow::TEXTURE_2D, 0, glow::RGBA8 as i32, w as i32, h as i32, 0, glow::RGBA, glow::UNSIGNED_BYTE, glow::PixelUnpackData::Slice(None));
    for (p, v) in [(glow::TEXTURE_MIN_FILTER, glow::LINEAR), (glow::TEXTURE_MAG_FILTER, glow::LINEAR), (glow::TEXTURE_WRAP_S, glow::CLAMP_TO_EDGE), (glow::TEXTURE_WRAP_T, glow::CLAMP_TO_EDGE)] {
        gl.tex_parameter_i32(glow::TEXTURE_2D, p, v as i32);
    }
    gl.bind_texture(glow::TEXTURE_2D, None);
    let fbo = gl.create_framebuffer()?;
    gl.bind_framebuffer(glow::FRAMEBUFFER, Some(fbo));
    gl.framebuffer_texture_2d(glow::FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, Some(texture), 0);
    let whole = gl.check_framebuffer_status(glow::FRAMEBUFFER) == glow::FRAMEBUFFER_COMPLETE;
    if !whole {
        gl.delete_framebuffer(fbo);
        gl.delete_texture(texture);
        return Err("incomplete framebuffer".into());
    }
    Ok(Sheet { texture, fbo })
}

/// OpenGL as mpv takes it for granted (render_gl.h). Slint leaves its own
/// behind: with it, frames decoded by the card come out with black dashes
/// all over.
unsafe fn clean(gl: &glow::Context, samplers: bool) {
    for c in [glow::BLEND, glow::STENCIL_TEST, glow::SCISSOR_TEST, glow::CULL_FACE, glow::DEPTH_TEST, glow::DITHER] {
        gl.disable(c);
    }
    gl.color_mask(true, true, true, true);
    gl.pixel_store_i32(glow::UNPACK_ALIGNMENT, 4);
    for p in [glow::UNPACK_ROW_LENGTH, glow::UNPACK_SKIP_PIXELS, glow::UNPACK_SKIP_ROWS] {
        gl.pixel_store_i32(p, 0);
    }
    gl.use_program(None);
    gl.bind_vertex_array(None);
    gl.bind_buffer(glow::ARRAY_BUFFER, None);
    for i in 0..8 {
        gl.active_texture(glow::TEXTURE0 + i);
        gl.bind_texture(glow::TEXTURE_2D, None);
        if samplers {
            gl.bind_sampler(i, None);
        }
    }
    gl.active_texture(glow::TEXTURE0);
}

/// Told from mpv's threads that there may be a frame: one redraw asked of
/// the window at a time.
struct Wake {
    ui: slint::Weak<crate::AppWindow>,
    asked: AtomicBool,
}

extern "C" fn wake(data: *mut c_void) {
    // SAFETY: the Wake given to `Easel::new`, which is never freed
    let wake: &'static Wake = unsafe { &*(data as *const Wake) };
    if wake.asked.swap(true, Ordering::AcqRel) {
        return;
    }
    let sent = wake.ui.upgrade_in_event_loop(|ui| {
        wake.asked.store(false, Ordering::Release);
        ui.window().request_redraw();
    });
    if sent.is_err() {
        wake.asked.store(false, Ordering::Release);
    }
}

type Ready = Box<dyn FnOnce(Result<(), String>)>;

/// The window's end of it: the rendering notifier tells it of each frame
/// (main.rs), and the app what to show in it (pages/film.rs).
#[derive(Default)]
pub struct Canvas {
    /// The window draws with OpenGL (the software renderer has no notifier).
    gl: Cell<bool>,
    /// To be made in the next frame, the only place where it can be.
    asked: RefCell<Option<(Arc<Mpv>, Display, Ready)>>,
    easel: RefCell<Option<Easel>>,
    wake: Cell<Option<&'static Wake>>,
    showing: Cell<bool>,
    painted: Cell<bool>,
}

impl Canvas {
    pub fn set_gl(&self, on: bool) {
        self.gl.set(on);
    }

    pub fn has_gl(&self) -> bool {
        self.gl.get()
    }

    pub fn has_easel(&self) -> bool {
        self.easel.borrow().is_some()
    }

    /// Gets it ready to show what `mpv` plays, and says when it is.
    pub fn prepare(&self, ui: &crate::AppWindow, mpv: Arc<Mpv>, ready: impl FnOnce(Result<(), String>) + 'static) {
        if self.easel.borrow().is_some() {
            return ready(Ok(()));
        }
        *self.asked.borrow_mut() = Some((mpv, display(ui.window()), Box::new(ready)));
        ui.window().request_redraw();
    }

    /// Whether what mpv has goes to the window.
    pub fn show(&self, ui: &crate::AppWindow, on: bool) {
        self.showing.set(on);
        ui.window().request_redraw();
    }

    /// The window is about to be drawn.
    pub fn before(&self, ui: &crate::AppWindow, api: &slint::GraphicsAPI) {
        let slint::GraphicsAPI::NativeOpenGL { get_proc_address } = api else { return };
        let asked = self.asked.borrow_mut().take();
        if let Some((mpv, display, ready)) = asked {
            let wake_data = self.wake.get().unwrap_or_else(|| Box::leak(Box::new(Wake { ui: ui.as_weak(), asked: AtomicBool::new(false) })));
            self.wake.set(Some(wake_data));
            let made = Easel::new(mpv, *get_proc_address, display, wake, wake_data as *const Wake as *mut c_void);
            let said = made.map(|e| drop(self.easel.borrow_mut().replace(e)));
            // not from inside a frame
            slint::Timer::single_shot(std::time::Duration::ZERO, move || ready(said));
        }
        let mut easel = self.easel.borrow_mut();
        let Some(easel) = easel.as_mut() else { return };
        if !self.showing.get() {
            return easel.rest();
        }
        let film = ui.global::<crate::Film>();
        let side = |n: i32| u32::try_from(n).unwrap_or(0);
        if let Some(frame) = easel.paint((side(film.get_room_w()), side(film.get_room_h()))) {
            film.set_frame(frame);
            self.painted.set(true);
        }
    }

    /// It has been.
    pub fn after(&self) {
        if self.painted.take() {
            if let Some(easel) = self.easel.borrow().as_ref() {
                easel.shown();
            }
        }
    }

    /// The window's context is about to go.
    pub fn teardown(&self) {
        self.easel.borrow_mut().take();
    }
}

fn display(window: &slint::Window) -> Display {
    use raw_window_handle::{HasDisplayHandle, RawDisplayHandle};
    let handle = window.window_handle();
    let raw = handle.display_handle().map(|h| h.as_raw());
    match raw {
        Ok(RawDisplayHandle::Wayland(d)) => Display::Wayland(d.display.as_ptr()),
        Ok(RawDisplayHandle::Xlib(d)) => d.display.map_or(Display::Other, |d| Display::X11(d.as_ptr())),
        _ => Display::Other,
    }
}
