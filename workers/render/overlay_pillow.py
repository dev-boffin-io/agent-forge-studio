"""Pillow fallback for the animated text overlay (used when libass is missing or finds no font).

The studio writes its on-screen text as ASS files (lib/kinetic-text.js and core.project_text_ass).
Normally ffmpeg's `ass` filter (libass) burns them in. When that is not possible — ffmpeg without
libass, or fontconfig that knows no font for the script — this module renders the *same* ASS file
frame by frame with Pillow (+ libraqm for Bengali / Hindi / Arabic ... shaping) and pipes the
transparent frames into ffmpeg's `overlay` filter.

Supported ASS subset (everything the studio itself emits):
  \\an \\pos \\move \\fad \\fs \\fscx \\fscy \\frz \\alpha \\1c \\3c \\bord \\shad \\blur \\be \\clip(rect)
  \\t(t1,t2,[accel,]tags) for the animatable ones, \\k karaoke reveal, \\N line breaks,
  BorderStyle 1 (outline) and 3 (box), bold, per-style colours.

Needs: Pillow with FreeType (libraqm strongly recommended for complex scripts) and ffmpeg/ffprobe.
Importable without ffmpeg; `available()` says whether rendering can work at all.
"""

from __future__ import annotations

import functools
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

try:  # Pillow is optional at import time so core.py keeps loading without it
    from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, features as _pil_features
except Exception:  # pragma: no cover - exercised only on machines without Pillow
    Image = None  # type: ignore


class OverlayError(Exception):
    pass


class OverlayCancelled(OverlayError):
    pass


# ---------------------------------------------------------------------------------------------
# ASS parsing
# ---------------------------------------------------------------------------------------------

_KNOWN_TAGS = ("alpha", "move", "fscx", "fscy", "blur", "bord", "shad", "clip", "fade", "fad",
               "pos", "frz", "an", "fs", "1c", "3c", "1a", "3a", "be", "kf", "ko", "k", "t", "b")
_ANIMATABLE = ("fscx", "fscy", "alpha", "frz", "blur", "bord", "shad", "fs", "c1", "c3", "clip")


def _num(value, default=0.0) -> float:
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return default


def _parse_color(value: str) -> tuple[int, int, int]:
    """'&HBBGGRR&' or '&HAABBGGRR' -> (r, g, b)."""
    digits = re.sub(r"[^0-9A-Fa-f]", "", str(value).replace("&H", "").replace("&h", ""))
    digits = digits.rjust(6, "0")[-6:]
    b, g, r = (int(digits[i:i + 2], 16) for i in (0, 2, 4))
    return r, g, b


def _parse_alpha(value: str) -> int:
    digits = re.sub(r"[^0-9A-Fa-f]", "", str(value).replace("&H", "").replace("&h", "")) or "0"
    return max(0, min(255, int(digits[-2:], 16)))


def _split_tags(block: str) -> list[tuple[str, str]]:
    """'\\an5\\pos(1,2)\\t(0,9,\\fscx50)' -> [('an','5'), ('pos','1,2'), ('t','0,9,\\fscx50')]."""
    out: list[tuple[str, str]] = []
    i, n = 0, len(block)
    while i < n:
        if block[i] != "\\":
            i += 1
            continue
        i += 1
        rest = block[i:]
        name = next((t for t in _KNOWN_TAGS if rest.startswith(t)), None)
        if name is None:  # unknown tag: skip to the next backslash
            j = rest.find("\\")
            i = n if j < 0 else i + j
            continue
        i += len(name)
        if i < n and block[i] == "(":
            depth, j = 0, i
            while j < n:
                if block[j] == "(":
                    depth += 1
                elif block[j] == ")":
                    depth -= 1
                    if depth == 0:
                        break
                j += 1
            out.append((name, block[i + 1:j]))
            i = j + 1
        else:
            j = block.find("\\", i)
            j = n if j < 0 else j
            out.append((name, block[i:j]))
            i = j
    return out


