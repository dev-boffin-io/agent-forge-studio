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
    raw = b"".join(b"\\x00" + bytes([40, 90, 200]) * w for _ in range(h))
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


if __name__ == "__main__":
    unittest.main()
