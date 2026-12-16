import json
import os
import shutil
import stat
import struct
import sys
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest import mock

import core
from jobs import JobError

FAKE = '''#!{py}
import json, os, struct, sys, time, zlib
a = sys.argv[1:]
if "--version" in a:
    print("Blender 4.2.0"); sys.exit(0)
with open(os.environ["FAKE_LOG"], "a") as fh:
    fh.write(json.dumps(a) + "\\n")
cfg = json.load(open(a[a.index("--") + 1]))
mode = os.environ.get("FAKE_MODE", "ok")
def png(path, w=64, h=64):
    grad = os.environ.get("FAKE_PNG") == "gradient"
    raw = b"".join(b"\\x00" + (b"".join(bytes([(x * 4 + y) % 256, 90, 200]) for x in range(w)) if grad else bytes([40, 90, 200]) * w) for y in range(h))
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    open(path, "wb").write(b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
if cfg.get("mode") == "probe":
    json.dump({{"blender": "4.2.0", "backends": {{}}, "gpu": False}}, open(cfg["report"], "w")); sys.exit(0)
if mode == "fail":
    print("Traceback (most recent call last):"); print("RuntimeError: boom"); sys.exit(1)
dev = {{"device": os.environ.get("FAKE_DEVICE", "CPU"), "backend": None, "names": [], "engine": "cycles", "samples": cfg.get("samples") or 32, "width": 64, "height": 64}}
print("AFJ_STAGE rendering"); print("AFJ_DEVICE " + json.dumps(dev), flush=True)
fs, fe = cfg.get("frameStart") or 1, cfg.get("frameEnd") or 6
total = fe - fs + 1
if cfg["mode"] == "still":
    png(cfg["stillBase"] + "." + {{"jpg": "jpg"}}.get(cfg["imageFormat"], "png")); total = 1
    print("Fra:1 Mem:1M | Sample 4/8", flush=True)
else:
    for i, f in enumerate(range(fs, fe + 1), 1):
        png(os.path.join(cfg["framesDir"], "f_%04d.png" % f))
        print("AFJ_FRAME %d %d 0.01" % (i, total), flush=True)
        if mode == "slow":
            time.sleep(30)
json.dump({{"engine": "cycles", "device": dev["device"], "backend": None, "names": [], "samples": dev["samples"], "finalSamples": dev["samples"],
            "width": 64, "height": 64, "fps": cfg.get("fps") or 24, "frames": total, "warnings": ["fake warning"], "blenderVersion": "4.2.0"}}, open(cfg["report"], "w"))
'''

SCENE = {"objects": [{"type": "sphere", "color": "#ff0000", "location": [0, 0, 1]}], "camera": {"location": [5, -5, 3], "lookAt": [0, 0, 1]}}


class CoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.bin = self.tmp / "blender"
        self.bin.write_text(FAKE.format(py=sys.executable), encoding="utf-8")
        self.bin.chmod(self.bin.stat().st_mode | stat.S_IEXEC)
        self.log = self.tmp / "calls.log"
        self.env = mock.patch.dict(os.environ, {"YT_BLENDER_BIN": str(self.bin), "FAKE_LOG": str(self.log), "FAKE_MODE": "ok"})
        self.env.start()
        self.progress = []
        self.update = lambda v, s=None, d=None: self.progress.append((v, s, d))

    def tearDown(self):
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def req(self, **kw):
        base = {"scene": SCENE, "out": str(self.tmp / "o" / "shot.mp4"), "fps": 24, "frameStart": 1, "frameEnd": 6, "quality": "draft"}
        base.update(kw)
        return base

    def test_video_is_rendered_and_encoded(self):
        res = core.run(self.req(), self.update)
        out = Path(res["out"])
        self.assertTrue(out.is_file() and out.stat().st_size > 0)
        self.assertEqual(res["frames"], 6)
        self.assertEqual(res["device"], "CPU")
        self.assertEqual(res["format"], "mp4")
        self.assertIn("fake warning", res["warnings"])
        self.assertTrue(any(s == "rendering" for _, s, _ in self.progress))
        self.assertTrue(any(s == "encoding" for _, s, _ in self.progress))
        self.assertEqual(self.progress[-1][0], 1.0)
        left = [p.name for p in out.parent.iterdir()]
        self.assertFalse([n for n in left if n.startswith(".blender-") or n.endswith(".part")], left)   # temp work removed

    def test_blend_file_is_passed_after_the_binary_flags(self):
        blend = self.tmp / "scene.blend"
        blend.write_bytes(b"BLENDER")
        core.run(self.req(scene=None, blendFile=str(blend)), self.update)
        argv = json.loads(self.log.read_text().splitlines()[-1])
        self.assertEqual(argv[:2], ["-b", str(blend)])
        self.assertIn("--python-exit-code", argv)

    def test_still_image(self):
        res = core.run(self.req(out=str(self.tmp / "o" / "frame.png")), self.update)
        self.assertEqual(res["frames"], 1)
        self.assertTrue(Path(res["out"]).read_bytes().startswith(b"\x89PNG"))

    def test_png_sequence(self):
        res = core.run(self.req(out=str(self.tmp / "o" / "seq"), format="png-seq"), self.update)
        self.assertEqual(res["frames"], 6)
        self.assertEqual(len(list(Path(res["out"]).glob("f_*.png"))), 6)

    def test_duration_sets_the_frame_range(self):
        n = core.normalize(self.req(duration=2, fps=12, frameStart=None, frameEnd=None))
        self.assertEqual((n["frameStart"], n["frameEnd"], n["fps"]), (1, 24, 12))

    def test_failure_reports_blenders_last_lines(self):
        os.environ["FAKE_MODE"] = "fail"
        with self.assertRaises(JobError) as cm:
            core.run(self.req(), self.update)
        self.assertIn("RuntimeError: boom", str(cm.exception))
        self.assertEqual(cm.exception.status_code, 500)
        self.assertEqual([p.name for p in (self.tmp / "o").iterdir()], [])

    def test_cancel_kills_blender_and_cleans_up(self):
        os.environ["FAKE_MODE"] = "slow"
        calls = {"n": 0}

        def update(v, s=None, d=None):
            self.progress.append((v, s, d))

        def cancelled():
            calls["n"] += 1
            return any(s == "rendering" and d and d.startswith("frame") for _, s, d in self.progress)
        update.cancelled = cancelled
        with self.assertRaises(JobError) as cm:
            core.run(self.req(), update)
        self.assertEqual(cm.exception.status_code, 499)
        self.assertEqual([p.name for p in (self.tmp / "o").iterdir()], [])

    def test_missing_blender_is_a_clear_503(self):
        with mock.patch.object(core, "find_blender", return_value=None):
            with self.assertRaises(JobError) as cm:
                core.run(self.req(), self.update)
        self.assertEqual(cm.exception.status_code, 503)
        self.assertIn("Blender was not found", str(cm.exception))

    def test_health_and_probe_use_the_binary(self):
        h = core.health(probe=True)
        self.assertEqual(h["blender"], str(self.bin))
        self.assertEqual(h["version"], "4.2.0")
        self.assertFalse(h["devices"]["gpu"])

    def test_validation(self):
        bad = [
            {},                                                                                  # no source
            self.req(script="x=1"),                                                              # scene + script
            self.req(out="relative.mp4"),                                                        # relative out
            self.req(format="avi"),
            self.req(device="tpu"),
            self.req(width=99999),
            self.req(frameStart=10, frameEnd=2),
            self.req(scene={"objects": [{"type": "dragon"}]}),
            self.req(scene={"objects": [{"type": "cube", "location": [1, 2]}]}),
            self.req(scene={"objects": [{"type": "import", "file": "/nope.glb"}]}),
            self.req(scene={"lights": [{"type": "laser"}]}),
            self.req(scene=None, blendFile=str(self.tmp / "missing.blend")),
            self.req(mode="still", format="mp4"),
        ]
        for r in bad:
            with self.assertRaises(JobError, msg=str(r)[:80]) as cm:
                core.normalize(r)
            self.assertEqual(cm.exception.status_code, 422)

    def test_format_follows_the_extension(self):
        n = core.normalize(self.req(out=str(self.tmp / "a.webm")))
        self.assertEqual((n["format"], n["mode"]), ("webm", "video"))
        n = core.normalize(self.req(out=str(self.tmp / "a.jpg")))
        self.assertEqual((n["format"], n["mode"]), ("jpg", "still"))
        n = core.normalize(self.req(out=str(self.tmp / "a.png"), format="mp4"))
        self.assertTrue(n["out"].endswith("a.mp4"))


