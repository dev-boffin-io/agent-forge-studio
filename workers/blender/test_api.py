import os
import shutil
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

try:
    from fastapi.testclient import TestClient
    import main
except Exception as e:          # fastapi not installed in this environment
    TestClient = None
    _why = str(e)

from test_core import FAKE, SCENE


@unittest.skipIf(TestClient is None, "fastapi is not installed")
class BlenderApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.bin = self.tmp / "blender"
        self.bin.write_text(FAKE.format(py=sys.executable), encoding="utf-8")
        self.bin.chmod(self.bin.stat().st_mode | stat.S_IEXEC)
        self.env = mock.patch.dict(os.environ, {"YT_BLENDER_BIN": str(self.bin), "FAKE_LOG": str(self.tmp / "log"), "FAKE_MODE": "ok", "YT_BLENDER_PREVIEW": "0", "YT_BLENDER_AUTOLIMIT": "0"})
        self.env.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_health(self):
        body = self.client.get("/health").json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["version"], "4.2.0")

    def test_bad_request_is_rejected_immediately(self):
        r = self.client.post("/jobs", json={"out": str(self.tmp / "a.mp4")})
        self.assertEqual(r.status_code, 422)

    def test_job_runs_to_success(self):
        r = self.client.post("/jobs", json={"scene": SCENE, "out": str(self.tmp / "a.mp4"), "frameStart": 1, "frameEnd": 4, "fps": 24})
        self.assertEqual(r.status_code, 202, r.text)
        jid = r.json()["jobId"]
        deadline = time.time() + 30
        while time.time() < deadline:
            body = self.client.get(f"/jobs/{jid}").json()
            if body["status"] in ("succeeded", "failed"):
                break
            time.sleep(0.1)
        self.assertEqual(body["status"], "succeeded", body.get("error"))
        self.assertTrue(Path(body["result"]["out"]).is_file())


if __name__ == "__main__":
    unittest.main()