def _tag_values(tags: list[tuple[str, str]], duration_ms: float) -> dict:
    """Fold a tag list into a flat dict of values (+ 'transforms' list)."""
    d: dict = {"transforms": []}
    for name, arg in tags:
        if name == "an":
            d["an"] = int(_num(arg, 5))
        elif name == "pos":
            p = [_num(x) for x in arg.split(",")]
            if len(p) >= 2:
                d["pos"] = (p[0], p[1])
        elif name == "move":
            p = [_num(x) for x in arg.split(",")]
            if len(p) >= 4:
                t1, t2 = (p[4], p[5]) if len(p) >= 6 else (0.0, duration_ms)
                d["move"] = (p[0], p[1], p[2], p[3], t1, t2 if t2 > t1 else duration_ms)
        elif name in ("fad", "fade"):
            p = [_num(x) for x in arg.split(",")]
            if name == "fad" and len(p) >= 2:
                d["fad"] = (p[0], p[1])
        elif name in ("fs", "fscx", "fscy", "frz", "blur", "bord", "shad"):
            d[name] = _num(arg)
        elif name == "be":
            d["blur"] = max(d.get("blur", 0.0), _num(arg) * 0.5)
        elif name == "alpha":
            d["alpha"] = float(_parse_alpha(arg))
        elif name == "1c":
            d["c1"] = _parse_color(arg)
        elif name == "3c":
            d["c3"] = _parse_color(arg)
        elif name == "clip":
            p = [_num(x) for x in arg.split(",")]
            if len(p) == 4:
                d["clip"] = tuple(p)
        elif name == "b":
            d["bold"] = _num(arg) != 0
        elif name == "t":
            head, _, inner = arg.partition("\\")
            nums = [_num(x) for x in head.split(",") if x.strip() != ""]
            t1, t2, accel = 0.0, duration_ms, 1.0
            if len(nums) == 1:
                accel = nums[0]
            elif len(nums) == 2:
                t1, t2 = nums
            elif len(nums) >= 3:
                t1, t2, accel = nums[0], nums[1], nums[2]
            if t2 <= t1:
                t2 = duration_ms
            sub = _tag_values(_split_tags("\\" + inner), duration_ms)
            props = {k: v for k, v in sub.items() if k in _ANIMATABLE}
            if props:
                d["transforms"].append((t1, t2, accel, props))
    return d


@dataclass
class Style:
    name: str
    font: str = "Arial"
    size: float = 48.0
    primary: tuple = (255, 255, 255)
    primary_a: int = 0
    secondary: tuple = (255, 255, 255)
    secondary_a: int = 0
    outline: tuple = (16, 16, 16)
    back: tuple = (0, 0, 0)
    back_a: int = 128
    bold: bool = False
    border_style: int = 1
    bord: float = 2.0
    shad: float = 0.0
    scale_x: float = 100.0
    scale_y: float = 100.0
    alignment: int = 2


@dataclass
class Event:
    start: float
    end: float
    style: str
    layer: int
    chars: list  # [(char, reveal_seconds_or_None)] — '\n' marks a line break
    tags: dict = field(default_factory=dict)
    karaoke: bool = False


@dataclass
class Script:
    play_w: int
    play_h: int
    styles: dict
    events: list
    lang: str = ""
    fonts: list = field(default_factory=list)


def _ass_seconds(text: str) -> float:
    h, m, rest = text.strip().split(":")
    return int(h) * 3600 + int(m) * 60 + float(rest)


