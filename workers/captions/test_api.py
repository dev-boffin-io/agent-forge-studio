import json
import shutil
import tempfile
import time
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

import main


def wait_for(client, job_id, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        r = client.get(f"/jobs/{job_id}")
        if r.status_code != 200:
            return r
        body = r.json()
        if body["status"] in ("succeeded", "failed"):
            return r
        time.sleep(0.01)
    raise AssertionError("job did not finish")


class CaptionsApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.client = TestClient(main.app)
        self.old_binary = main._binary
        self.audio = self.tmp / "voice.mp3"
        self.audio.write_bytes(b"fake audio")

    def tearDown(self):
        main._binary = self.old_binary
        shutil.rmtree(self.tmp, ignore_errors=True)

    def fake_whisper(self):
        script = self.tmp / "whisper-fake"
        script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "a = sys.argv[1]\n"
            "out = sys.argv[sys.argv.index('--output_dir') + 1]\n"
            "stem = os.path.basename(a).rsplit('.', 1)[0]\n"
            "open(os.path.join(out, stem + '.srt'), 'w').write('1\\n00:00:00,000 --> 00:00:01,000\\nhello\\n')\n"
            "open(os.path.join(out, stem + '.vtt'), 'w').write('WEBVTT\\n\\n00:00:00.000 --> 00:00:01.000\\nhello\\n')\n"
            "json.dump({'text': 'hello', 'language': 'en', 'segments': [{'start': 0, 'end': 1, 'text': 'hello', 'words': [{'start': 0, 'end': 0.5, 'word': 'hello'}]}]}, open(os.path.join(out, stem + '.json'), 'w'))\n"
        )
        script.chmod(0o755)
        main._binary = lambda: str(script)
        return script

    def test_job_writes_real_caption_files(self):
        self.fake_whisper()
        out = self.tmp / "subs" / "demo"
        started = self.client.post("/jobs", json={
            "audio": str(self.audio), "out": str(out), "lang": "en", "wordTimestamps": True,
        })
        self.assertEqual(started.status_code, 202, started.text)
        job_id = started.json()["jobId"]
        done = wait_for(self.client, job_id)
        self.assertEqual(done.status_code, 200, done.text)
        body = done.json()
        self.assertEqual(body["status"], "succeeded", body.get("error"))
        result = body["result"]
        self.assertEqual(result["srt"], str(out.with_suffix(".srt")))
        self.assertTrue(Path(result["srt"]).is_file())
        self.assertTrue(Path(result["vtt"]).is_file())
        self.assertTrue(Path(result["json"]).is_file())
        data = json.loads(Path(result["json"]).read_text(encoding="utf-8"))
        self.assertEqual(data["segments"][0]["text"], "hello")
        self.assertEqual(data["segments"][0]["words"][0]["word"], "hello")
        self.assertFalse(data["stub"])

    def test_generate_sync_wrapper_returns_result(self):
        self.fake_whisper()
        r = self.client.post("/generate", json={"audio": str(self.audio), "lang": "en"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(r.json()["stub"])
        self.assertTrue(Path(r.json()["srt"]).is_file())

    def test_missing_whisper_fails_with_503(self):
        main._binary = lambda: None
        r = self.client.post("/generate", json={"audio": str(self.audio)})
        self.assertEqual(r.status_code, 503, r.text)
        self.assertIn("whisper CLI not found", r.text)

    def test_missing_audio_fails_with_422(self):
        self.fake_whisper()
        r = self.client.post("/generate", json={"audio": str(self.tmp / "nope.mp3")})
        self.assertEqual(r.status_code, 422, r.text)


if __name__ == "__main__":
    unittest.main()
