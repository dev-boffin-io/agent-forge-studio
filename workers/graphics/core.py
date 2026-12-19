"""Graphics worker core: build vector images (SVG), rasterize them to PNG/JPG/WEBP, make GIF/animated WEBP.

Kept free of FastAPI so it can be unit-tested directly. main.py is a thin HTTP/job layer on top.

Sources (one of):
  svg     inline SVG markup
  shapes  a simple JSON scene ({width,height,background,shapes:[...]}) that is turned into SVG
  file    path to an .svg or a raster image (png/jpg/webp/gif) to convert
  frames  list of SVG markup / .svg paths / raster paths -> animated GIF or WEBP
  scene   a high-level scene (background preset, characters, props, map, effects, camera) -> png / gif / webp / mp4 / webm
         (see scene_kit.py; far richer than hand-written SVG)
An `svg` containing {{t}} / {{i}} / {{n}} / {{expr}} placeholders is also animated (gif/webp), one frame per step.

Rasterizers are tried in order: cairosvg, rsvg-convert, inkscape, ImageMagick, then a small built-in Pillow
renderer (rect/circle/ellipse/line/polygon/polyline/text only) so something works with zero native dependencies.
"""
from __future__ import annotations

import ast
import math
import os
import re
import shutil
import subprocess
import tempfile
import json
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path
from xml.sax.saxutils import quoteattr, escape

from PIL import Image, ImageChops, ImageColor, ImageDraw, ImageFilter, ImageFont

SVG_NS = "http://www.w3.org/2000/svg"
RASTER_FORMATS = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP", "gif": "GIF"}
ANIMATED_FORMATS = ("gif", "webp")
VIDEO_FORMATS = ("mp4", "webm")  # `scene` source only
MAX_PX = int(os.environ.get("YT_GRAPHICS_MAX_PX", "4096"))
MAX_FRAMES = int(os.environ.get("YT_GRAPHICS_MAX_FRAMES", "300"))
MAX_SVG_BYTES = int(os.environ.get("YT_GRAPHICS_MAX_SVG_BYTES", str(2 * 1024 * 1024)))
CMD_TIMEOUT = float(os.environ.get("YT_GRAPHICS_TIMEOUT", "120"))
DEFAULT_FONT_STACK = "Noto Sans Bengali, Noto Sans, DejaVu Sans, Arial, sans-serif"


class GraphicsError(Exception):
    def __init__(self, message: str, status_code: int = 500):
        super().__init__(message)
        self.status_code = status_code


def _never() -> bool:
    return False


def _check(cancel) -> None:
    if cancel and cancel():
        raise GraphicsError("cancelled", 499)


# --------------------------------------------------------------------------------------------- SVG safety

_FORBIDDEN = [
    (re.compile(r"<\s*script", re.I), "scripts are not allowed in SVG"),
    (re.compile(r"<!\s*(DOCTYPE|ENTITY)", re.I), "DOCTYPE/ENTITY is not allowed in SVG"),
    (re.compile(r"<\s*foreignObject", re.I), "foreignObject is not allowed in SVG"),
    (re.compile(r"@import", re.I), "CSS @import is not allowed in SVG"),
    (re.compile(r"\son[a-z]+\s*=", re.I), "event handler attributes are not allowed in SVG"),
]
_HREF = re.compile(r"""(?:xlink:)?href\s*=\s*(["'])(.*?)\1""", re.I | re.S)
_CSS_URL = re.compile(r"""url\(\s*(['"]?)(.*?)\1\s*\)""", re.I | re.S)


def sanitize_svg(text: str) -> str:
    """Reject SVG that could read local files / fetch remote content / run code, and check it parses."""
    if not isinstance(text, str) or not text.strip():
        raise GraphicsError("svg is empty", 422)
    if len(text.encode("utf-8")) > MAX_SVG_BYTES:
        raise GraphicsError(f"svg is larger than {MAX_SVG_BYTES} bytes", 413)
    for pattern, message in _FORBIDDEN:
        if pattern.search(text):
            raise GraphicsError(message, 422)
    for m in _HREF.finditer(text):
        ref = m.group(2).strip().lower()
        if not (ref.startswith("#") or ref.startswith("data:image/")):
            raise GraphicsError("external references are not allowed in SVG (use #id or data:image/ URIs)", 422)
    for m in _CSS_URL.finditer(text):
        ref = m.group(2).strip().lower()
        if not (ref.startswith("#") or ref.startswith("data:")):
            raise GraphicsError("external url() references are not allowed in SVG", 422)
    try:
        root = ET.fromstring(text.strip())
    except ET.ParseError as e:
        raise GraphicsError(f"svg is not valid XML: {e}", 422) from e
    if root.tag.split("}")[-1] != "svg":
        raise GraphicsError("root element must be <svg>", 422)
    text = text.strip()
    if root.tag == "svg":  # no namespace: renderers refuse it, so add it
        text = re.sub(r"<svg\b", f'<svg xmlns="{SVG_NS}"', text, count=1)
    return text


def _num(value) -> float | None:
    m = re.match(r"^\s*(-?[0-9]*\.?[0-9]+)\s*(px)?\s*$", str(value or ""))
    return float(m.group(1)) if m else None


def svg_size(text: str) -> tuple[float, float]:
    root = ET.fromstring(text)
    w, h = _num(root.get("width")), _num(root.get("height"))
    vw = vh = None
    parts = re.split(r"[\s,]+", (root.get("viewBox") or "").strip())
    if len(parts) == 4:
        try:
            vw, vh = float(parts[2]), float(parts[3])
        except ValueError:
            vw = vh = None
    if w and h:
        return w, h
    if vw and vh:
        if w:
            return w, w * vh / vw
        if h:
            return h * vw / vh, h
        return vw, vh
    return (w or h or 512.0), (h or w or 512.0)


