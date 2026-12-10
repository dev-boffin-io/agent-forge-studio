import math
import unittest

import driver


class FakeDevice:
    def __init__(self, name, type_):
        self.name, self.type, self.use = name, type_, False


class FakePrefs:
    def __init__(self, supported, devices):
        self._supported, self._all, self._type = supported, devices, "NONE"
        self.devices = []

    @property
    def compute_device_type(self):
        return self._type

    @compute_device_type.setter
    def compute_device_type(self, v):
        if v != "NONE" and v not in self._supported:
            raise TypeError("enum not found")
        self._type = v

    def refresh_devices(self):
        self.devices = list(self._all)


class FakeBpy:
    def __init__(self, supported=(), devices=()):
        prefs = FakePrefs(supported, devices)
        addon = type("A", (), {"preferences": prefs})()
        self.context = type("C", (), {"preferences": type("P", (), {"addons": {"cycles": addon}})()})()
        self.prefs = prefs


class FakeScene:
    def __init__(self):
        self.cycles = type("Cy", (), {"device": "CPU"})()


class DeviceTests(unittest.TestCase):
    def test_gpu_backend_is_used_when_available(self):
        gpu = FakeDevice("RTX 4070", "OPTIX")
        cpu = FakeDevice("CPU", "CPU")
        bpy, sc, warn = FakeBpy({"OPTIX", "CUDA"}, [cpu, gpu]), FakeScene(), []
        info = driver.setup_device(bpy, sc, "auto", warn)
        self.assertEqual((info["device"], info["backend"], info["names"]), ("GPU", "OPTIX", ["RTX 4070"]))
        self.assertEqual(sc.cycles.device, "GPU")
        self.assertTrue(gpu.use)
        self.assertFalse(cpu.use)
        self.assertEqual(warn, [])

    def test_falls_through_to_next_backend(self):
        gpu = FakeDevice("Radeon", "HIP")
        bpy, sc = FakeBpy({"HIP"}, [FakeDevice("CPU", "CPU"), gpu]), FakeScene()
        self.assertEqual(driver.setup_device(bpy, sc, "auto", [])["backend"], "HIP")

    def test_cpu_when_no_gpu_and_warns_only_if_gpu_was_demanded(self):
        bpy = FakeBpy(set(), [FakeDevice("CPU", "CPU")])
        for want, warned in (("auto", False), ("gpu", True)):
            sc, warn = FakeScene(), []
            info = driver.setup_device(bpy, sc, want, warn)
            self.assertEqual(info["device"], "CPU")
            self.assertEqual(sc.cycles.device, "CPU")
            self.assertEqual(bool(warn), warned)

    def test_cpu_forced(self):
        bpy = FakeBpy({"CUDA"}, [FakeDevice("GPU", "CUDA")])
        sc = FakeScene()
        self.assertEqual(driver.setup_device(bpy, sc, "cpu", [])["device"], "CPU")


class HelperTests(unittest.TestCase):
    def test_colors(self):
        self.assertEqual(driver.parse_color("#fff")[:3], (1.0, 1.0, 1.0))
        self.assertAlmostEqual(driver.parse_color("#808080")[0], 0.2158, places=3)   # sRGB -> linear
        self.assertEqual(driver.parse_color("nonsense"), (0.8, 0.8, 0.8, 1.0))
        self.assertEqual(driver.parse_color([0, 0, 0])[3], 1.0)

    def test_samples_and_resolution_follow_the_device(self):
        self.assertEqual(driver.pick_samples({"quality": "balanced"}, True), 96)
        self.assertEqual(driver.pick_samples({"quality": "balanced"}, False), 32)
        self.assertEqual(driver.pick_samples({"samples": 7}, True), 7)
        self.assertEqual(driver.pick_resolution({}, True), (1920, 1080))
        self.assertEqual(driver.pick_resolution({}, False), (1280, 720))
        self.assertEqual(driver.pick_resolution({"quality": "high"}, False), (1920, 1080))
        self.assertEqual(driver.pick_resolution({"width": 1000}, True), (1000, 562))
        self.assertEqual(driver.pick_resolution({"width": 640, "height": 480}, False), (640, 480))

    def test_time_budget_lowers_and_caps_samples(self):
        # 10 frames left, 10 s left, last frame took 4 s at 64 samples -> must drop a lot
        low = driver.next_samples(64, 64, 4.0, 10.0, 10)
        self.assertLess(low, 64)
        self.assertGreaterEqual(low, 8)                       # floor = base // 8
        # plenty of time -> never above the requested base
        self.assertEqual(driver.next_samples(64, 32, 1.0, 10000.0, 10), 64)
        # out of time -> floor
        self.assertEqual(driver.next_samples(64, 64, 4.0, 0.0, 10), 8)
        self.assertEqual(driver.next_samples(2, 2, 1.0, 0.0, 3), 4)

    def test_orbit_keys_cover_a_full_turn(self):
        keys = driver.orbit_keys({"center": [0, 0, 1], "radius": 5, "height": 2, "step": 10}, 1, 101)
        self.assertEqual(keys[0]["frame"], 1)
        self.assertEqual(keys[-1]["frame"], 101)
        x0, y0, z0 = keys[0]["location"]
        self.assertAlmostEqual((x0, y0, z0), (5.0, 0.0, 3.0), places=6)
        x1, y1, _ = keys[-1]["location"]
        self.assertAlmostEqual(math.hypot(x1, y1), 5.0, places=6)
        self.assertAlmostEqual(x1, 5.0, places=6)
        self.assertTrue(all(abs(math.hypot(k["location"][0], k["location"][1]) - 5) < 1e-6 for k in keys))


