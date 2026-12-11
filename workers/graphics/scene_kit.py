"""scene_kit: rich, animated vector scenes from a small JSON description.

The model no longer hand-writes SVG rectangles. It describes a scene:

  {
    "duration": 5, "fps": 24,
    "background": {"preset": "attic", "time": "day"},
    "camera": {"from": {"zoom": 1.0, "x": 0, "y": 0}, "to": {"zoom": 1.12, "x": 40, "y": -10}},
    "characters": [{"id": "ayan", "x": 600, "y": 900, "scale": 1.3, "skin": "#f1c27d", "hair": "#2b1b12",
                    "hairStyle": "short", "shirt": "#e4572e", "pants": "#2e4a7d",
                    "track": [{"t": 0, "x": 300, "pose": "walk", "expr": "smile"},
                              {"t": 3, "x": 800, "pose": "point", "expr": "surprised"}]}],
    "props": [{"type": "chest", "x": 1300, "y": 900, "scale": 1.2, "glow": true}],
    "effects": ["dust", "vignette"]
  }

Extras: "objects" (any thing, drawn from your own SVG markup), character "age" / "build" / "height" / "accessories",
a real camera ("camera.track" keyframes with zoom/x/y/rotate, "camera.follow", "camera.handheld") and depth of field
("focus": a depth 0..1, an object id, or a rack-focus track; items have "depth" 0 far .. 1 near).

build_scene_svg(scene, t) returns one SVG frame (1920x1080 viewBox). Only gradients, transforms, opacity,
paths and basic shapes are used so cairosvg / rsvg render it faithfully (no filters, no blur).
"""
from __future__ import annotations

import math
import re

W, H = 1920, 1080


# ------------------------------------------------------------------ helpers
def rnd(seed: float, i: float = 0.0) -> float:
    """Deterministic 0..1 pseudo random."""
    x = math.sin(seed * 127.1 + i * 311.7) * 43758.5453
    return x - math.floor(x)


def clamp(v, a=0.0, b=1.0):
    return max(a, min(b, v))


def smooth(x: float) -> float:
    x = clamp(x)
    return x * x * (3 - 2 * x)


def lerp(a, b, k):
    return a + (b - a) * k


def f(v) -> str:
    return f"{v:.2f}".rstrip("0").rstrip(".")


def shade(hex_color: str, k: float) -> str:
    """k>0 lighten toward white, k<0 darken toward black."""
    c = (hex_color or "#888888").lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    try:
        r, g, b = int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)
    except ValueError:
        r, g, b = 136, 136, 136
    if k >= 0:
        r, g, b = (int(v + (255 - v) * k) for v in (r, g, b))
    else:
        r, g, b = (int(v * (1 + k)) for v in (r, g, b))
    return f"#{r:02x}{g:02x}{b:02x}"


def grad_lin(gid: str, stops, x1=0, y1=0, x2=0, y2=1) -> str:
    s = "".join(f'<stop offset="{o}" stop-color="{c}"' + (f' stop-opacity="{a}"' if a is not None else "") + "/>"
                for o, c, a in ((st + (None,))[:3] if len(st) == 2 else st for st in stops))
    return f'<linearGradient id="{gid}" x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}">{s}</linearGradient>'


def grad_rad(gid: str, color: str, a0=1.0, a1=0.0, mid=None) -> str:
    m = f'<stop offset="{mid[0]}" stop-color="{color}" stop-opacity="{mid[1]}"/>' if mid else ""
    return (f'<radialGradient id="{gid}" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="{color}" stop-opacity="{a0}"/>'
            f'{m}<stop offset="1" stop-color="{color}" stop-opacity="{a1}"/></radialGradient>')


def glow(x, y, r, gid, op=1.0) -> str:
    return f'<circle cx="{f(x)}" cy="{f(y)}" r="{f(r)}" fill="url(#{gid})" opacity="{f(op)}"/>'


def track_value(track, key, t, default, numeric=True):
    pts = [p for p in (track or []) if key in p and "t" in p]
    if not pts:
        return default
    pts.sort(key=lambda p: p["t"])
    if not numeric:
        cur = default
        for p in pts:
            if p["t"] <= t:
                cur = p[key]
        return cur
    if t <= pts[0]["t"]:
        return pts[0][key]
    for a, b in zip(pts, pts[1:]):
        if a["t"] <= t <= b["t"]:
            span = max(1e-6, b["t"] - a["t"])
            return lerp(a[key], b[key], smooth((t - a["t"]) / span))
    return pts[-1][key]


# ------------------------------------------------------------------ backgrounds
def _bg_defs(preset: str, tod: str) -> tuple[str, str]:
    """returns (sky_top, sky_bottom) colours for the preset/time of day."""
    table = {
        ("attic", "day"): ("#6b4a33", "#3a2417"), ("attic", "night"): ("#2a2030", "#14101a"),
        ("forest", "day"): ("#9fd8e8", "#e9f6d4"), ("forest", "night"): ("#0b1d3a", "#1f3b4d"),
        ("forest", "dusk"): ("#ff9a62", "#ffd9a0"),
        ("meadow", "day"): ("#6ec6ff", "#d9f3ff"), ("meadow", "dusk"): ("#ff8a5c", "#ffd39a"),
        ("meadow", "night"): ("#0a1a3d", "#25406b"),
        ("night_village", "night"): ("#070d24", "#27345e"), ("night_village", "day"): ("#7fc4f2", "#e2f3ff"),
        ("cave", "day"): ("#241a2e", "#0d0a12"), ("cave", "night"): ("#181224", "#07050b"),
        ("room", "day"): ("#f0dcc0", "#d9bf98"), ("room", "night"): ("#3a2f4a", "#211a2c"),
        ("desert", "day"): ("#8fd3ff", "#ffe9b8"), ("desert", "dusk"): ("#ff7e5f", "#feb47b"),
        ("sea", "day"): ("#7cc7ff", "#d6f1ff"), ("sea", "night"): ("#08122e", "#1c3566"),
        ("parchment", "day"): ("#6b4a2b", "#3d2a18"),
    }
    return table.get((preset, tod)) or table.get((preset, "day")) or ("#7fb3ff", "#e8f3ff")


def _stars(t, n=70, seed=3.0, ymax=520):
    out = []
    for i in range(n):
        x, y = rnd(seed, i) * W, rnd(seed + 1, i) * ymax
        tw = 0.45 + 0.55 * (0.5 + 0.5 * math.sin(t * (1.5 + rnd(seed + 2, i) * 2) + i))
        out.append(f'<circle cx="{f(x)}" cy="{f(y)}" r="{f(1.2 + rnd(seed + 3, i) * 2.2)}" fill="#fff" opacity="{f(tw)}"/>')
    return "".join(out)


def _tree(x, base, h, tone, trunk="#4a3322", pine=False):
    tw = h * 0.07
    s = f'<rect x="{f(x - tw / 2)}" y="{f(base - h * 0.28)}" width="{f(tw)}" height="{f(h * 0.28)}" fill="{trunk}"/>'
    if pine:
        for k in range(4):
            top = base - h * (0.95 - k * 0.2)
            bw = h * (0.22 + k * 0.08)
            s += (f'<polygon points="{f(x)},{f(top)} {f(x - bw)},{f(top + h * 0.34)} {f(x + bw)},{f(top + h * 0.34)}" '
                  f'fill="{shade(tone, -0.08 * (3 - k))}"/>')
    else:
        r = h * 0.3
        for dx, dy, rr, kk in ((0, -0.62, 1.0, 0), (-0.5, -0.45, 0.8, -0.1), (0.5, -0.45, 0.8, 0.1), (0, -0.4, 0.9, -0.05)):
            s += f'<circle cx="{f(x + dx * r * 1.3)}" cy="{f(base + dy * h)}" r="{f(r * rr)}" fill="{shade(tone, kk)}"/>'
    return s


