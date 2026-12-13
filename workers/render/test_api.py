"""Run with:  python -m unittest test_api   (needs fastapi, httpx, ffmpeg; see workers/requirements.txt)"""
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

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
    def test_plan_then_render_the_edited_cuts_with_progress_and_cache(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            clip, voice = tmp / "c.mp4", tmp / "v.mp3"
            ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=12", "-pix_fmt", "yuv420p", str(clip))
            ff("-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-c:a", "libmp3lame", str(voice))
            planned = self.client.post("/plan", json={"shots": [{"file": str(clip)}], "audio": str(voice)})
            self.assertEqual(planned.status_code, 200, planned.text)
            cuts = [{"file": c["file"], "start": c["start"], "dur": c["dur"]} for c in planned.json()["cuts"]]
            cuts[0]["dur"] = max(1.0, cuts[0]["dur"] - 0.5)              # the "edit"
            body = {"cuts": cuts, "audio": str(voice), "resolution": 240}
            ids = []
            for name in ("one.mp4", "two.mp4"):
                started = self.client.post("/jobs", json={**body, "out": str(tmp / name)})
                self.assertEqual(started.status_code, 202, started.text)
                job_id = started.json()["jobId"]
                deadline = time.time() + 60
                while time.time() < deadline:
                    job = self.client.get(f"/jobs/{job_id}").json()
                    if job["status"] in ("succeeded", "failed"):
                        break
                    time.sleep(0.05)
                self.assertEqual(job["status"], "succeeded", job.get("error"))
                self.assertEqual(job["stage"], "done")
                ids.append(job["result"])
            self.assertEqual(ids[1]["cached"], ids[1]["segments"])        # unchanged timeline: nothing re-encoded
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_plan_without_playable_shots_is_400(self):
        r = self.client.post("/plan", json={"shots": [{"file": "/nope.mp4"}]})
        self.assertEqual(r.status_code, 400)

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
    def test_frame_returns_a_jpeg_thumbnail(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            clip = tmp / "c.mp4"
            ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=4", "-pix_fmt", "yuv420p", str(clip))
            r = self.client.get("/frame", params={"path": str(clip), "at": 1, "w": 160})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.headers["content-type"], "image/jpeg")
            self.assertTrue(r.content.startswith(b"\xff\xd8"))
            self.assertEqual(self.client.get("/frame", params={"path": str(tmp / "gone.mp4")}).status_code, 404)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_cancel_endpoint(self):
        self.assertEqual(self.client.post("/jobs/unknown/cancel").status_code, 404)
        gate = threading.Event()
        original = main.core.render

        def slow_render(shots, audio, out, **kwargs):
            cancelled = kwargs["cancel"]
            while not gate.is_set() and not cancelled():
                time.sleep(0.01)
            raise main.core.RenderError("cancelled", 499)

        main.core.render = slow_render
        try:
            job_id = self.client.post("/jobs", json={"shots": []}).json()["jobId"]
            time.sleep(0.1)
            self.assertEqual(self.client.post(f"/jobs/{job_id}/cancel").status_code, 200)
            deadline = time.time() + 5
            while time.time() < deadline:
                job = self.client.get(f"/jobs/{job_id}").json()
                if job["status"] == "failed":
                    break
                time.sleep(0.02)
            self.assertEqual((job["status"], job["error"], job["statusCode"]), ("failed", "cancelled", 499))
        finally:
            gate.set()
            main.core.render = original


if __name__ == "__main__":
    unittest.main()