class SafeguardTests(CoreTests):
    """Scene hints, empty-frame preview, CPU limits and failure explanations."""

    def test_scene_errors_say_how_to_fix_them(self):
        bad = [
            ({"objects": [{"type": "sphere", "color": "orange"}]}, "colour"),
            ({"objects": [{"type": "sphere", "color": [255, 0, 0]}]}, "0..1"),
            ({"objects": [{"type": "sphere", "name": "orb"}], "camera": {"lookAtObject": "ball"}}, "orb"),
            ({"objects": [{"type": "sphere", "roughness": 4}]}, "roughness"),
            ({"objects": [{"type": "dragon"}]}, "Fix"),
        ]
        for scene, word in bad:
            with self.assertRaises(JobError, msg=str(scene)) as cm:
                core.normalize(self.req(scene=scene))
            self.assertIn(word, str(cm.exception))
            self.assertEqual(cm.exception.status_code, 422)

    def test_scene_warnings(self):
        w = core.validate_scene({"objects": [{"type": "text", "text": "\u09ac\u09be\u0982\u09b2\u09be", "colour": "#fff"}], "camera": {}})
        joined = " | ".join(w)
        self.assertIn("font", joined)
        self.assertIn("keys ignored", joined)
        self.assertIn("default sun", joined)
        self.assertIn("camera has no location", joined)
        self.assertEqual([x for x in core.validate_scene(SCENE) if "ignored" in x], [])

    def test_png_stats(self):
        def png(w, h, fn, ctype=2):
            n = 3 if ctype == 2 else 4
            raw = b"".join(b"\x00" + b"".join(bytes(fn(x, y)[:n]) for x in range(w)) for y in range(h))

            def chunk(t, d):
                c = struct.pack(">I", len(d)) + t + d
                return c + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
            return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, ctype, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
        f = self.tmp / "s.png"
        f.write_bytes(png(16, 9, lambda x, y: (10, 10, 10)))
        st = core.png_stats(f)
        self.assertTrue(st["uniform"] and st["black"] is False and st["mean"] == 10.0)
        f.write_bytes(png(16, 9, lambda x, y: (0, 0, 0)))
        self.assertTrue(core.png_stats(f)["black"])
        f.write_bytes(png(16, 9, lambda x, y: (x * 10, y * 20, 90)))
        self.assertFalse(core.png_stats(f)["uniform"])
        f.write_bytes(png(8, 8, lambda x, y: (50, 50, 50, 0), ctype=6))          # fully transparent
        self.assertTrue(core.png_stats(f, want_alpha=True)["uniform"])
        f.write_bytes(png(8, 8, lambda x, y: (50, 50, 50, 255 if x < 4 else 0), ctype=6))
        self.assertFalse(core.png_stats(f, want_alpha=True)["uniform"])
        f.write_bytes(b"nope")
        with self.assertRaises(ValueError):
            core.png_stats(f)

    def test_png_stats_reads_every_png_filter(self):
        try:
            from PIL import Image
        except Exception:
            self.skipTest("Pillow is not installed")
        im = Image.new("RGB", (40, 30))
        im.putdata([((x * 6) % 256, (y * 8) % 256, (x * y) % 256) for y in range(30) for x in range(40)])
        f = self.tmp / "p.png"
        im.save(f, optimize=True)
        st = core.png_stats(f)
        self.assertFalse(st["uniform"])
        self.assertEqual((st["width"], st["height"]), (40, 30))

    def test_cpu_limits_are_applied_and_reported(self):
        r = core.normalize(self.req(width=1920, height=1080, frameStart=None, frameEnd=None, duration=30, quality="high"))
        notes = core.apply_limits(r, gpu=False)
        self.assertEqual((r["width"], r["height"]), (1280, 720))
        self.assertEqual(r["frameEnd"] - r["frameStart"] + 1, 240)
        self.assertEqual(r["quality"], "balanced")
        self.assertEqual(r["budgetMinutes"], 30.0)
        self.assertTrue(any("first 10s" in n for n in notes) and any("budgetMinutes" in n for n in notes))
        keep = core.normalize(self.req(width=1920, height=1080, duration=30, frameStart=None, frameEnd=None, budgetMinutes=5))
        self.assertEqual(core.apply_limits(keep, gpu=True), [])
        self.assertEqual((keep["width"], keep["budgetMinutes"]), (1920, 5))
        self.assertEqual(core.apply_limits(core.normalize(self.req(out=str(self.tmp / "a.png"), width=1920, height=1080)), gpu=False)[0][:8], "CPU only")

    def test_default_range_is_described_honestly(self):
        r = core.normalize(self.req(frameStart=None, frameEnd=None))
        notes = core.apply_limits(r, gpu=False)
        self.assertTrue(any("no duration given" in n for n in notes), notes)
        self.assertFalse(any("requested" in n for n in notes), notes)
        self.assertEqual(r["frameEnd"], 240)

    def test_limits_leave_small_requests_alone(self):
        r = core.normalize(self.req(budgetMinutes=2, width=640, height=360))
        self.assertEqual(core.apply_limits(r, gpu=False), [])

    def test_failure_names_the_script_line(self):
        r = {"script": "import bpy\nx = 1\nbpy.ops.nope()\n"}
        lines = ["Blender 4.2", "Traceback (most recent call last):", '  File "<script>", line 3, in <module>', "AttributeError: nope", "Error: Python script failed"]
        msg = core.explain_failure(1, lines, r)
        self.assertIn("line 3", msg)
        self.assertIn("bpy.ops.nope()", msg)
        self.assertIn("Fix:", msg)
        self.assertIn("AttributeError", msg)
        self.assertIn("out of memory", core.explain_failure(-9, ["Killed"], {"scene": SCENE}))

    def test_empty_preview_blocks_the_long_render(self):
        with self.assertRaises(JobError) as cm:
            core.run(self.req(preview=True), self.update)
        self.assertEqual(cm.exception.status_code, 422)
        self.assertIn("nothing is visible", str(cm.exception))
        self.assertIn("lookAt", str(cm.exception))
        self.assertEqual(len(self.log.read_text().splitlines()), 1)                 # only the preview ran
        self.assertEqual([p.name for p in (self.tmp / "o").iterdir()], [])

    def test_good_preview_then_full_render(self):
        os.environ["FAKE_PNG"] = "gradient"
        try:
            res = core.run(self.req(preview=True), self.update)
        finally:
            os.environ.pop("FAKE_PNG", None)
        self.assertTrue(res["preview"]["ok"])
        self.assertEqual(res["preview"]["frame"], 3)
        calls = [json.loads(l) for l in self.log.read_text().splitlines()]
        self.assertEqual(len(calls), 2)
        self.assertEqual(res["frames"], 6)
        self.assertTrue(any(s == "preview" for _, s, _ in self.progress))
        self.assertEqual([p.name for p in (self.tmp / "o").iterdir()], ["shot.mp4"])

    def test_preview_can_be_switched_off(self):
        res = core.run(self.req(preview=False), self.update)
        self.assertNotIn("preview", res)
        self.assertEqual(len(self.log.read_text().splitlines()), 1)

    def test_preview_failure_stops_before_the_real_render(self):
        os.environ["FAKE_MODE"] = "fail"
        with self.assertRaises(JobError) as cm:
            core.run(self.req(preview=True), self.update)
        self.assertIn("preview frame failed", str(cm.exception))
        self.assertIn("RuntimeError: boom", str(cm.exception))
        self.assertEqual(len(self.log.read_text().splitlines()), 1)

    def test_auto_limit_in_a_real_run(self):
        os.environ["FAKE_PNG"] = "gradient"
        try:
            res = core.run(self.req(autoLimit=True, frameStart=None, frameEnd=None, duration=14, width=1920, height=1080), self.update)
        finally:
            os.environ.pop("FAKE_PNG", None)
        self.assertEqual(res["frames"], 240)
        self.assertTrue(any("first 10s" in n for n in res["autoLimits"]))
        self.assertTrue(any("first 10s" in w for w in res["warnings"]))

    def test_health_recommends_limits_for_cpu(self):
        h = core.health(probe=True)
        self.assertEqual(h["recommended"]["quality"], "draft")
        self.assertEqual(h["recommended"]["maxShotSeconds"], 10)
        self.assertTrue(h["safeguards"]["preview"])


if __name__ == "__main__":
    unittest.main()