def _house(x, base, w, h, wall, roof, lit, t, seed):
    s = f'<rect x="{f(x)}" y="{f(base - h)}" width="{f(w)}" height="{f(h)}" fill="{wall}"/>'
    s += f'<polygon points="{f(x - 14)},{f(base - h)} {f(x + w / 2)},{f(base - h - h * 0.55)} {f(x + w + 14)},{f(base - h)}" fill="{roof}"/>'
    s += f'<rect x="{f(x + w * 0.42)}" y="{f(base - h * 0.5)}" width="{f(w * 0.18)}" height="{f(h * 0.5)}" fill="{shade(wall, -0.45)}"/>'
    if lit:
        fl = 0.8 + 0.2 * math.sin(t * 6 + seed * 9)
        for wx in (x + w * 0.1, x + w * 0.7):
            s += (f'<rect x="{f(wx)}" y="{f(base - h * 0.75)}" width="{f(w * 0.2)}" height="{f(h * 0.25)}" fill="#ffd36b" opacity="{f(fl)}"/>')
            s += f'<line x1="{f(wx + w * 0.1)}" y1="{f(base - h * 0.75)}" x2="{f(wx + w * 0.1)}" y2="{f(base - h * 0.5)}" stroke="#5a3b1c" stroke-width="3"/>'
    return s


