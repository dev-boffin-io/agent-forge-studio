import os
import tempfile
import unittest
from pathlib import Path

os.environ["YT_DESKTOP_REQUIRE_SHELL"] = "0"
os.environ["YT_DESKTOP_CONFIRM"] = "0"
os.environ["YT_DESKTOP_SETTLE"] = "0"
os.environ["AFS_DESKTOP_HOME"] = tempfile.mkdtemp()

from fastapi.testclient import TestClient

import core
import main
from test_core import FakeBackend


class DesktopApiTests(unittest.TestCase):
    def setUp(self):
        os.environ.pop("YT_DESKTOP_TOKEN", None)
        main.DESKTOP.backend = FakeBackend()
        main.DESKTOP.geo = None
        main.DESKTOP._log_dir = Path(tempfile.mkdtemp())
        main.DESKTOP.gate.resume()
        self.client = TestClient(main.app)
        self.shell = {"x-afs-shell": core.shell_key()}

    def test_health(self):
        j = self.client.get("/health").json()
        self.assertTrue(j["ok"])
        self.assertEqual(j["backend"], "fake")
        self.assertFalse(j["tokenRequired"])

    def test_screenshot_then_click(self):
        r = self.client.post("/screenshot", json={"maxSide": 960})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["width"], 960)
        self.assertTrue(r.json()["image"])
        r = self.client.post("/action", json={"action": "click", "x": 100, "y": 50})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(main.DESKTOP.backend.calls[-1], ("click", 200, 100, "left", 1))

    def test_click_before_screenshot_is_409(self):
        r = self.client.post("/action", json={"action": "click", "x": 1, "y": 1})
        self.assertEqual(r.status_code, 409)

    def test_hotkey_blocklist_is_403(self):
        r = self.client.post("/action", json={"action": "hotkey", "keys": ["ctrl", "alt", "esc"]})
        self.assertEqual(r.status_code, 403)

    def test_stop_blocks_until_shell_resumes(self):
        self.client.post("/screenshot", json={})
        self.assertTrue(self.client.post("/stop").json()["stopped"])
        self.assertEqual(self.client.post("/screenshot", json={}).status_code, 423)
        self.assertEqual(self.client.post("/action", json={"action": "wait", "seconds": 0}).status_code, 423)
        self.assertEqual(self.client.post("/shell/resume").status_code, 401)           # the agent side cannot resume
        self.assertEqual(self.client.post("/shell/resume", headers=self.shell).status_code, 200)
        self.assertEqual(self.client.post("/screenshot", json={}).status_code, 200)

    def test_shell_routes_need_the_key(self):
        for method, path in (("get", "/shell/pending"), ("post", "/shell/stop"), ("post", "/shell/grant")):
            r = getattr(self.client, method)(path, **({"json": {}} if method == "post" else {}))
            self.assertEqual(r.status_code, 401, path)
        bad = self.client.get("/shell/pending", headers={"x-afs-shell": "nope"})
        self.assertEqual(bad.status_code, 401)
        ok = self.client.get("/shell/pending", headers=self.shell)
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.json()["pending"], [])

    def test_token_is_enforced_when_set(self):
        os.environ["YT_DESKTOP_TOKEN"] = "s3cret"
        try:
            self.assertEqual(self.client.post("/screenshot", json={}).status_code, 401)
            self.assertEqual(self.client.post("/screenshot", json={}, headers={"x-afs-token": "wrong"}).status_code, 401)
            self.assertEqual(self.client.post("/screenshot", json={}, headers={"x-afs-token": "s3cret"}).status_code, 200)
            self.assertEqual(self.client.post("/stop").status_code, 401)
            self.assertTrue(self.client.get("/health").json()["tokenRequired"])
        finally:
            del os.environ["YT_DESKTOP_TOKEN"]


if __name__ == "__main__":
    unittest.main()