def parse_ass(text: str) -> Script:
    play_w, play_h = 384, 288
    lang, fonts = "", []
    styles: dict[str, Style] = {}
    events: list[Event] = []
    section = ""
    style_fmt: list[str] = []
    event_fmt: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith(";"):
            m = re.match(r";\s*kinetic-lang:\s*(\S+)", line)
            if m:
                lang = m.group(1)
            m = re.match(r";\s*kinetic-fonts:\s*(.+)$", line)
            if m:
                fonts = [f.strip() for f in m.group(1).split("|") if f.strip()]
            continue
        if line.startswith("["):
            section = line.lower()
            continue
        key, _, val = line.partition(":")
        key, val = key.strip().lower(), val.strip()
        if section == "[script info]":
            if key == "playresx":
                play_w = int(_num(val, play_w))
            elif key == "playresy":
                play_h = int(_num(val, play_h))
        elif section in ("[v4+ styles]", "[v4 styles]"):
            if key == "format":
                style_fmt = [c.strip().lower() for c in val.split(",")]
            elif key == "style" and style_fmt:
                cols = [c.strip() for c in val.split(",", len(style_fmt) - 1)]
                row = dict(zip(style_fmt, cols))
                st = Style(name=row.get("name", "Default"))
                st.font = row.get("fontname", st.font)
                st.size = _num(row.get("fontsize"), st.size)
                for src, dst, dst_a in (("primarycolour", "primary", "primary_a"),
                                        ("secondarycolour", "secondary", "secondary_a"),
                                        ("backcolour", "back", "back_a")):
                    if src in row:
                        setattr(st, dst, _parse_color(row[src]))
                        digits = re.sub(r"[^0-9A-Fa-f]", "", row[src].replace("&H", ""))
                        setattr(st, dst_a, int(digits.rjust(8, "0")[:2], 16))
                if "outlinecolour" in row:
                    st.outline = _parse_color(row["outlinecolour"])
                st.bold = _num(row.get("bold")) != 0
                st.border_style = int(_num(row.get("borderstyle"), 1))
                st.bord = _num(row.get("outline"), st.bord)
                st.shad = _num(row.get("shadow"), st.shad)
                st.scale_x = _num(row.get("scalex"), 100.0)
                st.scale_y = _num(row.get("scaley"), 100.0)
                st.alignment = int(_num(row.get("alignment"), 2))
                styles[st.name] = st
        elif section == "[events]":
            if key == "format":
                event_fmt = [c.strip().lower() for c in val.split(",")]
            elif key == "dialogue" and event_fmt:
                cols = [c for c in val.split(",", len(event_fmt) - 1)]
                row = dict(zip(event_fmt, cols))
                try:
                    start, end = _ass_seconds(row["start"]), _ass_seconds(row["end"])
                except (KeyError, ValueError):
                    continue
                ev = _parse_event_text(row.get("text", ""), (end - start) * 1000.0)
                ev.start, ev.end = start, end
                ev.style = row.get("style", "Default").strip()
                ev.layer = int(_num(row.get("layer"), 0))
                events.append(ev)
    events.sort(key=lambda e: (e.layer, e.start))
    return Script(play_w, play_h, styles, events, lang, fonts)


def _parse_event_text(body: str, duration_ms: float) -> Event:
    """Split a Dialogue text field into (char, reveal_seconds) pairs plus the first block's tags.

    `{\\k<cs>}` blocks (karaoke) delay the reveal of the text that follows them by the sum of all
    earlier k values; text without karaoke is visible from the start (reveal None)."""
    chars: list = []
    tags: dict = {}
    karaoke = False
    clock_cs = 0.0
    reveal: float | None = None
    first_block = True
    pos = 0
    for m in re.finditer(r"\{([^}]*)\}", body):
        chars += [(c, reveal) for c, _ in _text_chars(body[pos:m.start()], None)]
        pos = m.end()
        block_tags = _split_tags(m.group(1))
        if first_block:
            tags = _tag_values([t for t in block_tags if t[0] not in ("k", "kf", "ko")], duration_ms)
            first_block = False
        for name, arg in block_tags:
            if name in ("k", "kf", "ko"):
                karaoke = True
                reveal = clock_cs / 100.0
                clock_cs += _num(arg)
    chars += [(c, reveal) for c, _ in _text_chars(body[pos:], None)]
    return Event(0.0, 0.0, "Default", 0, chars, tags, karaoke)


