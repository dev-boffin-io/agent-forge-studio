import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path

os.environ["YT_DESKTOP_SETTLE"] = "0"
import core  # noqa: E402
from PIL import Image  # noqa: E402


class FakeBackend(core.Backend):
    name = "fake"

    def __init__(self, size=(1920, 1080), title=""):
        self.size, self.title, self.calls = size, title, []

    def screen(self): return (0, 0, *self.size)
    def grab(self): return Image.new("RGB", self.size, (30, 60, 90))
    def click(self, x, y, button="left", clicks=1): self.calls.append(("click", x, y, button, clicks))
    def move(self, x, y): self.calls.append(("move", x, y))
    def drag(self, x1, y1, x2, y2): self.calls.append(("drag", x1, y1, x2, y2))
    def scroll(self, amount, x=None, y=None): self.calls.append(("scroll", amount, x, y))
    def write(self, text, should_stop): self.calls.append(("write", text))
    def press(self, keys): self.calls.append(("press", tuple(keys)))
    def hotkey(self, keys): self.calls.append(("hotkey", tuple(keys)))
    def window_title(self): return self.title


def make(confirm=False, require_shell=False, **kw):
    tmp = Path(tempfile.mkdtemp())
    gate = core.Gate(require_shell=require_shell, confirm=confirm, timeout=kw.pop("timeout", 3))
    return core.Desktop(FakeBackend(**kw), gate, log_dir=tmp), tmp


class GeometryTests(unittest.TestCase):
    def test_fit_size_keeps_aspect_and_never_upscales(self):
        self.assertEqual(core.fit_size(1920, 1080, 1280), (1280, 720))
        self.assertEqual(core.fit_size(800, 600, 1280), (800, 600))

    def test_to_screen_scales_back(self):
        g = core.Geometry(1920, 1080, 1280, 720)
        self.assertEqual(g.to_screen(640, 360), (960, 540))
        self.assertEqual(g.to_screen(1280, 720), (1919, 1079))       # clamped inside the screen

    def test_to_screen_rejects_outside(self):
        with self.assertRaises(core.DesktopError) as cm:
            core.Geometry(1920, 1080, 1280, 720).to_screen(1300, 10)
        self.assertEqual(cm.exception.status_code, 422)

    def test_secondary_monitor_offset(self):
        g = core.Geometry(1000, 500, 1000, 500, left=-1000, top=0)
        self.assertEqual(g.to_screen(10, 20), (-990, 20))


class ValidationTests(unittest.TestCase):
    geo = core.Geometry(1920, 1080, 1280, 720)

    def v(self, raw, geo="default"):
        return core.validate_action(raw, self.geo if geo == "default" else geo)

    def test_needs_screenshot_for_coordinates(self):
        with self.assertRaises(core.DesktopError) as cm:
            self.v({"action": "click", "x": 1, "y": 1}, geo=None)
        self.assertEqual(cm.exception.status_code, 409)
        self.assertEqual(self.v({"action": "type", "text": "hi"}, geo=None)["text"], "hi")   # typing does not need one

    def test_aliases_and_bounds(self):
        self.assertEqual(self.v({"action": "left_click", "x": 5, "y": 5})["action"], "click")
        with self.assertRaises(core.DesktopError):
            self.v({"action": "click", "x": 5000, "y": 5})
        with self.assertRaises(core.DesktopError):
            self.v({"action": "click", "x": "a", "y": 5})
        with self.assertRaises(core.DesktopError):
            self.v({"action": "teleport"})

    def test_hotkey_forms_and_blocklist(self):
        self.assertEqual(self.v({"action": "hotkey", "keys": "Control+S"})["keys"], ["ctrl", "s"])
        for combo in (["ctrl", "alt", "esc"], "win+l", ["control", "alt", "del"]):
            with self.assertRaises(core.DesktopError) as cm:
                self.v({"action": "hotkey", "keys": combo})
            self.assertEqual(cm.exception.status_code, 403)

    def test_extra_blocked_from_env(self):
        os.environ["YT_DESKTOP_BLOCK_KEYS"] = "alt+f4"
        try:
            with self.assertRaises(core.DesktopError):
                self.v({"action": "hotkey", "keys": ["alt", "f4"]})
        finally:
            del os.environ["YT_DESKTOP_BLOCK_KEYS"]

    def test_type_limits_and_scroll_clamp(self):
        with self.assertRaises(core.DesktopError):
            self.v({"action": "type", "text": "x" * (core.MAX_TYPE_CHARS + 1)})
        self.assertEqual(self.v({"action": "scroll", "amount": -999})["amount"], -50)
        with self.assertRaises(core.DesktopError):
            self.v({"action": "scroll", "amount": 0})
        self.assertEqual(self.v({"action": "wait", "seconds": 99})["seconds"], 10.0)