# ------------------------------------------------------------------------------------- shapes -> SVG

_SHAPE_ATTRS = {
    "rect": ["x", "y", "width", "height", "rx", "ry"],
    "circle": ["cx", "cy", "r"],
    "ellipse": ["cx", "cy", "rx", "ry"],
    "line": ["x1", "y1", "x2", "y2"],
    "polygon": ["points"],
    "polyline": ["points"],
    "path": ["d"],
    "text": ["x", "y"],
}
_STYLE_ATTRS = {
    "fill": "fill", "stroke": "stroke", "strokeWidth": "stroke-width", "opacity": "opacity",
    "transform": "transform", "fontSize": "font-size", "fontFamily": "font-family",
    "fontWeight": "font-weight", "textAnchor": "text-anchor", "strokeLinecap": "stroke-linecap",
    "strokeDasharray": "stroke-dasharray",
}


def build_svg(spec: dict) -> str:
    """{width,height,background,shapes:[{type,...}]} -> SVG markup. `fill` may be a {gradient,from,to,angle} object."""
    if not isinstance(spec, dict):
        raise GraphicsError("shapes spec must be an object {width,height,background,shapes:[...]}", 422)
    width, height = float(spec.get("width") or 512), float(spec.get("height") or 512)
    shapes = spec.get("shapes")
    if not isinstance(shapes, list) or not shapes:
        raise GraphicsError("shapes must be a non-empty list", 422)
    defs: list[str] = []
    body: list[str] = []
    if spec.get("background"):
        body.append(f'<rect width="100%" height="100%" fill={quoteattr(str(spec["background"]))}/>')
    for shape in shapes:
        if not isinstance(shape, dict) or shape.get("type") not in _SHAPE_ATTRS:
            raise GraphicsError(f"unknown shape: {shape!r} (types: {', '.join(_SHAPE_ATTRS)})", 422)
        kind = shape["type"]
        attrs: list[str] = []
        for key in _SHAPE_ATTRS[kind]:
            if shape.get(key) is not None:
                attrs.append(f"{key}={quoteattr(str(shape[key]))}")
        for key, svg_key in _STYLE_ATTRS.items():
            value = shape.get(key)
            if value is None:
                continue
            if key == "fill" and isinstance(value, dict):
                gid = f"g{len(defs)}"
                angle = math.radians(float(value.get("angle") or 0))
                x2, y2 = 0.5 + 0.5 * math.cos(angle), 0.5 + 0.5 * math.sin(angle)
                defs.append(
                    f'<linearGradient id="{gid}" x1="{1 - x2:.3f}" y1="{1 - y2:.3f}" x2="{x2:.3f}" y2="{y2:.3f}">'
                    f'<stop offset="0" stop-color={quoteattr(str(value.get("from") or "#000"))}/>'
                    f'<stop offset="1" stop-color={quoteattr(str(value.get("to") or "#fff"))}/></linearGradient>')
                value = f"url(#{gid})"
            attrs.append(f"{svg_key}={quoteattr(str(value))}")
        if kind == "text":
            if shape.get("fontFamily") is None:
                attrs.append(f"font-family={quoteattr(DEFAULT_FONT_STACK)}")
            body.append(f'<text {" ".join(attrs)}>{escape(str(shape.get("text") or ""))}</text>')
        else:
            body.append(f'<{kind} {" ".join(attrs)}/>')
    head = f'<svg xmlns="{SVG_NS}" width="{width:g}" height="{height:g}" viewBox="0 0 {width:g} {height:g}">'
    return head + (f"<defs>{''.join(defs)}</defs>" if defs else "") + "".join(body) + "</svg>"


# -------------------------------------------------------------------------- {{template}} animation

_TPL = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
_BINOPS = {ast.Add: lambda a, b: a + b, ast.Sub: lambda a, b: a - b, ast.Mult: lambda a, b: a * b,
           ast.Div: lambda a, b: a / b, ast.Mod: lambda a, b: a % b}
_FUNCS = {"sin": math.sin, "cos": math.cos, "abs": abs, "min": min, "max": max, "round": round, "sqrt": math.sqrt}


def _eval_expr(expr: str, env: dict):
    def ev(n):
        if isinstance(n, ast.Expression):
            return ev(n.body)
        if isinstance(n, ast.Constant) and isinstance(n.value, (int, float)) and not isinstance(n.value, bool):
            return n.value
        if isinstance(n, ast.Name) and n.id in env:
            return env[n.id]
        if isinstance(n, ast.BinOp) and type(n.op) in _BINOPS:
            return _BINOPS[type(n.op)](ev(n.left), ev(n.right))
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, (ast.USub, ast.UAdd)):
            return -ev(n.operand) if isinstance(n.op, ast.USub) else ev(n.operand)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in _FUNCS and not n.keywords:
            return _FUNCS[n.func.id](*[ev(a) for a in n.args])
        raise GraphicsError(f"unsupported expression in {{{{{expr}}}}} (allowed: t i n pi, + - * / %, sin cos abs min max round sqrt)", 422)
    try:
        return ev(ast.parse(expr, mode="eval"))
    except GraphicsError:
        raise
    except (SyntaxError, ZeroDivisionError, TypeError, ValueError) as e:
        raise GraphicsError(f"bad expression {{{{{expr}}}}}: {e}", 422) from e


def expand_template(text: str, i: int, n: int) -> str:
    env = {"t": (i / n) if n else 0.0, "i": i, "n": n, "pi": math.pi}

    def sub(m):
        v = _eval_expr(m.group(1), env)
        if isinstance(v, float):
            return f"{v:.4f}".rstrip("0").rstrip(".") or "0"
        return str(v)
    return _TPL.sub(sub, text)