def _text_chars(text: str, _unused) -> list:
    text = text.replace("\\N", "\n").replace("\\n", "\n").replace("\\h", "\u00a0")
    return [(c, None) for c in text]


# ---------------------------------------------------------------------------------------------
# Fonts
# ---------------------------------------------------------------------------------------------

_FONT_DIRS = ("/usr/share/fonts", "/usr/local/share/fonts", os.path.expanduser("~/.fonts"),
              os.path.expanduser("~/.local/share/fonts"), "/data/data/com.termux/files/usr/share/fonts",
              "/system/fonts", "/Library/Fonts", "/System/Library/Fonts",
              os.path.expandvars(r"%WINDIR%\Fonts"))
_LANG_FILE_HINTS = {
    "bn": ("bengali", "beng"), "hi": ("devanagari", "deva"), "ta": ("tamil",), "ar": ("arabic", "naskh"),
    "he": ("hebrew",), "th": ("thai", "loma"), "ja": ("cjk", "gothic"), "ru": (),
}


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def _fc(*args: str) -> list[str]:
    if not shutil.which("fc-list"):
        return []
    try:
        r = subprocess.run(["fc-list", *args], capture_output=True, text=True, timeout=15)
    except Exception:
        return []
    return [ln for ln in (r.stdout or "").splitlines() if ln.strip()]


@functools.lru_cache(maxsize=64)
def find_font(family: str, lang: str = "", bold: bool = False) -> str | None:
    """Path of a font file for `family` (or any installed font covering `lang`), else None."""
    def rank(style: str) -> int:
        tokens = {t.strip().lower() for t in re.split(r"[,\s]+", style) if t.strip()}
        score = 0
        if bold:
            score += 10 if "bold" in tokens else 0
        else:
            score += 10 if tokens & {"regular", "book", "normal", "roman", "medium"} else 0
            score -= 5 if "bold" in tokens else 0
        score -= 4 * len(tokens & {"italic", "oblique", "condensed", "light", "extralight", "thin", "black",
                                   "semibold", "extrabold", "narrow", "semicondensed", "demibold"})
        if bold and tokens & {"italic", "oblique"}:
            score -= 4
        return score

    def pick(lines: list[str]) -> str | None:
        best, best_score = None, -999
        for ln in lines:
            path, _, rest = ln.partition(":")
            path = path.strip()
            if not path or not os.path.isfile(path):
                continue
            style = rest.split("style=")[-1] if "style=" in rest else ""
            sc = rank(style)
            if sc > best_score:
                best, best_score = path, sc
        return best

    if family:
        hit = pick(_fc(f":family={family}", "file", "style"))
        if hit:
            return hit
        fam_n = _norm(family)
        for d in _FONT_DIRS:
            if not os.path.isdir(d):
                continue
            for root, _dirs, names in os.walk(d):
                for n in names:
                    if n.lower().endswith((".ttf", ".otf", ".ttc")) and fam_n and fam_n in _norm(n):
                        return os.path.join(root, n)
    if lang:
        lines = _fc(f":lang={lang}", "file", "family", "style")
        noto = [ln for ln in lines if "noto sans" in ln.lower() and "cjk" not in ln.lower() or lang == "ja"]
        hit = pick(noto) or pick(lines)
        if hit:
            return hit
        for d in _FONT_DIRS:
            if not os.path.isdir(d):
                continue
            for root, _dirs, names in os.walk(d):
                for n in sorted(names):
                    low = n.lower()
                    if low.endswith((".ttf", ".otf", ".ttc")) and any(h in low for h in _LANG_FILE_HINTS.get(lang, ())):
                        return os.path.join(root, n)
    for guess in ("DejaVu Sans", "Noto Sans", "Liberation Sans", "Arial"):
        hit = pick(_fc(f":family={guess}", "file", "style"))
        if hit:
            return hit
    return None


