"""Runs INSIDE Blender:  blender -b --python driver.py -- cfg.json

Builds the scene (JSON spec / user script / .blend), picks the best Cycles device (GPU backend if one exists, else CPU
tuned for speed), renders frames or a still and writes a small JSON report. Progress is printed as marker lines the worker parses:
  AFJ_STAGE <name>        AFJ_DEVICE <json>        AFJ_FRAME <done> <total> <seconds>
Everything that does not need `bpy` is a plain function so it can be unit-tested outside Blender (see test_driver.py).
"""
from __future__ import annotations

import json
import math
import os
import sys
import time

GPU_BACKENDS = ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI")

# samples / bounces per quality preset and device class
PRESETS = {
    "draft":    {"gpu": 24,  "cpu": 12,  "bounces_gpu": 4,  "bounces_cpu": 3},
    "balanced": {"gpu": 96,  "cpu": 32,  "bounces_gpu": 8,  "bounces_cpu": 4},
    "high":     {"gpu": 256, "cpu": 128, "bounces_gpu": 12, "bounces_cpu": 8},
}


# ---------------------------------------------------------------- pure helpers (no bpy)
def srgb_to_linear(c: float) -> float:
    c = max(0.0, min(1.0, float(c)))
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def parse_color(value, default=(0.8, 0.8, 0.8, 1.0)):
    """'#rrggbb' / '#rgb' / [r,g,b(,a)] in 0..1 sRGB  ->  linear (r,g,b,a) for Blender."""
    if value is None:
        return tuple(default)
    if isinstance(value, str):
        h = value.strip().lstrip("#")
        if len(h) == 3:
            h = "".join(ch * 2 for ch in h)
        if len(h) not in (6, 8):
            return tuple(default)
        try:
            r, g, b = (int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
            a = int(h[6:8], 16) / 255.0 if len(h) == 8 else 1.0
        except ValueError:
            return tuple(default)
        return (srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b), a)
    try:
        v = [float(x) for x in value]
    except (TypeError, ValueError):
        return tuple(default)
    if len(v) == 3:
        v.append(1.0)
    if len(v) != 4:
        return tuple(default)
    return (srgb_to_linear(v[0]), srgb_to_linear(v[1]), srgb_to_linear(v[2]), max(0.0, min(1.0, v[3])))


def vec3(value, default=(0.0, 0.0, 0.0)):
    try:
        v = [float(x) for x in value]
        if len(v) == 3 and all(math.isfinite(x) for x in v):
            return tuple(v)
    except (TypeError, ValueError):
        pass
    return tuple(default)


