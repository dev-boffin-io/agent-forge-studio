"""Run with:  python -m unittest test_api   (needs fastapi, httpx, ffmpeg)"""
import subprocess, shutil, tempfile, threading, time, unittest
from pathlib import Path

from fastapi.testclient import TestClient

import main

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def ff(*args):
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=True)


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)

    def test_thumbnail_wraps_long_title_and_gets_unique_paths(self):
        body = {"title": "An extraordinarily long video title that must wrap onto several lines safely"}
        a = self.client.post("/thumbnail", json=body).json()["thumbnail"]
        b = self.client.post("/thumbnail", json=body).json()["thumbnail"]
        self.assertNotEqual(a, b)
        from PIL import Image
        self.assertEqual(Image.open(a).size, (1280, 720))

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
    def test_concurrent_renders_do_not_share_an_output_file(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            clip, voice = tmp / "c.mp4", tmp / "v.mp3"
            ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=6", "-pix_fmt", "yuv420p", str(clip))
            ff("-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-c:a", "libmp3lame", str(voice))
            body = {"shots": [{"file": str(clip)}], "audio": str(voice), "resolution": 240}
            results = []

            def go():
                results.append(TestClient(main.app).post("/render", json=body))
            threads = [threading.Thread(target=go) for _ in range(3)]
            [t.start() for t in threads]; [t.join() for t in threads]
            self.assertTrue(all(r.status_code == 200 for r in results), [r.text for r in results])
            self.assertEqual(len({r.json()["video"] for r in results}), 3)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_missing_audio_returns_400(self):
        r = self.client.post("/render", json={"shots": [], "audio": "/nope.mp3"})
        self.assertEqual(r.status_code, 400)

    def test_job_start_status_and_sync_wrapper(self):
        tmp = Path(tempfile.mkdtemp())
        original = main.core.render

        def fake_render(shots, audio, out, **kwargs):
            Path(out).parent.mkdir(parents=True, exist_ok=True)
            Path(out).write_bytes(b"fake")
            return {"video": out, "duration": 1, "stub": False}

        main.core.render = fake_render
        try:
            out = tmp / "job.mp4"
            started = self.client.post("/jobs", json={"shots": [], "audio": "/nope.mp3", "out": str(out)})
            self.assertEqual(started.status_code, 202, started.text)
            job_id = started.json()["jobId"]
            deadline = time.time() + 5
            while time.time() < deadline:
                polled = self.client.get(f"/jobs/{job_id}")
                body = polled.json()
                if body["status"] in ("succeeded", "failed"):
                    break
                time.sleep(0.01)
            self.assertEqual(body["status"], "succeeded", body.get("error"))
            self.assertEqual(body["result"]["video"], str(out))
            self.assertTrue(out.is_file())
            sync_out = tmp / "sync.mp4"
            sync = self.client.post("/render", json={"shots": [], "audio": "/nope.mp3", "out": str(sync_out)})
            self.assertEqual(sync.status_code, 200, sync.text)
            self.assertEqual(sync.json()["video"], str(sync_out))
        finally:
            main.core.render = original
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
