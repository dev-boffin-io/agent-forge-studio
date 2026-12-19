"""scene_check — make model-written scenes safe and renderable, plus a library of ready-made scene recipes.

validate_scene(scene)        -> (clean scene, warnings): repairs what a small model typically gets wrong (unknown preset /
                                pose / hair style -> the nearest real one, strings for numbers, ids that do not exist,
                                too many items, unsafe SVG in objects ...). Raises ValueError only when nothing can be done.
object_from_svg(markup, h)   -> an `objects[]` entry from an SVG written elsewhere (e.g. a vector tracer), cleaned and
                                moved so its origin is the base-centre.
recipe(name, **overrides)    -> a complete scene to start from; find_recipes(text) picks recipes for a story beat.
"""
from __future__ import annotations

import copy
import difflib
import json
import re

import scene_kit as K

BUILTIN_PRESETS = ("meadow", "forest", "desert", "sea", "night_village", "attic", "cave", "room", "parchment")
TIMES = ("day", "dawn", "dusk", "night")
BASE_FX = ("dust", "fireflies", "rain", "snow", "sparkles", "vignette")
NAMED = {"red": "#e5484d", "green": "#3aa655", "blue": "#2a6fdb", "yellow": "#f2c230", "orange": "#e4572e", "purple": "#7a3e9d", "pink": "#e86aa6",
         "black": "#1a1a1a", "white": "#f4f4f4", "gray": "#8c93a0", "grey": "#8c93a0", "brown": "#8a5a34", "gold": "#f2c230", "silver": "#c0c6d0",
         "cyan": "#22b8cf", "teal": "#1a9a8a", "navy": "#1d2a5a", "maroon": "#7a1f2a", "beige": "#e8dcc8", "skin": "#f1c27d"}
MAX = {"characters": 8, "props": 40, "objects": 40, "effects": 8, "track": 80}


def presets() -> list:
    return sorted(set(BUILTIN_PRESETS) | set(K.EXTRA_PRESETS))


def effects() -> list:
    return sorted(set(BASE_FX) | set(K.EXTRA_FX))


def _near(name, options, default=None, cutoff=0.55):
    name = str(name or "").strip().lower().replace(" ", "_").replace("-", "_")
    opts = list(options)
    if name in opts:
        return name
    m = difflib.get_close_matches(name, opts, n=1, cutoff=cutoff)
    return m[0] if m else default


def _fix(name, options, warn, label, default=None, cutoff=0.55):
    """_near() that also reports a correction ("forrest" -> "forest") so the model learns the real names."""
    v = _near(name, options, default, cutoff)
    raw = str(name or "").strip().lower().replace(" ", "_").replace("-", "_")
    if v and raw and raw != v and raw not in list(options):
        warn.append(f"{label}: {str(name)[:24]!r} -> {v!r}")
    return v


def _num(v, default, lo, hi):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    if x != x:  # NaN
        return default
    return max(lo, min(hi, x))


def _color(v, default, warn=None, what=""):
    if v is None:
        return default
    s = str(v).strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        return "#" + "".join(ch * 2 for ch in s[1:])
    if re.fullmatch(r"[0-9a-fA-F]{6}", s):
        return "#" + s
    if s.lower() in NAMED:
        return NAMED[s.lower()]
    if warn is not None:
        warn.append(f"{what}: colour {s[:20]!r} is not #rrggbb, using {default}")
    return default


def _ids(sc):
    out = set()
    for key in ("characters", "props", "objects"):
        for i, it in enumerate(sc.get(key) or []):
            if isinstance(it, dict) and it.get("id"):
                out.add(str(it["id"]))
    return out


def _track(tr, numeric, strings, warn, what):
    if not isinstance(tr, list):
        return None
    out = []
    for p in tr[: MAX["track"]]:
        if not isinstance(p, dict) or "t" not in p:
            continue
        t = _num(p.get("t"), None, 0.0, 600.0)
        if t is None:
            continue
        q = {"t": t}
        for k in numeric:
            if k in p:
                v = _num(p[k], None, -1e5, 1e5)
                if v is not None:
                    q[k] = v
        for k, (opts, label) in strings.items():
            if k in p:
                v = _near(p[k], opts)
                if v:
                    q[k] = v
                else:
                    warn.append(f"{what}: unknown {label} {str(p[k])[:20]!r} dropped")
        out.append(q)
    out.sort(key=lambda q: q["t"])
    return out