# ------------------------------------------------------------------------------------- rasterizers

def _run_cmd(cmd: list[str], cancel) -> tuple[int, str, str]:
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    deadline = time.time() + CMD_TIMEOUT
    while True:
        try:
            out, err = proc.communicate(timeout=0.2)
            return proc.returncode, out, err
        except subprocess.TimeoutExpired:
            if cancel and cancel():
                proc.kill()
                proc.communicate()
                raise GraphicsError("cancelled", 499)
            if time.time() > deadline:
                proc.kill()
                proc.communicate()
                raise GraphicsError(f"{Path(cmd[0]).name} timed out after {CMD_TIMEOUT:g}s", 504)


def _tail(text: str) -> str:
    return " ".join((text or "").split())[-400:]


def _cli_render(cmd_builder, name):
    def render(svg: str, w: int, h: int, tmp: Path, cancel) -> Image.Image:
        src, dst = tmp / f"{uuid.uuid4().hex[:8]}.svg", tmp / f"{uuid.uuid4().hex[:8]}.png"
        src.write_text(svg, encoding="utf-8")
        code, out, err = _run_cmd(cmd_builder(src, dst, w, h), cancel)
        if code != 0 or not dst.exists():
            raise RuntimeError(f"{name} failed: {_tail(err or out)}")
        with Image.open(dst) as im:
            return im.convert("RGBA")
    return render


def _cairosvg_available() -> bool:
    try:
        import cairosvg  # noqa: F401
        return True
    except Exception:  # ImportError, or OSError when libcairo is missing
        return False


def _render_cairosvg(svg: str, w: int, h: int, tmp: Path, cancel) -> Image.Image:
    import cairosvg
    dst = tmp / f"{uuid.uuid4().hex[:8]}.png"
    cairosvg.svg2png(bytestring=svg.encode("utf-8"), write_to=str(dst), output_width=w, output_height=h)
    with Image.open(dst) as im:
        return im.convert("RGBA")


def _font(size: int, family: str | None = None) -> ImageFont.ImageFont:
    names = [os.environ.get("YT_GRAPHICS_FONT", ""),
             "/usr/share/fonts/truetype/noto/NotoSansBengali-Regular.ttf",
             "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
             "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
             "/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans.ttf",
             "C:/Windows/Fonts/arial.ttf"]
    for candidate in names:
        if candidate and Path(candidate).is_file():
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                continue
    return ImageFont.load_default(size)


def _color(value, opacity: float = 1.0):
    if value is None or str(value).strip().lower() in ("none", "transparent"):
        return None
    v = str(value).strip()
    if v.lower() == "currentcolor":
        v = "#000000"
    try:
        r, g, b, *a = ImageColor.getrgb(v)
    except ValueError:
        return None
    alpha = (a[0] if a else 255) * max(0.0, min(1.0, opacity))
    return (r, g, b, int(round(alpha)))


_BASIC_TAGS = {"rect", "circle", "ellipse", "line", "polygon", "polyline", "text"}
_SKIP_TAGS = {"defs", "title", "desc", "metadata", "style", "linearGradient", "radialGradient", "stop"}


def render_basic(svg: str, w: int, h: int, tmp: Path | None = None, cancel=None, warnings: list | None = None) -> Image.Image:
    """Last-resort renderer: solid-colour basic shapes and single-line text. No paths, gradients, filters, transforms."""
    warn = warnings if warnings is not None else []
    root = ET.fromstring(svg)
    iw, ih = svg_size(svg)
    vb = [float(p) for p in re.split(r"[\s,]+", (root.get("viewBox") or "").strip()) if p] if root.get("viewBox") else []
    ox, oy, vw, vh = (vb[0], vb[1], vb[2], vb[3]) if len(vb) == 4 else (0.0, 0.0, iw, ih)
    ss = 2
    sx, sy = w * ss / vw, h * ss / vh
    img = Image.new("RGBA", (w * ss, h * ss), (0, 0, 0, 0))

    def X(v): return (float(v) - ox) * sx
    def Y(v): return (float(v) - oy) * sy
    def f(el, key, default=0.0):
        n = _num(el.get(key))
        return default if n is None else n

    def walk(el, inherited):
        tag = el.tag.split("}")[-1]
        style = dict(inherited)
        for key in ("fill", "stroke", "stroke-width", "opacity", "fill-opacity", "stroke-opacity", "font-size", "text-anchor"):
            if el.get(key) is not None:
                style[key] = el.get(key)
        for decl in (el.get("style") or "").split(";"):
            if ":" in decl:
                k, v = decl.split(":", 1)
                style[k.strip()] = v.strip()
        if el.get("transform"):
            warn.append(f"transform on <{tag}> ignored by the basic renderer (install cairosvg or rsvg-convert)")
        if tag in _SKIP_TAGS:
            return
        if tag in ("svg", "g"):
            for child in el:
                walk(child, style)
            return
        if tag not in _BASIC_TAGS:
            warn.append(f"<{tag}> is not supported by the basic renderer (install cairosvg or rsvg-convert)")
            return
        op = float(style.get("opacity", 1))
        fill = style.get("fill", "black")
        if str(fill).startswith("url("):
            warn.append("gradient fill not supported by the basic renderer; shape left unfilled")
            fill = "none"
        fc = _color(fill, op * float(style.get("fill-opacity", 1)))
        sc = _color(style.get("stroke"), op * float(style.get("stroke-opacity", 1)))
        sw = max(1, int(round(float(_num(style.get("stroke-width")) or 1) * (sx + sy) / 2))) if sc else 0
        layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        if tag == "rect":
            box = [X(f(el, "x")), Y(f(el, "y")), X(f(el, "x") + f(el, "width")), Y(f(el, "y") + f(el, "height"))]
            if el.get("width", "").endswith("%"):
                box[2] = img.size[0] * float(el.get("width").rstrip("%")) / 100
            if el.get("height", "").endswith("%"):
                box[3] = img.size[1] * float(el.get("height").rstrip("%")) / 100
            rx = f(el, "rx", f(el, "ry", 0.0)) * sx
            if rx > 0:
                d.rounded_rectangle(box, radius=rx, fill=fc, outline=sc, width=sw)
            else:
                d.rectangle(box, fill=fc, outline=sc, width=sw)
        elif tag in ("circle", "ellipse"):
            rx = f(el, "r") if tag == "circle" else f(el, "rx")
            ry = rx if tag == "circle" else f(el, "ry")
            cx, cy = f(el, "cx"), f(el, "cy")
            d.ellipse([X(cx - rx), Y(cy - ry), X(cx + rx), Y(cy + ry)], fill=fc, outline=sc, width=sw)
        elif tag == "line":
            line_color = sc or fc
            if line_color:
                d.line([X(f(el, "x1")), Y(f(el, "y1")), X(f(el, "x2")), Y(f(el, "y2"))],
                       fill=line_color, width=max(1, sw or int(sx)))
        elif tag in ("polygon", "polyline"):
            nums = [float(v) for v in re.findall(r"-?[0-9]*\.?[0-9]+", el.get("points") or "")]
            pts = [(X(nums[i]), Y(nums[i + 1])) for i in range(0, len(nums) - 1, 2)]
            if len(pts) >= 2:
                if tag == "polygon" and len(pts) >= 3:
                    d.polygon(pts, fill=fc)
                    if sc:
                        d.line(pts + [pts[0]], fill=sc, width=sw)
                elif sc or fc:
                    d.line(pts, fill=sc or fc, width=max(1, sw or int(sx)))
        elif tag == "text":
            size = max(6, int(round((_num(style.get("font-size")) or 16) * sy)))
            anchor = {"middle": "ms", "end": "rs"}.get(str(style.get("text-anchor")), "ls")
            d.text((X(f(el, "x")), Y(f(el, "y"))), "".join(el.itertext()).strip(), font=_font(size), fill=fc or (0, 0, 0, 255), anchor=anchor)
        img.alpha_composite(layer)

    walk(root, {})
    return img.resize((w, h), Image.LANCZOS)