def draw_background(bg: dict, t: float, dur: float, cam_x: float) -> tuple[str, str]:
    preset = (bg or {}).get("preset", "meadow")
    tod = (bg or {}).get("time", "night" if preset in ("night_village",) else "day")
    top, bot = _bg_defs(preset, tod)
    defs = grad_lin("bgSky", [(0, top), (1, bot)])
    body = f'<rect width="{W}" height="{H}" fill="url(#bgSky)"/>'
    night = tod == "night"
    px = lambda depth: -cam_x * depth  # parallax shift

    if preset in ("meadow", "forest", "desert", "sea", "night_village"):
        if night:
            body += _stars(t)
            mx, my = 1500 + px(0.02), 190
            defs += grad_rad("moonG", "#fff6d0", 0.55, 0.0)
            body += glow(mx, my, 190, "moonG") + f'<circle cx="{f(mx)}" cy="{f(my)}" r="62" fill="#fff6d8"/>'
            body += f'<circle cx="{f(mx + 20)}" cy="{f(my - 10)}" r="52" fill="{top}" opacity="0.18"/>'
        else:
            sx, sy = 400 + px(0.02), 190 if tod == "day" else 560
            defs += grad_rad("sunG", "#fff2b0" if tod == "day" else "#ffd29a", 0.95, 0.0)
            body += glow(sx, sy, 320, "sunG") + f'<circle cx="{f(sx)}" cy="{f(sy)}" r="78" fill="{"#fff6c8" if tod == "day" else "#ffe9c0"}"/>'
            for i in range(5):  # drifting clouds
                cx = (rnd(7, i) * 2400 + t * (10 + i * 4) + px(0.05)) % 2400 - 240
                cy = 90 + rnd(8, i) * 260
                s = 0.7 + rnd(9, i) * 0.8
                body += (f'<g transform="translate({f(cx)},{f(cy)}) scale({f(s)})" fill="#ffffff" opacity="0.88">'
                         '<ellipse cx="0" cy="0" rx="120" ry="36"/><ellipse cx="-50" cy="-24" rx="60" ry="38"/>'
                         '<ellipse cx="34" cy="-34" rx="70" ry="44"/></g>')

    if preset == "meadow":
        far = "#5b8f6a" if not night else "#16314a"
        mid = "#6fae6b" if not night else "#1c3f4d"
        near = "#7cc576" if not night else "#23513f"
        body += f'<path d="M0 640 Q300 470 620 600 T1240 560 T1920 610 L1920 1080 L0 1080Z" fill="{far}" transform="translate({f(px(0.1))},0)"/>'
        body += f'<path d="M-100 720 Q380 600 800 700 T1700 680 T2100 720 L2100 1080 L-100 1080Z" fill="{mid}" transform="translate({f(px(0.25))},0)"/>'
        body += f'<path d="M-100 820 Q500 740 1000 810 T2100 800 L2100 1080 L-100 1080Z" fill="{near}" transform="translate({f(px(0.5))},0)"/>'
        for i in range(46):
            fx = rnd(21, i) * 2100 - 100 + px(0.5)
            fy = 850 + rnd(22, i) * 210
            col = ["#ff6b8b", "#ffd166", "#ffffff", "#c77dff"][i % 4]
            sway = math.sin(t * 2 + i) * 3
            body += (f'<line x1="{f(fx)}" y1="{f(fy + 26)}" x2="{f(fx + sway)}" y2="{f(fy)}" stroke="#3d8a45" stroke-width="3"/>'
                     f'<circle cx="{f(fx + sway)}" cy="{f(fy)}" r="7" fill="{col}"/><circle cx="{f(fx + sway)}" cy="{f(fy)}" r="2.6" fill="#ffcf4a"/>')

    elif preset == "forest":
        far = "#3f7a5a" if not night else "#10283b"
        body += f'<path d="M0 560 L180 380 L360 540 L560 330 L800 560 L1020 400 L1260 580 L1500 360 L1720 540 L1920 420 L1920 1080 L0 1080Z" fill="{far}" opacity="0.8" transform="translate({f(px(0.08))},0)"/>'
        for layer, (depth, base, hh, tone) in enumerate(((0.18, 700, 380, "#2f6a49" if not night else "#0f2e3a"),
                                                          (0.35, 790, 470, "#245a3d" if not night else "#0c2531"),
                                                          (0.6, 900, 600, "#1b4a31" if not night else "#091d27"))):
            for i in range(11):
                x = (i * 230 + rnd(30 + layer, i) * 120 + px(depth)) % 2300 - 200
                body += _tree(x, base + rnd(40 + layer, i) * 30, hh * (0.8 + rnd(50 + layer, i) * 0.4), tone, pine=(i + layer) % 2 == 0)
        defs += grad_lin("grdF", [(0, "#2f6b3f" if not night else "#10311f"), (1, "#1a3d25" if not night else "#081a10")])
        body += f'<path d="M-100 900 Q600 840 1100 900 T2100 880 L2100 1080 L-100 1080Z" fill="url(#grdF)"/>'
        if not night:
            defs += grad_lin("rayG", [(0, "#fff7c2", 0.55), (1, "#fff7c2", 0.0)])
            for i in range(5):
                x0 = 300 + i * 330 + math.sin(t * 0.6 + i) * 20
                body += f'<polygon points="{f(x0)},0 {f(x0 + 90)},0 {f(x0 - 120)},1000 {f(x0 - 330)},1000" fill="url(#rayG)" opacity="0.38"/>'

    elif preset == "night_village":
        body += f'<path d="M0 700 Q480 600 960 680 T1920 660 L1920 1080 L0 1080Z" fill="#101a38" transform="translate({f(px(0.1))},0)"/>'
        for i in range(9):
            x = (i * 260 + px(0.3) + 60) % 2300 - 200
            body += _house(x, 800 + rnd(60, i) * 40, 150 + rnd(61, i) * 70, 120 + rnd(62, i) * 70, "#2a3560", "#3b2a4d", rnd(63, i) > 0.3, t, i)
        defs += grad_lin("grdV", [(0, "#1b2a4a"), (1, "#0a1226")])
        body += f'<rect y="860" width="{W}" height="220" fill="url(#grdV)"/>'
        body += '<path d="M700 1080 Q900 900 1000 860 L1080 860 Q1180 920 1500 1080Z" fill="#3b3f5c" opacity="0.7"/>'

    elif preset == "desert":
        body += f'<path d="M0 700 Q400 560 900 700 T1920 660 L1920 1080 L0 1080Z" fill="#e0a85a" transform="translate({f(px(0.15))},0)"/>'
        body += f'<path d="M-100 820 Q500 720 1100 820 T2100 800 L2100 1080 L-100 1080Z" fill="#f0c071" transform="translate({f(px(0.4))},0)"/>'
        for i in range(5):
            x = (i * 420 + px(0.45) + 100) % 2300 - 100
            body += (f'<g transform="translate({f(x)},900)"><rect x="-14" y="-170" width="28" height="170" rx="14" fill="#3f8f4d"/>'
                     '<rect x="-60" y="-120" width="22" height="70" rx="11" fill="#3f8f4d"/><rect x="-60" y="-60" width="50" height="18" rx="9" fill="#3f8f4d"/>'
                     '<rect x="38" y="-140" width="22" height="80" rx="11" fill="#3f8f4d"/><rect x="10" y="-72" width="50" height="18" rx="9" fill="#3f8f4d"/></g>')

    elif preset == "sea":
        defs += grad_lin("seaG", [(0, "#2aa6d8"), (1, "#0a4f8a")])
        body += f'<rect y="620" width="{W}" height="460" fill="url(#seaG)"/>'
        for row in range(6):
            y = 650 + row * 70
            pts = " ".join(f"{x},{f(y + math.sin(x / 90 + t * 1.6 + row) * (8 + row * 2))}" for x in range(0, W + 40, 40))
            body += f'<polyline points="{pts}" fill="none" stroke="#ffffff" stroke-opacity="{f(0.25 - row * 0.03)}" stroke-width="4"/>'

    elif preset == "attic":
        defs += grad_lin("wallA", [(0, "#7a553b"), (1, "#4a3020")])
        defs += grad_lin("floorA", [(0, "#4b3220"), (1, "#2a1a10")])
        defs += grad_rad("lightA", "#ffe2a0", 0.9, 0.0)
        body = f'<rect width="{W}" height="{H}" fill="url(#wallA)"/>'
        for x in range(0, W, 120):  # wall planks
            body += f'<line x1="{x}" y1="0" x2="{x}" y2="760" stroke="#3a2415" stroke-width="3" opacity="0.5"/>'
        body += f'<polygon points="0,0 {W},0 {W},120 960,-60 0,120" fill="#2e1c10"/>'  # roof slope shadow
        for bx in (260, 960, 1660):
            body += f'<rect x="{bx - 22}" y="0" width="44" height="780" fill="#3a2415"/><rect x="{bx - 22}" y="0" width="12" height="780" fill="#5a3b25" opacity="0.6"/>'
        body += f'<rect y="760" width="{W}" height="320" fill="url(#floorA)"/>'
        for i in range(14):
            body += f'<line x1="{i * 150 - 40}" y1="760" x2="{i * 190 - 400}" y2="1080" stroke="#1f120a" stroke-width="3" opacity="0.7"/>'
        # round window
        wx, wy = 1330, 330
        body += f'<circle cx="{wx}" cy="{wy}" r="150" fill="#3a2415"/><circle cx="{wx}" cy="{wy}" r="130" fill="#9fd0ee"/>'
        body += f'<line x1="{wx - 130}" y1="{wy}" x2="{wx + 130}" y2="{wy}" stroke="#3a2415" stroke-width="10"/><line x1="{wx}" y1="{wy - 130}" x2="{wx}" y2="{wy + 130}" stroke="#3a2415" stroke-width="10"/>'
        body += glow(wx, wy, 520, "lightA", 0.55 + 0.1 * math.sin(t * 1.3))
        defs += grad_lin("rayA", [(0, "#ffe9b0", 0.6), (1, "#ffe9b0", 0.0)])
        body += f'<polygon points="{wx - 100},{wy + 70} {wx + 100},{wy + 70} {wx - 140},960 {wx - 740},960" fill="url(#rayA)" opacity="0.5"/>'
        # shelves, boxes, cobweb, lamp
        body += '<rect x="90" y="420" width="360" height="18" fill="#2e1c10"/><rect x="90" y="600" width="360" height="18" fill="#2e1c10"/>'
        for i, (bxx, col) in enumerate(((120, "#a14d3d"), (170, "#3d6aa1"), (214, "#5a8f4f"), (260, "#c9a23c"), (312, "#7b4fa1"))):
            body += f'<rect x="{bxx}" y="{340 - (i % 2) * 14}" width="38" height="{80 + (i % 2) * 14}" fill="{col}"/>'
        body += '<rect x="120" y="520" width="150" height="80" fill="#8a6038"/><rect x="290" y="540" width="120" height="60" fill="#6b4a2b"/>'
        body += '<path d="M0 0 L240 0 Q120 40 0 230Z" fill="#fff" opacity="0.18"/>'
        body += '<g stroke="#fff" opacity="0.22" stroke-width="1.5" fill="none"><path d="M0 0 Q80 60 0 180"/><path d="M0 0 Q140 40 90 0"/><path d="M0 0 L190 0"/><path d="M0 0 Q130 90 70 150"/></g>'
        body += '<g transform="translate(1720,780)"><rect x="-90" y="-210" width="180" height="210" fill="#6b4a2b"/><rect x="-90" y="-210" width="180" height="26" fill="#8a6038"/><rect x="-60" y="-150" width="120" height="110" fill="#4f351f"/></g>'

    elif preset == "cave":
        defs += grad_lin("caveG", [(0, "#1c1426"), (1, "#0a0710")])
        body = f'<rect width="{W}" height="{H}" fill="url(#caveG)"/>'
        body += f'<path d="M0 760 Q300 700 640 770 T1300 750 T1920 780 L1920 1080 L0 1080Z" fill="#171020"/>'
        for i in range(12):
            x = i * 170 + rnd(5, i) * 60 + px(0.2)
            hh = 120 + rnd(6, i) * 230
            body += f'<polygon points="{f(x)},0 {f(x + 70)},0 {f(x + 35)},{f(hh)}" fill="#2a1e38"/>'
        for i in range(6):
            x = 200 + i * 300 + rnd(7, i) * 80 + px(0.4)
            hh = 80 + rnd(8, i) * 90
            pulse = 0.6 + 0.4 * math.sin(t * 2.2 + i * 1.7)
            col = ["#7be0ff", "#ff7bd8", "#9bff8a"][i % 3]
            defs += grad_rad(f"cr{i}", col, 0.7, 0.0)
            body += glow(x, 800, 140 + 30 * pulse, f"cr{i}", 0.7)
            body += (f'<polygon points="{f(x - 30)},860 {f(x - 12)},{f(860 - hh)} {f(x + 6)},860" fill="{col}" opacity="{f(0.55 + 0.4 * pulse)}"/>'
                     f'<polygon points="{f(x)},860 {f(x + 22)},{f(860 - hh * 1.3)} {f(x + 42)},860" fill="{shade(col, 0.35)}" opacity="{f(0.55 + 0.4 * pulse)}"/>')

    elif preset == "room":
        defs += grad_lin("flR", [(0, "#a9794f"), (1, "#6f4a2e")])
        body = f'<rect width="{W}" height="{H}" fill="url(#bgSky)"/><rect y="760" width="{W}" height="320" fill="url(#flR)"/>'
        body += '<rect x="1250" y="170" width="420" height="380" rx="8" fill="#9fd0ee"/><rect x="1250" y="170" width="420" height="380" rx="8" fill="none" stroke="#7a5a3a" stroke-width="16"/>'
        body += '<line x1="1460" y1="170" x2="1460" y2="550" stroke="#7a5a3a" stroke-width="10"/><line x1="1250" y1="360" x2="1670" y2="360" stroke="#7a5a3a" stroke-width="10"/>'
        body += '<path d="M1210 150 Q1290 300 1230 560 L1180 560 L1180 150Z" fill="#c0504d"/><path d="M1710 150 Q1630 300 1690 560 L1740 560 L1740 150Z" fill="#c0504d"/>'
        body += '<ellipse cx="760" cy="930" rx="420" ry="70" fill="#b04a4a"/><ellipse cx="760" cy="930" rx="340" ry="52" fill="#d56a5a"/>'
        body += '<rect x="170" y="330" width="240" height="170" rx="6" fill="#fff" opacity="0.55"/><rect x="186" y="346" width="208" height="138" fill="#7fb3d6"/>'

    elif preset == "parchment":
        defs += grad_lin("tblP", [(0, "#6b4a2b"), (1, "#3d2a18")])
        body = f'<rect width="{W}" height="{H}" fill="url(#tblP)"/>'
        for i in range(0, W, 90):
            body += f'<line x1="{i}" y1="0" x2="{i}" y2="{H}" stroke="#2c1d10" stroke-width="3" opacity="0.5"/>'
        defs += grad_rad("lampP", "#ffcf80", 0.5, 0.0)
        body += glow(1500 + math.sin(t * 3) * 6, 120, 700, "lampP", 0.8)

    return defs, body


