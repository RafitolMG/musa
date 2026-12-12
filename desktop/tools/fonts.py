#!/usr/bin/env python3
"""Fits the bundled fonts (assets/fonts) to what the web draws.

- Inter: the variable font, cut to the weights the web serves. The web's
  @font-face declares `font-weight: 400 700`, so Chrome draws the 750 and 800
  of the page and section titles at 700; with the whole 100-900 axis the app
  drew them heavier. The `opsz` axis is pinned at its default, 14, which is
  where the web's files are and what Slint used anyway (it never sets it).
- VT323: a password field shows U+25CF for each character and VT323 has no
  such glyph, so the login field fell back to a system font. It now maps to
  VT323's bullet, the U+2022 Chrome masks a password with.

Both are SIL OFL fonts without Reserved Font Names, so the changed files keep
their names; the licences stay next to them. Running it again changes nothing.

    python3 -m venv /tmp/fa && /tmp/fa/bin/pip install fonttools
    /tmp/fa/bin/python tools/fonts.py
    /tmp/fa/bin/python tools/fonts.py --inter ~/Downloads/InterVariable.ttf   # from a new upstream file
"""

import argparse
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

FONTS = Path(__file__).resolve().parent.parent / "assets" / "fonts"

INTER_WEIGHTS = (400, 700)
INTER_OPSZ = 14
PASSWORD_CHARACTER = 0x25CF
BULLET = 0x2022


def inter(src: Path, dst: Path):
    font = TTFont(src)
    axes = {a.axisTag: a for a in font["fvar"].axes}
    limits = {"wght": INTER_WEIGHTS}
    if "opsz" in axes:
        limits["opsz"] = INTER_OPSZ
    wght = axes["wght"]
    if (wght.minValue, wght.maxValue) == INTER_WEIGHTS and "opsz" not in axes:
        print(f"{dst.name}: already wght {INTER_WEIGHTS[0]}-{INTER_WEIGHTS[1]}")
        return
    cut = instancer.instantiateVariableFont(font, limits)
    cut.save(dst)
    print(f"{dst.name}: wght {INTER_WEIGHTS[0]}-{INTER_WEIGHTS[1]}, opsz {INTER_OPSZ}")


def vt323(path: Path):
    font = TTFont(path)
    bullet = font.getBestCmap()[BULLET]
    changed = False
    for table in font["cmap"].tables:
        if table.isUnicode() and PASSWORD_CHARACTER not in table.cmap and BULLET in table.cmap:
            table.cmap[PASSWORD_CHARACTER] = bullet
            changed = True
    if changed:
        # the signature is of the old file
        if "DSIG" in font:
            del font["DSIG"]
        font.save(path)
    print(f"{path.name}: U+25CF {'now draws' if changed else 'already draws'} the bullet")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--inter", type=Path, help="an upstream Inter variable font to start from")
    args = ap.parse_args()
    inter(args.inter or FONTS / "Inter.ttf", FONTS / "Inter.ttf")
    vt323(FONTS / "VT323.ttf")


if __name__ == "__main__":
    main()
