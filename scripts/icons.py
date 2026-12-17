#!/usr/bin/env python3
"""The lyre, and every icon, splash and logo drawn from it.

Run from the repo root: python3 scripts/icons.py. Needs rsvg-convert and
Pillow. frontend/assets keeps the 1024 px sources, should capacitor-assets be
wanted again.

The same frame and strings are written by hand in desktop/ui/widgets/lyre.slint,
frontend/src/shared/ui/Lyre.tsx and frontend/index.html (the app's first frame,
which has to match the splash): change them there too.
"""
import io
import subprocess
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
INK, HOT, PAGE, CYAN = '#fdf4ff', '#ff2975', '#0d0420', '#00f0ff'
# The cut of the MUSA wordmark: the frame again, a few units to the side, in
# cyan (and magenta on the dark page). Flat, no blur.
CUT = 4
ON_HOT = ((CYAN, -CUT),)
ON_PAGE = ((CYAN, -CUT), (HOT, CUT))

# 120-unit grid. Both arms meet at the bottom of the bowl; the crossbar sticks
# out past them. Strings run from the crossbar into the bowl.
FRAME = [
    'M22 13C31 19 36 30 32 42C28 54 16 63 18 80C20 97 41 105 60 105',
    'M98 13C89 19 84 30 88 42C92 54 104 63 102 80C100 97 79 105 60 105',
    'M24 30H96',
]
STRINGS = [(46, 30, 103.5), (60, 30, 105), (74, 30, 103.5)]

# The same lyre on a 16x16 grid: x, y, width, height of each run of pixels.
PIXEL_FRAME = [
    (2, 2, 1, 1), (13, 2, 1, 1), (3, 3, 1, 1), (12, 3, 1, 1), (1, 4, 14, 1),
    (3, 5, 1, 2), (12, 5, 1, 2), (2, 7, 1, 5), (13, 7, 1, 5), (3, 12, 1, 1),
    (12, 12, 1, 1), (4, 13, 2, 1), (10, 13, 2, 1), (6, 14, 4, 1),
]
PIXEL_STRINGS = [(5, 5, 1, 8), (7, 5, 2, 9), (10, 5, 1, 8)]


def frame(colour, width, dx=0):
    paths = ''.join(f'<path d="{d}"/>' for d in FRAME)
    return (f'<g transform="translate({dx} 0)" fill="none" stroke="{colour}" stroke-width="{width}" '
            f'stroke-linecap="round" stroke-linejoin="round">{paths}</g>')


def lyre(frame_colour=INK, strings=INK, small=False, cut=()):
    """Strokes in the 120 grid; strings first so the frame covers their ends.
    `small`, for 64 px and under, thickens every line. `cut`: copies of the
    frame, (colour, shift), drawn under everything."""
    fw, sw = (11.5, 8.5) if small else (9, 6)
    out = ''.join(frame(colour, fw, dx) for colour, dx in cut)
    out += f'<g fill="none" stroke="{strings}" stroke-width="{sw}" stroke-linecap="round">'
    out += ''.join(f'<path d="M{x} {a}V{b}"/>' for x, a, b in STRINGS)
    out += '</g>' + frame(frame_colour, fw)
    # A cut to one side only widens the lyre on that side: move it all back,
    # or the gap to the tile's edge is narrower there and it looks off centre.
    shifts = [0] + [dx for _, dx in cut]
    back = -(min(shifts) + max(shifts)) / 2
    return f'<g transform="translate({back:g} 0)">{out}</g>' if back else out


def sized(px):
    """Line weight and cut for an icon drawn at px: thick lines up to 64, the
    cut from 48 (smaller, it is a smear)."""
    return {'small': px <= 64, 'cut': ON_HOT if px >= 48 else ()}


def placed(body, scale, box=120):
    """`body` (120 grid) scaled and centred in a `box`-unit square."""
    s = scale * box / 120
    off = (box - 120 * s) / 2
    return f'<g transform="translate({off:.2f} {off + s:.2f}) scale({s:.4f})">{body}</g>'


def svg(inner, box=120):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {box} {box}">{inner}</svg>'


def app_icon(px, radius=26.0):
    """Magenta tile, white lyre. radius 0: full bleed, for iOS and Android."""
    return svg(f'<rect width="120" height="120" rx="{radius}" fill="{HOT}"/>' + placed(lyre(**sized(px)), 0.78))