def object_from_svg(markup: str, height: float = 320.0, **extra) -> dict:
    """An `objects[]` entry from a whole SVG document: sanitised (no filters / scripts / external links), scaled so it is
    `height` px tall at scale 1, and moved so the origin is its base-centre."""
    m = str(markup or "")
    root = re.search(r"<svg\b[^>]*>", m, re.I)
    vb = None
    if root:
        mv = re.search(r'viewBox\s*=\s*["\']\s*([-\d.eE]+)[ ,]+([-\d.eE]+)[ ,]+([\d.eE]+)[ ,]+([\d.eE]+)', root.group(0))
        if mv:
            vb = tuple(float(x) for x in mv.groups())
        else:
            mw, mh = (re.search(rf'\b{a}\s*=\s*["\']([\d.]+)', root.group(0)) for a in ("width", "height"))
            if mw and mh:
                vb = (0.0, 0.0, float(mw.group(1)), float(mh.group(1)))
    inner = K.sanitize_inner_svg(m)
    if not inner:
        raise ValueError("the SVG is empty or too large")
    x0, y0, w, h = vb or (0.0, 0.0, 100.0, 100.0)
    s = float(height) / h if h else 1.0
    wrapped = f'<g transform="translate({K.f(-(x0 + w / 2) * s)},{K.f(-(y0 + h) * s)}) scale({K.f(s)})">{inner}</g>'
    return dict(extra, svg=wrapped)


def _image_object(uri: str, w: float, h: float, height: float) -> str:
    s = float(height) / h if h else 1.0
    return f'<image href="{uri}" x="{K.f(-w * s / 2)}" y="{K.f(-h * s)}" width="{K.f(w * s)}" height="{K.f(h * s)}" preserveAspectRatio="none"/>'