def _cli_builders():
    return {
        "rsvg-convert": ("rsvg-convert", lambda b: (lambda s, d, w, h: [b, "-w", str(w), "-h", str(h), "-f", "png", "-o", str(d), str(s)])),
        "inkscape": ("inkscape", lambda b: (lambda s, d, w, h: [b, str(s), "--export-type=png", f"--export-filename={d}", "-w", str(w), "-h", str(h)])),
        "magick": ("magick", lambda b: (lambda s, d, w, h: [b, "-background", "none", str(s), "-resize", f"{w}x{h}!", str(d)])),
        "convert": ("convert", lambda b: (lambda s, d, w, h: [b, "-background", "none", str(s), "-resize", f"{w}x{h}!", str(d)])),
    }


def available_renderers() -> list[str]:
    names = []
    if _cairosvg_available():
        names.append("cairosvg")
    for name, (binary, _) in _cli_builders().items():
        if shutil.which(os.environ.get(f"YT_GRAPHICS_{name.upper().replace('-', '_')}_BIN") or binary):
            names.append(name)
    names.append("pillow-basic")
    return names


def _renderer_fn(name: str):
    if name == "cairosvg":
        return _render_cairosvg
    if name == "pillow-basic":
        return None
    binary, make = _cli_builders()[name]
    exe = shutil.which(os.environ.get(f"YT_GRAPHICS_{name.upper().replace('-', '_')}_BIN") or binary)
    return _cli_render(make(exe), name)


def rasterize(svg: str, w: int, h: int, tmp: Path, cancel, warnings: list) -> tuple[Image.Image, str]:
    forced = os.environ.get("YT_GRAPHICS_RENDERER", "").strip().lower()
    candidates = [forced] if forced else available_renderers()
    if forced and forced not in available_renderers():
        raise GraphicsError(f"renderer {forced!r} is not available; have: {', '.join(available_renderers())}", 503)
    errors = []
    for name in candidates:
        _check(cancel)
        if name == "pillow-basic":
            local: list[str] = []
            im = render_basic(svg, w, h, tmp, cancel, local)
            for message in local:
                if message not in warnings:
                    warnings.append(message)
            if errors:
                warnings.append("fell back to the basic renderer: " + "; ".join(errors))
            return im, name
        try:
            return _renderer_fn(name)(svg, w, h, tmp, cancel), name
        except GraphicsError:
            raise
        except Exception as e:
            errors.append(_tail(str(e)))
    raise GraphicsError("no renderer could draw this SVG: " + "; ".join(errors), 502)


# ------------------------------------------------------------------------------------- job runner

def _norm_format(req: dict) -> str:
    fmt = str(req.get("format") or "").lower().lstrip(".")
    if not fmt and req.get("out"):
        fmt = Path(str(req["out"])).suffix.lower().lstrip(".")
    fmt = fmt or "png"
    if fmt in VIDEO_FORMATS and req.get("scene"):
        return fmt
    if fmt not in RASTER_FORMATS and fmt != "svg":
        raise GraphicsError(f"unsupported format {fmt!r} (use svg, png, jpg, jpeg, webp, gif; mp4/webm for a scene)", 422)
    return fmt


