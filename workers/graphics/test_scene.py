import sys, tempfile, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402
import scene_kit  # noqa: E402

PRESETS = ["attic", "forest", "meadow", "night_village", "cave", "room", "desert", "sea", "parchment"]
SCENE = {"duration": 2, "fps": 6, "background": {"preset": "attic"},
         "characters": [{"track": [{"t": 0, "x": 300, "y": 940, "pose": "walk"}, {"t": 1.5, "x": 700, "pose": "point", "expr": "surprised"}]}],
         "props": [{"type": "chest", "x": 1300, "y": 940, "track": [{"t": 0, "open": 0}, {"t": 1.5, "open": 1}]}],
         "effects": ["dust", "sparkles", "vignette"]}


class SceneKit(unittest.TestCase):
    def test_every_preset_is_valid_svg_and_not_tiny(self):
        for p in PRESETS:
            svg = core.sanitize_svg(scene_kit.build_scene_svg({"background": {"preset": p}}, 1.0))
            self.assertGreater(len(svg), 1500, p)

    def test_all_props_poses_expressions_and_effects_build(self):
        sc = {"background": {"preset": "cave"}, "effects": ["dust", "fireflies", "rain", "snow", "sparkles", "vignette"],
              "props": [{"type": t, "x": 900, "y": 900} for t in scene_kit.PROPS] + [{"type": "map"}],
              "characters": [{"x": 500, "y": 900, "pose": po, "expr": ex, "hairStyle": hs}
                             for po in scene_kit.POSES for ex in ("smile", "open", "talk", "surprised", "wow", "sad", "neutral")
                             for hs in ("short", "long", "bun", "curly", "cap", "bald")][:60]}
        core.sanitize_svg(scene_kit.build_scene_svg(sc, 0.7))

    def test_character_walks_and_scene_is_deterministic(self):
        a, b = scene_kit.build_scene_svg(SCENE, 0.5), scene_kit.build_scene_svg(SCENE, 0.5)
        self.assertEqual(a, b)
        self.assertNotEqual(a, scene_kit.build_scene_svg(SCENE, 1.0))

    def test_map_route_draws_progressively(self):
        import re
        def route_points(t):
            svg = scene_kit.build_scene_svg({"duration": 5, "background": {"preset": "parchment"}, "props": [{"type": "map", "x": 960, "y": 540}]}, t)
            m = re.search(r'<polyline points="([^"]+)"[^>]*stroke-dasharray="6 20"', svg)
            return len(m.group(1).split()) if m else 0
        self.assertLess(route_points(0.5), route_points(4.0))