def validate_scene(scene, read_file=None, max_characters: int = MAX["characters"]):
    """-> (clean scene dict, list of warnings). `read_file(path)` (optional) lets objects / backgrounds use a local file:
    it returns {"svg": markup} or {"image": data_uri, "width": w, "height": h}."""
    if isinstance(scene, str):
        try:
            scene = json.loads(scene)
        except ValueError as e:
            raise ValueError(f"scene is not valid JSON: {e}") from None
    if not isinstance(scene, dict):
        raise ValueError("scene must be an object")
    sc = copy.deepcopy(scene)
    warn: list = []

    sc["duration"] = _num(sc.get("duration"), 5.0, 0.5, 120.0)
    for k in ("width", "height"):
        if sc.get(k) is not None:
            sc[k] = int(_num(sc[k], 0, 0, 8192)) or None
            if sc[k] is None:
                sc.pop(k)

    # ---- background
    bg = sc.get("background")
    if isinstance(bg, str):
        bg = {"preset": bg}
    if not isinstance(bg, dict):
        bg = {}
    pset = presets()
    if bg.get("preset") is not None or not bg:
        p = _fix(bg.get("preset", "meadow"), pset, warn, "background.preset", None)
        if p is None:
            warn.append(f"background.preset {str(bg.get('preset'))[:24]!r} is unknown -> meadow (known: {', '.join(pset)})")
            p = "meadow"
        bg["preset"] = p
    if bg.get("time") is not None:
        tm = _near(bg["time"], TIMES, None)
        if tm is None:
            warn.append(f"background.time {str(bg['time'])[:16]!r} -> day")
            tm = "day"
        bg["time"] = tm
    if bg.get("colors") is not None:
        cols = [_color(c, None) for c in (bg["colors"] if isinstance(bg["colors"], list) else [])]
        cols = [c for c in cols if c][:2]
        if len(cols) == 2:
            bg["colors"] = cols
        else:
            bg.pop("colors")
            warn.append("background.colors needs two colours like [\"#2b2d6e\", \"#e0508a\"]")
    if bg.get("file") and read_file:
        try:
            r = read_file(str(bg.pop("file")))
            if r and r.get("image"):
                bg.update(preset="image", href=r["image"])
            else:
                warn.append("background.file must be a png / jpg / webp picture")
        except Exception as e:  # noqa: BLE001
            warn.append(f"background.file: {e}")
    elif bg.get("file"):
        bg.pop("file")
    if bg.get("preset") == "image" and not str(bg.get("href", "")).startswith("data:image/"):
        warn.append("background preset image has no picture -> meadow")
        bg = {"preset": "meadow"}
    sc["background"] = bg

    # ---- characters
    chars = []
    seen = set()
    for i, c in enumerate((sc.get("characters") if isinstance(sc.get("characters"), list) else [])[:max_characters + 4]):
        if not isinstance(c, dict):
            continue
        if len(chars) >= max_characters:
            warn.append(f"more than {max_characters} characters: the rest were dropped")
            break
        cid = str(c.get("id") or f"c{len(chars) + 1}")
        while cid in seen:
            cid += "_"
        seen.add(cid)
        c["id"] = cid
        c["scale"] = _num(c.get("scale"), 1.0, 0.3, 3.5)
        for k, (lo, hi, d) in {"x": (-600, 2500, 960), "y": (200, 1300, 900)}.items():
            if k in c:
                c[k] = _num(c[k], d, lo, hi)
        for k in ("skin", "hair", "shirt", "pants", "shoes", "accent", "blouse", "accessoryColor"):
            if k in c:
                c[k] = _color(c[k], None, warn, f"{cid}.{k}")
                if c[k] is None:
                    c.pop(k)
        if "hairStyle" in c:
            v = _fix(c["hairStyle"], K.HAIR_STYLES, warn, f"{cid}.hairStyle")
            if v:
                c["hairStyle"] = v
            else:
                warn.append(f"{cid}.hairStyle {str(c['hairStyle'])[:16]!r} unknown -> short")
                c["hairStyle"] = "short"
        if "outfit" in c:
            v = _fix(c["outfit"], K.OUTFITS, warn, f"{cid}.outfit")
            if v:
                c["outfit"] = v
            else:
                warn.append(f"{cid}.outfit {str(c['outfit'])[:16]!r} unknown -> tshirt")
                c.pop("outfit")
        if "age" in c:
            c["age"] = _near(c["age"], ("child", "adult", "elder")) or "adult"
        if c.get("facing") not in (None, "left", "right"):
            c.pop("facing")
        acc = []
        for a in (c.get("accessories") if isinstance(c.get("accessories"), list) else []):
            v = _near(a, K.ACCESSORIES, None, 0.7)
            if v:
                acc.append(v)
            else:
                warn.append(f"{cid}: accessory {str(a)[:16]!r} unknown, dropped (known: {', '.join(K.ACCESSORIES)})")
        if "accessories" in c:
            c["accessories"] = acc
        for key, opts, lab in (("pose", K.POSES, "pose"), ("expr", K.EXPRESSIONS, "expression")):
            if key in c:
                v = _fix(c[key], opts, warn, f"{cid}.{key}")
                if v:
                    c[key] = v
                else:
                    warn.append(f"{cid}.{key}: unknown {lab} {str(c[key])[:16]!r} dropped")
                    c.pop(key)
        tr = _track(c.get("track"), ("x", "y", "scale"), {"pose": (K.POSES, "pose"), "expr": (K.EXPRESSIONS, "expression"),
                                                          "facing": (("left", "right"), "facing")}, warn, cid)
        if tr is not None:
            c["track"] = tr
        if c.get("speak") is not None:
            c["speak"] = [[a, b] for a, b in K._window_list(c["speak"]) if b > a]
        ls = c.get("lipsync")
        if isinstance(ls, dict) and isinstance(ls.get("values"), list):
            c["lipsync"] = {"fps": _num(ls.get("fps"), 30, 1, 120), "gain": _num(ls.get("gain"), 1.0, 0.1, 4.0),
                            "values": [_num(v, 0.0, 0.0, 1.0) for v in ls["values"][:30000]]}
        else:
            c.pop("lipsync", None)
        chars.append(c)
    sc["characters"] = chars

    # ---- props
    props = []
    ptypes = list(K.PROPS) + ["map"]
    for i, p in enumerate((sc.get("props") if isinstance(sc.get("props"), list) else [])[: MAX["props"] + 4]):
        if not isinstance(p, dict) or len(props) >= MAX["props"]:
            continue
        ty = _fix(p.get("type"), ptypes, warn, "prop type", None, 0.6)
        if ty is None:
            warn.append(f"prop type {str(p.get('type'))[:20]!r} unknown, dropped (known: {', '.join(sorted(ptypes))})")
            continue
        p["type"] = ty
        for k, (lo, hi, d) in {"x": (-600, 2500, 960), "y": (-200, 1300, 900), "scale": (0.1, 6, 1.0)}.items():
            if k in p:
                p[k] = _num(p[k], d, lo, hi)
        if "color" in p:
            p["color"] = _color(p["color"], "#8a5a34", warn, f"prop {ty}")
        tr = _track(p.get("track"), ("x", "y", "scale", "count", "progress", "open"), {}, warn, f"prop {ty}")
        if tr is not None:
            p["track"] = tr
        props.append(p)
    sc["props"] = props

    # ---- objects (own SVG)
    objs = []
    for i, o in enumerate((sc.get("objects") if isinstance(sc.get("objects"), list) else [])[: MAX["objects"] + 4]):
        if not isinstance(o, dict) or len(objs) >= MAX["objects"]:
            continue
        if o.get("file") and read_file:
            try:
                r = read_file(str(o.pop("file")))
                hh = _num(o.get("height"), 320.0, 20, 1500)
                if r and r.get("svg") is not None:
                    o["svg"] = object_from_svg(r["svg"], hh)["svg"]
                elif r and r.get("image"):
                    o["svg"] = _image_object(r["image"], r["width"], r["height"], hh)
            except Exception as e:  # noqa: BLE001
                warn.append(f"objects[{i}].file: {e}")
                continue
        elif o.get("file"):
            o.pop("file")
        raw = str(o.get("svg") or "")
        clean = K.sanitize_inner_svg(raw)
        if not clean and not raw.lstrip().startswith("<image"):
            warn.append(f"objects[{i}] has no usable svg, dropped")
            continue
        if clean != raw and re.search(r"<\s*(script|filter|foreignObject)\b|\son\w+\s*=|filter\s*[=:]", raw, re.I):
            warn.append(f"objects[{i}]: scripts / filters / blur were removed from the svg")
        o["svg"] = clean or raw
        for k, (lo, hi, d) in {"x": (-600, 2500, 960), "y": (-200, 1300, 900), "scale": (0.05, 8, 1.0)}.items():
            if k in o:
                o[k] = _num(o[k], d, lo, hi)
        o.setdefault("id", f"obj{len(objs) + 1}")
        tr = _track(o.get("track"), ("x", "y", "scale", "rotate", "opacity"), {}, warn, f"objects[{i}]")
        if tr is not None:
            o["track"] = tr
        objs.append(o)
    sc["objects"] = objs

    # ---- effects
    fx_known = effects()
    fxs, seenfx = [], set()
    for e in (sc.get("effects") if isinstance(sc.get("effects"), list) else [])[: MAX["effects"] + 4]:
        name = e if isinstance(e, str) else (e or {}).get("type") if isinstance(e, dict) else None
        v = _fix(name, fx_known, warn, "effect", None, 0.6)
        if v is None:
            warn.append(f"effect {str(name)[:20]!r} unknown, dropped (known: {', '.join(fx_known)})")
            continue
        if v in seenfx:
            continue
        seenfx.add(v)
        fxs.append(v if isinstance(e, str) else dict(e, type=v))
    sc["effects"] = fxs[: MAX["effects"]]

    # ---- grade / tone / light
    if sc.get("grade"):
        g = sc["grade"]
        name = g.get("name") if isinstance(g, dict) else g
        v = _near(name, list(K.GRADES), None, 0.6)
        if v is None:
            warn.append(f"grade {str(name)[:16]!r} unknown, dropped (known: {', '.join(K.GRADES)})")
            sc.pop("grade")
        else:
            sc["grade"] = dict(g, name=v) if isinstance(g, dict) else v

    # ---- camera / focus
    ids = _ids(sc)
    cam = sc.get("camera")
    if isinstance(cam, dict):
        for end in ("from", "to"):
            if isinstance(cam.get(end), dict):
                e = cam[end]
                cam[end] = {k: _num(e[k], d, lo, hi) for k, (lo, hi, d) in {"zoom": (0.5, 4, 1.0), "x": (-1500, 1500, 0.0), "y": (-1500, 1500, 0.0), "rotate": (-25, 25, 0.0)}.items() if k in e}
        if "handheld" in cam:
            cam["handheld"] = _num(cam["handheld"], 0.0, 0.0, 1.0)
        fol = cam.get("follow")
        if isinstance(fol, str):
            fol = cam["follow"] = {"id": fol}
        if isinstance(fol, dict) and str(fol.get("id")) not in ids:
            warn.append(f"camera.follow id {str(fol.get('id'))[:20]!r} does not exist, dropped")
            cam.pop("follow")
        tr = _track(cam.get("track"), ("zoom", "x", "y", "rotate"), {}, warn, "camera")
        if tr is not None:
            cam["track"] = tr
    foc = sc.get("focus")
    if isinstance(foc, str) and foc not in ids:
        warn.append(f"focus {foc[:20]!r} is not an id in the scene, dropped")
        sc.pop("focus")
    elif isinstance(foc, (int, float)):
        sc["focus"] = _num(foc, 0.5, 0.0, 1.0)

    # ---- will everybody fit in a narrow (portrait / square) picture?
    vg = K.view_geometry(sc)
    if vg["vw"] < K.W - 1 and chars:
        xs = [K.track_value(c.get("track"), "x", 0.0, c.get("x", 960)) for c in chars]
        if max(xs) - min(xs) > vg["vw"] * 0.85 and not (cam or {}).get("follow"):
            warn.append(f"characters are {int(max(xs) - min(xs))}px apart but a {int(vg['vw'])}px wide picture shows less: move them closer or use camera.follow")
    return sc, warn