class SmokeTests(unittest.TestCase):
    """Runs the whole driver against a mocked `bpy`: catches typos / bad control flow that only show up inside Blender."""

    def _bpy(self):
        from types import SimpleNamespace as NS
        from unittest import mock
        scene = NS(
            frame_start=1, frame_end=1, frame_step=1, camera=None, world=None, objects=[],
            collection=mock.MagicMock(),
            render=NS(fps=24, fps_base=1.0, resolution_x=0, resolution_y=0, resolution_percentage=100, engine="", threads_mode="", threads=0,
                      use_persistent_data=False, film_transparent=False, use_motion_blur=False, filepath="",
                      image_settings=NS(file_format="", color_mode="")),
            cycles=NS(device="CPU", samples=0), eevee=NS(taa_render_samples=0),
            view_settings=NS(view_transform=""), frame_set=lambda f: None)
        bpy = mock.MagicMock()
        bpy.context.scene = scene
        bpy.context.preferences.addons = {"cycles": mock.MagicMock(preferences=mock.MagicMock(devices=[]))}
        bpy.app.handlers = NS(render_pre=[], render_post=[])
        bpy.app.version_string = "4.2.0"
        return bpy, scene

    def _run(self, cfg):
        import json, sys, tempfile, os
        from unittest import mock
        bpy, scene = self._bpy()
        tmp = tempfile.mkdtemp()
        cfg = {"report": os.path.join(tmp, "r.json"), "framesDir": tmp, "stillBase": os.path.join(tmp, "still"), "imageFormat": "png", **cfg}
        with mock.patch.dict(sys.modules, {"bpy": bpy}):
            driver.run(cfg)
        with open(cfg["report"]) as fh:
            return json.load(fh), scene, bpy

    SCENE = {"background": {"color": "#102030", "strength": 0.5}, "ground": {"color": "#223"},
             "objects": [{"type": "sphere", "name": "orb", "color": "#f80", "emission": "#f80", "animate": [{"frame": 1, "location": [0, 0, 1]}, {"frame": 9, "location": [1, 0, 1]}]},
                         {"type": "text", "text": "hi"}, {"type": "torus"}],
             "lights": [{"type": "area", "location": [1, 2, 3], "lookAt": [0, 0, 0]}],
             "camera": {"orbit": {"radius": 6}, "dof": {"fstop": 2, "focusObject": "orb"}, "lookAtObject": "orb"}}

    def test_cpu_animation_profile(self):
        rep, scene, bpy = self._run({"mode": "video", "scene": self.SCENE, "frameStart": 1, "frameEnd": 9, "fps": 12, "quality": "draft", "budgetSeconds": 60})
        self.assertEqual(rep["device"], "CPU")
        self.assertEqual((rep["frames"], rep["fps"], rep["engine"]), (9, 12, "cycles"))
        self.assertEqual((scene.render.resolution_x, scene.render.resolution_y), (1280, 720))
        self.assertEqual(rep["samples"], 12)
        self.assertEqual(scene.render.engine, "CYCLES")
        self.assertFalse(scene.render.use_persistent_data)
        bpy.ops.render.render.assert_called_once()
        self.assertEqual(len(bpy.app.handlers.render_post), 1)

    def test_still_and_script_and_budget_callback(self):
        rep, scene, bpy = self._run({"mode": "still", "scriptSource": "scene.frame_end = scene.frame_end\nbpy.ops.mesh.primitive_cube_add()", "scene": {"camera": {"location": [1, 1, 1]}}, "width": 640, "height": 360})
        self.assertEqual(rep["frames"], 1)
        self.assertEqual((scene.render.resolution_x, scene.render.resolution_y), (640, 360))
        bpy.ops.render.render.assert_called_once_with(write_still=True)
        # the time-budget handler lowers samples when frames are slow
        _, scene2, bpy2 = self._run({"mode": "video", "scene": {"camera": {}}, "frameStart": 1, "frameEnd": 4, "samples": 64, "budgetSeconds": 0.1})
        post = bpy2.app.handlers.render_post[0]
        pre = bpy2.app.handlers.render_pre[0]
        pre(); import time; time.sleep(0.05); post()
        self.assertLess(scene2.cycles.samples, 64)

    def test_missing_camera_is_a_clear_error(self):
        with self.assertRaises(RuntimeError) as cm:
            self._run({"mode": "video", "scriptSource": "pass"})
        self.assertIn("no camera", str(cm.exception))


if __name__ == "__main__":
    unittest.main()
