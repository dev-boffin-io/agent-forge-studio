import sys, tempfile, unittest
import xml.etree.ElementTree as ET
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


class SceneV2Tests(unittest.TestCase):
    """aspect ratios, camera framing, tone, characters, assets, validator and recipes."""

    def test_view_geometry_and_sizes(self):
        import core
        self.assertEqual(scene_kit.view_geometry({})["vw"], 1920)
        v = scene_kit.view_geometry({"width": 1080, "height": 1920})
        self.assertEqual((v["vw"], v["vh"], v["ext"]), (1080, 1920, 840))
        self.assertEqual(core._scene_size({"aspect": "9:16"}, {}, "mp4"), (1080, 1920))
        self.assertEqual(core._scene_size({}, {}, "mp4"), (1920, 1080))
        self.assertEqual(core._scene_size({"aspect": "1:1", "width": 720}, {}, "gif"), (720, 720))
        self.assertEqual(core._scene_size({"aspect": "portrait"}, {}, "webp"), (720, 1280))

    def test_portrait_fills_the_frame_and_follows_people(self):
        sc = {"duration": 4, "width": 1080, "height": 1920, "characters": [{"x": 500, "track": [{"t": 0, "x": 500}, {"t": 3, "x": 1500}]}]}
        svg = scene_kit.build_scene_svg(sc, 1.0)
        self.assertIn('viewBox="420 -840 1080 1920"', svg)
        ET.fromstring(svg)
        c0, c3 = scene_kit.camera_state(sc, 0.0)[0], scene_kit.camera_state(sc, 3.0)[0]
        self.assertLess(c0, c3)  # the camera moved with the person
        self.assertTrue(-421 <= c0 <= 421 and -421 <= c3 <= 421)  # never leaves the world

    def test_night_tone_darkens_characters_and_props(self):
        day = scene_kit.build_scene_svg({"background": {"preset": "meadow", "time": "day"}, "characters": [{"shirt": "#e4572e"}]}, 1.0)
        night = scene_kit.build_scene_svg({"background": {"preset": "meadow", "time": "night"}, "characters": [{"shirt": "#e4572e"}]}, 1.0)
        self.assertIn("#e4572e", day)
        self.assertNotIn("#e4572e", night)

    def test_every_new_thing_is_valid_xml(self):
        for pre in scene_kit.EXTRA_PRESETS:
            for w, h in ((1920, 1080), (1080, 1920)):
                ET.fromstring(scene_kit.build_scene_svg({"duration": 4, "width": w, "height": h, "background": {"preset": pre, "href": "data:image/png;base64,AA=="}}, 1.0))
        for name in scene_kit.PROPS:
            ET.fromstring(scene_kit.build_scene_svg({"props": [{"type": name, "x": 900, "y": 900}]}, 1.0))
        fx = ["dust", "fireflies", "rain", "snow", "sparkles", "vignette", *scene_kit.EXTRA_FX]
        for g in scene_kit.GRADES:
            ET.fromstring(scene_kit.build_scene_svg({"effects": fx, "grade": g}, 1.0))

    def test_characters_all_combinations_render(self):
        for pose in scene_kit.POSES:
            for expr in scene_kit.EXPRESSIONS:
                ET.fromstring(scene_kit.build_scene_svg({"characters": [{"track": [{"t": 0, "pose": pose, "expr": expr}]}]}, 0.9))
        for hs in scene_kit.HAIR_STYLES:
            for of in scene_kit.OUTFITS:
                ET.fromstring(scene_kit.build_scene_svg({"characters": [{"hairStyle": hs, "outfit": of, "accessories": list(scene_kit.ACCESSORIES)}]}, 0.9))

    def test_poses_ease_and_blink_differs_per_person(self):
        sc = {"characters": [{"id": "a", "track": [{"t": 0, "pose": "idle"}, {"t": 1, "pose": "cheer"}]}]}
        a = [scene_kit.build_scene_svg(sc, t) for t in (0.99, 1.05, 1.15, 1.5)]
        self.assertEqual(len(set(a)), 4)  # a gradual change, not a snap
        self.assertNotEqual(scene_kit._phase({"id": "a"}, 0), scene_kit._phase({"id": "b"}, 1))

    def test_speech_sources(self):
        self.assertIsNone(scene_kit.speech_amount({"speak": [[1, 2]]}, 0.5, "smile", 0.1))
        self.assertIsNotNone(scene_kit.speech_amount({"speak": [[1, 2]]}, 1.5, "smile", 0.1))
        self.assertIsNotNone(scene_kit.speech_amount({}, 1.0, "talk", 0.1))
        v = scene_kit.speech_amount({"lipsync": {"fps": 10, "values": [0, 0.9, 0.9]}}, 0.15, "smile", 0.1)
        self.assertGreater(v, 0.3)

    def test_two_people_face_each_other(self):
        sc = {"characters": [{"id": "a", "x": 600}, {"id": "b", "x": 1300}]}
        svg = scene_kit.build_scene_svg(sc, 1.0)
        self.assertIn("scale(-", svg)  # the right-hand person turns to the left

    def test_parallax_far_layers_lag_the_camera(self):
        sc = {"background": {"preset": "meadow"}, "width": 1080, "height": 1920, "characters": [{"x": 1500}]}
        self.assertGreater(scene_kit.camera_state(sc, 1.0)[0], 100)
        scene_kit.build_scene_svg(sc, 1.0)

    def test_object_svg_is_sanitised_and_ids_are_namespaced(self):
        o = {"svg": "<g onclick='x()'><script>alert(1)</script><defs><linearGradient id='a'/></defs><rect fill='url(#a)' filter='url(#f)' width='9'/><image href='http://evil/x.png'/></g>"}
        svg = scene_kit.build_scene_svg({"objects": [o, dict(o)]}, 1.0)
        for bad in ("script", "onclick", "filter=", "evil"):
            self.assertNotIn(bad, svg)
        self.assertIn('id="o0_a"', svg)
        self.assertIn('id="o1_a"', svg)
        ET.fromstring(svg)

    def test_validator_repairs_typical_model_mistakes(self):
        import scene_check
        sc, w = scene_check.validate_scene('{"duration":"6","background":"forrest","characters":[{"hairStyle":"spikey","pose":"waving","x":"500","shirt":"red","accessories":["wings"]}],'
                                           '"effects":["rainn","bokeh"],"props":[{"type":"chestt"},{"type":"zzzz"}],"camera":{"follow":"nobody"}}')
        self.assertEqual(sc["duration"], 6.0)
        self.assertEqual(sc["background"]["preset"], "forest")
        c = sc["characters"][0]
        self.assertEqual((c["hairStyle"], c["pose"], c["x"], c["shirt"]), ("spiky", "wave", 500.0, "#e5484d"))
        self.assertEqual(sc["effects"], ["rain"])
        self.assertEqual([p["type"] for p in sc["props"]], ["chest"])
        self.assertNotIn("follow", sc["camera"])
        self.assertTrue(any("forrest" in x for x in w))
        with self.assertRaises(ValueError):
            scene_check.validate_scene("not json")

    def test_validator_limits_and_warns_about_narrow_frames(self):
        import scene_check
        sc, w = scene_check.validate_scene({"width": 1080, "height": 1920, "characters": [{"x": 100}, {"x": 1800}] + [{"x": 900}] * 10})
        self.assertLessEqual(len(sc["characters"]), 8)
        self.assertTrue(any("apart" in x for x in w))

    def test_every_recipe_is_clean_and_renders_in_every_shape(self):
        import scene_check
        for name in scene_check.RECIPES:
            sc, w = scene_check.validate_scene(scene_check.recipe(name))
            self.assertEqual(w, [], name)
            for sz in ((1920, 1080), (1080, 1920), (1080, 1080)):
                ET.fromstring(scene_kit.build_scene_svg(dict(sc, width=sz[0], height=sz[1]), 2.0))
        self.assertIn("treasure_discovery", scene_check.find_recipes("they find a treasure chest in the attic"))

    def test_object_from_svg_moves_origin_to_base_centre(self):
        import scene_check
        o = scene_check.object_from_svg('<svg viewBox="0 0 200 100"><rect width="200" height="100"/></svg>', height=300, id="logo")
        self.assertIn("translate(-300,-300) scale(3)", o["svg"])
        self.assertEqual(o["id"], "logo")