@functools.lru_cache(maxsize=128)
def size_factor(path: str | None) -> float:
    """libass sizes a font so that (winAscent + winDescent) equals \\fs, not the em square.

    Returns px-per-fs for `path`: unitsPerEm / (usWinAscent + usWinDescent), hhea as fallback."""
    if not path:
        return 1.0
    try:
        import struct
        with open(path, "rb") as fh:
            data = fh.read(1 << 16) if os.path.getsize(path) > (1 << 22) else fh.read()
        base = 0
        if data[:4] == b"ttcf":
            base = struct.unpack(">I", data[12:16])[0]
        num = struct.unpack(">H", data[base + 4:base + 6])[0]
        tables = {}
        for i in range(num):
            rec = base + 12 + 16 * i
            tag = data[rec:rec + 4].decode("latin-1")
            off, length = struct.unpack(">II", data[rec + 8:rec + 16])
            tables[tag] = (off, length)
        with open(path, "rb") as fh:
            def table(tag, size):
                off, _ln = tables[tag]
                fh.seek(off)
                return fh.read(size)
            units = struct.unpack(">H", table("head", 20)[18:20])[0]
            win = 0
            if "OS/2" in tables:
                os2 = table("OS/2", 78)
                if len(os2) >= 78:
                    win = struct.unpack(">HH", os2[74:78])[0:2]
                    win = win[0] + win[1]
            if not win and "hhea" in tables:
                hh = table("hhea", 8)
                asc, desc = struct.unpack(">hh", hh[4:8])
                win = asc - desc
        if units and win:
            return max(0.3, min(2.0, units / win))
    except Exception:
        pass
    return 1.0


@functools.lru_cache(maxsize=128)
def _load_font(path: str | None, size: int, bold: bool):
    size = max(6, int(size))
    if not path:
        try:
            return ImageFont.load_default(size)
        except TypeError:
            return ImageFont.load_default()
    try:
        font = ImageFont.truetype(path, size, layout_engine=ImageFont.Layout.RAQM
                                  if _has_raqm() else ImageFont.Layout.BASIC)
    except OSError:
        return ImageFont.load_default()
    if bold:
        try:  # variable fonts (Noto Sans Bengali ...) have a Bold instance
            font.set_variation_by_name("Bold")
        except Exception:
            pass
    return font


@functools.lru_cache(maxsize=1)
def _has_raqm() -> bool:
    try:
        return bool(_pil_features.check("raqm"))
    except Exception:
        return False


def available() -> tuple[bool, str]:
    """(ok, reason). ok means frames can be rendered and piped into ffmpeg."""
    if Image is None:
        return False, "Pillow is not installed (pip install pillow)"
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        return False, "ffmpeg/ffprobe not found"
    return True, ""


# ---------------------------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------------------------

def _lerp(a, b, f):
    if isinstance(a, tuple) and isinstance(b, tuple) and len(a) == len(b):
        return tuple(x + (y - x) * f for x, y in zip(a, b))
    return a + (b - a) * f


def _state_at(ev: Event, st: Style, t_ms: float) -> dict:
    cur = {
        "fs": ev.tags.get("fs", st.size), "fscx": ev.tags.get("fscx", st.scale_x),
        "fscy": ev.tags.get("fscy", st.scale_y), "frz": ev.tags.get("frz", 0.0),
        "alpha": ev.tags.get("alpha", 0.0), "blur": ev.tags.get("blur", 0.0),
        "bord": ev.tags.get("bord", st.bord), "shad": ev.tags.get("shad", st.shad),
        "c1": ev.tags.get("c1", st.primary), "c3": ev.tags.get("c3", st.outline),
        "clip": ev.tags.get("clip"),
    }
    for t1, t2, accel, props in ev.tags.get("transforms", []):
        if t_ms <= t1:
            continue
        frac = min(1.0, max(0.0, (t_ms - t1) / max(1.0, t2 - t1)))
        if accel and accel != 1.0:
            frac = frac ** accel
        for key, target in props.items():
            base = cur.get(key)
            if base is None:
                cur[key] = target if frac >= 1.0 else base
            else:
                cur[key] = _lerp(base, target, frac)
    return cur