def mac_icon(px):
    """macOS draws no mask: the tile is 824 of 1024, rounded 185, as Apple's."""
    k = 120 / 1024
    tile = f'<rect x="{100 * k:.3f}" y="{100 * k:.3f}" width="{824 * k:.3f}" height="{824 * k:.3f}" rx="{185 * k:.3f}" fill="{HOT}"/>'
    return svg(tile + placed(lyre(**sized(px)), 0.78 * 824 / 1024))


def pixel(bg=None, frame=INK, strings=INK):
    rects = ''.join(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{strings}"/>' for x, y, w, h in PIXEL_STRINGS)
    rects += ''.join(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{frame}"/>' for x, y, w, h in PIXEL_FRAME)
    tile = f'<rect width="16" height="16" rx="3" fill="{bg}"/>' if bg else ''
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges">{tile}{rects}</svg>'


def render(source, px):
    png = subprocess.run(['rsvg-convert', '-w', str(px), '-h', str(px)], input=source.encode(), capture_output=True, check=True).stdout
    return Image.open(io.BytesIO(png)).convert('RGBA')


def save(im, path, rgb=False):
    path = ROOT / path
    path.parent.mkdir(parents=True, exist_ok=True)
    (im.convert('RGB') if rgb else im).save(path, optimize=True)


def desktop():
    d = 'desktop/assets/icons'
    at = lambda px: render(app_icon(px), px)
    save(at(32), f'{d}/32x32.png')
    save(at(128), f'{d}/128x128.png')
    save(at(256), f'{d}/128x128@2x.png')
    save(at(512), f'{d}/icon.png')
    # Windows: 16 in pixels, the thick lyre up to 64, the regular one above
    ico = [render(pixel(HOT), 16)] + [at(px) for px in (24, 32, 48, 64, 128, 256)]
    ico[-1].save(ROOT / f'{d}/icon.ico', sizes=[im.size for im in ico], append_images=ico[:-1])
    icns = [render(mac_icon(px), px) for px in (16, 32, 64, 128, 256, 512, 1024)]
    icns[-1].save(ROOT / f'{d}/icon.icns', append_images=icns[:-1])


def mobile():
    a = 'frontend/assets'
    save(render(app_icon(1024, radius=0), 1024), f'{a}/icon-only.png', rgb=True)
    save(render(svg(f'<rect width="120" height="120" fill="{HOT}"/>'), 1024), f'{a}/icon-background.png', rgb=True)
    # Adaptive icons: the launcher's mask may be a circle 66 of 108 wide, so
    # the horns have to stay inside it.
    save(render(svg(placed(lyre(cut=ON_HOT), 0.55)), 1024), f'{a}/icon-foreground.png')
    for name in ('splash.png', 'splash-dark.png'):
        save(splash_at(2732, 2732), f'{a}/{name}', rgb=True)


def splash_at(w, h):
    """The splash filling w x h: drawn square on the long side, cropped."""
    side = max(w, h)
    im = render(svg(f'<rect width="120" height="120" fill="{PAGE}"/>' + placed(lyre(strings=HOT, cut=ON_PAGE), 0.24)), side)
    x, y = (side - w) // 2, (side - h) // 2
    return im.crop((x, y, x + w, y + h))


ANDROID_DENSITIES = {'ldpi': 0.75, 'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
# portrait splash per density, as capacitor-assets made them; landscape is the same turned
ANDROID_SPLASH = {'ldpi': (240, 320), 'mdpi': (320, 480), 'hdpi': (480, 800), 'xhdpi': (720, 1280), 'xxhdpi': (960, 1600), 'xxxhdpi': (1280, 1920)}


def android():
    res = 'frontend/android/app/src/main/res'
    square = lambda px: svg(f'<rect x="4.4" y="4.4" width="111.2" height="111.2" rx="13" fill="{HOT}"/>' + placed(lyre(**sized(px)), 0.72))
    round_ = lambda px: svg(f'<circle cx="60" cy="60" r="57.5" fill="{HOT}"/>' + placed(lyre(**sized(px)), 0.66))
    foreground = svg(placed(lyre(cut=ON_HOT), 0.55))
    for name, k in ANDROID_DENSITIES.items():
        launcher, adaptive = round(48 * k), round(108 * k)
        save(render(square(launcher), launcher), f'{res}/mipmap-{name}/ic_launcher.png')
        save(render(round_(launcher), launcher), f'{res}/mipmap-{name}/ic_launcher_round.png')
        save(render(foreground, adaptive), f'{res}/mipmap-{name}/ic_launcher_foreground.png')
        save(Image.new('RGB', (adaptive, adaptive), HOT), f'{res}/mipmap-{name}/ic_launcher_background.png')
        w, h = ANDROID_SPLASH[name]
        for night in ('', '-night'):
            save(splash_at(w, h), f'{res}/drawable-port{night}-{name}/splash.png', rgb=True)
            save(splash_at(h, w), f'{res}/drawable-land{night}-{name}/splash.png', rgb=True)
    save(splash_at(320, 480), f'{res}/drawable/splash.png', rgb=True)
    save(splash_at(320, 240), f'{res}/drawable-night/splash.png', rgb=True)


def ios():
    xc = 'frontend/ios/App/App/Assets.xcassets'
    # iOS refuses an icon with an alpha channel and puts its own mask on it
    save(render(app_icon(1024, radius=0), 1024), f'{xc}/AppIcon.appiconset/AppIcon-512@2x.png', rgb=True)
    for name in ('splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png'):
        save(splash_at(2732, 2732), f'{xc}/Splash.imageset/{name}', rgb=True)


def vector_drawable(width, viewport, scale, stroke):
    """Android: the white lyre as a vector, for the notification and the
    themed (monochrome) launcher icon."""
    s = scale * viewport / 120
    off = (viewport - 120 * s) / 2
    fw, sw = stroke
    paths = [(f'M{x},{a}V{b}', sw) for x, a, b in STRINGS] + [(d, fw) for d in FRAME]
    body = '\n'.join(
        f'        <path android:pathData="{d}" android:strokeColor="#FFFFFFFF" android:strokeWidth="{w}" '
        f'android:strokeLineCap="round" android:strokeLineJoin="round" />'
        for d, w in paths)
    return (f'<?xml version="1.0" encoding="utf-8"?>\n'
            f'<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
            f'    android:width="{width}dp"\n    android:height="{width}dp"\n'
            f'    android:viewportWidth="{viewport}"\n    android:viewportHeight="{viewport}">\n'
            f'    <group android:translateX="{off:.2f}" android:translateY="{off + s:.2f}" android:scaleX="{s:.4f}" android:scaleY="{s:.4f}">\n'
            f'{body}\n    </group>\n</vector>\n')


def android_vectors():
    res = ROOT / 'frontend/android/app/src/main/res/drawable'
    (res / 'ic_launcher_monochrome.xml').write_text(vector_drawable(108, 108, 0.55, (9, 6)))
    (res / 'ic_stat_music.xml').write_text(vector_drawable(24, 120, 1, (11.5, 8.5)))


def tube_frame():
    """The login's lyre frame: two neon tubes (four lines), split magenta and
    cyan, with a soft magenta glow."""
    paths = lambda colour, width: ''.join(
        f'<path d="{d}" fill="none" stroke="{colour}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"/>'
        for d in FRAME)
    mask = (f'<mask id="m" maskUnits="userSpaceOnUse" x="-20" y="-20" width="160" height="160">'
            f'{paths("#fff", 13)}{paths("#000", 9.5)}{paths("#fff", 6)}{paths("#000", 2.5)}</mask>')
    fill = lambda colour, dx: f'<g transform="translate({dx} 0)"><rect x="-20" y="-20" width="160" height="160" fill="{colour}" mask="url(#m)"/></g>'
    return svg(f'<defs>{mask}<filter id="g" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2.5"/></filter></defs>'
               f'<g filter="url(#g)" opacity="0.55">{fill(HOT, 0)}</g>{fill(HOT, 2)}{fill(CYAN, -2)}{fill(INK, 0)}')


def app_logos():
    img = ROOT / 'desktop/ui/img'
    # the strings are drawn apart, under this
    (img / 'lyre-frame-small.svg').write_text(svg(''.join(frame(c, 11, dx) for c, dx in ON_PAGE) + frame(INK, 11)))
    (img / 'lyre-frame.svg').write_text(tube_frame())
    (ROOT / 'frontend/public/favicon.svg').write_text(pixel(HOT))


if __name__ == '__main__':
    desktop()
    mobile()
    android()
    ios()
    android_vectors()
    app_logos()