# ------------------------------------------------------------------ props
def draw_chest(p, t):
    s = p.get("scale", 1.0)
    open_k = smooth(track_value(p.get("track"), "open", t, 1.0 if p.get("open") else 0.0))
    lid = -open_k * 62
    out = f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(s)})">'
    out += '<ellipse cx="0" cy="6" rx="170" ry="22" fill="#000" opacity="0.28"/>'
    if p.get("glow", True) and open_k > 0.02:
        pulse = 0.75 + 0.25 * math.sin(t * 4)
        out += f'<circle cx="0" cy="-150" r="{f(300 * open_k * pulse)}" fill="url(#chestG)" opacity="{f(open_k)}"/>'
        out += f'<polygon points="-90,-120 90,-120 {f(160 * open_k)},-520 {f(-160 * open_k)},-520" fill="url(#chestRay)" opacity="{f(0.6 * open_k)}"/>'
    out += '<rect x="-140" y="-120" width="280" height="122" rx="10" fill="#8a5a2f"/>'
    for x in (-100, -50, 0, 50, 100):
        out += f'<line x1="{x}" y1="-118" x2="{x}" y2="-2" stroke="#6b4423" stroke-width="3"/>'
    out += '<rect x="-148" y="-90" width="296" height="22" fill="#c9a23c"/><rect x="-20" y="-96" width="40" height="46" rx="6" fill="#e5c158"/><circle cx="0" cy="-72" r="7" fill="#5a3b1c"/>'
    if open_k > 0.02:  # dark interior visible when open
        out += f'<ellipse cx="0" cy="-120" rx="132" ry="{f(26 * open_k)}" fill="#2a1608"/>'
    out += (f'<g transform="translate(0,{f(-120 - open_k * 70)}) scale(1,{f(1 - 0.5 * open_k)}) translate(0,120)">'
            '<path d="M-140 -120 Q-140 -200 0 -205 Q140 -200 140 -120Z" fill="#a06a37"/><path d="M-140 -140 L140 -140" stroke="#c9a23c" stroke-width="16"/>'
            '<path d="M-90 -125 Q-80 -190 -30 -200" stroke="#c98a4a" stroke-width="6" fill="none" opacity="0.6"/></g></g>')
    return out


def draw_lamp(p, t):
    fl = 0.85 + 0.15 * math.sin(t * 9 + 1.3) * math.sin(t * 5.1)
    return (f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(p.get("scale", 1))})">'
            f'<circle cx="0" cy="-120" r="{f(260 * fl)}" fill="url(#lampG)" opacity="0.8"/>'
            '<rect x="-30" y="-12" width="60" height="12" rx="4" fill="#5a3b1c"/><rect x="-6" y="-100" width="12" height="90" fill="#7a5530"/>'
            f'<path d="M-34 -118 L34 -118 L22 -160 L-22 -160Z" fill="#ffd36b" opacity="{f(fl)}"/><path d="M-30 -118 L30 -118 L20 -108 L-20 -108Z" fill="#c98a2e"/></g>')


def draw_torch(p, t):
    x, y, s = p["x"], p["y"], p.get("scale", 1)
    out = f'<g transform="translate({f(x)},{f(y)}) scale({f(s)})"><circle cx="0" cy="-130" r="{f(240 + 20 * math.sin(t * 11))}" fill="url(#lampG)" opacity="0.75"/>'
    out += '<rect x="-9" y="-110" width="18" height="110" rx="5" fill="#6b4423"/>'
    for i, (col, k) in enumerate((("#ff6a1a", 1.0), ("#ffb11a", 0.72), ("#fff1a8", 0.42))):
        sway = math.sin(t * 12 + i * 1.9) * 6
        hh = (62 + 8 * math.sin(t * 9 + i)) * k
        out += f'<path d="M{f(-22 * k)} -112 Q{f(-14 * k + sway)} {f(-112 - hh)} {f(sway)} {f(-120 - hh * 1.5)} Q{f(14 * k + sway)} {f(-112 - hh)} {f(22 * k)} -112Z" fill="{col}"/>'
    return out + "</g>"


def draw_tree_prop(p, t):
    sway = math.sin(t * 1.6 + p["x"]) * 1.5
    return (f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(p.get("scale", 1))}) rotate({f(sway)})">'
            + _tree(0, 0, 420, p.get("color", "#3f8f4d"), pine=p.get("pine", False)) + "</g>")


def draw_house_prop(p, t):
    return (f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(p.get("scale", 1))})">'
            + _house(-140, 0, 280, 220, p.get("wall", "#e8d3b0"), p.get("roof", "#b5443a"), True, t, p["x"]) + "</g>")


def draw_key(p, t):
    bob = math.sin(t * 2.5) * 8
    return (f'<g transform="translate({f(p["x"])},{f(p["y"] + bob)}) scale({f(p.get("scale", 1))}) rotate({f(-20 + math.sin(t * 2) * 6)})">'
            '<circle cx="0" cy="0" r="30" fill="none" stroke="#e5c158" stroke-width="12"/><rect x="26" y="-6" width="96" height="12" fill="#e5c158"/>'
            '<rect x="96" y="-6" width="12" height="32" fill="#e5c158"/><rect x="72" y="-6" width="12" height="24" fill="#e5c158"/></g>')


def draw_book(p, t):
    return (f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(p.get("scale", 1))})">'
            '<rect x="-80" y="-110" width="160" height="110" rx="6" fill="#7a2e2e"/><rect x="-72" y="-102" width="140" height="94" fill="#f5ecd5"/>'
            '<line x1="0" y1="-102" x2="0" y2="-8" stroke="#bda57a" stroke-width="3"/>'
            + "".join(f'<line x1="{x}" y1="{y}" x2="{x + 52}" y2="{y}" stroke="#8a7a5a" stroke-width="3"/>' for x in (-62, 10) for y in (-84, -64, -44, -24))
            + "</g>")


def draw_door(p, t):
    ang = smooth(track_value(p.get("track"), "open", t, 0.0)) * 70
    return (f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(p.get("scale", 1))})">'
            '<rect x="-80" y="-280" width="160" height="280" fill="#1a1020"/>'
            f'<polygon points="-80,-280 {f(-80 + 160 * math.cos(math.radians(ang)))},{f(-280 + 18 * math.sin(math.radians(ang)))} '
            f'{f(-80 + 160 * math.cos(math.radians(ang)))},{f(-18 * math.sin(math.radians(ang)))} -80,0" fill="#8a5a2f"/>'
            '<rect x="-96" y="-296" width="192" height="16" fill="#5a3b1c"/></g>')


def draw_moon_prop(p, t):
    return (f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(p.get("scale", 1))})"><circle r="90" fill="#fff6d8"/>'
            '<circle cx="-24" cy="-20" r="14" fill="#e6dcb4"/><circle cx="26" cy="22" r="20" fill="#e6dcb4"/></g>')