def _position(ev: Event, an: int, t_ms: float, play_w: float, play_h: float, st: Style) -> tuple[float, float]:
    mv = ev.tags.get("move")
    if mv:
        x1, y1, x2, y2, t1, t2 = mv
        f = min(1.0, max(0.0, (t_ms - t1) / max(1.0, t2 - t1)))
        return x1 + (x2 - x1) * f, y1 + (y2 - y1) * f
    if "pos" in ev.tags:
        return ev.tags["pos"]
    col, row = (an - 1) % 3, (an - 1) // 3          # col 0/1/2 = left/centre/right; row 0/1/2 = bottom/middle/top
    x = (0.1, 0.5, 0.9)[col] * play_w
    y = (0.92, 0.5, 0.08)[row] * play_h
    return x, y


def _fade(ev: Event, t_ms: float) -> float:
    fad = ev.tags.get("fad")
    if not fad:
        return 1.0
    fin, fout = fad
    total = (ev.end - ev.start) * 1000.0
    f = 1.0
    if fin > 0 and t_ms < fin:
        f = min(f, t_ms / fin)
    if fout > 0 and t_ms > total - fout:
        f = min(f, max(0.0, (total - t_ms) / fout))
    return max(0.0, min(1.0, f))


def _rgba(rgb, alpha255: int, mult: float = 1.0):
    return (rgb[0], rgb[1], rgb[2], int(round(max(0, min(255, alpha255)) * mult)))


def _text_layer(ev: Event, st: Style, state: dict, t_sec: float, scale: float, font_path: str | None):
    """Render one event's text (unrotated, unscaled by fscx/fscy) -> (RGBA image, anchor (x, y) in it)."""
    size_px = max(6, round(state["fs"] * scale * size_factor(font_path)))
    bold = bool(ev.tags.get("bold", st.bold))
    font = _load_font(font_path, size_px, bold)
    ascent, descent = font.getmetrics()
    line_h = ascent + descent
    bord_px = max(0.0, state["bord"] * scale)
    shad_px = max(0.0, state["shad"] * scale)
    box = st.border_style == 3

    lines: list[list] = [[]]
    for ch, rev in ev.chars:
        if ch == "\n":
            lines.append([])
        else:
            lines[-1].append((ch, rev))
    widths = [font.getlength("".join(c for c, _ in ln)) if ln else 0.0 for ln in lines]
    block_w = max(widths) if widths else 0.0
    block_h = line_h * len(lines)

    margin = int(math.ceil(bord_px + shad_px + state["blur"] * scale * 3 + 4))
    pad = int(math.ceil(bord_px)) if box else 0
    lw, lh = int(math.ceil(block_w)) + 2 * (margin + pad), int(math.ceil(block_h)) + 2 * (margin + pad)
    layer = Image.new("RGBA", (max(1, lw), max(1, lh)), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)

    an = ev.tags.get("an", st.alignment)
    col = (an - 1) % 3
    fill = _rgba(state["c1"], 255 - st.primary_a)
    sec_fill = _rgba(st.secondary, 255 - st.secondary_a)
    outline = _rgba(state["c3"], 255)
    back = _rgba(st.back, 255 - st.back_a)

    if box:
        # libass paints the BorderStyle 3 box with the *outline* colour (BackColour is the shadow)
        draw.rectangle([margin, margin, margin + block_w + 2 * pad, margin + block_h + 2 * pad], fill=outline)
    stroke = 0 if box else int(round(bord_px))
    for i, ln in enumerate(lines):
        if not ln:
            continue
        full = "".join(c for c, _ in ln)
        x0 = margin + pad + (0.0 if col == 0 else (block_w - widths[i]) / 2.0 if col == 1 else block_w - widths[i])
        y0 = margin + pad + i * line_h
        shown = "".join(c for c, rev in ln if (rev is None or rev <= t_sec))
        if not ev.karaoke:
            shown = full
        if shad_px and not box:
            draw.text((x0 + shad_px, y0 + shad_px), shown, font=font, fill=back, stroke_width=stroke, stroke_fill=back)
        if ev.karaoke and st.secondary_a < 255 and shown != full:
            draw.text((x0, y0), full, font=font, fill=sec_fill)
        if shown:
            draw.text((x0, y0), shown, font=font, fill=fill, stroke_width=stroke, stroke_fill=outline)
            if stroke:  # stroke_fill paints over the neighbouring glyphs; draw the fill once more on top
                draw.text((x0, y0), shown, font=font, fill=fill)

    ax = margin + pad + (0.0 if col == 0 else block_w / 2.0 if col == 1 else block_w)
    row = (an - 1) // 3
    ay = margin + pad + (block_h if row == 0 else block_h / 2.0 if row == 1 else 0.0)
    return layer, (ax, ay)