class ScreenshotTests(unittest.TestCase):
    def test_downscale_and_inline(self):
        d, _ = make()
        r = d.screenshot(max_side=960)
        self.assertEqual((r["width"], r["height"]), (960, 540))
        self.assertEqual((r["screenWidth"], r["screenHeight"]), (1920, 1080))
        self.assertAlmostEqual(r["scale"], 2.0)
        self.assertTrue(r["image"])

    def test_writes_file(self):
        d, tmp = make()
        r = d.screenshot(out=str(tmp / "s" / "a.png"), inline=False)
        self.assertNotIn("image", r)
        self.assertTrue(Path(r["path"]).is_file())
        with Image.open(r["path"]) as im:
            self.assertEqual(im.size, (r["width"], r["height"]))


class ActionTests(unittest.TestCase):
    def test_click_is_mapped_through_the_scale(self):
        d, _ = make()
        d.screenshot(max_side=960)                                    # shot is half size
        d.act({"action": "click", "x": 100, "y": 50})
        self.assertEqual(d.backend.calls[-1], ("click", 200, 100, "left", 1))
        d.act({"action": "double_click", "x": 10, "y": 10})
        self.assertEqual(d.backend.calls[-1], ("click", 20, 20, "left", 2))
        d.act({"action": "right_click", "x": 10, "y": 10})
        self.assertEqual(d.backend.calls[-1][3], "right")

    def test_screen_change_invalidates_screenshot(self):
        d, _ = make()
        d.screenshot()
        d.backend.size = (1280, 720)
        with self.assertRaises(core.DesktopError) as cm:
            d.act({"action": "click", "x": 5, "y": 5})
        self.assertEqual(cm.exception.status_code, 409)

    def test_type_never_logs_the_text(self):
        d, tmp = make()
        d.act({"action": "type", "text": "super secret"})
        line = (tmp / "actions.jsonl").read_text(encoding="utf-8")
        self.assertNotIn("secret", line)
        self.assertEqual(json.loads(line)["chars"], 12)

    def test_refuses_typing_into_sign_in_window(self):
        d, _ = make(title="Sign in - Google Accounts")
        with self.assertRaises(core.DesktopError) as cm:
            d.act({"action": "type", "text": "hunter2"})
        self.assertEqual(cm.exception.status_code, 403)
        self.assertFalse(d.backend.calls)
        d2, _ = make(title="Untitled - Notepad")
        d2.act({"action": "type", "text": "hello"})
        self.assertEqual(d2.backend.calls[-1], ("write", "hello"))

    def test_bengali_title_and_uac(self):
        for t in ("পাসওয়ার্ড দিন", "User Account Control"):
            d, _ = make(title=t)
            with self.assertRaises(core.DesktopError):
                d.act({"action": "type", "text": "x"})