def draw_map(p, t, dur):
    """Treasure map on parchment: coastline, mountains, trees, river, dotted route that draws itself, X, compass."""
    x, y, w, h = p.get("x", 960), p.get("y", 540), p.get("w", 1100), p.get("h", 720)
    tilt = p.get("tilt", -2)
    route = p.get("route") or [[0.12, 0.8], [0.3, 0.62], [0.42, 0.7], [0.58, 0.45], [0.72, 0.5], [0.85, 0.22]]
    prog = clamp(track_value(p.get("track"), "progress", t, clamp(t / max(0.1, dur * 0.85))))
    pts = [(px * w, py * h) for px, py in route]
    seg = [math.dist(a, b) for a, b in zip(pts, pts[1:])]
    total = sum(seg) or 1
    want, drawn, cur = prog * total, [pts[0]], pts[0]
    for a, b, l in zip(pts, pts[1:], seg):
        if want <= 0:
            break
        if want >= l:
            drawn.append(b)
            cur = b
            want -= l
        else:
            k = want / l
            cur = (lerp(a[0], b[0], k), lerp(a[1], b[1], k))
            drawn.append(cur)
            want = 0
    out = f'<g transform="translate({f(x)},{f(y)}) rotate({f(tilt)}) translate({f(-w / 2)},{f(-h / 2)})">'
    # paper with torn edge
    edge = []
    n = 60
    for i in range(n):
        a = i / n
        if a < 0.25:
            ex, ey = a * 4 * w, 0
        elif a < 0.5:
            ex, ey = w, (a - 0.25) * 4 * h
        elif a < 0.75:
            ex, ey = w - (a - 0.5) * 4 * w, h
        else:
            ex, ey = 0, h - (a - 0.75) * 4 * h
        jx, jy = (rnd(4, i) - 0.5) * 14, (rnd(5, i) - 0.5) * 14
        edge.append(f"{f(ex + jx)},{f(ey + jy)}")
    out += f'<polygon points="12,16 {w},20 {w - 8},{h + 14} 6,{h + 10}" fill="#000" opacity="0.3"/>'
    out += f'<polygon points="{" ".join(edge)}" fill="url(#paperG)" stroke="#8a6a3a" stroke-width="4"/>'
    out += f'<line x1="{w / 2}" y1="8" x2="{w / 2}" y2="{h - 8}" stroke="#b8975c" stroke-width="3" opacity="0.5"/><line x1="8" y1="{h / 2}" x2="{w - 8}" y2="{h / 2}" stroke="#b8975c" stroke-width="3" opacity="0.5"/>'
    # sea + island
    out += (f'<path d="M{w * 0.05},{h * 0.92} Q{w * 0.2},{h * 0.5} {w * 0.45},{h * 0.52} Q{w * 0.6},{h * 0.2} {w * 0.88},{h * 0.15} '
            f'L{w * 0.95},{h * 0.9} Q{w * 0.55},{h * 0.97} {w * 0.05},{h * 0.92}Z" fill="#e6cf97" stroke="#7a5a2e" stroke-width="4" opacity="0.9"/>')
    for k, rr in enumerate((18, 34)):  # sea ripples
        out += f'<path d="M{w * 0.04},{h * (0.3 + k * 0.1)} q30,-{rr} 60,0 t60,0 t60,0" fill="none" stroke="#6aa3c4" stroke-width="3" opacity="0.7"/>'
    # river
    out += f'<path d="M{w * 0.62},{h * 0.3} Q{w * 0.5},{h * 0.5} {w * 0.58},{h * 0.7} T{w * 0.5},{h * 0.95}" fill="none" stroke="#5aa0c8" stroke-width="12" stroke-linecap="round" opacity="0.85"/>'
    # landmarks
    for i, (lx, ly) in enumerate(p.get("mountains") or [[0.7, 0.3], [0.78, 0.36], [0.64, 0.38]]):
        mx, my = lx * w, ly * h
        out += f'<polygon points="{f(mx - 44)},{f(my + 30)} {f(mx)},{f(my - 40)} {f(mx + 44)},{f(my + 30)}" fill="#8a6a46" stroke="#5a3f22" stroke-width="3"/><polygon points="{f(mx - 12)},{f(my - 18)} {f(mx)},{f(my - 40)} {f(mx + 12)},{f(my - 18)}" fill="#fff"/>'
    for i, (lx, ly) in enumerate(p.get("trees") or [[0.2, 0.7], [0.26, 0.76], [0.34, 0.8], [0.46, 0.62], [0.5, 0.78]]):
        tx, ty = lx * w, ly * h
        out += f'<rect x="{f(tx - 3)}" y="{f(ty)}" width="6" height="16" fill="#5a3b1c"/><circle cx="{f(tx)}" cy="{f(ty - 6)}" r="18" fill="#4e8f4a" stroke="#2f5f2c" stroke-width="3"/>'
    # route (drawn part), then travelling pin
    if len(drawn) > 1:
        out += f'<polyline points="{" ".join(f"{f(a)},{f(b)}" for a, b in drawn)}" fill="none" stroke="#b3261e" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="6 20"/>'
    ex, ey = pts[-1]
    xs = 1 + 0.12 * math.sin(t * 5)
    out += f'<g transform="translate({f(ex)},{f(ey)}) scale({f(xs)})"><line x1="-26" y1="-26" x2="26" y2="26" stroke="#b3261e" stroke-width="12" stroke-linecap="round"/><line x1="26" y1="-26" x2="-26" y2="26" stroke="#b3261e" stroke-width="12" stroke-linecap="round"/></g>'
    out += f'<g transform="translate({f(cur[0])},{f(cur[1] - 8)})"><ellipse cy="10" rx="16" ry="5" fill="#000" opacity="0.3"/><circle cy="-26" r="16" fill="#2e6fd0"/><polygon points="-10,-16 10,-16 0,8" fill="#2e6fd0"/><circle cy="-26" r="6" fill="#fff"/></g>'
    # compass rose
    cx, cy = w * 0.12, h * 0.17
    out += f'<g transform="translate({f(cx)},{f(cy)}) rotate({f(math.sin(t * 1.4) * 4)})"><circle r="52" fill="none" stroke="#7a5a2e" stroke-width="4"/>'
    out += '<polygon points="0,-62 12,0 0,62 -12,0" fill="#b3261e"/><polygon points="-62,0 0,-12 62,0 0,12" fill="#7a5a2e"/><circle r="8" fill="#f4e2b6" stroke="#7a5a2e" stroke-width="3"/></g>'
    out += "</g>"
    return out


PROPS = {"chest": draw_chest, "lamp": draw_lamp, "torch": draw_torch, "tree": draw_tree_prop, "house": draw_house_prop,
         "key": draw_key, "book": draw_book, "door": draw_door, "moon": draw_moon_prop}


# ------------------------------------------------------------------ characters
POSES = {  # (left-arm angle, right-arm angle), degrees; left is clockwise-positive, right mirrored
    "idle": (9, -9), "wave": (9, -158), "point": (9, -92), "both_up": (168, -168), "reach": (118, -118),
    "hold": (42, -42), "shrug": (62, -62), "hips": (52, -52), "think": (9, -140), "scared": (150, -150),
}


def _mouth(expr: str, t: float) -> str:
    if expr in ("open", "talk"):
        k = 0.45 + 0.55 * abs(math.sin(t * 9)) if expr == "talk" else 1.0
        return f'<ellipse cx="0" cy="26" rx="15" ry="{f(5 + 14 * k)}" fill="#6a1f2a"/><ellipse cx="0" cy="{f(26 + 9 * k)}" rx="9" ry="{f(4 * k + 1)}" fill="#e56a78"/>'
    if expr == "surprised":
        return '<ellipse cx="0" cy="30" rx="11" ry="15" fill="#6a1f2a"/>'
    if expr == "sad":
        return '<path d="M-16 38 Q0 22 16 38" fill="none" stroke="#6a1f2a" stroke-width="5" stroke-linecap="round"/>'
    if expr == "wow":
        return '<path d="M-20 22 Q0 52 20 22Z" fill="#6a1f2a"/><path d="M-10 32 Q0 42 10 32Z" fill="#e56a78"/>'
    if expr == "neutral":
        return '<line x1="-12" y1="30" x2="12" y2="30" stroke="#6a1f2a" stroke-width="5" stroke-linecap="round"/>'
    return '<path d="M-20 22 Q0 48 20 22" fill="none" stroke="#6a1f2a" stroke-width="5" stroke-linecap="round"/>'  # smile


def _hair_back(style, col):
    if style == "long":
        return f'<path d="M-72 -10 Q-80 -110 0 -112 Q80 -110 72 -10 L76 90 Q40 70 0 80 Q-40 70 -76 90Z" fill="{col}"/>'
    return ""