def render_frame(script: Script, t: float, width: int, height: int, font_cache: dict | None = None):
    """Transparent RGBA frame with every event visible at time `t` (None when nothing is visible)."""
    active = [e for e in script.events if e.start <= t < e.end]
    if not active:
        return None
    sx, sy = width / max(1, script.play_w), height / max(1, script.play_h)
    scale = sy
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    for ev in active:
        st = script.styles.get(ev.style) or next(iter(script.styles.values()), Style(ev.style))
        t_ms = (t - ev.start) * 1000.0
        state = _state_at(ev, st, t_ms)
        key = (st.font, script.lang, bool(ev.tags.get("bold", st.bold)))
        if font_cache is not None and key not in font_cache:
            font_cache[key] = find_font(st.font, script.lang, key[2])
        font_path = font_cache[key] if font_cache is not None else find_font(*key)
        layer, (ax, ay) = _text_layer(ev, st, state, t, scale, font_path)

        fx, fy = state["fscx"] / 100.0, state["fscy"] / 100.0
        if abs(fx - 1) > 1e-3 or abs(fy - 1) > 1e-3:
            nw, nh = max(1, round(layer.width * fx)), max(1, round(layer.height * fy))
            layer = layer.resize((nw, nh), Image.BICUBIC)
            ax, ay = ax * fx, ay * fy
        if abs(state["frz"]) > 1e-3:
            ang = state["frz"]
            w0, h0 = layer.size
            layer = layer.rotate(ang, resample=Image.BICUBIC, expand=True)
            rad = math.radians(ang)
            dx, dy = ax - w0 / 2.0, ay - h0 / 2.0
            ax = layer.width / 2.0 + dx * math.cos(rad) + dy * math.sin(rad)
            ay = layer.height / 2.0 - dx * math.sin(rad) + dy * math.cos(rad)
        if state["blur"] > 0.05:
            layer = layer.filter(ImageFilter.GaussianBlur(state["blur"] * scale * 0.7))

        opacity = (1.0 - state["alpha"] / 255.0) * _fade(ev, t_ms)
        if opacity <= 0.003:
            continue
        if opacity < 0.997:
            r, g, b, a = layer.split()
            layer = Image.merge("RGBA", (r, g, b, a.point(lambda v, o=opacity: int(v * o))))

        px, py = _position(ev, ev.tags.get("an", st.alignment), t_ms, script.play_w, script.play_h, st)
        left, top = int(round(px * sx - ax)), int(round(py * sy - ay))

        clip = state.get("clip")
        x1, y1, x2, y2 = 0, 0, layer.width, layer.height
        if clip:
            cx1, cy1, cx2, cy2 = (clip[0] * sx, clip[1] * sy, clip[2] * sx, clip[3] * sy)
            x1, y1 = max(x1, int(round(cx1 - left))), max(y1, int(round(cy1 - top)))
            x2, y2 = min(x2, int(round(cx2 - left))), min(y2, int(round(cy2 - top)))
        x1, y1 = max(x1, -left), max(y1, -top)
        x2, y2 = min(x2, width - left), min(y2, height - top)
        if x2 <= x1 or y2 <= y1:
            continue
        part = layer.crop((x1, y1, x2, y2))
        region = canvas.crop((left + x1, top + y1, left + x2, top + y2))
        canvas.paste(Image.alpha_composite(region, part), (left + x1, top + y1))
    return canvas


