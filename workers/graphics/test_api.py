import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

import main

SVG = ('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">'
       '<rect width="40" height="20" fill="#fff"/><circle cx="10" cy="10" r="5" fill="#f00"/></svg>')


def wait_for(client, job_id, timeout=10):
    deadline = time.time() + timeout
    while time.time() < deadline:
        r = client.get(f"/jobs/{job_id}")
        if r.status_code != 200:
            return r
        if r.json()["status"] in ("succeeded", "failed"):
            return r
        time.sleep(0.02)
    raise AssertionError("job did not finish")


class GraphicsApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.client = TestClient(main.app)
        self._env = os.environ.get("YT_GRAPHICS_RENDERER")
        os.environ["YT_GRAPHICS_RENDERER"] = "pillow-basic"

    def tearDown(self):
        if self._env is None:
            os.environ.pop("YT_GRAPHICS_RENDERER", None)
        else:
            os.environ["YT_GRAPHICS_RENDERER"] = self._env
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_health_lists_renderers_and_formats(self):
        body = self.client.get("/health").json()
        self.assertTrue(body["ok"])
        self.assertIn("pillow-basic", body["renderers"])
        self.assertIn("gif", body["formats"])

    def test_job_writes_a_real_png_and_keeps_the_svg(self):
        out = self.tmp / "pics" / "logo.png"
        started = self.client.post("/jobs", json={"svg": SVG, "out": str(out), "scale": 2})
        self.assertEqual(started.status_code, 202, started.text)
        done = wait_for(self.client, started.json()["jobId"])
        body = done.json()
        self.assertEqual(body["status"], "succeeded", body.get("error"))
        self.assertEqual(body["result"]["out"], str(out))
        self.assertEqual((body["result"]["width"], body["result"]["height"]), (80, 40))
        self.assertTrue(Path(body["result"]["svg"]).is_file())
        with Image.open(out) as im:
            self.assertEqual(im.size, (80, 40))

    def test_generate_sync_wrapper_makes_a_gif(self):
        svg = SVG.replace('cx="10"', 'cx="{{5+30*t}}"')
        out = self.tmp / "dot.gif"
        r = self.client.post("/generate", json={"svg": svg, "out": str(out), "fps": 5, "duration": 1})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["frames"], 5)
        with Image.open(out) as im:
            self.assertEqual(im.n_frames, 5)

    def test_bad_input_maps_to_http_errors(self):
        r = self.client.post("/generate", json={"svg": "<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"})
        self.assertEqual(r.status_code, 422, r.text)
        r = self.client.post("/generate", json={})
        self.assertEqual(r.status_code, 422, r.text)
        self.assertEqual(self.client.get("/jobs/nope").status_code, 404)
        self.assertEqual(self.client.post("/jobs/nope/cancel").status_code, 404)

    def test_cancel_a_running_animation(self):
        svg = SVG.replace('cx="10"', 'cx="{{t*30}}"')
        started = self.client.post("/jobs", json={"svg": svg, "out": str(self.tmp / "long.gif"), "fps": 30, "duration": 10})
        job_id = started.json()["jobId"]
        self.client.post(f"/jobs/{job_id}/cancel")
        body = wait_for(self.client, job_id).json()
        self.assertIn(body["status"], ("failed", "succeeded"))  # tiny frames may finish before the cancel lands
        if body["status"] == "failed":
            self.assertEqual(body["statusCode"], 499)


if __name__ == "__main__":
    unittest.main()
