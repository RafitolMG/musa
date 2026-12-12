#!/usr/bin/env python3
"""Which font draws each text of the desktop app, and does it have the glyphs?

Reads every .slint file under ui/, finds each Text / TextInput (and the
components built on them), follows `root.prop` through the places that use the
component, and works out the family (Theme.sans / pixel / display, Inter by
default) and every string the element can show: literals and the i18n strings
behind T.tr / T.n / T.p / T.p2 in both languages. Each character is checked
against the cmap of the font bundled for that family; anything missing would
be drawn by a system font.

Also checked: the U+25CF Slint draws for each character of a password field,
and `.to-uppercase()`. The ♥ and ⋯ are fine where GlyphText draws them as icons.

What the element shows from Rust or from the server is listed as `dyn`, to be
looked at by hand (--list puts next to it the i18n keys and literals Rust sets
a property or field of that name to, a guess by name). Titles and artists can
be in any script and fall back; that's expected.

The families come from Theme (ui/theme.slint); a family the window's
`default-font-family` covers is Inter. Slint resolves a family by name among
the fonts the .slint files import before the system's, and Inter's weights
come from its `wght` axis (see tools/fonts.py), so nothing here depends on
what's installed.

    python3 -m venv /tmp/fa && /tmp/fa/bin/pip install fonttools
    /tmp/fa/bin/python tools/font_audit.py            # problems only
    /tmp/fa/bin/python tools/font_audit.py --list     # every element
    /tmp/fa/bin/python tools/font_audit.py --list --family VT323
"""

import argparse
import json
import re
import sys
from pathlib import Path

from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent
UI = ROOT / "ui"

# What Slint itself draws in place of what was typed.
PASSWORD_CHARACTER = "\u25cf"
# What GlyphText (ui/widgets/base.slint) draws as icons.
GLYPH_ICONS = "\u2665\u22ef"

TOKEN = re.compile(
    r"""
    (?P<ws>\s+)
  | (?P<comment>//[^\n]*|/\*.*?\*/)
  | (?P<str>"(?:[^"\\]|\\.)*")
  | (?P<color>\#[0-9a-fA-F]+)
  | (?P<num>\d+(?:\.\d+)?[a-z%]*)
  | (?P<ident>[A-Za-z_][A-Za-z0-9_-]*)
  | (?P<op><=>|:=|=>|==|!=|>=|<=|&&|\|\||->|[{}()\[\];:,.?!+\-*/<>@%=])
    """,
    re.S | re.X,
)


class Tok:
    __slots__ = ("kind", "text", "line")

    def __init__(self, kind, text, line):
        self.kind, self.text, self.line = kind, text, line

    def __repr__(self):
        return self.text


def tokenize(src):
    out, pos, line = [], 0, 1
    while pos < len(src):
        m = TOKEN.match(src, pos)
        if not m:
            raise SyntaxError(f"line {line}: can't read {src[pos:pos + 20]!r}")
        kind = m.lastgroup
        if kind not in ("ws", "comment"):
            out.append(Tok(kind, m.group(), line))
        line += m.group().count("\n")
        pos = m.end()
    return out