class GateTests(unittest.TestCase):
    def test_requires_shell(self):
        d, _ = make(require_shell=True)
        with self.assertRaises(core.DesktopError) as cm:
            d.screenshot()
        self.assertEqual(cm.exception.status_code, 409)
        d.gate.touch_shell()
        d.screenshot()

    def _answer(self, gate, decision, grantable_check=None):
        def run():
            for _ in range(200):
                snap = gate.snapshot()
                if snap["pending"]:
                    if grantable_check:
                        grantable_check(snap["pending"][0])
                    gate.decide(snap["pending"][0]["id"], decision)
                    return
                time.sleep(0.01)
        t = threading.Thread(target=run)
        t.start()
        return t

    def test_allow_and_deny(self):
        d, _ = make(confirm=True)
        d.screenshot()
        t = self._answer(d.gate, "allow")
        d.act({"action": "click", "x": 5, "y": 5})
        t.join()
        self.assertEqual(len(d.backend.calls), 1)
        t = self._answer(d.gate, "deny")
        with self.assertRaises(core.DesktopError) as cm:
            d.act({"action": "click", "x": 5, "y": 5})
        t.join()
        self.assertEqual(cm.exception.status_code, 403)
        self.assertEqual(len(d.backend.calls), 1)

    def test_pending_shows_typed_text_to_the_person(self):
        d, _ = make(confirm=True)
        seen = {}
        t = self._answer(d.gate, "allow", lambda p: seen.update(p))
        d.act({"action": "type", "text": "hello"})
        t.join()
        self.assertEqual(seen["text"], "hello")
        self.assertFalse(seen["grantable"])

    def test_grant_covers_mouse_but_never_typing(self):
        d, _ = make(confirm=True)
        d.screenshot()
        granted = d.gate.grant(["click", "type", "hotkey"], 60)
        self.assertEqual(set(granted), {"click"})                    # type / hotkey can never be granted
        d.act({"action": "click", "x": 5, "y": 5})                   # no dialog needed
        self.assertEqual(len(d.backend.calls), 1)
        t = self._answer(d.gate, "deny")
        with self.assertRaises(core.DesktopError):
            d.act({"action": "type", "text": "x"})
        t.join()

    def test_grant_is_capped(self):
        d, _ = make(confirm=True)
        self.assertLessEqual(max(d.gate.grant(["click"], 99999).values()), core.MAX_GRANT_SECONDS)

    def test_timeout(self):
        d, _ = make(confirm=True, timeout=0.2)
        d.screenshot()
        with self.assertRaises(core.DesktopError) as cm:
            d.act({"action": "click", "x": 5, "y": 5})
        self.assertEqual(cm.exception.status_code, 408)
        self.assertFalse(d.backend.calls)

    def test_kill_switch_cancels_pending_and_blocks_until_resume(self):
        d, _ = make(confirm=True, timeout=5)
        d.screenshot()
        errors = []

        def agent():
            try:
                d.act({"action": "click", "x": 5, "y": 5})
            except core.DesktopError as e:
                errors.append(e)
        t = threading.Thread(target=agent)
        t.start()
        for _ in range(200):
            if d.gate.snapshot()["pending"]:
                break
            time.sleep(0.01)
        d.gate.stop()
        t.join(3)
        self.assertEqual(errors[0].status_code, 423)
        self.assertFalse(d.backend.calls)
        for fn in (lambda: d.screenshot(), lambda: d.act({"action": "wait", "seconds": 0})):
            with self.assertRaises(core.DesktopError) as cm:
                fn()
            self.assertEqual(cm.exception.status_code, 423)
        d.gate.resume()
        d.screenshot()

    def test_stop_clears_grants(self):
        d, _ = make(confirm=True)
        d.gate.grant(["click"], 60)
        d.gate.stop()
        self.assertEqual(d.gate.snapshot()["grants"], {})

    def test_shell_vanishing_aborts_the_wait(self):
        d, _ = make(confirm=True, require_shell=True, timeout=30)
        d.gate.touch_shell()
        d.screenshot()
        core.SHELL_STALE, old = 0.3, core.SHELL_STALE
        try:
            with self.assertRaises(core.DesktopError) as cm:
                d.act({"action": "click", "x": 5, "y": 5})
            self.assertEqual(cm.exception.status_code, 409)
        finally:
            core.SHELL_STALE = old

    def test_agent_active_flag(self):
        d, _ = make()
        self.assertFalse(d.gate.snapshot()["agentActive"])
        d.screenshot()
        self.assertTrue(d.gate.snapshot()["agentActive"])


class SecretTests(unittest.TestCase):
    def test_shell_key_is_stable(self):
        os.environ["AFS_DESKTOP_HOME"] = tempfile.mkdtemp()
        try:
            a = core.shell_key()
            self.assertGreaterEqual(len(a), 32)
            self.assertEqual(a, core.shell_key())
        finally:
            del os.environ["AFS_DESKTOP_HOME"]


if __name__ == "__main__":
    unittest.main()