def _out_path(req: dict, fmt: str) -> Path:
    out = req.get("out")
    if out:
        p = Path(str(out))
        ext = p.suffix.lower().lstrip(".")
        if ext == fmt or {ext, fmt} <= {"jpg", "jpeg"}:
            return p
        return p.with_name(p.name + "." + fmt) if not ext else p.with_suffix("." + fmt)
    root = Path(os.environ.get("YT_GRAPHICS_OUT_DIR") or tempfile.gettempdir()) / "ytforge-graphics"
    _prune_old(root)
    return root / f"graphic-{uuid.uuid4().hex[:8]}.{fmt}"


def _prune_old(root: Path, max_age_s: float = 6 * 3600) -> None:
    """Results written to the default (temp) folder are copied away by the caller; do not let them pile up."""
    try:
        cutoff = time.time() - max_age_s
        for f in root.glob("graphic-*"):
            try:
                if f.is_file() and f.stat().st_mtime < cutoff:
                    f.unlink()
            except OSError:
                pass
        for f in root.glob(".*.part"):
            try:
                if f.stat().st_mtime < cutoff:
                    f.unlink()
            except OSError:
                pass
    except OSError:
        pass


def _atomic_write(dst: Path, writer) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f".{dst.name}.{uuid.uuid4().hex[:8]}.part")
    try:
        writer(tmp)
        os.replace(tmp, dst)
    finally:
        tmp.unlink(missing_ok=True)


def _target_size(iw: float, ih: float, req: dict) -> tuple[int, int]:
    try:
        w, h, scale = req.get("width"), req.get("height"), float(req.get("scale") or 1)
        if w and h:
            tw, th = int(w), int(h)
        elif w:
            tw = int(w)
            th = round(ih * tw / iw)
        elif h:
            th = int(h)
            tw = round(iw * th / ih)
        else:
            tw, th = round(iw * scale), round(ih * scale)
    except (TypeError, ValueError, ZeroDivisionError) as e:
        raise GraphicsError(f"bad width/height/scale: {e}", 422) from e
    if not (1 <= tw <= MAX_PX and 1 <= th <= MAX_PX):
        raise GraphicsError(f"output size {tw}x{th} is outside 1..{MAX_PX}px", 422)
    return tw, th


def _flatten(im: Image.Image, background) -> Image.Image:
    rgba = im.convert("RGBA")
    bg = Image.new("RGBA", rgba.size, ImageColor.getrgb(str(background or "#ffffff")) + (255,))
    bg.alpha_composite(rgba)
    return bg.convert("RGB")


def _looks_like_svg(value: str) -> bool:
    return value.lstrip().startswith("<")


def _read_source(value: str) -> tuple[str, str]:
    """-> ('svg', markup) or ('raster', path)."""
    if _looks_like_svg(value):
        return "svg", value
    p = Path(value)
    if not p.is_file():
        raise GraphicsError(f"file not found: {p}", 422)
    if p.suffix.lower() == ".svg":
        return "svg", p.read_text(encoding="utf-8")
    return "raster", str(p)


def _to_gif_frame(im: Image.Image, transparent: bool, background) -> Image.Image:
    if not transparent:
        return _flatten(im, background).convert("P", palette=Image.ADAPTIVE, colors=255)
    rgba = im.convert("RGBA")
    frame = rgba.convert("RGB").convert("P", palette=Image.ADAPTIVE, colors=255)
    frame.paste(255, rgba.getchannel("A").point(lambda a: 255 if a < 128 else 0))
    frame.info["transparency"] = 255
    return frame


def _save_still(im: Image.Image, fmt: str, dst: Path, req: dict) -> None:
    quality = max(1, min(100, int(req.get("quality") or 90)))
    if fmt in ("jpg", "jpeg"):
        _atomic_write(dst, lambda t: _flatten(im, req.get("background")).save(t, "JPEG", quality=quality, optimize=True))
    elif fmt == "png":
        _atomic_write(dst, lambda t: im.convert("RGBA").save(t, "PNG", optimize=True))
    elif fmt == "webp":
        _atomic_write(dst, lambda t: im.convert("RGBA").save(t, "WEBP", quality=quality))
    else:  # gif, a single frame
        transparent = bool(req.get("transparent"))
        _atomic_write(dst, lambda t: _to_gif_frame(im, transparent, req.get("background")).save(t, "GIF"))


def _save_animation(frames: list[Image.Image], fmt: str, dst: Path, req: dict) -> None:
    fps = max(1.0, min(30.0, float(req.get("fps") or 12)))
    delay = int(round(1000 / fps))
    loop = int(req.get("loop") if req.get("loop") is not None else 0)
    transparent = bool(req.get("transparent"))
    if fmt == "gif":
        conv = [_to_gif_frame(f, transparent, req.get("background")) for f in frames]
        opts = {"save_all": True, "append_images": conv[1:], "duration": delay, "loop": loop, "disposal": 2, "optimize": False}
        if transparent:
            opts["transparency"] = 255
        _atomic_write(dst, lambda t: conv[0].save(t, "GIF", **opts))
    else:
        rgba = [f.convert("RGBA") for f in frames]
        quality = max(1, min(100, int(req.get("quality") or 85)))
        _atomic_write(dst, lambda t: rgba[0].save(t, "WEBP", save_all=True, append_images=rgba[1:], duration=delay, loop=loop, quality=quality))


def _frame_count(req: dict) -> int:
    if req.get("frameCount"):
        n = int(req["frameCount"])
    else:
        n = int(round(float(req.get("duration") or 2) * max(1.0, min(30.0, float(req.get("fps") or 12)))))
    if not (1 <= n <= MAX_FRAMES):
        raise GraphicsError(f"frame count {n} is outside 1..{MAX_FRAMES}", 422)
    return n