# ------------------------------------------------------------------ recipes
def _c(id, x, y, **kw):
    track = kw.pop("track", None) or [{"t": 0, "x": x, "y": y, "pose": kw.pop("pose", "idle"), "expr": kw.pop("expr", "smile")}]
    return dict(id=id, x=x, y=y, track=track, **kw)


RECIPES = {
    "treasure_discovery": {"title": "Finding a treasure chest", "tags": ["treasure", "chest", "discover", "attic", "mystery", "surprise", "gold"], "scene": {
        "duration": 7, "background": {"preset": "attic", "time": "day"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.14, "x": 60}},
        "characters": [_c("a", 700, 960, scale=1.5, shirt="#e4572e", hairStyle="short", track=[{"t": 0, "x": 700, "y": 960, "pose": "idle", "expr": "neutral"}, {"t": 2.2, "pose": "point", "expr": "surprised"}, {"t": 4.5, "pose": "both_up", "expr": "wow"}])],
        "props": [{"type": "chest", "x": 1240, "y": 940, "scale": 1.4, "track": [{"t": 0, "open": 0}, {"t": 2.4, "open": 1}]}], "effects": ["dust", "sparkles", "vignette"]}},
    "two_friends_talk": {"title": "Two friends chatting", "tags": ["talk", "friends", "dialogue", "conversation", "park", "chat"], "scene": {
        "duration": 8, "background": {"preset": "meadow", "time": "day"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.08}}, "grade": "warm",
        "characters": [_c("a", 780, 960, scale=1.45, shirt="#3a6ea5", hairStyle="short", speak=[[0.4, 3.0], [6.0, 7.6]], expr="talk"),
                       _c("b", 1120, 970, scale=1.4, shirt="#d1456b", hairStyle="ponytail", outfit="dress", speak=[[3.2, 5.8]], expr="talk")],
        "effects": ["dust", "vignette"]}},
    "forest_adventure": {"title": "Walking through a magical forest", "tags": ["forest", "walk", "adventure", "magic", "night", "journey", "fireflies"], "scene": {
        "duration": 8, "background": {"preset": "forest", "time": "dusk"}, "camera": {"follow": {"id": "a", "offsetX": 160}, "from": {"zoom": 1.1}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 300, 960, scale=1.45, shirt="#2e7d4a", accessories=["backpack"], track=[{"t": 0, "x": 300, "y": 960, "pose": "walk", "expr": "smile"}, {"t": 8, "x": 1500}]),
                       _c("b", 160, 980, scale=1.3, age="child", shirt="#e4b02e", track=[{"t": 0, "x": 160, "y": 980, "pose": "walk", "expr": "happy"}, {"t": 8, "x": 1360}])],
        "effects": ["fireflies", "godrays", "vignette"], "grade": "golden"}},
    "night_village_walk": {"title": "An elder walking through a night village", "tags": ["village", "night", "elder", "story", "walk", "lamp", "grandfather", "bengal"], "scene": {
        "duration": 8, "background": {"preset": "night_village", "time": "night"}, "camera": {"follow": {"id": "a", "offsetX": 120}, "from": {"zoom": 1.1}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 360, 960, scale=1.5, age="elder", outfit="kurta", shirt="#e8e1cf", accessories=["topi", "beard", "glasses"], track=[{"t": 0, "x": 360, "y": 960, "pose": "walk", "expr": "smile"}, {"t": 8, "x": 1500}])],
        "props": [{"type": "lamp", "x": 700, "y": 940, "scale": 1.3}, {"type": "lamp", "x": 1300, "y": 940, "scale": 1.3}], "effects": ["fireflies", "vignette"]}},
    "beach_day": {"title": "Fun day at the beach", "tags": ["beach", "sea", "holiday", "fun", "summer", "happy", "jump"], "scene": {
        "duration": 7, "background": {"preset": "beach", "time": "day"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.07}},
        "characters": [_c("a", 760, 980, scale=1.4, shirt="#f2c230", expr="laugh", track=[{"t": 0, "x": 760, "y": 980, "pose": "jump", "expr": "laugh"}]),
                       _c("b", 1100, 980, scale=1.4, shirt="#e86aa6", outfit="dress", hairStyle="long", track=[{"t": 0, "x": 1100, "y": 980, "pose": "cheer", "expr": "happy"}])],
        "props": [{"type": "balloon", "x": 560, "y": 900, "color": "#e5484d"}, {"type": "balloon", "x": 1420, "y": 900, "color": "#2a6fdb"}], "effects": ["vignette"]}},
    "city_morning_walk": {"title": "Walking to work in the city", "tags": ["city", "morning", "walk", "work", "commute", "street", "urban"], "scene": {
        "duration": 8, "background": {"preset": "city", "time": "day"}, "camera": {"follow": {"id": "a", "offsetX": 140}, "from": {"zoom": 1.1}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 360, 960, scale=1.5, outfit="suit", shirt="#2b2f3a", accent="#b3261e", accessories=["backpack"], track=[{"t": 0, "x": 360, "y": 960, "pose": "walk", "expr": "smile"}, {"t": 8, "x": 1550}])],
        "props": [{"type": "car", "x": 1300, "y": 1010, "scale": 0.9, "color": "#2a6fdb"}], "effects": ["dust", "vignette"]}},
    "classroom_lesson": {"title": "A teacher explaining in class", "tags": ["classroom", "school", "teacher", "lesson", "learn", "student", "education"], "scene": {
        "duration": 8, "background": {"preset": "classroom", "time": "day"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.06}},
        "characters": [_c("a", 820, 960, scale=1.5, outfit="saree", shirt="#1f7a5c", accent="#f2c230", hairStyle="bun", accessories=["bindi", "earrings"], pose="point", speak=[[0.5, 7.0]], expr="talk"),
                       _c("b", 1180, 990, scale=1.2, age="child", shirt="#e4572e", hairStyle="spiky", expr="smile")],
        "props": [{"type": "star", "x": 1560, "y": 520, "scale": 0.7}], "effects": ["vignette"]}},
    "kitchen_cooking": {"title": "Cooking in the kitchen", "tags": ["kitchen", "cook", "food", "recipe", "chef", "home", "tea"], "scene": {
        "duration": 7, "background": {"preset": "kitchen", "time": "day"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.07, "x": 120}},
        "characters": [_c("a", 960, 980, scale=1.5, shirt="#f4f4f4", hairStyle="bun", outfit="hoodie", pose="hold", speak=[[0.4, 6.5]], expr="talk")],
        "props": [{"type": "cup", "x": 640, "y": 700, "scale": 1.3}], "grade": "warm", "effects": ["vignette"]}},
    "office_pitch": {"title": "A pitch in the office", "tags": ["office", "business", "pitch", "startup", "presentation", "meeting", "chart", "money"], "scene": {
        "duration": 8, "background": {"preset": "office", "time": "day"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.06}},
        "characters": [_c("a", 760, 960, scale=1.45, outfit="suit", shirt="#26324a", accent="#b3261e", pose="point", speak=[[0.4, 7.0]], expr="talk")],
        "props": [{"type": "board", "x": 1260, "y": 900, "scale": 1.0, "track": [{"t": 0, "progress": 0}, {"t": 6, "progress": 1}]}, {"type": "coins", "x": 1600, "y": 960, "scale": 1.2, "track": [{"t": 0, "count": 1}, {"t": 6, "count": 12}]}],
        "effects": ["vignette"]}},
    "space_launch": {"title": "Rocket launch into space", "tags": ["space", "rocket", "launch", "science", "astronaut", "planet", "mars", "future"], "scene": {
        "duration": 7, "background": {"preset": "space", "time": "night"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 560, 980, scale=1.4, shirt="#f4f4f4", pants="#d9dde4", accessories=["beanie"], accessoryColor="#e4572e", track=[{"t": 0, "x": 560, "y": 980, "pose": "scared", "expr": "scared"}, {"t": 3, "pose": "cheer", "expr": "happy"}])],
        "props": [{"type": "rocket", "x": 1240, "y": 960, "scale": 1.5, "float": 1}, {"type": "star", "x": 1620, "y": 420, "scale": 0.6, "spin": 40}], "effects": ["sparkles"]}},
    "mountain_trek": {"title": "Trekking up the mountain", "tags": ["mountain", "trek", "hike", "snow", "adventure", "climb", "travel"], "scene": {
        "duration": 8, "background": {"preset": "mountain", "time": "day"}, "camera": {"follow": {"id": "a", "offsetX": 160}, "from": {"zoom": 1.1}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 340, 990, scale=1.45, shirt="#e4572e", accessories=["backpack", "beanie"], accessoryColor="#2a6fdb", track=[{"t": 0, "x": 340, "y": 990, "pose": "walk", "expr": "smile"}, {"t": 7, "x": 1450}, {"t": 7.4, "pose": "cheer", "expr": "laugh"}])],
        "props": [{"type": "flag", "x": 1620, "y": 960, "scale": 1.2, "color": "#e5484d"}], "effects": ["snow", "vignette"]}},
    "tech_explainer": {"title": "Explaining a tech idea on a blueprint", "tags": ["tech", "code", "explain", "ai", "software", "idea", "blueprint", "diagram", "startup"], "scene": {
        "duration": 8, "background": {"preset": "blueprint"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.06}}, "grade": "cool",
        "characters": [_c("a", 760, 980, scale=1.45, shirt="#2a6fdb", accessories=["glasses"], pose="point", speak=[[0.4, 7.2]], expr="talk")],
        "props": [{"type": "laptop", "x": 1180, "y": 920, "scale": 1.5}, {"type": "gear", "x": 1480, "y": 900, "scale": 1.2, "spin": 40}, {"type": "bulb", "x": 1000, "y": 520, "scale": 1.0}], "effects": ["vignette"]}},
    "celebration": {"title": "Celebrating a win", "tags": ["celebrate", "win", "party", "success", "birthday", "trophy", "festival", "happy"], "scene": {
        "duration": 6, "background": {"preset": "gradient", "colors": ["#2b2d6e", "#e0508a"]}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 780, 990, scale=1.5, shirt="#f2c230", track=[{"t": 0, "x": 780, "y": 990, "pose": "jump", "expr": "laugh"}]),
                       _c("b", 1140, 990, scale=1.5, shirt="#3aa655", outfit="dress", hairStyle="long", track=[{"t": 0, "x": 1140, "y": 990, "pose": "cheer", "expr": "happy"}])],
        "props": [{"type": "trophy", "x": 960, "y": 930, "scale": 1.3}, {"type": "balloon", "x": 560, "y": 900}, {"type": "balloon", "x": 1400, "y": 900, "color": "#2a6fdb"}], "effects": ["confetti", "sparkles"]}},
    "campfire_story": {"title": "A story around the campfire", "tags": ["campfire", "story", "night", "camp", "elder", "listen", "scary", "folk"], "scene": {
        "duration": 8, "background": {"preset": "meadow", "time": "night"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 700, 980, scale=1.45, age="elder", outfit="kurta", shirt="#e8e1cf", accessories=["beard"], speak=[[0.3, 7.5]], expr="talk"),
                       _c("b", 1250, 990, scale=1.15, age="child", shirt="#e4b02e", expr="surprised")],
        "props": [{"type": "campfire", "x": 980, "y": 990, "scale": 1.3}], "effects": ["fireflies", "vignette"]}},
    "rainy_street": {"title": "Alone on a rainy night street", "tags": ["rain", "sad", "lonely", "night", "storm", "street", "mood", "thunder"], "scene": {
        "duration": 7, "background": {"preset": "city", "time": "night"}, "camera": {"follow": {"id": "a", "offsetX": 120}, "from": {"zoom": 1.1}, "to": {"zoom": 1.1}},
        "characters": [_c("a", 420, 980, scale=1.5, shirt="#3a6ea5", hairStyle="short", track=[{"t": 0, "x": 420, "y": 980, "pose": "walk", "expr": "sad"}, {"t": 7, "x": 1400}])],
        "effects": [{"type": "lightning", "every": 3.6}, "rain", "vignette"], "grade": "night"}},
    "sunrise_hope": {"title": "Sunrise and new hope", "tags": ["sunrise", "hope", "morning", "dawn", "motivation", "inspire", "new", "start"], "scene": {
        "duration": 7, "background": {"preset": "meadow", "time": "dusk"}, "camera": {"from": {"zoom": 1.0}, "to": {"zoom": 1.1, "y": -40}}, "grade": "golden",
        "characters": [_c("a", 900, 980, scale=1.5, shirt="#e4572e", facing="left", track=[{"t": 0, "x": 900, "y": 980, "pose": "idle", "expr": "neutral", "facing": "left"}, {"t": 3, "pose": "both_up", "expr": "happy"}])],
        "effects": ["godrays", "dust", "vignette"]}},
}


def list_recipes() -> list:
    return [{"name": n, "title": r["title"], "tags": r["tags"]} for n, r in RECIPES.items()]


def recipe(name: str, **overrides) -> dict:
    """A deep copy of a recipe's scene; keyword arguments replace top-level keys (background, characters, duration ...)."""
    key = _near(name, RECIPES, None, 0.5)
    if key is None:
        raise ValueError(f"unknown recipe {str(name)[:30]!r}; known: {', '.join(RECIPES)}")
    sc = copy.deepcopy(RECIPES[key]["scene"])
    sc.update(overrides)
    return sc


def find_recipes(text: str, n: int = 3) -> list:
    """The n recipes whose tags best match a story beat (works for a few English keywords)."""
    words = set(re.findall(r"[a-z]+", str(text or "").lower()))
    scored = []
    for name, r in RECIPES.items():
        s = sum(2 for t in r["tags"] if t in words) + sum(1 for t in r["tags"] if any(w.startswith(t[:4]) for w in words if len(w) > 3))
        if s:
            scored.append((s, name))
    scored.sort(reverse=True)
    return [name for _, name in scored[:n]]
