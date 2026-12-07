import os
import shutil
import stat
import tempfile
import unittest
from pathlib import Path

from PIL import Image

import core

SVG = ('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">'
       '<rect width="200" height="100" fill="#ffffff"/><circle cx="50" cy="50" r="30" fill="#ff0000"/>'
       '<text x="100" y="55" font-size="20" fill="#000000">Hi</text></svg>')
SHAPES = {"width": 120, "height": 60, "background": "#00ff00",
          "shapes": [{"type": "rect", "x": 0, "y": 0, "width": 60, "height": 60, "fill": "#0000ff"},
                     {"type": "text", "x": 70, "y": 40, "text": "বাংলা <&>", "fontSize": 20, "fill": "#000"}]}


class GraphicsCoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self._env = os.environ.get("YT_GRAPHICS_RENDERER")
        os.environ["YT_GRAPHICS_RENDERER"] = "pillow-basic"  # deterministic, no native renderer needed

    def tearDown(self):
        if self._env is None:
            os.environ.pop("YT_GRAPHICS_RENDERER", None)
        else:
            os.environ["YT_GRAPHICS_RENDERER"] = self._env
        shutil.rmtree(self.tmp, ignore_errors=True)

    def px(self, path, xy):
        with Image.open(path) as im:
            return im.convert("RGB").getpixel(xy)

    # --- svg safety
    def test_sanitize_blocks_unsafe_svg(self):
        bad = ['<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>',
               '<svg xmlns="http://www.w3.org/2000/svg"><image href="http://evil/x.png"/></svg>',
               '<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///etc/passwd"/></svg>',
               '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(http://evil/x)"/></svg>',
               '<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg"/>',
               '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>',
               '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>', '<html/>', '']
        for svg in bad:
            with self.assertRaises(core.GraphicsError, msg=svg):
                core.sanitize_svg(svg)
        core.sanitize_svg('<svg xmlns="http://www.w3.org/2000/svg"><use href="#a"/><image href="data:image/png;base64,AAAA"/></svg>')

    def test_namespace_is_added_when_missing(self):
        self.assertIn('xmlns="http://www.w3.org/2000/svg"', core.sanitize_svg('<svg width="5" height="5"/>'))

    def test_svg_size(self):
        self.assertEqual(core.svg_size(SVG), (200, 100))
        self.assertEqual(core.svg_size('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"/>'), (40, 20))
        self.assertEqual(core.svg_size('<svg xmlns="http://www.w3.org/2000/svg" width="80" viewBox="0 0 40 20"/>'), (80, 40))

    # --- templates
    def test_template_expressions(self):
        self.assertEqual(core.expand_template("{{t*360}}|{{i}}|{{n}}", 1, 4), "90|1|4")
        self.assertEqual(core.expand_template("{{50+20*sin(t*2*pi)}}", 0, 4), "50")
        for evil in ("{{__import__('os')}}", "{{t**9**9}}", "{{open('x')}}", "{{t.real}}"):
            with self.assertRaises(core.GraphicsError, msg=evil):
                core.expand_template(evil, 0, 1)

    # --- shapes -> svg
    def test_build_svg_escapes_and_supports_gradient(self):
        svg = core.build_svg({"width": 10, "height": 10, "shapes": [
            {"type": "rect", "width": 10, "height": 10, "fill": {"gradient": "linear", "from": "#f00", "to": "#00f", "angle": 45}},
            {"type": "text", "x": 1, "y": 5, "text": "a<b&c", "fill": '"><script>'}]})
        core.sanitize_svg(svg)  # well-formed and safe
        self.assertIn("linearGradient", svg)
        self.assertIn("a&lt;b&amp;c", svg)
        with self.assertRaises(core.GraphicsError):
            core.build_svg({"shapes": [{"type": "script"}]})
        with self.assertRaises(core.GraphicsError):
            core.build_svg({"shapes": []})

    # --- single images
    def test_svg_to_png_jpg_webp_and_size(self):
        for fmt in ("png", "jpg", "jpeg", "webp"):
            out = self.tmp / f"a.{fmt}"
            r = core.run({"svg": SVG, "out": str(out), "scale": 2})
            self.assertEqual((r["width"], r["height"]), (400, 200), fmt)
            self.assertTrue(out.is_file())
            with Image.open(out) as im:
                self.assertEqual(im.size, (400, 200))
                self.assertEqual(im.format, {"jpg": "JPEG", "jpeg": "JPEG"}.get(fmt, fmt.upper()))
            self.assertEqual(r["renderer"], "pillow-basic")
        self.assertEqual(self.px(self.tmp / "a.png", (100, 100)), (255, 0, 0))  # inside the circle (2x scale)
        self.assertTrue((self.tmp / "a.svg").is_file())  # editable vector kept beside the raster

    def test_width_keeps_aspect_and_extension_is_fixed_up(self):
        r = core.run({"svg": SVG, "out": str(self.tmp / "pic.txt"), "format": "png", "width": 100, "saveSvg": False})
        self.assertEqual((r["width"], r["height"]), (100, 50))
        self.assertEqual(Path(r["out"]).name, "pic.png")
        self.assertFalse((self.tmp / "pic.svg").exists())
        r = core.run({"svg": SVG, "out": str(self.tmp / "noext"), "format": "jpg"})
        self.assertEqual(Path(r["out"]).name, "noext.jpg")
        r = core.run({"svg": SVG, "out": str(self.tmp / "x.jpg"), "format": "jpeg"})
        self.assertEqual(Path(r["out"]).name, "x.jpg")

    def test_jpg_flattens_transparency_onto_background(self):
        svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="3" fill="#000"/></svg>'
        core.run({"svg": svg, "out": str(self.tmp / "t.jpg"), "background": "#ff0000"})
        r, g, b = self.px(self.tmp / "t.jpg", (1, 1))
        self.assertGreater(r, 240)
        self.assertLess(g, 20)
        core.run({"svg": svg, "out": str(self.tmp / "t.png")})
        with Image.open(self.tmp / "t.png") as im:
            self.assertEqual(im.convert("RGBA").getpixel((1, 1))[3], 0)  # png keeps transparency

    def test_shapes_with_bengali_text(self):
        r = core.run({"shapes": SHAPES, "out": str(self.tmp / "s.png")})
        self.assertEqual((r["width"], r["height"]), (120, 60))
        self.assertEqual(self.px(self.tmp / "s.png", (10, 10)), (0, 0, 255))
        self.assertEqual(self.px(self.tmp / "s.png", (115, 5)), (0, 255, 0))

    def test_svg_output_and_raster_conversion(self):
        r = core.run({"shapes": SHAPES, "out": str(self.tmp / "v"), "format": "svg"})
        self.assertEqual(Path(r["out"]).name, "v.svg")
        self.assertIn("<svg", Path(r["out"]).read_text(encoding="utf-8"))
        core.run({"svg": SVG, "out": str(self.tmp / "src.png")})
        r = core.run({"file": str(self.tmp / "src.png"), "out": str(self.tmp / "conv.jpg"), "width": 50})
        self.assertEqual((r["width"], r["height"]), (50, 25))
        self.assertEqual(r["renderer"], "pillow")
        r = core.run({"file": str(self.tmp / "v.svg"), "out": str(self.tmp / "fromfile.png")})
        self.assertEqual(r["width"], 120)
        with self.assertRaises(core.GraphicsError) as cm:
            core.run({"file": str(self.tmp / "src.png"), "format": "svg"})
        self.assertEqual(cm.exception.status_code, 422)

    def test_input_validation(self):
        for req, code in [({}, 422), ({"svg": SVG, "shapes": SHAPES}, 422), ({"svg": SVG, "format": "bmp"}, 422),
                          ({"svg": SVG, "width": 999999}, 422), ({"file": str(self.tmp / "nope.png")}, 422),
                          ({"svg": "<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"}, 422)]:
            with self.assertRaises(core.GraphicsError, msg=req) as cm:
                core.run(req)
            self.assertEqual(cm.exception.status_code, code, req)

    # --- animation
    def test_gif_from_template(self):
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="30">'
               '<rect width="60" height="30" fill="#fff"/><circle cx="{{10+40*t}}" cy="15" r="6" fill="#f00"/></svg>')
        out = self.tmp / "a.gif"
        r = core.run({"svg": svg, "out": str(out), "fps": 10, "duration": 1})
        self.assertEqual(r["frames"], 10)
        with Image.open(out) as im:
            self.assertEqual(im.format, "GIF")
            self.assertEqual(im.n_frames, 10)
            self.assertEqual(im.info.get("duration"), 100)
            self.assertEqual(im.info.get("loop"), 0)
            im.seek(0)
            first = im.convert("RGB").getpixel((10, 15))
            im.seek(9)
            last = im.convert("RGB").getpixel((10, 15))
        self.assertEqual(first, (255, 0, 0))
        self.assertEqual(last, (255, 255, 255))  # the dot has moved away

    def test_gif_from_mixed_frames_and_transparent(self):
        png = self.tmp / "f.png"
        core.run({"svg": SVG.replace("#ff0000", "#00aa00"), "out": str(png), "saveSvg": False})
        frames = [SVG, str(png), SVG.replace("#ff0000", "#0000ff")]  # distinct frames: Pillow merges identical neighbours
        r = core.run({"frames": frames, "out": str(self.tmp / "m.gif"), "fps": 5, "transparent": True, "loop": 2})
        self.assertEqual(r["frames"], 3)
        with Image.open(self.tmp / "m.gif") as im:
            self.assertEqual(im.n_frames, 3)
            self.assertEqual(im.size, (200, 100))
        r = core.run({"frames": [SVG, SVG.replace("#ff0000", "#0000ff")], "out": str(self.tmp / "m.webp"), "fps": 4})
        with Image.open(self.tmp / "m.webp") as im:
            self.assertEqual(getattr(im, "n_frames", 1), 2)

    def test_animation_limits_and_format(self):
        with self.assertRaises(core.GraphicsError):
            core.run({"frames": [SVG], "format": "png"})
        with self.assertRaises(core.GraphicsError):
            core.run({"svg": "<svg xmlns='http://www.w3.org/2000/svg' width='5' height='5'><rect x='{{t}}'/></svg>",
                      "format": "gif", "frameCount": core.MAX_FRAMES + 1})

    def test_cancel_stops_between_frames(self):
        calls = {"n": 0}

        def update(*a, **k):
            pass
        update.cancelled = lambda: calls.__setitem__("n", calls["n"] + 1) or calls["n"] > 2
        with self.assertRaises(core.GraphicsError) as cm:
            core.run({"frames": [SVG] * 10, "out": str(self.tmp / "c.gif")}, update)
        self.assertEqual(cm.exception.status_code, 499)
        self.assertFalse((self.tmp / "c.gif").exists())

    # --- external renderer plumbing (a fake rsvg-convert, like the captions tests fake whisper)
    def test_cli_renderer_is_used_and_failures_fall_back(self):
        fake = self.tmp / "rsvg-fake"
        fake.write_text("#!/usr/bin/env python3\nimport sys\nfrom PIL import Image\n"
                        "a = sys.argv\nw = int(a[a.index('-w') + 1]); h = int(a[a.index('-h') + 1])\n"
                        "Image.new('RGBA', (w, h), (1, 2, 3, 255)).save(a[a.index('-o') + 1], 'PNG')\n")
        fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
        os.environ["YT_GRAPHICS_RSVG_CONVERT_BIN"] = str(fake)
        os.environ["YT_GRAPHICS_RENDERER"] = "rsvg-convert"
        try:
            r = core.run({"svg": SVG, "out": str(self.tmp / "cli.png")})
            self.assertEqual(r["renderer"], "rsvg-convert")
            self.assertEqual(self.px(self.tmp / "cli.png", (5, 5)), (1, 2, 3))
            self.assertEqual((r["width"], r["height"]), (200, 100))
            fake.write_text("#!/bin/sh\necho boom >&2\nexit 3\n")
            os.environ.pop("YT_GRAPHICS_RENDERER", None)
            os.environ["YT_GRAPHICS_RENDERER"] = ""
            # available_renderers() would put the installed cairosvg (or any system
            # ImageMagick/inkscape) ahead of the fake CLI; keep the chain deterministic.
            original = core.available_renderers
            core.available_renderers = lambda: ["rsvg-convert", "pillow-basic"]
            try:
                r = core.run({"svg": SVG, "out": str(self.tmp / "fb.png")})
            finally:
                core.available_renderers = original
            self.assertEqual(r["renderer"], "pillow-basic")
            self.assertTrue(any("rsvg-convert failed" in w for w in r["warnings"]), r["warnings"])
        finally:
            os.environ.pop("YT_GRAPHICS_RSVG_CONVERT_BIN", None)

    def test_forced_missing_renderer_is_503(self):
        os.environ["YT_GRAPHICS_RENDERER"] = "inkscape-not-here"
        with self.assertRaises(core.GraphicsError) as cm:
            core.run({"svg": SVG})
        self.assertEqual(cm.exception.status_code, 503)

    def test_basic_renderer_warns_about_unsupported_features(self):
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><path d="M0 0L10 10"/>'
               '<rect width="5" height="5" transform="rotate(10)"/></svg>')
        r = core.run({"svg": svg, "out": str(self.tmp / "w.png")})
        text = " ".join(r["warnings"])
        self.assertIn("<path>", text)
        self.assertIn("transform", text)


if __name__ == "__main__":
    unittest.main()