def _hair_front(style, col):
    if style == "bald":
        return ""
    if style == "bun":
        return (f'<circle cx="0" cy="-102" r="26" fill="{col}"/><path d="M-66 -20 Q-70 -92 0 -92 Q70 -92 66 -20 Q40 -62 0 -58 Q-40 -62 -66 -20Z" fill="{col}"/>')
    if style == "curly":
        s = "".join(f'<circle cx="{f(math.cos(a) * 62)}" cy="{f(-26 + math.sin(a) * 58)}" r="24" fill="{col}"/>' for a in [math.pi * (1 + i / 7) for i in range(8)])
        return s + f'<path d="M-62 -26 Q0 -80 62 -26 Q40 -48 0 -46 Q-40 -48 -62 -26Z" fill="{col}"/>'
    if style == "cap":
        return (f'<path d="M-68 -24 Q-70 -92 0 -94 Q70 -92 68 -24Z" fill="{col}"/><path d="M-70 -40 Q0 -34 84 -38 L84 -28 Q10 -22 -70 -28Z" fill="{shade(col, -0.25)}"/>')
    # short / long fringe
    return f'<path d="M-68 -14 Q-76 -96 0 -98 Q76 -96 68 -14 Q56 -52 20 -58 Q-18 -40 -68 -14Z" fill="{col}"/>'


def draw_character(c: dict, t: float, dur: float) -> str:
    tr = c.get("track")
    x = track_value(tr, "x", t, c.get("x", 960))
    y = track_value(tr, "y", t, c.get("y", 900))
    sc = track_value(tr, "scale", t, c.get("scale", 1.0))
    pose = track_value(tr, "pose", t, c.get("pose", "idle"), numeric=False)
    expr = track_value(tr, "expr", t, c.get("expr", "smile"), numeric=False)
    face = track_value(tr, "facing", t, c.get("facing", "right"), numeric=False)
    skin = c.get("skin", "#f1c27d")
    hair = c.get("hair", "#2b1b12")
    shirt = c.get("shirt", "#e4572e")
    pants = c.get("pants", "#2e4a7d")
    shoe = c.get("shoes", "#2a2a2a")
    style = c.get("hairStyle", "short")
    age = str(c.get("age", "adult")).lower()
    if age == "elder" and "hair" not in c:
        hair = "#d9d9d9"
    h_k = float(c.get("height", 0.68 if age == "child" else 1.0))
    b_k = float(c.get("build", 1.0)) * (0.85 if age == "child" else 1.0)
    head_k = 1.22 if age == "child" else 1.0
    acc = [str(a).lower() for a in (c.get("accessories") or [])]
    acol = c.get("accessoryColor", "#7a3e9d")
    dx = track_value(tr, "x", t + 0.12, x) - track_value(tr, "x", t - 0.12, x)
    walking = pose == "walk" or (abs(dx) > 1.5 and pose in ("idle", "walk"))
    if abs(dx) > 1.5:
        face = "right" if dx > 0 else "left"
    ph = t * 9
    swing = math.sin(ph) * 28 if walking else 0
    bob = abs(math.sin(ph)) * 8 if walking else math.sin(t * 2.2) * 2.5
    breathe = 1 + 0.012 * math.sin(t * 2.2)
    flip = -1 if face == "left" else 1
    pa = POSES.get(pose, POSES["idle"]) if pose != "walk" else (9, -9)
    la, ra = pa
    if walking:
        la, ra = 9 + swing * 0.9, -9 + swing * 0.9
    if pose == "wave":
        ra = -(150 + 22 * math.sin(t * 11))
    if pose == "scared":
        la += math.sin(t * 25) * 3
    gx = flip * 3.5
    blink = (t % 3.3) < 0.14
    eye_h = 2.0 if blink else 11
    brow_l, brow_r = -4, 4
    if expr in ("surprised", "wow", "scared"):
        brow_l, brow_r = -12, -12
    elif expr == "sad":
        brow_l, brow_r = 6, -6
    sk2 = shade(skin, -0.12)

    o = [f'<g transform="translate({f(x)},{f(y)}) scale({f(sc * flip * b_k)},{f(sc * h_k)})">']  # feet at origin
    o.append('<ellipse cx="0" cy="4" rx="92" ry="16" fill="#000" opacity="0.28"/>')

    def leg(sx, ang):
        return (f'<g transform="translate({sx},-112) rotate({f(ang)})"><rect x="-14" y="0" width="28" height="104" rx="13" fill="{pants}"/>'
                f'<ellipse cx="3" cy="108" rx="24" ry="12" fill="{shoe}"/></g>')

    o.append(leg(-24, swing) + leg(24, -swing))
    o.append(f'<g transform="translate(0,{f(-bob)})">')
    # back arm + torso + front arm
    def arm(sx, ang):
        return (f'<g transform="translate({sx},-236) rotate({f(ang)})"><rect x="-13" y="-6" width="26" height="100" rx="13" fill="{shirt}"/>'
                f'<rect x="-13" y="62" width="26" height="22" fill="{shade(shirt, 0.25)}"/><circle cx="0" cy="102" r="15" fill="{skin}"/></g>')

    o.append(arm(-58, la) + arm(58, ra))
    o.append(f'<g transform="translate(0,-110) scale(1,{f(breathe)}) translate(0,110)">'
             f'<path d="M-62 -112 Q-70 -252 -40 -262 L40 -262 Q70 -252 62 -112 Q0 -96 -62 -112Z" fill="{shirt}"/>'
             f'<path d="M-62 -112 Q0 -96 62 -112 L60 -128 Q0 -112 -60 -128Z" fill="{shade(shirt, -0.2)}"/>'
             f'<path d="M-20 -262 Q0 -236 20 -262Z" fill="{shade(shirt, -0.3)}"/></g>')
    o.append(f'<rect x="-14" y="-282" width="28" height="30" fill="{sk2}"/>')
    o.append(_acc_body(acc, acol))
    # head
    hp = f'translate(0,{f(-338 + (math.sin(t * 2.2 + 1) * 2 if not walking else 0))})'
    tilt = 8 * math.sin(t * 1.3) if expr == "think" else 0
    o.append(f'<g transform="{hp} rotate({f(tilt)}) scale({f(head_k)})">')
    o.append(_hair_back(style, hair))
    o.append(f'<circle cx="-62" cy="6" r="14" fill="{sk2}"/><circle cx="62" cy="6" r="14" fill="{sk2}"/>')
    o.append(f'<ellipse cx="0" cy="0" rx="66" ry="70" fill="{skin}"/>')
    o.append(_hair_front(style, hair))
    for ex in (-26, 26):
        o.append(f'<ellipse cx="{ex}" cy="2" rx="13" ry="{f(eye_h)}" fill="#fff"/>')
        if not blink:
            o.append(f'<circle cx="{f(ex + gx)}" cy="3" r="7" fill="#2a1a12"/><circle cx="{f(ex + gx + 2.4)}" cy="0" r="2.4" fill="#fff"/>')
    o.append(f'<line x1="-40" y1="{-22 + brow_l}" x2="-14" y2="{-26 + brow_l * 0.6}" stroke="{shade(hair, -0.2)}" stroke-width="6" stroke-linecap="round"/>'
             f'<line x1="14" y1="{-26 + brow_r * 0.6}" x2="40" y2="{-22 + brow_r}" stroke="{shade(hair, -0.2)}" stroke-width="6" stroke-linecap="round"/>')
    o.append(f'<ellipse cx="0" cy="16" rx="6" ry="4" fill="{sk2}"/>')
    o.append('<circle cx="-42" cy="22" r="10" fill="#ff8a8a" opacity="0.32"/><circle cx="42" cy="22" r="10" fill="#ff8a8a" opacity="0.32"/>')
    o.append(_acc_beard(acc, hair))
    o.append(_mouth(expr, t))
    o.append(_acc_face(acc, hair, acol))
    o.append("</g></g></g>")
    if c.get("label"):
        o.append("")  # labels are drawn by layer_render (Bengali fonts); intentionally none here
    return "".join(o)


# ------------------------------------------------------------------ effects
def fx_dust(t, ox=0.0):
    out = ""
    for i in range(46):
        x = (rnd(11, i) * W + math.sin(t * 0.5 + i) * 30 + t * (6 + rnd(12, i) * 10)) % W
        y = (rnd(13, i) * H - t * (8 + rnd(14, i) * 14)) % H
        out += f'<circle cx="{f(x)}" cy="{f(y)}" r="{f(1.6 + rnd(15, i) * 3)}" fill="#fff4cf" opacity="{f(0.15 + 0.3 * rnd(16, i))}"/>'
    return out