def next_samples(base: int, current: int, last_frame_sec: float, remaining_sec: float, remaining_frames: int) -> int:
    """Time-budget control: pick the sample count for the next frame so the remaining frames fit the remaining time.
    Never goes above the requested `base`, never below max(4, base // 8). Cost is assumed ~linear in samples."""
    floor = max(4, int(base) // 8)
    if remaining_frames <= 0 or last_frame_sec <= 0 or current <= 0:
        return max(floor, min(int(base), int(current)))
    per_sample = last_frame_sec / float(current)
    if remaining_sec <= 0:
        return floor
    target = (remaining_sec / remaining_frames) / per_sample
    return int(max(floor, min(int(base), target)))


def orbit_keys(orbit: dict, frame_start: int, frame_end: int):
    """Camera orbit -> [{frame, location}] keyframes (every `step` frames, always including the last)."""
    cx, cy, cz = vec3(orbit.get("center"), (0, 0, 0))
    radius = float(orbit.get("radius", 8.0))
    height = float(orbit.get("height", 3.0))
    a0 = math.radians(float(orbit.get("startDeg", 0.0)))
    a1 = math.radians(float(orbit.get("endDeg", 360.0)))
    f0 = int(orbit.get("startFrame", frame_start))
    f1 = int(orbit.get("endFrame", frame_end))
    if f1 <= f0:
        f1 = f0 + 1
    step = max(1, int(orbit.get("step", 3)))
    frames = list(range(f0, f1, step)) + [f1]
    keys = []
    for f in frames:
        t = (f - f0) / float(f1 - f0)
        a = a0 + (a1 - a0) * t
        keys.append({"frame": f, "location": [cx + radius * math.cos(a), cy + radius * math.sin(a), cz + height]})
    return keys


def pick_samples(cfg: dict, on_gpu: bool) -> int:
    if cfg.get("samples"):
        return max(1, int(cfg["samples"]))
    preset = PRESETS.get(str(cfg.get("quality") or "balanced"), PRESETS["balanced"])
    return preset["gpu" if on_gpu else "cpu"]


def pick_resolution(cfg: dict, on_gpu: bool):
    w, h = cfg.get("width"), cfg.get("height")
    if w and h:
        return int(w), int(h)
    quality = str(cfg.get("quality") or "balanced")
    if quality == "draft" or (not on_gpu and quality != "high"):
        base = (1280, 720)
    else:
        base = (1920, 1080)
    if w:
        return int(w), int(round(int(w) * base[1] / base[0] / 2.0) * 2)
    if h:
        return int(round(int(h) * base[0] / base[1] / 2.0) * 2), int(h)
    return base


# ---------------------------------------------------------------- Blender side
def _emit(tag, payload=""):
    print("AFJ_%s %s" % (tag, payload), flush=True)


def _set_first(obj, names, value):
    """Set the first existing property/socket of `names` (Blender renamed several between 3.x and 4.x)."""
    for n in names:
        try:
            if hasattr(obj, "inputs"):
                if n in obj.inputs:
                    obj.inputs[n].default_value = value
                    return True
            elif hasattr(obj, n):
                setattr(obj, n, value)
                return True
        except Exception:
            continue
    return False


def _enum(owner, attr, candidates):
    for c in candidates:
        try:
            setattr(owner, attr, c)
            return c
        except (TypeError, ValueError):
            continue
    return None


def setup_device(bpy, scene, want: str, warnings: list) -> dict:
    """want: auto | gpu | cpu. Enables every GPU of the first working backend; otherwise CPU."""
    info = {"device": "CPU", "backend": None, "names": []}
    scene.cycles.device = "CPU"
    if want == "cpu":
        return info
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except Exception as e:  # cycles addon missing
        warnings.append("cycles add-on unavailable: %s" % e)
        return info
    for backend in GPU_BACKENDS:
        try:
            prefs.compute_device_type = backend
        except Exception:
            continue  # backend not built into this Blender
        try:
            prefs.refresh_devices()
        except Exception:
            try:
                prefs.get_devices()
            except Exception:
                pass
        gpus = [d for d in getattr(prefs, "devices", []) if getattr(d, "type", "") == backend]
        if not gpus:
            continue
        for d in prefs.devices:
            d.use = d in gpus
        scene.cycles.device = "GPU"
        info.update({"device": "GPU", "backend": backend, "names": [d.name for d in gpus]})
        return info
    try:
        prefs.compute_device_type = "NONE"
    except Exception:
        pass
    if want == "gpu":
        warnings.append("no usable GPU found; rendering on CPU")
    return info


def probe(bpy, report_path):
    out = {"blender": getattr(bpy.app, "version_string", "?"), "backends": {}}
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except Exception as e:
        out["error"] = str(e)
        prefs = None
    if prefs is not None:
        for backend in GPU_BACKENDS:
            try:
                prefs.compute_device_type = backend
            except Exception:
                continue
            try:
                prefs.refresh_devices()
            except Exception:
                try:
                    prefs.get_devices()
                except Exception:
                    pass
            names = [d.name for d in getattr(prefs, "devices", []) if getattr(d, "type", "") == backend]
            if names:
                out["backends"][backend] = names
    out["gpu"] = bool(out["backends"])
    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(out, fh)
    _emit("DEVICE", json.dumps(out))


def make_material(bpy, name, spec):
    mat = bpy.data.materials.new(name)
    try:
        mat.use_nodes = True
    except Exception:
        pass
    bsdf = mat.node_tree.nodes.get("Principled BSDF") if mat.node_tree else None
    if bsdf is None:
        return mat
    _set_first(bsdf, ["Base Color"], parse_color(spec.get("color")))
    _set_first(bsdf, ["Metallic"], float(spec.get("metallic", 0.0)))
    _set_first(bsdf, ["Roughness"], float(spec.get("roughness", 0.5)))
    if spec.get("alpha") is not None:
        _set_first(bsdf, ["Alpha"], float(spec["alpha"]))
        try:
            mat.blend_method = "BLEND"
        except Exception:
            pass
    if spec.get("emission"):
        _set_first(bsdf, ["Emission Color", "Emission"], parse_color(spec["emission"]))
        _set_first(bsdf, ["Emission Strength"], float(spec.get("emissionStrength", 5.0)))
    return mat


def _link(bpy, scene, obj):
    if obj.name not in scene.collection.objects:
        try:
            scene.collection.objects.link(obj)
        except RuntimeError:
            pass


def _keyframes(bpy, obj, keys, interp):
    prefs = bpy.context.preferences.edit
    old = getattr(prefs, "keyframe_new_interpolation_type", None)
    if interp and old is not None:
        try:
            prefs.keyframe_new_interpolation_type = str(interp).upper()
        except Exception:
            pass
    try:
        for k in keys:
            f = int(k["frame"])
            if "location" in k:
                obj.location = vec3(k["location"])
                obj.keyframe_insert("location", frame=f)
            if "rotation" in k:
                obj.rotation_euler = [math.radians(x) for x in vec3(k["rotation"])]
                obj.keyframe_insert("rotation_euler", frame=f)
            if "scale" in k:
                obj.scale = vec3(k["scale"], (1, 1, 1))
                obj.keyframe_insert("scale", frame=f)
    finally:
        if old is not None:
            try:
                prefs.keyframe_new_interpolation_type = old
            except Exception:
                pass


def _track_to(bpy, scene, obj, target_obj):
    con = obj.constraints.new("TRACK_TO")
    con.target = target_obj
    con.track_axis = "TRACK_NEGATIVE_Z"
    con.up_axis = "UP_Y"


def _place(obj, spec):
    obj.location = vec3(spec.get("location"))
    obj.rotation_euler = [math.radians(x) for x in vec3(spec.get("rotation"))]
    s = spec.get("scale", 1)
    obj.scale = (float(s),) * 3 if isinstance(s, (int, float)) else vec3(s, (1, 1, 1))


def add_object(bpy, scene, spec, by_name):
    kind = str(spec.get("type", "cube")).lower()
    name = str(spec.get("name") or kind)
    ops = bpy.ops
    size = float(spec.get("size", 1.0))
    if kind == "cube":
        ops.mesh.primitive_cube_add(size=2 * size)
    elif kind == "sphere":
        ops.mesh.primitive_uv_sphere_add(radius=size, segments=64, ring_count=32)
    elif kind == "plane":
        ops.mesh.primitive_plane_add(size=2 * size)
    elif kind == "cylinder":
        ops.mesh.primitive_cylinder_add(radius=size, depth=float(spec.get("depth", 2 * size)), vertices=64)
    elif kind == "cone":
        ops.mesh.primitive_cone_add(radius1=size, depth=float(spec.get("depth", 2 * size)), vertices=64)
    elif kind == "torus":
        ops.mesh.primitive_torus_add(major_radius=size, minor_radius=float(spec.get("minorRadius", size * 0.25)))
    elif kind == "monkey":
        ops.mesh.primitive_monkey_add(size=2 * size)
    elif kind == "text":
        ops.object.text_add()
        o = bpy.context.active_object
        o.data.body = str(spec.get("text", "Text"))
        o.data.size = size
        o.data.extrude = float(spec.get("extrude", 0.05))
        o.data.align_x = "CENTER"
        if spec.get("font"):
            try:
                o.data.font = bpy.data.fonts.load(str(spec["font"]))
            except Exception:
                pass
    elif kind == "import":
        o = _import_file(bpy, scene, str(spec["file"]))
        o.name = name
        _place(o, spec)
        by_name[name] = o
        _keyframes(bpy, o, spec.get("animate") or [], spec.get("interpolation"))
        return o
    else:
        raise ValueError("unknown object type %r" % kind)
    o = bpy.context.active_object
    o.name = name
    _place(o, spec)
    try:
        if spec.get("smooth", True) and o.type == "MESH" and kind not in ("cube", "plane"):
            for p in o.data.polygons:
                p.use_smooth = True
    except Exception:
        pass
    if o.type in ("MESH", "FONT", "CURVE"):
        mat = make_material(bpy, name + "_mat", spec)
        o.data.materials.append(mat)
    by_name[name] = o
    _keyframes(bpy, o, spec.get("animate") or [], spec.get("interpolation"))
    return o


def _import_file(bpy, scene, path):
    ext = os.path.splitext(path)[1].lower()
    before = set(bpy.data.objects)
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".obj":
        if hasattr(bpy.ops.wm, "obj_import"):
            bpy.ops.wm.obj_import(filepath=path)
        else:
            bpy.ops.import_scene.obj(filepath=path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path)
    elif ext == ".blend":
        with bpy.data.libraries.load(path, link=False) as (src, dst):
            dst.objects = list(src.objects)
        for ob in dst.objects:
            if ob is not None:
                _link(bpy, scene, ob)
    else:
        raise ValueError("unsupported import format %s" % ext)
    new = [o for o in bpy.data.objects if o not in before]
    root = bpy.data.objects.new("import_root", None)
    _link(bpy, scene, root)
    for o in new:
        if o.parent is None:
            o.parent = root
    return root


def add_light(bpy, scene, spec, by_name):
    kind = str(spec.get("type", "point")).upper()
    if kind not in ("SUN", "POINT", "SPOT", "AREA"):
        kind = "POINT"
    name = str(spec.get("name") or kind.lower())
    data = bpy.data.lights.new(name, kind)
    data.energy = float(spec.get("energy", 1000.0 if kind != "SUN" else 3.0))
    data.color = parse_color(spec.get("color"), (1, 1, 1, 1))[:3]
    if kind == "SPOT":
        data.spot_size = math.radians(float(spec.get("spotSize", 45)))
    if kind == "AREA":
        data.size = float(spec.get("size", 3.0))
    obj = bpy.data.objects.new(name, data)
    _link(bpy, scene, obj)
    _place(obj, spec)
    if spec.get("lookAt") is not None:
        t = bpy.data.objects.new(name + "_target", None)
        t.location = vec3(spec["lookAt"])
        _link(bpy, scene, t)
        _track_to(bpy, scene, obj, t)
    by_name[name] = obj
    _keyframes(bpy, obj, spec.get("animate") or [], spec.get("interpolation"))
    return obj


def add_camera(bpy, scene, spec, frame_start, frame_end, by_name):
    data = bpy.data.cameras.new("Camera")
    data.lens = float(spec.get("lens", 35.0))
    obj = bpy.data.objects.new("Camera", data)
    _link(bpy, scene, obj)
    _place(obj, spec)
    scene.camera = obj
    dof = spec.get("dof")
    if dof:
        data.dof.use_dof = True
        data.dof.aperture_fstop = float(dof.get("fstop", 2.8))
        if dof.get("focusObject") and dof["focusObject"] in by_name:
            data.dof.focus_object = by_name[dof["focusObject"]]
        elif dof.get("distance") is not None:
            data.dof.focus_distance = float(dof["distance"])
    target = None
    look = spec.get("lookAt")
    if spec.get("lookAtObject") in by_name:
        target = by_name[spec["lookAtObject"]]
    elif look is not None or spec.get("orbit"):
        target = bpy.data.objects.new("Camera_target", None)
        target.location = vec3(look if look is not None else (spec.get("orbit") or {}).get("center"))
        _link(bpy, scene, target)
    if target is not None:
        _track_to(bpy, scene, obj, target)
    keys = list(spec.get("animate") or [])
    if spec.get("orbit"):
        keys = orbit_keys(spec["orbit"], frame_start, frame_end) + keys
    if keys:
        _keyframes(bpy, obj, [k for k in keys if "location" in k or "rotation" in k], spec.get("interpolation"))
        if target is not None and target.name == "Camera_target":
            _keyframes(bpy, target, [{"frame": k["frame"], "location": k["lookAt"]} for k in keys if "lookAt" in k], spec.get("interpolation"))
    return obj


def build_scene(bpy, scene, spec, frame_start, frame_end, warnings):
    by_name = {}
    world = bpy.data.worlds.new("World")
    try:
        world.use_nodes = True
    except Exception:
        pass
    bg_spec = spec.get("background")
    strength = 1.0
    if isinstance(bg_spec, dict):
        strength = float(bg_spec.get("strength", 1.0))
        bg_spec = bg_spec.get("color")
    bg = world.node_tree.nodes.get("Background") if world.node_tree else None
    if bg is not None:
        _set_first(bg, ["Color"], parse_color(bg_spec, (0.05, 0.05, 0.07, 1.0)))
        _set_first(bg, ["Strength"], strength)
    scene.world = world
    ground = spec.get("ground")
    if ground:
        g = dict(ground) if isinstance(ground, dict) else {}
        g.setdefault("type", "plane")
        g.setdefault("name", "ground")
        g["size"] = float(g.get("size", 50.0))
        add_object(bpy, scene, g, by_name)
    for o in spec.get("objects") or []:
        try:
            add_object(bpy, scene, o, by_name)
        except Exception as e:
            warnings.append("object %r skipped: %s" % (o.get("name") or o.get("type"), e))
    for l in spec.get("lights") or []:
        add_light(bpy, scene, l, by_name)
    if not spec.get("lights"):
        add_light(bpy, scene, {"type": "sun", "rotation": [50, 0, 30], "energy": 3.0, "name": "default_sun"}, by_name)
    add_camera(bpy, scene, spec.get("camera") or {"location": [7, -7, 5], "lookAt": [0, 0, 1]}, frame_start, frame_end, by_name)


def apply_render(bpy, scene, cfg, dev, warnings):
    on_gpu = dev["device"] == "GPU"
    engine_pref = str(cfg.get("engine") or "auto").lower()
    engine = "cycles" if engine_pref == "auto" else engine_pref
    if engine == "cycles":
        scene.render.engine = "CYCLES"
    elif engine == "eevee":
        if not _enum(scene.render, "engine", ["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"]):
            warnings.append("EEVEE unavailable; using Cycles")
            scene.render.engine = "CYCLES"
            engine = "cycles"
    elif engine == "workbench":
        scene.render.engine = "BLENDER_WORKBENCH"
    else:
        scene.render.engine = "CYCLES"
        engine = "cycles"
    used = {"engine": engine, "samples": None}
    samples = pick_samples(cfg, on_gpu)
    preset = PRESETS.get(str(cfg.get("quality") or "balanced"), PRESETS["balanced"])
    if engine == "cycles":
        dev.update(setup_device(bpy, scene, str(cfg.get("device") or "auto").lower(), warnings))
        on_gpu = dev["device"] == "GPU"
        samples = pick_samples(cfg, on_gpu)
        c = scene.cycles
        c.samples = samples
        used["samples"] = samples
        try:
            c.use_adaptive_sampling = True
            c.adaptive_threshold = 0.03 if on_gpu else 0.05
        except Exception:
            pass
        try:
            c.use_denoising = cfg.get("denoise", True) is not False
            if c.use_denoising:
                c.denoiser = "OPTIX" if dev.get("backend") == "OPTIX" else "OPENIMAGEDENOISE"
        except Exception:
            warnings.append("denoiser unavailable; render may be noisy")
        try:
            c.max_bounces = preset["bounces_gpu" if on_gpu else "bounces_cpu"]
            c.caustics_reflective = False
            c.caustics_refractive = False
            c.sample_clamp_indirect = 10.0
        except Exception:
            pass
        if not on_gpu:
            try:
                c.use_light_tree = True
            except Exception:
                pass
    elif engine == "eevee":
        try:
            scene.eevee.taa_render_samples = samples
            used["samples"] = samples
        except Exception:
            pass
    w, h = pick_resolution(cfg, on_gpu)
    scene.render.resolution_x, scene.render.resolution_y = w, h
    scene.render.resolution_percentage = int(cfg.get("resolutionPercent") or 100)
    if cfg.get("fps"):
        scene.render.fps = int(round(float(cfg["fps"])))
        scene.render.fps_base = 1.0
    if cfg.get("frameStart") is not None:
        scene.frame_start = int(cfg["frameStart"])
    if cfg.get("frameEnd") is not None:
        scene.frame_end = int(cfg["frameEnd"])
    scene.frame_step = max(1, int(cfg.get("frameStep") or 1))
    if cfg.get("threads"):
        scene.render.threads_mode = "FIXED"
        scene.render.threads = int(cfg["threads"])
    else:
        scene.render.threads_mode = "AUTO"
    persistent = cfg.get("persistentData")
    scene.render.use_persistent_data = bool(on_gpu if persistent is None else persistent)
    scene.render.film_transparent = bool(cfg.get("transparent"))
    if cfg.get("motionBlur") is not None:
        scene.render.use_motion_blur = bool(cfg["motionBlur"])
    if cfg.get("look", "cinematic") == "cinematic":
        _enum(scene.view_settings, "view_transform", ["AgX", "Filmic"])
    return used, w, h


def run(cfg):
    import bpy  # noqa: E402  (only available inside Blender)

    if cfg.get("mode") == "probe":
        return probe(bpy, cfg["report"])

    warnings: list = []
    t0 = time.time()
    _emit("STAGE", "loading")
    if not cfg.get("blendFile"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    if cfg.get("fps"):
        scene.render.fps = int(round(float(cfg["fps"])))
    fs = int(cfg["frameStart"]) if cfg.get("frameStart") is not None else scene.frame_start
    fe = int(cfg["frameEnd"]) if cfg.get("frameEnd") is not None else scene.frame_end
    scene.frame_start, scene.frame_end = fs, fe

    dev = {"device": "CPU", "backend": None, "names": []}
    if cfg.get("scene"):
        _emit("STAGE", "building")
        build_scene(bpy, scene, cfg["scene"], fs, fe, warnings)
    if cfg.get("scriptSource"):
        _emit("STAGE", "script")
        ns = {"__name__": "__afj_user__", "bpy": bpy, "scene": scene}
        exec(compile(cfg["scriptSource"], cfg.get("scriptPath") or "<script>", "exec"), ns)
        scene = bpy.context.scene

    if scene.camera is None:
        cams = [o for o in scene.objects if o.type == "CAMERA"]
        if cams:
            scene.camera = cams[0]
        else:
            raise RuntimeError("the scene has no camera (add one, or use the `scene` spec which creates a default)")

    used, w, h = apply_render(bpy, scene, cfg, dev, warnings)
    fs, fe = scene.frame_start, scene.frame_end
    total = max(1, (fe - fs) // scene.frame_step + 1)
    _emit("DEVICE", json.dumps({**dev, **used, "width": w, "height": h}))

    ff = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "exr": "OPEN_EXR", "tif": "TIFF"}.get(str(cfg.get("imageFormat") or "png"), "PNG")
    scene.render.image_settings.file_format = ff
    scene.render.image_settings.color_mode = "RGBA" if (cfg.get("transparent") and ff != "JPEG") else "RGB"
    if cfg.get("saveBlend"):
        bpy.ops.wm.save_as_mainfile(filepath=cfg["saveBlend"], copy=True)

    state = {"t": time.time(), "done": 0, "samples": used["samples"]}
    budget = float(cfg.get("budgetSeconds") or 0)
    base = used["samples"]

    def pre(*_a):
        state["t"] = time.time()

    def post(*_a):
        now = time.time()
        dt = now - state["t"]
        state["done"] += 1
        _emit("FRAME", "%d %d %.2f" % (state["done"], total, dt))
        if budget > 0 and used["engine"] == "cycles" and base:
            remaining_frames = total - state["done"]
            remaining_sec = budget - (now - t_render0)
            new = next_samples(base, state["samples"], dt, remaining_sec, remaining_frames)
            if new != state["samples"]:
                state["samples"] = new
                scene.cycles.samples = new
                _emit("STAGE", "samples->%d" % new)

    bpy.app.handlers.render_pre.append(pre)
    bpy.app.handlers.render_post.append(post)
    _emit("STAGE", "rendering")
    t_render0 = time.time()
    if cfg["mode"] == "still":
        scene.frame_set(int(cfg.get("frame") if cfg.get("frame") is not None else fs))
        scene.render.filepath = cfg["stillBase"]
        bpy.ops.render.render(write_still=True)
    else:
        scene.render.filepath = os.path.join(cfg["framesDir"], "f_")
        bpy.ops.render.render(animation=True)
    report = {**dev, **used, "width": w, "height": h, "fps": scene.render.fps, "frameStart": fs, "frameEnd": fe,
              "frameStep": scene.frame_step, "frames": total, "finalSamples": state["samples"],
              "renderSeconds": round(time.time() - t_render0, 2), "totalSeconds": round(time.time() - t0, 2),
              "warnings": warnings, "blenderVersion": getattr(bpy.app, "version_string", "?")}
    with open(cfg["report"], "w", encoding="utf-8") as fh:
        json.dump(report, fh)
    _emit("STAGE", "done")


def main(argv=None):
    argv = list(sys.argv if argv is None else argv)
    if "--" not in argv:
        raise SystemExit("usage: blender -b --python driver.py -- cfg.json")
    path = argv[argv.index("--") + 1]
    with open(path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    run(cfg)


if __name__ == "__main__" and "--" in sys.argv:
    main()