# detail -> (supersample factor, x264 crf, default sharpen amount)
QUALITY = {"standard": (1.0, 20, 0.0), "high": (1.5, 16, 0.25), "ultra": (2.0, 14, 0.3)}


def _premul(im: Image.Image) -> Image.Image:
    r, g, b, a = im.convert("RGBA").split()
    return Image.merge("RGBA", [ImageChops.multiply(c, a) for c in (r, g, b)] + [a])


def _mirror_pad(im: Image.Image, p: int) -> Image.Image:
    w, h = im.size
    p = max(1, min(p, w - 1, h - 1))
    row = Image.new("RGBA", (w + 2 * p, h))
    row.paste(im, (p, 0))
    row.paste(im.crop((0, 0, p, h)).transpose(Image.FLIP_LEFT_RIGHT), (0, 0))
    row.paste(im.crop((w - p, 0, w, h)).transpose(Image.FLIP_LEFT_RIGHT), (w + p, 0))
    out = Image.new("RGBA", (w + 2 * p, h + 2 * p))
    out.paste(row, (0, p))
    out.paste(row.crop((0, 0, w + 2 * p, p)).transpose(Image.FLIP_TOP_BOTTOM), (0, 0))
    out.paste(row.crop((0, h - p, w + 2 * p, h)).transpose(Image.FLIP_TOP_BOTTOM), (0, h + p))
    return out


def _blur_premul(im: Image.Image, sigma: float) -> Image.Image:
    p = int(sigma * 3) + 2
    big = _mirror_pad(im, p).filter(ImageFilter.GaussianBlur(sigma))
    p = max(1, min(p, im.size[0] - 1, im.size[1] - 1))
    return big.crop((p, p, p + im.size[0], p + im.size[1]))


def _over(dst: Image.Image, src: Image.Image) -> Image.Image:
    """premultiplied RGBA: out = src + dst * (1 - src.alpha)"""
    inv = ImageChops.invert(src.split()[3])
    return Image.merge("RGBA", [ImageChops.add(s_, ImageChops.multiply(d_, inv)) for s_, d_ in zip(src.split(), dst.split())])


def _scene_frame(scene: dict, at: float, tw: int, th: int, ss: float, tmp: Path, cancel, warnings: list, layered: bool):
    """One scene frame at tw x th. Supersampled by `ss` then Lanczos-reduced; depth-of-field when `layered`."""
    import scene_kit

    rw, rh = max(16, round(tw * ss)), max(16, round(th * ss))
    sc = dict(scene, width=rw, height=rh)
    if layered:
        sig = scene_kit.focus_blur(scene, at) or {}
        acc = None
        used = ""
        for name in ("back", "mid", "front", "overlay"):
            im, used = rasterize(sanitize_svg(scene_kit.build_scene_svg(sc, at, layer=name)), rw, rh, tmp, cancel, warnings)
            pm = _premul(im)
            sg = sig.get(name, 0.0) * rw / scene_kit.view_geometry(scene)["vw"]
            if sg >= 0.35:
                pm = _blur_premul(pm, sg)
            acc = pm if acc is None else _over(acc, pm)
        im = Image.merge("RGB", acc.split()[:3]).convert("RGBA")
    else:
        im, used = rasterize(sanitize_svg(scene_kit.build_scene_svg(sc, at)), rw, rh, tmp, cancel, warnings)
    if (rw, rh) != (tw, th):
        im = im.resize((tw, th), Image.LANCZOS)
    return im, used


def _parse_aspect(v) -> float | None:
    """'9:16' / '16:9' / '1:1' / 'portrait' / 'square' / 0.5625 -> width / height."""
    if v in (None, ""):
        return None
    s = str(v).strip().lower()
    if s in ("portrait", "vertical", "reel", "short", "shorts", "story"):
        return 9 / 16
    if s in ("landscape", "horizontal", "wide", "youtube"):
        return 16 / 9
    if s in ("square",):
        return 1.0
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)", s)
    try:
        a = float(m.group(1)) / float(m.group(2)) if m else float(s)
    except (ValueError, ZeroDivisionError):
        raise GraphicsError(f"aspect {v!r} is not like 16:9, 9:16, 1:1 or portrait", 422) from None
    return max(0.4, min(3.0, a))


def _scene_size(req: dict, scene: dict, fmt: str) -> tuple[int, int]:
    """Pixel size of a scene picture. width+height win; else `aspect` ("9:16", "1:1", "portrait" ...) with a default
    long side of 1920 (video / png / svg) or 1280 (gif / webp); the default aspect is 16:9. Sizes are made even."""
    w, h = req.get("width") or scene.get("width"), req.get("height") or scene.get("height")
    if w and h:
        return int(w), int(h)
    a = _parse_aspect(req.get("aspect") or scene.get("aspect")) or 16 / 9
    big = fmt in VIDEO_FORMATS or fmt in ("svg", "png", "jpg", "jpeg")
    if w:
        tw = int(w)
        th = int(round(tw / a))
    elif h:
        th = int(h)
        tw = int(round(th * a))
    else:
        long_side = 1920 if big else 1280
        if a >= 1:
            tw, th = long_side, int(round(long_side / a))
        else:
            th, tw = long_side, int(round(long_side * a))
    return tw - tw % 2, th - th % 2


def _scene_file(path: str) -> dict:
    """Let a scene use a local file (objects[].file, background.file): svg -> markup, picture -> a small data: URI."""
    import base64
    import io

    kind, payload = _read_source(path)
    if kind == "svg":
        return {"svg": payload}
    with Image.open(payload) as raw:
        im = raw.convert("RGBA")
        im.thumbnail((1280, 1280))
        buf = io.BytesIO()
        im.save(buf, "PNG", optimize=True)
        if buf.tell() > 3_000_000:  # keep scenes light
            buf = io.BytesIO()
            im.convert("RGB").save(buf, "JPEG", quality=85)
            mime = "jpeg"
        else:
            mime = "png"
        return {"image": f"data:image/{mime};base64," + base64.b64encode(buf.getvalue()).decode("ascii"), "width": im.width, "height": im.height}