def fx_fireflies(t):
    out = ""
    for i in range(22):
        x = rnd(17, i) * W + math.sin(t * 0.8 + i * 2) * 70
        y = 520 + rnd(18, i) * 440 + math.cos(t * 0.7 + i) * 40
        on = 0.35 + 0.65 * max(0.0, math.sin(t * 2.4 + i * 1.9))
        out += f'<circle cx="{f(x)}" cy="{f(y)}" r="16" fill="url(#ffG)" opacity="{f(on)}"/><circle cx="{f(x)}" cy="{f(y)}" r="3.4" fill="#fffbd0" opacity="{f(on)}"/>'
    return out


def fx_rain(t):
    out = ""
    for i in range(110):
        x = (rnd(19, i) * (W + 300) - 150 + t * 120) % (W + 300) - 150
        y = (rnd(20, i) * H + t * 900 * (0.8 + rnd(21, i) * 0.5)) % H
        out += f'<line x1="{f(x)}" y1="{f(y)}" x2="{f(x - 12)}" y2="{f(y + 38)}" stroke="#cfe6ff" stroke-width="2" opacity="0.45"/>'
    return out


def fx_snow(t):
    out = ""
    for i in range(90):
        x = (rnd(23, i) * W + math.sin(t + i) * 40) % W
        y = (rnd(24, i) * H + t * (60 + rnd(25, i) * 70)) % H
        out += f'<circle cx="{f(x)}" cy="{f(y)}" r="{f(2 + rnd(26, i) * 4)}" fill="#fff" opacity="0.8"/>'
    return out


def fx_sparkles(t, x=960, y=500, spread=260):
    out = ""
    for i in range(18):
        ph = (t * 0.9 + rnd(27, i)) % 1.0
        sx = x + (rnd(28, i) - 0.5) * 2 * spread
        sy = y - ph * 300 + (rnd(29, i) - 0.5) * 60
        s = 7 + rnd(30, i) * 9
        a = math.sin(ph * math.pi)
        out += (f'<g transform="translate({f(sx)},{f(sy)}) rotate({f(t * 90 + i * 30)})" opacity="{f(a)}" fill="#fff6b0">'
                f'<polygon points="0,{-s} {s * 0.28},{-s * 0.28} {s},0 {s * 0.28},{s * 0.28} 0,{s} {-s * 0.28},{s * 0.28} {-s},0 {-s * 0.28},{-s * 0.28}"/></g>')
    return out


def fx_vignette():
    return f'<rect width="{W}" height="{H}" fill="url(#vigG)"/>'


# ------------------------------------------------------------------ scene
# ------------------------------------------------------------------ accessories (people)
def _acc_beard(acc, hair):
    if "beard" not in acc:
        return ""
    return f'<path d="M-62 8 Q-64 80 0 90 Q64 80 62 8 Q42 46 0 48 Q-42 46 -62 8Z" fill="{shade(hair, -0.1)}"/>'


def _acc_body(acc, col):
    if "scarf" not in acc:
        return ""
    return (f'<path d="M-44 -286 Q0 -250 44 -286 L50 -262 Q0 -228 -50 -262Z" fill="{col}"/>'
            f'<rect x="14" y="-262" width="22" height="58" rx="8" fill="{shade(col, -0.2)}"/>')


def _acc_face(acc, hair, col):
    o = []
    if "mustache" in acc:
        o.append(f'<path d="M-30 30 Q-14 18 0 28 Q14 18 30 30 Q14 38 0 34 Q-14 38 -30 30Z" fill="{shade(hair, -0.1)}"/>')
    if "glasses" in acc:
        o.append('<g fill="#ffffff" fill-opacity="0.18" stroke="#2a2a2a" stroke-width="5">'
                 '<circle cx="-26" cy="2" r="22"/><circle cx="26" cy="2" r="22"/></g>'
                 '<line x1="-4" y1="0" x2="4" y2="0" stroke="#2a2a2a" stroke-width="5"/>')
    if "beanie" in acc:
        o.append(f'<path d="M-68 -26 Q-70 -104 0 -108 Q70 -104 68 -26 Q0 -44 -68 -26Z" fill="{col}"/>'
                 f'<rect x="-70" y="-40" width="140" height="18" rx="8" fill="{shade(col, -0.25)}"/><circle cx="0" cy="-112" r="12" fill="{shade(col, 0.3)}"/>')
    if "tophat" in acc:
        o.append(f'<ellipse cx="0" cy="-62" rx="90" ry="12" fill="#1c1c1c"/><rect x="-52" y="-150" width="104" height="90" rx="6" fill="#262626"/>'
                 f'<rect x="-52" y="-84" width="104" height="16" fill="{col}"/>')
    if "crown" in acc:
        o.append('<path d="M-52 -64 L-52 -112 L-26 -88 L0 -122 L26 -88 L52 -112 L52 -64Z" fill="#f2c230" stroke="#b8891a" stroke-width="4"/>'
                 '<circle cx="0" cy="-100" r="6" fill="#d33"/>')
    if "turban" in acc:
        o.append(f'<path d="M-74 -18 Q-84 -124 0 -122 Q84 -124 74 -18 Q0 -54 -74 -18Z" fill="{col}"/>'
                 f'<path d="M-66 -44 Q0 -86 66 -44 M-60 -66 Q0 -104 60 -66" fill="none" stroke="{shade(col, -0.25)}" stroke-width="6"/>')
    if "topi" in acc:
        o.append(f'<path d="M-58 -34 Q-56 -92 0 -94 Q56 -92 58 -34 Q0 -50 -58 -34Z" fill="{col}"/>'
                 '<path d="M-44 -48 L-30 -62 L-16 -48 L-2 -62 L12 -48 L26 -62 L40 -48" fill="none" stroke="#fff" stroke-width="3" opacity="0.7"/>')
    if "headscarf" in acc:
        o.append(f'<path fill-rule="evenodd" d="M-86 24 Q-96 -114 0 -116 Q96 -114 86 24 Q82 96 40 118 L-40 118 Q-82 96 -86 24Z '
                 f'M-54 12 Q-56 -62 0 -64 Q56 -62 54 12 Q48 60 0 64 Q-48 60 -54 12Z" fill="{col}"/>')
    return "".join(o)


# ------------------------------------------------------------------ generic objects (anything: your own SVG)
def draw_object(o: dict, t: float) -> str:
    """`svg` is inner markup (no outer <svg>), drawn with its origin at the object's base-centre and extending upward
    (negative y), about 100..400 px tall at scale 1."""
    tr = o.get("track")
    x = track_value(tr, "x", t, o.get("x", 960))
    y = track_value(tr, "y", t, o.get("y", 900))
    sc = track_value(tr, "scale", t, o.get("scale", 1.0))
    rot = track_value(tr, "rotate", t, o.get("rotate", 0.0)) + float(o.get("spin", 0)) * t + float(o.get("sway", 0)) * math.sin(t * 2.0)
    op = clamp(track_value(tr, "opacity", t, o.get("opacity", 1.0)))
    y -= float(o.get("float", 0)) * math.sin(t * 2.4)
    flip = -1 if o.get("flip") else 1
    inner = re.sub(r"^\s*<svg\b[^>]*>|</svg>\s*$", "", str(o.get("svg") or ""), flags=re.I)
    shadow = '<ellipse cx="0" cy="4" rx="60" ry="10" fill="#000" opacity="0.22"/>' if o.get("shadow", True) else ""
    return (f'<g transform="translate({f(x)},{f(y)}) rotate({f(rot)}) scale({f(sc * flip)},{f(sc)})" opacity="{f(op)}">'
            f'{shadow}{inner}</g>')