class SceneExtras(unittest.TestCase):
    def test_camera_follow_is_clamped_and_rotation_never_shows_edges(self):
        sc = {"duration": 4, "objects": [{"id": "car", "x": 100, "y": 900, "svg": "<rect width='9' height='9'/>"}],
              "camera": {"follow": {"id": "car", "zoom": 1.5}}}
        cx, cy, zoom, rot = scene_kit.camera_state(sc, 1.0)
        self.assertAlmostEqual(cx, -scene_kit.W / 2 * (1 - 1 / 1.5), places=3)  # clamped at the left edge
        z = scene_kit.camera_state({"camera": {"from": {"zoom": 1, "rotate": 10}}}, 1.0)[2]
        self.assertGreater(z, 1.25)

    def test_camera_track_and_handheld_vary_over_time(self):
        sc = {"duration": 4, "camera": {"track": [{"t": 0, "zoom": 1, "x": 0}, {"t": 2, "zoom": 1.5, "x": 200}, {"t": 4, "zoom": 1.2, "x": -100}], "handheld": 0.5}}
        a, b = scene_kit.camera_state(sc, 0.5), scene_kit.camera_state(sc, 2.0)
        self.assertNotEqual(a, b)
        self.assertGreater(b[2], a[2])

    def test_objects_people_accessories_and_layers_are_valid_svg(self):
        import xml.etree.ElementTree as ET
        sc = {"duration": 4, "background": {"preset": "room"}, "focus": {"on": "kid", "blur": 12},
              "characters": [{"id": "kid", "x": 500, "y": 900, "age": "child", "build": 1.2, "accessories": ["glasses", "beard", "turban", "scarf", "mustache"], "depth": 0.5},
                             {"x": 900, "y": 920, "age": "elder", "accessories": ["topi", "headscarf", "beanie", "tophat", "crown"], "depth": 0.9}],
              "objects": [{"id": "cat", "svg": "<svg viewBox='0 0 9 9'><ellipse rx='50' ry='30' cy='-30'/></svg>", "x": 1300, "y": 940, "depth": 0.1, "sway": 4, "float": 6,
                           "track": [{"t": 0, "scale": 1}, {"t": 4, "scale": 1.4}]}]}
        for layer in (None, "back", "mid", "front", "overlay"):
            ET.fromstring(core.sanitize_svg(scene_kit.build_scene_svg(sc, 1.0, layer)))
        self.assertNotIn("<svg viewBox", scene_kit.draw_object(sc["objects"][0], 1.0))
        blur = scene_kit.focus_blur(sc, 1.0)
        self.assertEqual(blur["mid"], 0.0)
        self.assertGreater(blur["back"], 0.0)
        # rack focus: focus moves from the back to the front
        rack = {"focus": {"blur": 10, "track": [{"t": 0, "depth": 0.1}, {"t": 4, "depth": 0.9}]}, "duration": 4}
        self.assertLess(scene_kit.focus_blur(rack, 0)["back"], scene_kit.focus_blur(rack, 4)["back"])
        with self.assertRaises(ValueError):
            scene_kit.build_scene_svg(sc, 0, "nope")

    def test_blur_composite_keeps_opaque_background_and_no_dark_fringe(self):
        from PIL import Image
        bg = Image.new("RGBA", (64, 64), (200, 200, 200, 255))
        dot = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
        dot.paste(Image.new("RGBA", (10, 10), (255, 0, 0, 255)), (27, 27))
        out = core._over(core._premul(bg), core._blur_premul(core._premul(dot), 4))
        self.assertEqual(out.getpixel((1, 1))[3], 255)
        self.assertEqual(out.getpixel((1, 1))[:3], (200, 200, 200))  # corners untouched
        r, g, b, _ = out.getpixel((32, 32))
        self.assertGreater(r, g + 20)  # red blob blurred but still red, not darkened to black

    def test_quality_pipeline_end_to_end_with_stub_rasterizer(self):
        from PIL import Image
        real_r, real_a = core.rasterize, core.available_renderers
        calls = []

        def fake(svg, w, h, tmp, cancel, warnings):
            calls.append((w, h))
            im = Image.new("RGBA", (w, h), (30, 60, 90, 255) if "<rect" in svg and len(calls) % 4 == 1 else (0, 0, 0, 0))
            return im, "stub"
        core.rasterize, core.available_renderers = fake, (lambda: ["cairosvg"])
        try:
            sc = dict(SCENE, focus={"depth": 0.5, "blur": 8}, duration=1, fps=4)
            with tempfile.TemporaryDirectory() as d:
                r = core.run({"scene": sc, "out": str(Path(d) / "s.mp4"), "format": "mp4", "width": 320, "detail": "high"})
                self.assertTrue(Path(r["out"]).exists())
                self.assertEqual((r["width"], r["height"]), (320, 180))
        finally:
            core.rasterize, core.available_renderers = real_r, real_a
        self.assertIn((480, 270), calls)  # high quality renders 1.5x then reduces
        self.assertEqual(len(calls), 4 * 4)  # 4 frames x (back, mid, front, overlay)

    def test_bad_quality_is_rejected(self):
        with self.assertRaises(core.GraphicsError):
            core.run({"scene": SCENE, "out": "/tmp/x.png", "format": "png", "detail": "insane"})


@unittest.skipUnless("cairosvg" in core.available_renderers(), "needs cairosvg")
class SceneRun(unittest.TestCase):
    def test_png_gif_mp4(self):
        with tempfile.TemporaryDirectory() as d:
            for fmt in ("png", "gif", "mp4"):
                r = core.run({"scene": SCENE, "out": str(Path(d) / f"s.{fmt}"), "format": fmt, "width": 320})
                self.assertTrue(Path(r["out"]).exists(), fmt)
                self.assertEqual(r["warnings"], [])
            self.assertGreater(r["bytes"], 3000)

    def test_scene_cannot_be_combined_with_other_sources(self):
        with self.assertRaises(core.GraphicsError):
            core.run({"scene": SCENE, "svg": "<svg/>", "out": "/tmp/x.png"})


if __name__ == "__main__":
    unittest.main()