def _run_scene(req: dict, fmt: str, dst: Path, tmp: Path, update, cancel, warnings: list) -> dict:
    """Render a scene_kit scene: still frame (png/jpg/webp/svg at `at` seconds) or animation (gif/webp/mp4/webm)."""
    import scene_kit

    import scene_check

    scene = req["scene"]
    if isinstance(scene, str):
        try:
            scene = json.loads(scene)
        except ValueError as e:
            raise GraphicsError(f"scene is not valid JSON: {e}", 422) from None
    if not isinstance(scene, dict):
        raise GraphicsError("scene must be an object", 422)
    rname = req.get("recipe") or scene.get("recipe")
    if rname:  # a ready-made scene; keys given next to it replace the recipe's
        try:
            scene = scene_check.recipe(str(rname), **{k: v for k, v in scene.items() if k != "recipe"})
        except ValueError as e:
            raise GraphicsError(str(e), 422) from None
    try:
        scene, fixed = scene_check.validate_scene(scene, read_file=_scene_file)
    except ValueError as e:
        raise GraphicsError(str(e), 422) from None
    warnings.extend(fixed)
    dur = max(0.5, min(60.0, float(scene.get("duration") or req.get("duration") or 5)))
    scene = dict(scene, duration=dur)
    fps = max(1.0, min(60.0 if fmt in VIDEO_FORMATS else 30.0, float(scene.get("fps") or req.get("fps") or 24)))
    tw, th = _scene_size(req, scene, fmt)
    if tw > MAX_PX or th > MAX_PX or tw < 16 or th < 16:
        raise GraphicsError(f"scene size {tw}x{th} is outside 16..{MAX_PX}", 422)
    scene["width"], scene["height"] = tw, th
    qname = str(req.get("detail") or scene.get("detail") or "high").lower()
    if qname not in QUALITY:
        raise GraphicsError(f"detail must be one of {', '.join(QUALITY)}", 422)
    ss, crf, sharp_default = QUALITY[qname]
    ss = max(1.0, min(ss, MAX_PX / max(tw, th)))
    sharpen = max(0.0, min(1.5, float(req.get("sharpen") if req.get("sharpen") is not None else sharp_default)))
    layered = bool(scene.get("focus"))
    if layered and available_renderers() == ["pillow-basic"]:
        warnings.append("focus (depth of field) needs cairosvg or rsvg-convert; rendering without blur")
        layered = False
    if fmt in ("svg", "png", "jpg", "jpeg") or (fmt == "webp" and not req.get("animate")):
        at = float(req.get("at") if req.get("at") is not None else min(dur * 0.45, dur))
        svg = sanitize_svg(scene_kit.build_scene_svg(scene, at))
        if fmt == "svg":
            _atomic_write(dst, lambda t: t.write_text(svg, encoding="utf-8"))
            return {"out": str(dst), "svg": str(dst), "format": "svg", "width": tw, "height": th, "bytes": dst.stat().st_size,
                    "frames": 1, "renderer": None, "warnings": warnings}
        im, used = _scene_frame(scene, at, tw, th, ss, tmp, cancel, warnings, layered)
        _save_still(im, fmt, dst, req)
        return {"out": str(dst), "svg": None, "format": fmt, "width": tw, "height": th, "bytes": dst.stat().st_size,
                "frames": 1, "renderer": used, "warnings": warnings}
    n = int(round(dur * fps))
    if n > MAX_FRAMES * 4 and fmt in VIDEO_FORMATS:
        raise GraphicsError(f"{n} frames is too many (max {MAX_FRAMES * 4})", 422)
    if fmt in ANIMATED_FORMATS and n > MAX_FRAMES:
        raise GraphicsError(f"{n} frames exceeds {MAX_FRAMES} for {fmt}; lower fps/duration or use mp4", 422)
    if available_renderers() == ["pillow-basic"]:
        warnings.append("no full SVG renderer installed: scenes need cairosvg or rsvg-convert (pip install cairosvg) to look right")
    used = ""
    frames_dir = tmp / "fr"
    frames_dir.mkdir()
    pil_frames: list[Image.Image] = []
    for i in range(n):
        _check(cancel)
        im, used = _scene_frame(scene, i / fps, tw, th, ss, tmp, cancel, warnings, layered)
        if fmt in VIDEO_FORMATS:
            im.convert("RGB").save(frames_dir / f"f{i:05d}.png")
        else:
            pil_frames.append(im)
        update(0.05 + 0.85 * (i + 1) / n, "frames", f"frame {i + 1}/{n}")
    update(0.92, "encode", fmt)
    if fmt in VIDEO_FORMATS:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise GraphicsError("ffmpeg is required for mp4/webm scene output", 503)
        codec = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", str(crf), "-preset", "medium", "-tune", "animation", "-profile:v", "high", "-movflags", "+faststart"] if fmt == "mp4" \
            else ["-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-crf", "30", "-b:v", "0"]
        tmp_out = dst.with_name(dst.stem + ".part" + dst.suffix)
        dst.parent.mkdir(parents=True, exist_ok=True)
        code, _, err = _run_cmd([ffmpeg, "-y", "-v", "error", "-framerate", str(fps), "-i", str(frames_dir / "f%05d.png"),
                                 "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2" + (f",unsharp=5:5:{sharpen}:5:5:0.0" if sharpen > 0 else ""), *codec, str(tmp_out)], cancel)
        if code != 0:
            raise GraphicsError(f"ffmpeg failed: {_tail(err)}", 500)
        os.replace(tmp_out, dst)
    else:
        _save_animation(pil_frames, fmt, dst, dict(req, fps=fps))
    return {"out": str(dst), "svg": None, "format": fmt, "width": tw, "height": th, "bytes": dst.stat().st_size,
            "frames": n, "fps": fps, "duration": dur, "renderer": used, "warnings": warnings}


