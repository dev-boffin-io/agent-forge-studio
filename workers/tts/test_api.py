"""Run with:  python -m unittest test_api   (needs fastapi, httpx, ffmpeg; edge-tts is faked — no network)"""
import asyncio, shutil, subprocess, sys, tempfile, types, unittest
from pathlib import Path

import httpx

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


class FakeCommunicate:
    """Stands in for edge_tts.Communicate: writes a 1 s tone, can fail the first N calls."""
    calls = 0
    fail_first = 0

    def __init__(self, text, voice, **prosody):
        type(self).calls += 1
        self.n, self.voice = type(self).calls, voice
        if prosody.get("rate") == "bad":
            raise ValueError("Invalid rate")

    async def save(self, path):
        await asyncio.sleep(0.01)
        if self.n <= type(self).fail_first:
            raise ConnectionError("websocket dropped")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
                        "-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", str(path)], check=True)


fake = types.ModuleType("edge_tts")
fake.Communicate = FakeCommunicate
sys.modules["edge_tts"] = fake

import os
os.environ["YT_TTS_ENGINE"] = "edge"      # these tests fake edge-tts only; test_engines.py covers Kokoro routing

import main  # noqa: E402  (after the fake is installed)


def post(body):
    async def go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://t") as c:
            return await c.post("/synth", json=body)
    return asyncio.run(go())


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
class SynthTests(unittest.TestCase):
    def setUp(self):
        sys.modules["edge_tts"] = fake
        self.tmp = Path(tempfile.mkdtemp())
        main._out_dir = lambda: self.tmp
        main._RETRIES = 3
        FakeCommunicate.calls, FakeCommunicate.fail_first = 0, 0

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_mixed_language_text_is_merged_into_one_file(self):
        r = post({"text": "Welcome to the channel. আজ আমরা নতুন বিষয় নিয়ে কথা বলব। Thanks for watching."})
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual([s["lang"] for s in body["segments"]], ["en", "bn", "en"])
        self.assertAlmostEqual(body["duration"], 3.0, delta=0.4)
        self.assertEqual([p.suffix for p in self.tmp.iterdir()], [".mp3"])     # no .part / list leftovers

    def test_transient_edge_tts_failures_are_retried(self):
        FakeCommunicate.fail_first = 2
        orig = main.random.random
        main.random.random = lambda: 0.0
        real_sleep, main.asyncio.sleep = main.asyncio.sleep, lambda s: real_sleep(0)
        try:
            r = post({"text": "Hello there."})
        finally:
            main.asyncio.sleep = real_sleep
            main.random.random = orig
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(FakeCommunicate.calls, 3)

    def test_persistent_failure_reports_the_cause(self):
        FakeCommunicate.fail_first = 99
        real_sleep, main.asyncio.sleep = main.asyncio.sleep, lambda s: real_sleep(0)
        try:
            r = post({"text": "Hello there."})
        finally:
            main.asyncio.sleep = real_sleep
        self.assertEqual(r.status_code, 502)
        self.assertIn("ConnectionError", r.json()["detail"])
        self.assertIn("3 attempts", r.json()["detail"])

    def test_invalid_prosody_is_a_422_not_a_502(self):
        r = post({"text": "Hello", "rate": "fast"})
        self.assertEqual(r.status_code, 422)
        self.assertIn("rate", r.json()["detail"])

    def test_repeat_request_is_served_from_cache(self):
        a = post({"text": "Cache me."}).json()
        calls = FakeCommunicate.calls
        b = post({"text": "Cache me."}).json()
        self.assertFalse(a["cached"])
        self.assertTrue(b["cached"])
        self.assertEqual(FakeCommunicate.calls, calls)
        self.assertEqual(a["audio"], b["audio"])
        self.assertEqual(a["segments"], b["segments"])

    def test_identical_concurrent_requests_synthesise_once(self):
        async def go():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://t") as c:
                return await asyncio.gather(*(c.post("/synth", json={"text": "Same text."}) for _ in range(4)))
        rs = asyncio.run(go())
        self.assertTrue(all(r.status_code == 200 for r in rs), [r.text for r in rs])
        self.assertEqual(FakeCommunicate.calls, 1)
        self.assertEqual(sorted(r.json()["cached"] for r in rs), [False, True, True, True])

    def test_corrupt_cache_file_is_regenerated(self):
        a = post({"text": "Heal me."}).json()
        Path(a["audio"]).write_bytes(b"not an mp3")
        b = post({"text": "Heal me."}).json()
        self.assertFalse(b["cached"])
        self.assertGreater(b["duration"], 0.5)

    def test_explicit_out_is_overwritten_atomically(self):
        out = self.tmp / "sub" / "voice.mp3"
        r = post({"text": "Hello.", "out": str(out)})
        self.assertEqual(r.status_code, 200)
        self.assertEqual([p.name for p in out.parent.iterdir()], ["voice.mp3"])

    def test_health_does_not_block_while_merging(self):
        async def go():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://t") as c:
                synth = asyncio.create_task(c.post("/synth", json={"text": "One. আরেকটি বাক্য। Two."}))
                await asyncio.sleep(0.05)
                h = await c.get("/health")
                return h, await synth
        h, s = asyncio.run(go())
        self.assertEqual(h.json()["ok"], True)
        self.assertEqual(s.status_code, 200)


if __name__ == "__main__":
    unittest.main()