def unquote(s):
    body = s[1:-1]
    if "\\{" in body:
        # interpolation: keep the literal parts
        body = re.sub(r"\\\{[^}]*\}", "", body)
    return re.sub(r"\\u\{([0-9a-fA-F]+)\}", lambda m: chr(int(m.group(1), 16)),
                  body.replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\"))


class Element:
    def __init__(self, type_, id_, file, line, component, repeat=None):
        self.type, self.id, self.file, self.line = type_, id_, file, line
        self.component = component  # "file::Name" of the component it's written in
        self.bindings = {}  # prop -> list of tokens
        self.declared = {}  # prop -> default tokens (or None), for `property` declarations
        self.children = []
        self.functions = {}  # name -> body tokens
        self.repeat = repeat


class Component:
    def __init__(self, name, base, file, line):
        self.name, self.base, self.file, self.line = name, base, file, line
        self.root = None


def skip_balanced(toks, i):
    """toks[i] opens a bracket; returns the index past its match."""
    depth = 0
    while i < len(toks):
        t = toks[i].text
        if t in "([{" and toks[i].kind == "op":
            depth += 1
        elif t in ")]}" and toks[i].kind == "op":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return i


def read_expr(toks, i):
    """An expression up to `;` (or a `{ block }`); returns (tokens, next index)."""
    if toks[i].text == "{":
        j = skip_balanced(toks, i)
        if j < len(toks) and toks[j].text == ";":
            return toks[i:j], j + 1
        return toks[i:j], j
    start, depth = i, 0
    while i < len(toks):
        t = toks[i]
        if t.kind == "op" and t.text in "([{":
            depth += 1
        elif t.kind == "op" and t.text in ")]}":
            if depth == 0:
                return toks[start:i], i
            depth -= 1
        elif t.text == ";" and depth == 0:
            return toks[start:i], i + 1
        i += 1
    return toks[start:i], i


class Parser:
    def __init__(self):
        self.components = {}  # "file::Name" -> Component
        self.elements = []
        self.imports = {}  # file -> {local name: "file::Name"}
        self.ids = {}  # "file::Name" -> {id: Element}
        self.globals = {}  # Name -> Element holding its properties and functions

    def resolve(self, file, name):
        """The component `name` means in `file`: its own, or an imported one."""
        if name is None:
            return None
        if f"{file}::{name}" in self.components:
            return f"{file}::{name}"
        return self.imports.get(file, {}).get(name)

    def link(self):
        for el in self.elements:
            el.ctype = self.resolve(el.file, el.type)

    def parse_file(self, path):
        toks = tokenize(path.read_text())
        rel = str(path.relative_to(ROOT))
        i = 0
        while i < len(toks):
            t = toks[i].text
            if t == "component":
                name = toks[i + 1].text
                j = i + 2
                base = None
                if toks[j].text == "inherits":
                    base = toks[j + 1].text
                    j += 2
                key = f"{rel}::{name}"
                comp = Component(name, base, rel, toks[i].line)
                comp.key = key
                self.components[key] = comp
                el = Element(base or "Empty", None, rel, toks[i].line, key)
                el.is_component_root = True
                comp.root = el
                self.elements.append(el)
                i = self.parse_body(toks, j + 1, el, key, rel)
            elif t == "global":
                name = toks[i + 1].text
                el = Element("Global", None, rel, toks[i].line, f"{rel}::{name}")
                el.is_component_root = True
                self.globals[name] = el
                i = self.parse_body(toks, i + 3, el, el.component, rel)
            elif t in ("struct", "enum"):
                j = i + 2
                if toks[j].text == "{":
                    i = skip_balanced(toks, j)
                else:
                    i = j
            elif t == "import":
                j = i
                while toks[j].text != ";":
                    j += 1
                stmt = toks[i:j]
                if stmt[1].text == "{" and stmt[-2].text == "from":
                    src = (path.parent / unquote(stmt[-1].text)).resolve()
                    names = [x.text for x in stmt[2:stmt.index(next(x for x in stmt if x.text == "}"))]]
                    k = 0
                    while k < len(names):
                        if names[k] == ",":
                            k += 1
                            continue
                        orig = local = names[k]
                        if k + 2 < len(names) and names[k + 1] == "as":
                            local = names[k + 2]
                            k += 2
                        if src.is_relative_to(ROOT):
                            self.imports.setdefault(rel, {})[local] = f"{src.relative_to(ROOT)}::{orig}"
                        k += 1
                i = j + 1
            else:
                i += 1

    def parse_body(self, toks, i, el, comp, rel):
        """Parses after the `{` of an element; returns the index past its `}`."""
        while i < len(toks):
            t = toks[i]
            if t.text == "}":
                return i + 1
            if t.text in ("states", "transitions") and toks[i + 1].text == "[":
                i = skip_balanced(toks, i + 1)
                continue
            if t.text == "animate":
                while toks[i].text != "{":
                    i += 1
                i = skip_balanced(toks, i)
                continue
            if t.text == "@":
                i += 2
                continue
            if t.text in ("callback",):
                _, i = read_expr(toks, i)
                continue
            if t.text in ("function", "public", "pure", "protected") or t.text == "changed":
                j = i
                while toks[j].text not in ("{", ";"):
                    j += 1
                if toks[j].text == ";":  # pure callback ...;
                    i = j + 1
                    continue
                end = skip_balanced(toks, j)
                words = [x.text for x in toks[i:j]]
                if "function" in words:
                    el.functions[words[words.index("function") + 1]] = toks[j + 1:end - 1]
                i = end
                continue
            if t.text in ("in", "out", "in-out", "private", "property"):
                j = i
                while toks[j].text != "property":
                    j += 1
                j += 1
                if toks[j].text == "<":
                    depth = 0
                    while True:
                        if toks[j].text == "<":
                            depth += 1
                        elif toks[j].text == ">":
                            depth -= 1
                            if depth == 0:
                                break
                        j += 1
                    j += 1
                name = toks[j].text
                j += 1
                if toks[j].text == ":":
                    expr, i = read_expr(toks, j + 1)
                    el.declared[name] = expr
                elif toks[j].text == "<=>":
                    expr, i = read_expr(toks, j + 1)
                    el.declared[name] = None
                    el.bindings[name] = [Tok("dyn", "<=>", t.line)] + expr
                else:
                    el.declared[name] = []
                    i = j + 1 if toks[j].text == ";" else j
                continue
            if t.text in ("if", "for"):
                j = i
                depth = 0
                while not (toks[j].text == ":" and depth == 0):
                    if toks[j].text in "([":
                        depth += 1
                    elif toks[j].text in ")]":
                        depth -= 1
                    j += 1
                repeat = " ".join(x.text for x in toks[i:j])
                i = self.parse_child(toks, j + 1, el, comp, rel, repeat)
                continue
            if t.kind == "ident":
                nxt = toks[i + 1].text
                if nxt == ":=" or (nxt == "{" and t.text[0].isupper()):
                    i = self.parse_child(toks, i, el, comp, rel, None)
                    continue
                if nxt == ":":
                    expr, i = read_expr(toks, i + 2)
                    el.bindings[t.text] = expr
                    continue
                if nxt == "<=>":
                    expr, i = read_expr(toks, i + 2)
                    el.bindings[t.text] = [Tok("dyn", "<=>", t.line)] + expr
                    continue
                if nxt in ("=>", "("):
                    while toks[i].text != "{":
                        i += 1
                    i = skip_balanced(toks, i)
                    continue
            i += 1
        return i

    def parse_child(self, toks, i, parent, comp, rel, repeat):
        id_ = None
        if toks[i + 1].text == ":=":
            id_ = toks[i].text
            i += 2
        type_ = toks[i].text
        child = Element(type_, id_, rel, toks[i].line, comp, repeat)
        if id_:
            self.ids.setdefault(comp, {})[id_] = child
        child.is_component_root = False
        parent.children.append(child)
        self.elements.append(child)
        return self.parse_body(toks, i + 2, child, comp, rel)


def text_kind(p, el, depth=0):
    """'Text' / 'TextInput' when the element is, or is built on, one of them."""
    if el.type in ("Text", "TextInput"):
        return el.type
    c = p.components.get(el.ctype)
    if c and depth < 10:
        return text_kind(p, c.root, depth + 1)
    return None


def instances(p, comp_name):
    """Elements that instantiate `comp_name`, and components that inherit it."""
    return [e for e in p.elements if e.ctype == comp_name]


def lookup(p, el, prop, chain, depth=0):
    """The expressions `prop` of element `el` can take: [(tokens, comp, chain)]."""
    if prop in el.bindings:
        return [(el.bindings[prop], el.component, chain)]
    # a component's own properties and defaults, then its base
    c = p.components.get(el.ctype)
    if c and c.root is not el:
        return lookup(p, c.root, prop, [el] + chain, depth + 1)
    if prop in el.declared and el.declared[prop] is not None:
        return [(el.declared[prop], el.component, chain)]
    return []


def root_prop(p, comp, prop, chain, depth):
    """`root.prop` inside component `comp`, seen from the instance at chain[0]."""
    c = p.components[comp]
    if depth > 12:
        return [("dyn", f"{short(comp)}: root.{prop} (too deep)")]
    if chain:
        inst, rest = chain[0], chain[1:]
        if prop in inst.bindings:
            return evaluate(p, inst.bindings[prop], inst.component, rest, depth + 1)
        return root_default(p, c, prop, chain, depth)
    # no known instance: every instance in the code
    out = []
    users = instances(p, comp)
    for inst in users:
        for chain2 in chains(p, inst):
            if prop in inst.bindings:
                out += evaluate(p, inst.bindings[prop], inst.component, chain2, depth + 1)
            else:
                out += root_default(p, c, prop, [inst] + chain2, depth)
    if not users:
        out += root_default(p, c, prop, [], depth)
    return out


def root_default(p, c, prop, chain, depth):
    el = c.root
    if prop in el.bindings:
        return evaluate(p, el.bindings[prop], c.key, chain, depth + 1)
    if prop in el.declared:
        if el.declared[prop] is None:
            return [("dyn", f"{c.name}: {prop} <=>")]
        return evaluate(p, el.declared[prop], c.key, chain, depth + 1)
    base = p.components.get(c.root.ctype)
    if base:
        # a property of the base component, bound (or not) on this root
        return root_default(p, base, prop, chain, depth + 1)
    return []


def chains(p, el, depth=0):
    """Every chain of instances above the component `el` is written in."""
    comp = el.component
    users = instances(p, comp)
    if not users or depth > 8:
        return [[]]
    out = []
    for u in users:
        for rest in chains(p, u, depth + 1):
            out.append([u] + rest)
    return out


def short(key):
    return key.split("::")[-1]


def split_args(toks):
    args, cur, depth = [], [], 0
    for t in toks:
        if t.kind == "op" and t.text in "([{":
            depth += 1
        elif t.kind == "op" and t.text in ")]}":
            depth -= 1
        if t.text == "," and depth == 0:
            args.append(cur)
            cur = []
        else:
            cur.append(t)
    args.append(cur)
    return args


STRING_METHODS = ("to-uppercase", "to-lowercase", "trim")
BUILTINS = ("max", "min", "round", "floor", "ceil", "abs", "mod", "clamp", "sqrt", "rgb", "rgba", "hsv",
            "animation-tick", "debug")


def path_sources(p, parts, call, comp, chain, depth):
    """`root.x`, `id.x`, `Global.x`, `Global.fn()`, `fn()`, `item.field`..."""
    if depth > 14:
        return [("dyn", ".".join(parts))]
    head = parts[0]
    if head == "Theme" and len(parts) == 2:
        return [("theme", parts[1])]
    if head == "Icons":
        return []
    c = p.components.get(comp)
    if head == "root" and len(parts) >= 2:
        if len(parts) > 2:
            return [("dyn", f"{short(comp)}: {'.'.join(parts)}")]
        if call and c is not None and parts[1] in c.root.functions:
            return evaluate(p, c.root.functions[parts[1]], comp, chain, depth + 1)
        if c is not None:
            return root_prop(p, comp, parts[1], chain, depth + 1)
    if len(parts) == 1 and call and c is not None and head in c.root.functions:
        return evaluate(p, c.root.functions[head], comp, chain, depth + 1)
    g = p.globals.get(head)
    if g is not None and len(parts) == 2:
        member = parts[1]
        if call and member in g.functions:
            return evaluate(p, g.functions[member], g.component, [], depth + 1)
        out = [("dyn", ".".join(parts))]  # Rust can set it
        if g.declared.get(member):
            out += evaluate(p, g.declared[member], g.component, [], depth + 1)
        return out
    target = p.ids.get(comp, {}).get(head)
    if target is not None and len(parts) == 2:
        out = []
        for toks2, comp2, ch2 in lookup(p, target, parts[1], chain):
            out += evaluate(p, toks2, comp2, ch2, depth + 1)
        return out
    if head[0].isupper() and len(parts) == 1:
        return []  # an enum or a type
    return [("dyn", f"{short(comp)}: {'.'.join(parts)}" + ("()" if call else ""))]


def evaluate(p, toks, comp, chain, depth=0):
    """What an expression can produce: [('lit', s) | ('key', k) | ('dyn', what) | ('upper',)]."""
    out = []
    i = 0
    while i < len(toks):
        t = toks[i]
        prev = toks[i - 1].text if i else ""
        nxt = toks[i + 1].text if i + 1 < len(toks) else ""
        if t.kind == "str":
            if prev not in ("==", "!=") and nxt not in ("==", "!="):
                out.append(("lit", unquote(t.text)))
            i += 1
            continue
        if t.text == "T" and nxt == "." and i + 3 < len(toks) and toks[i + 3].text == "(":
            fn = toks[i + 2].text
            end = skip_balanced(toks, i + 3)
            args = split_args(toks[i + 4:end - 1])
            if fn == "glyph-words":  # the words of a text, not a key
                out += evaluate(p, args[0], comp, chain, depth + 1)
                i = end
                continue
            for k in evaluate(p, args[0], comp, chain, depth + 1):
                out.append(("key", k[1]) if k[0] == "lit" else ("dyn", "key " + str(k[1])) if k[0] == "dyn" else k)
            values = {"tr": [], "n": [], "p": [2], "p2": [2, 4]}.get(fn, [])
            for v in values:
                if v < len(args):
                    out += evaluate(p, args[v], comp, chain, depth + 1)
            i = end
            continue
        if t.text in STRING_METHODS and prev == ".":
            # `T.tr("x").to-uppercase()`
            if t.text == "to-uppercase":
                out.append(("upper",))
            i += 1
            continue
        if t.kind == "ident" and prev != "." and t.text not in ("true", "false", "self", "parent"):
            j = i + 1
            parts = [t.text]
            while j + 1 < len(toks) and toks[j].text == "." and toks[j + 1].kind == "ident":
                parts.append(toks[j + 1].text)
                j += 2
            call = j < len(toks) and toks[j].text == "("
            if call:
                j = skip_balanced(toks, j)
            if parts[-1] in STRING_METHODS:
                if parts[-1] == "to-uppercase":
                    out.append(("upper",))
                parts.pop()
                call = False
            if parts and not (len(parts) == 1 and call and parts[0] in BUILTINS):
                out += path_sources(p, parts, call, comp, chain, depth)
            i = j
            continue
        i += 1
    return out


RUST_STR = re.compile(r'"((?:[^"\\]|\\.)*)"')
RUST_KEY = re.compile(r'\b(?:t|tp)\(\s*(?:&[^,]*,\s*)?"([a-zA-Z][\w.]*)"')


def balanced(src, i):
    """src[i] opens a bracket: the text up to its match."""
    depth = 0
    for j in range(i, len(src)):
        if src[j] in "([{":
            depth += 1
        elif src[j] in ")]}":
            depth -= 1
            if depth == 0:
                return src[i:j + 1]
    return src[i:]


def rust_sources():
    """What Rust puts in each property or struct field, by name: i18n keys and literals.

    Only the direct cases (`g.set_x(self.t("key").into())`, `x: self.t("key").into()`):
    a heuristic to put a face to the `dyn` ones, not a proof.
    """
    found = {}

    def add(name, expr):
        keys = RUST_KEY.findall(expr)
        lits = [m.group(1) for m in RUST_STR.finditer(expr) if m.group(1) not in keys]
        lits = [re.sub(r"\{[^}]*\}", "", x).replace("\\n", "\n") for x in lits]
        lits = [re.sub(r"\\u\{([0-9a-fA-F]+)\}", lambda m: chr(int(m.group(1), 16)), x) for x in lits]
        if keys or any(x.strip() for x in lits):
            entry = found.setdefault(name.replace("_", "-"), (set(), set()))
            entry[0].update(keys)
            entry[1].update(x for x in lits if x.strip())

    for f in (ROOT / "src").rglob("*.rs"):
        src = re.sub(r"//[^\n]*", "", f.read_text())
        for m in re.finditer(r"\.set_([a-z0-9_]+)\(", src):
            add(m.group(1), balanced(src, m.end() - 1))
        for m in re.finditer(r"[{,]\s*([a-z_][a-z0-9_]*): (?![&'a-zA-Z_:<>\[\]]+[,)=])", src):
            rest = src[m.end():m.end() + 400]
            depth, end = 0, len(rest)
            for j, c in enumerate(rest):
                if c in "([{":
                    depth += 1
                elif c in ")]}":
                    if depth == 0:
                        end = j
                        break
                    depth -= 1
                elif c == "," and depth == 0:
                    end = j
                    break
            add(m.group(1), rest[:end])
    return found


def theme_families():
    src = (UI / "theme.slint").read_text()
    return dict(re.findall(r'property <string> (\w+): "([^"]+)"', src))


def load_fonts():
    cmaps = {}
    for f in (ROOT / "assets" / "fonts").glob("*.ttf"):
        font = TTFont(f)
        name = font["name"].getDebugName(16) or font["name"].getDebugName(1)
        cmaps[name] = set(font.getBestCmap())
    return cmaps


def family_of(p, el, chain, themes):
    exprs = lookup(p, el, "font-family", chain)
    if not exprs:
        return {themes["sans"]}
    fams = set()
    for toks, comp, ch in exprs:
        for kind, *val in evaluate(p, toks, comp, ch):
            if kind == "theme":
                fams.add(themes.get(val[0], val[0]))
            elif kind == "lit":
                fams.add(val[0])
            elif kind == "dyn":
                fams.add("?" + val[0])
    return fams or {themes["sans"]}


def weight_of(p, el, chain):
    ws = set()
    for toks, comp, ch in lookup(p, el, "font-weight", chain):
        nums = [t.text for t in toks if t.kind == "num"]
        if nums:
            ws.update(nums)
        elif len(toks) == 3 and toks[0].text == "root" and comp in p.components:
            # `font-weight: root.font-weight`: what the instance binds, or the default
            c = p.components[comp]
            inst = ch[0] if ch else None
            if inst is not None and toks[2].text in inst.bindings:
                ws.update(t.text for t in inst.bindings[toks[2].text] if t.kind == "num")
            elif toks[2].text in c.root.declared:
                ws.update(t.text for t in (c.root.declared[toks[2].text] or []) if t.kind == "num")
        else:
            ws.add(" ".join(t.text for t in toks))
    return ws or {"400"}


def strings_for(sources, dicts, rust):
    upper = any(s[0] == "upper" for s in sources)
    out = []
    more = []
    for s in sources:
        if s[0] == "dyn":
            name = re.split(r"[ .:]", s[1].strip())[-1]
            keys, lits = rust.get(name, ((), ()))
            more += [("key", k) for k in keys] + [("lit", x) for x in lits]
    for s in sources + more:
        if s[0] == "lit" and s[1] in dicts["es"]:
            s = ("key", s[1])  # a key Rust hands to a helper
        if s[0] == "lit":
            out.append((s[1], f'"{s[1]}"'))
        elif s[0] == "key":
            for lang, d in dicts.items():
                v = d.get(s[1])
                if v is None:
                    out.append(("", f"missing key {s[1]} ({lang})"))
                    continue
                for x in ([v] if isinstance(v, str) else v.values()):
                    out.append((re.sub(r"\{\w+\}", "", x), f"{s[1]} ({lang})"))
    if upper:
        out += [(s.upper(), w + " upper") for s, w in out]
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--list", action="store_true", help="print every text element")
    ap.add_argument("--family", help="only elements that can use this family")
    args = ap.parse_args()

    p = Parser()
    for f in sorted(UI.rglob("*.slint")):
        p.parse_file(f)
    p.link()
    themes = theme_families()
    rust = rust_sources()
    cmaps = load_fonts()
    dicts = {lang: json.loads((ROOT / "i18n" / f"{lang}.json").read_text()) for lang in ("es", "en")}
    extra = json.loads((ROOT / "i18n" / "desktop.json").read_text())
    for lang in dicts:
        dicts[lang] = {**extra.get(lang, {}), **dicts[lang]}

    problems = 0
    for el in p.elements:
        kind = text_kind(p, el)
        if not kind or getattr(el, "is_component_root", False):
            continue
        # every place the element ends up, merged by family
        by_family = {}
        for chain in chains(p, el):
            fams = family_of(p, el, chain, themes)
            sources = []
            for toks, comp, ch in lookup(p, el, "text", chain):
                sources += evaluate(p, toks, comp, ch)
            password = any(
                "password" in " ".join(t.text for t in toks)
                for toks, _, _ in lookup(p, el, "input-type", chain)
            )
            for fam in fams:
                agg = by_family.setdefault(fam, {"sources": [], "weights": set(), "password": False, "via": 0})
                agg["sources"] += sources
                agg["weights"] |= weight_of(p, el, chain)
                agg["password"] |= password
                agg["via"] += 1
        where = f"{el.file}:{el.line}"
        for fam, agg in sorted(by_family.items()):
            if args.family and args.family != fam:
                continue
            sources = agg["sources"]
            texts = strings_for(sources, dicts, rust)
            if agg["password"]:
                texts.append((PASSWORD_CHARACTER, "password mask"))
            missing = []
            cmap = cmaps.get(fam)
            if fam.startswith("?"):
                pass
            elif cmap is None:
                missing.append(("not bundled", "", ""))
            else:
                # a Text shown only when T.glyph-words finds nothing leaves those to GlyphText
                icons = GLYPH_ICONS if "glyph-words" in (el.repeat or "") else ""
                for s, why in texts:
                    bad = sorted({c for c in s if ord(c) >= 0x20 and ord(c) not in cmap and c not in icons})
                    if bad:
                        missing.append(("".join(bad), why, s))
            head = f"{where} [{kind}] {fam} w{','.join(sorted(agg['weights']))}"
            if agg["via"] > 1:
                head += f"  ({agg['via']} places)"
            if missing:
                problems += 1
                print(head)
                for chars, why, s in dict.fromkeys(missing):
                    codes = " ".join(f"U+{ord(c):04X}" for c in chars) if chars != "not bundled" else ""
                    print(f"    lacks {chars!r} {codes} in {why}: {s[:70]!r}")
            elif args.list:
                print(head)
                dyn = sorted({s[1] for s in sources if s[0] == "dyn"})
                keys = sorted({s[1] for s in sources if s[0] == "key"})
                lits = sorted({s[1] for s in sources if s[0] == "lit" and s[1].strip()})
                if any(s[0] == "upper" for s in sources):
                    lits.append("(uppercased)")
                for d in dyn:
                    keys2, lits2 = rust.get(re.split(r"[ .:]", d.strip())[-1], (set(), set()))
                    keys += sorted(f"{k} (rust)" for k in keys2 | {x for x in lits2 if x in dicts["es"]})
                    lits += sorted(f"{x!r} (rust)" for x in lits2 if x not in dicts["es"])
                for label, items in (("lit", lits), ("key", keys), ("dyn", dyn)):
                    if items:
                        print(f"    {label}: {', '.join(items)[:300]}")
    if not args.list:
        print(f"{problems} element(s) with glyphs their font lacks")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