def run(req: dict, update=None) -> dict:
    """Execute one graphics request and return its result dict. `update(progress, stage, detail)` reports progress."""
    update = update or (lambda *a, **k: None)
    cancel = getattr(update, "cancelled", None) or _never
    warnings: list[str] = []
    if req.get("recipe") and not any(req.get(k) for k in ("svg", "shapes", "file", "frames", "scene")):
        req = dict(req, scene={})  # a recipe alone is a complete scene
    fmt = _norm_format(req)
    dst = _out_path(req, fmt)
    given = [k for k in ("svg", "shapes", "file", "frames") if req.get(k)] + (["scene"] if req.get("scene") is not None and req.get("scene") != "" else [])
    if len(given) != 1:
        raise GraphicsError("give exactly one of svg, shapes, file, frames or scene", 422)
    source = given[0]

    with tempfile.TemporaryDirectory(prefix="ytforge-graphics-") as td:
        tmp = Path(td)
        update(0.1, "prepare")

        if source == "scene":
            return _run_scene(req, fmt, dst, tmp, update, cancel, warnings)

        # ---- multi-frame (explicit frames, or an svg with {{t}} placeholders -> gif/webp)
        animated = source == "frames" or (source == "svg" and fmt in ANIMATED_FORMATS and _TPL.search(req["svg"]) is not None)
        if animated:
            if fmt not in ANIMATED_FORMATS:
                raise GraphicsError("animations need format gif or webp", 422)
            if source == "frames":
                items = req["frames"]
                if not isinstance(items, list) or not (1 <= len(items) <= MAX_FRAMES):
                    raise GraphicsError(f"frames must be a list of 1..{MAX_FRAMES} items", 422)
                loaders = [(lambda v=v: _read_source(str(v))) for v in items]
            else:
                n = _frame_count(req)
                base = req["svg"]
                loaders = [(lambda i=i: ("svg", expand_template(base, i, n))) for i in range(n)]
            frames: list[Image.Image] = []
            size = None
            used = ""
            for i, load in enumerate(loaders):
                _check(cancel)
                kind, payload = load()
                if kind == "svg":
                    svg = sanitize_svg(payload)
                    if size is None:
                        size = _target_size(*svg_size(svg), req)
                    im, used = rasterize(svg, size[0], size[1], tmp, cancel, warnings)
                else:
                    with Image.open(payload) as raw:
                        raw.seek(0)
                        im = raw.convert("RGBA")
                    if size is None:
                        size = _target_size(im.width, im.height, req)
                    used = used or "pillow"
                if im.size != size:
                    im = im.resize(size, Image.LANCZOS)
                frames.append(im)
                update(0.1 + 0.75 * (i + 1) / len(loaders), "frames", f"frame {i + 1}/{len(loaders)}")
            update(0.9, "encode", fmt)
            _save_animation(frames, fmt, dst, req)
            return {"out": str(dst), "format": fmt, "width": size[0], "height": size[1], "bytes": dst.stat().st_size,
                    "frames": len(frames), "fps": float(req.get("fps") or 12), "renderer": used, "warnings": warnings}

        # ---- single image
        svg_text = None
        if source == "shapes":
            svg_text = build_svg(req["shapes"])
        elif source == "svg":
            svg_text = expand_template(req["svg"], 0, 1)
        else:
            kind, payload = _read_source(str(req["file"]))
            if kind == "svg":
                svg_text = expand_template(payload, 0, 1)
            else:
                with Image.open(payload) as raw:
                    raw.seek(0)
                    im = raw.convert("RGBA")
                if fmt == "svg":
                    raise GraphicsError("cannot convert a raster image to SVG", 422)
                tw, th = _target_size(im.width, im.height, req)
                if (tw, th) != im.size:
                    im = im.resize((tw, th), Image.LANCZOS)
                update(0.8, "encode", fmt)
                _save_still(im, fmt, dst, req)
                return {"out": str(dst), "format": fmt, "width": tw, "height": th, "bytes": dst.stat().st_size,
                        "frames": 1, "renderer": "pillow", "warnings": warnings}

        svg_text = sanitize_svg(svg_text)
        svg_path = None
        if fmt == "svg":
            _atomic_write(dst, lambda t: t.write_text(svg_text, encoding="utf-8"))
            w, h = svg_size(svg_text)
            return {"out": str(dst), "svg": str(dst), "format": "svg", "width": round(w), "height": round(h),
                    "bytes": dst.stat().st_size, "frames": 1, "renderer": None, "warnings": warnings}
        tw, th = _target_size(*svg_size(svg_text), req)
        update(0.3, "render", f"{tw}x{th}")
        im, used = rasterize(svg_text, tw, th, tmp, cancel, warnings)
        if im.size != (tw, th):
            im = im.resize((tw, th), Image.LANCZOS)
        update(0.8, "encode", fmt)
        _save_still(im, fmt, dst, req)
        if source != "file" and req.get("saveSvg", True):  # keep the editable vector next to the raster
            svg_path = dst.with_suffix(".svg")
            _atomic_write(svg_path, lambda t: t.write_text(svg_text, encoding="utf-8"))
        return {"out": str(dst), "svg": str(svg_path) if svg_path else None, "format": fmt, "width": tw, "height": th,
                "bytes": dst.stat().st_size, "frames": 1, "renderer": used, "warnings": warnings}