# ---------------------------------------------------------------------------------------------
# Burning into a video
# ---------------------------------------------------------------------------------------------

def _probe(path: Path) -> dict:
    try:
        p = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", str(path)],
            capture_output=True, text=True, timeout=30)
        data = json.loads(p.stdout or "{}")
        stream = (data.get("streams") or [{}])[0]
        num, _, den = str(stream.get("r_frame_rate", "30/1")).partition("/")
        fps = float(num) / float(den or 1) if float(den or 1) else 30.0
        return {"width": int(stream["width"]), "height": int(stream["height"]),
                "fps": fps if fps > 0 else 30.0, "duration": float((data.get("format") or {}).get("duration") or 0)}
    except Exception as e:
        raise OverlayError(f"cannot read the video for the text overlay: {e}")


def burn_overlay(video_in: str | Path, ass_path: str | Path, video_out: str | Path, *,
                 preset: str = "veryfast", crf: str = "23", on_progress=None, cancel=None) -> list[str]:
    """Render `ass_path` with Pillow and burn it into `video_in` -> `video_out` (H.264, audio dropped).

    Returns a list of warnings. Raises OverlayError (or OverlayCancelled)."""
    ok, why = available()
    if not ok:
        raise OverlayError(why)
    warnings: list[str] = []
    try:
        script = parse_ass(Path(ass_path).read_text(encoding="utf-8"))
    except Exception as e:
        raise OverlayError(f"overlay file unreadable: {e}")
    if not script.events:
        raise OverlayError("overlay file has no text events")
    if not _has_raqm():
        warnings.append("Pillow has no libraqm: Bengali/Hindi/Arabic conjuncts may not shape correctly "
                        "(install libraqm, e.g. `apt install libraqm0`, then reinstall pillow)")

    info = _probe(Path(video_in))
    w, h, fps = info["width"], info["height"], info["fps"]
    frames = max(1, int(math.ceil(info["duration"] * fps)))
    font_cache: dict = {}
    for st in script.styles.values():
        if not find_font(st.font, script.lang, st.bold):
            warnings.append(f"no font found for '{st.font}' ({script.lang or 'latin'}); text may show as boxes")
            break

    cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(video_in),
           "-f", "rawvideo", "-pixel_format", "rgba", "-video_size", f"{w}x{h}", "-framerate", f"{fps:.6f}", "-i", "-",
           "-filter_complex", "[0:v][1:v]overlay=0:0:format=auto:eof_action=pass[v]",
           "-map", "[v]", "-an", "-c:v", "libx264", "-preset", preset, "-crf", str(crf),
           "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(video_out)]
    blank = bytes(w * h * 4)
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=err)
        try:
            for i in range(frames):
                if cancel and cancel():
                    raise OverlayCancelled("cancelled")
                img = render_frame(script, i / fps, w, h, font_cache)
                try:
                    proc.stdin.write(blank if img is None else img.tobytes())
                except (BrokenPipeError, OSError):
                    break
                if on_progress and i % 15 == 0:
                    on_progress(i / frames)
            try:
                proc.stdin.close()
            except Exception:
                pass
            code = proc.wait()
        except BaseException:
            proc.kill()
            try:
                proc.stdin.close()
            except Exception:
                pass
            proc.wait()
            raise
        if code != 0:
            err.seek(0)
            tail = err.read().decode("utf-8", "replace").strip().splitlines()[-3:]
            raise OverlayError("ffmpeg failed while burning the text overlay: " + " | ".join(tail))
    if on_progress:
        on_progress(1.0)
    return warnings
