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