# ------------------------------------------------------------------ camera + focus
def _find_pos(scene: dict, ident, t: float):
    """World position (centre of the thing) of the character / object / prop whose id matches."""
    if ident is None:
        return None
    for key, drop in (("characters", 170), ("objects", 110), ("props", 90)):
        for c in scene.get(key) or []:
            if c.get("id") == ident:
                tr = c.get("track")
                sc = track_value(tr, "scale", t, c.get("scale", 1.0))
                return track_value(tr, "x", t, c.get("x", 960)), track_value(tr, "y", t, c.get("y", 900)) - drop * sc
    return None


def _depth_of(scene: dict, ident):
    for key in ("characters", "objects", "props"):
        for c in scene.get(key) or []:
            if c.get("id") == ident:
                return float(c.get("depth", 0.5))
    return None


def camera_state(scene: dict, t: float):
    """-> (cx, cy, zoom, rotate_deg). cx/cy are the world offset of the view centre; the view never leaves the frame."""
    dur = float(scene.get("duration") or 5)
    cam = scene.get("camera") or {}
    if cam.get("track"):
        tr = cam["track"]
        zoom, cx, cy = track_value(tr, "zoom", t, 1.0), track_value(tr, "x", t, 0.0), track_value(tr, "y", t, 0.0)
        rot = track_value(tr, "rotate", t, 0.0)
    else:
        a, b = cam.get("from") or {}, cam.get("to") or cam.get("from") or {}
        k = smooth(t / max(0.1, dur))
        zoom, cx, cy = (lerp(a.get(n, d), b.get(n, d), k) for n, d in (("zoom", 1.0), ("x", 0), ("y", 0)))
        rot = lerp(a.get("rotate", 0), b.get("rotate", 0), k)
    fol = cam.get("follow")
    if isinstance(fol, dict):
        pos = _find_pos(scene, fol.get("id"), max(0.0, t - float(fol.get("lag", 0.0))))
        if pos:
            cx = pos[0] + float(fol.get("offsetX", 0)) - W / 2
            cy = pos[1] + float(fol.get("offsetY", 0)) - H / 2
            if fol.get("zoom"):
                zoom = float(fol["zoom"])
    hh = float(cam.get("handheld", 0) or 0)
    if hh:
        cx += hh * 6 * (math.sin(t * 6.3) + 0.6 * math.sin(t * 11.1 + 1))
        cy += hh * 4 * (math.sin(t * 5.1 + 2) + 0.5 * math.sin(t * 9.7))
        rot += hh * 0.35 * math.sin(t * 3.7)
    zoom = max(1.0, zoom)
    r = math.radians(min(abs(rot), 45))
    need = math.cos(r) + math.sin(r) * (W / H)  # zoom that keeps a rotated view inside the frame
    zoom = max(zoom, need)
    extra = zoom / need
    mx, my = W / 2 * (1 - 1 / extra), H / 2 * (1 - 1 / extra)
    return clamp(cx, -mx, mx), clamp(cy, -my, my), zoom, rot


LAYER_CENTRE = {"back": 0.17, "mid": 0.5, "front": 0.83}


def focus_blur(scene: dict, t: float):
    """Blur sigma (in 1920-wide units) per depth layer, or None when the scene has no `focus`."""
    fc = scene.get("focus")
    if not fc:
        return None
    if not isinstance(fc, dict):
        fc = {"depth": float(fc)}
    d = fc.get("depth", 0.5)
    if fc.get("on") is not None and _depth_of(scene, fc["on"]) is not None:
        d = _depth_of(scene, fc["on"])
    if fc.get("track"):
        d = track_value(fc["track"], "depth", t, d)
    mb = float(fc.get("blur", 10))
    return {n: mb * clamp(abs(c - float(d)) / 0.66) for n, c in LAYER_CENTRE.items()}


def _bin(d) -> str:
    d = float(d)
    return "back" if d < 0.34 else ("mid" if d < 0.67 else "front")


def build_scene_svg(scene: dict, t: float, layer: str | None = None) -> str:
    """One SVG frame. layer=None draws everything; "back" / "mid" / "front" / "overlay" draw one depth layer on a
    transparent background (the worker blurs them separately for depth of field and composites them)."""
    dur = float(scene.get("duration") or 5)
    w, h = int(scene.get("width") or W), int(scene.get("height") or H)
    cx, cy, zoom, rot = camera_state(scene, t)
    defs = (grad_rad("chestG", "#ffe27a", 0.95, 0.0) + grad_lin("chestRay", [(0, "#fff3b0", 0.9), (1, "#fff3b0", 0.0)], 0, 1, 0, 0)
            + grad_rad("lampG", "#ffcf70", 0.65, 0.0) + grad_rad("ffG", "#e6ff8a", 0.9, 0.0)
            + grad_rad("vigG", "#000000", 0.0, 0.62, mid=(0.62, 0.0))
            + '<radialGradient id="paperG" cx="0.5" cy="0.45" r="0.75"><stop offset="0" stop-color="#f6e7bd"/><stop offset="1" stop-color="#d9b97a"/></radialGradient>')
    bdefs, bbody = draw_background(scene.get("background") or {}, t, dur, cx)
    buckets = {"back": [], "mid": [], "front": []}
    for p in scene.get("props") or []:
        tr = p.get("track")
        q = dict(p, x=track_value(tr, "x", t, p.get("x", 960)), y=track_value(tr, "y", t, p.get("y", 900)))
        if p.get("type") == "map":
            buckets[_bin(p.get("depth", 0.5))].append((p.get("z", 0), lambda q=q: draw_map(q, t, dur)))
        elif p.get("type") in PROPS:
            buckets[_bin(p.get("depth", 0.5))].append((q["y"], lambda q=q: PROPS[q["type"]](q, t)))
    for c in scene.get("characters") or []:
        yy = track_value(c.get("track"), "y", t, c.get("y", 900))
        buckets[_bin(c.get("depth", 0.5))].append((yy, lambda c=c: draw_character(c, t, dur)))
    for o in scene.get("objects") or []:
        yy = track_value(o.get("track"), "y", t, o.get("y", 900))
        buckets[_bin(o.get("depth", 0.5))].append((yy, lambda o=o: draw_object(o, t)))
    parts = {}
    for name, items in buckets.items():
        items.sort(key=lambda it: it[0])  # painter's order by base line: nearer things overlap farther ones
        parts[name] = "".join(fn() for _, fn in items)
    parts["back"] = bbody + parts["back"]
    fxs = []
    for fx in scene.get("effects") or []:
        name = fx if isinstance(fx, str) else fx.get("type")
        opts = {} if isinstance(fx, str) else fx
        if name == "dust":
            fxs.append(fx_dust(t))
        elif name == "fireflies":
            fxs.append(fx_fireflies(t))
        elif name == "rain":
            fxs.append(fx_rain(t))
        elif name == "snow":
            fxs.append(fx_snow(t))
        elif name == "sparkles":
            fxs.append(fx_sparkles(t, opts.get("x", 960), opts.get("y", 500), opts.get("spread", 260)))
    tf = f'translate({W / 2},{H / 2}) rotate({f(rot)}) scale({f(zoom)}) translate({f(-W / 2 - cx)},{f(-H / 2 - cy)})'
    overlay = fx_vignette() if "vignette" in (scene.get("effects") or []) else ""
    fade = ""
    fi, fo = float(scene.get("fadeIn", 0.4)), float(scene.get("fadeOut", 0.4))
    op = max(clamp(1 - t / fi) if fi > 0 else 0, clamp(1 - (dur - t) / fo) if fo > 0 else 0)
    if op > 0.01:
        fade = f'<rect width="{W}" height="{H}" fill="#000" opacity="{f(op)}"/>'
    if layer is None:
        body = f'<g transform="{tf}">{parts["back"]}{parts["mid"]}{parts["front"]}{"".join(fxs)}</g>{overlay}{fade}'
    elif layer in parts:
        body = f'<g transform="{tf}">{parts[layer]}</g>'
    elif layer == "overlay":
        body = f'<g transform="{tf}">{"".join(fxs)}</g>{overlay}{fade}'
    else:
        raise ValueError(f"unknown layer {layer!r}")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {W} {H}">'
            f"<defs>{defs}{bdefs}</defs>{body}</svg>")
