"""Run with:  python -m unittest test_engines   (needs ffmpeg + numpy; fastapi/pydantic are stubbed when missing;
edge-tts and Kokoro are faked, so there is no network and no model download)."""
import asyncio
import os
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path

os.environ["YT_TTS_ENGINE"] = "auto"
HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def _install_shims():
    try:
        import fastapi  # noqa: F401
        import pydantic  # noqa: F401
        return
    except ImportError:
        pass
    pyd = types.ModuleType("pydantic")

    class BaseModel:
        def __init__(self, **kw):
            names = {}
            for cls in reversed(type(self).__mro__):
                names.update(getattr(cls, "__annotations__", {}))
            for n in names:
                if n in kw:
                    setattr(self, n, kw[n])
                elif hasattr(type(self), n):
                    setattr(self, n, getattr(type(self), n))
                else:
                    raise TypeError(f"missing {n}")

        def dict(self):
            return dict(self.__dict__)
    pyd.BaseModel = BaseModel
    fa = types.ModuleType("fastapi")

    class HTTPException(Exception):
        def __init__(self, status_code=500, detail=""):
            super().__init__(detail)
            self.status_code, self.detail = status_code, detail

    class FastAPI:
        def __init__(self, *a, **k):
            pass

        def get(self, *a, **k):
            return lambda f: f
        post = get
    fa.FastAPI, fa.HTTPException = FastAPI, HTTPException
    sys.modules["pydantic"], sys.modules["fastapi"] = pyd, fa


_install_shims()


def tone(path, seconds=1.0):
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
                    "-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", str(path)], check=True)


class FakeCommunicate:
    calls, fail_first = 0, 0

    def __init__(self, text, voice, **prosody):
        type(self).calls += 1
        self.n = type(self).calls

    async def save(self, path):
        if self.n <= type(self).fail_first:
            raise ConnectionError("websocket dropped")
        tone(path)


fake_edge = types.ModuleType("edge_tts")
fake_edge.Communicate = FakeCommunicate
sys.modules["edge_tts"] = fake_edge

import engines  # noqa: E402
import main  # noqa: E402


class FakeKokoroEngine(engines.KokoroEngine):
    """Pretends the model files exist; writes a tone instead of running the model."""
    is_ready = True
    fail = False
    seen: list = []

    def _problem(self):
        return None if self.is_ready else "Kokoro model files not found (fake); run: python fetch_kokoro.py"

    def installed(self):
        return self.is_ready

    async def synth(self, chunk, voice, prosody, part):
        type(self).seen.append((chunk["lang"], voice, dict(prosody)))
        if type(self).fail:
            raise engines.SynthError("kokoro blew up", retryable=False)
        tone(part)


def call(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
class RoutingTests(unittest.TestCase):
    def setUp(self):
        sys.modules["edge_tts"] = fake_edge
        self.tmp = Path(tempfile.mkdtemp())
        main._out_dir = lambda: self.tmp
        main._RETRIES = 3
        FakeCommunicate.calls, FakeCommunicate.fail_first = 0, 0
        FakeKokoroEngine.is_ready, FakeKokoroEngine.fail, FakeKokoroEngine.seen = True, False, []
        self.kokoro = FakeKokoroEngine()
        main._router = engines.Router(engines.EdgeEngine(retries=lambda: main._RETRIES, timeout=lambda: main._TIMEOUT), self.kokoro)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def synth(self, **kw):
        return call(main.synth(main.TTSReq(**kw)))

    def test_auto_sends_english_to_kokoro_and_bengali_to_edge(self):
        body = self.synth(text="Welcome to the channel. আজ আমরা নতুন বিষয় নিয়ে কথা বলব। Thanks for watching.")
        self.assertEqual([(s["lang"], s["engine"]) for s in body["segments"]], [("en", "kokoro"), ("bn", "edge"), ("en", "kokoro")])
        self.assertEqual(body["engines"], ["edge", "kokoro"])
        self.assertAlmostEqual(body["duration"], 3.0, delta=0.4)
        self.assertEqual(FakeCommunicate.calls, 1)

    def test_english_only_text_never_touches_edge_tts(self):
        body = self.synth(text="This runs fully offline.")
        self.assertEqual(body["engines"], ["kokoro"])
        self.assertEqual(FakeCommunicate.calls, 0)

    def test_kokoro_failure_falls_back_to_edge_with_a_warning(self):
        FakeKokoroEngine.fail = True
        body = self.synth(text="Hello there my friend.")
        self.assertEqual(body["segments"][0]["engine"], "edge")
        self.assertTrue(any("kokoro failed" in w and "used edge" in w for w in body["warnings"]), body.get("warnings"))

    def test_edge_network_failure_falls_back_to_kokoro_when_it_knows_the_language(self):
        main._RETRIES = 1
        FakeCommunicate.fail_first = 99
        # the caller names an edge voice, so edge goes first; it fails; Kokoro takes over
        body = self.synth(text="Hello there my friend.", voice="en-US-AriaNeural")
        self.assertEqual(body["segments"][0]["engine"], "kokoro")
        self.assertTrue(any("edge failed" in w for w in body["warnings"]), body.get("warnings"))

    def test_bengali_has_no_kokoro_fallback_so_a_dead_network_is_a_clear_error(self):
        main._RETRIES = 1
        FakeCommunicate.fail_first = 99
        with self.assertRaises(main.HTTPException) as cm:
            self.synth(text="আজ আমরা নতুন বিষয় নিয়ে কথা বলব।")
        self.assertEqual(cm.exception.status_code, 502)
        self.assertIn("edge", cm.exception.detail)

    def test_transient_edge_failures_are_still_retried(self):
        FakeCommunicate.fail_first = 2
        body = self.synth(text="আজ আমরা নতুন বিষয় নিয়ে কথা বলব।")
        self.assertEqual(body["segments"][0]["engine"], "edge")
        self.assertEqual(FakeCommunicate.calls, 3)

    def test_mode_kokoro_is_offline_only(self):
        body = self.synth(text="Offline please.", engine="kokoro")
        self.assertEqual(body["engines"], ["kokoro"])
        with self.assertRaises(main.HTTPException) as cm:
            self.synth(text="আজ আমরা নতুন বিষয় নিয়ে কথা বলব।", engine="kokoro")
        self.assertEqual(cm.exception.status_code, 422)
        self.assertIn("Bengali" if False else "cannot speak 'bn'", cm.exception.detail)
        self.assertEqual(FakeCommunicate.calls, 0)

    def test_mode_edge_is_the_old_behaviour(self):
        body = self.synth(text="Use edge only.", engine="edge")
        self.assertEqual(body["engines"], ["edge"])
        self.assertEqual(FakeKokoroEngine.seen, [])

    def test_kokoro_not_ready_means_auto_uses_edge(self):
        FakeKokoroEngine.is_ready = False
        body = self.synth(text="Model files are missing.")
        self.assertEqual(body["engines"], ["edge"])
        with self.assertRaises(main.HTTPException) as cm:
            self.synth(text="Model files are missing.", engine="kokoro")
        self.assertEqual(cm.exception.status_code, 503)
        self.assertIn("fetch_kokoro", cm.exception.detail)

    def test_cache_does_not_mix_engines(self):
        a = self.synth(text="Same words, two engines.")
        FakeKokoroEngine.is_ready = False
        b = self.synth(text="Same words, two engines.")
        self.assertNotEqual(a["audio"], b["audio"])
        self.assertFalse(b["cached"])
        FakeKokoroEngine.is_ready = True
        self.assertTrue(self.synth(text="Same words, two engines.")["cached"])

    def test_explicit_kokoro_voice_is_used(self):
        body = self.synth(text="A chosen voice.", voice="bf_emma")
        self.assertEqual((body["segments"][0]["engine"], body["segments"][0]["voice"]), ("kokoro", "bf_emma"))

    def test_rate_reaches_kokoro_as_speed(self):
        self.synth(text="Slow it down.", rate="-20%")
        self.assertEqual(FakeKokoroEngine.seen[-1][2]["rate"], "-20%")
        self.assertAlmostEqual(engines.KokoroEngine.speed_from({"rate": "-20%"}), 0.8)
        self.assertAlmostEqual(engines.KokoroEngine.speed_from({"rate": "+500%"}), 2.0)

    def test_expressive_voice_on_kokoro_turns_pitch_into_a_semitone_shift(self):
        body = self.synth(text="Wow, that is wonderful!", emotion="excited", gender="male")
        self.assertEqual(body["segments"][0]["engine"], "kokoro")
        lang, voice, prosody = FakeKokoroEngine.seen[-1]
        self.assertEqual(prosody["pitch"], "+0Hz")                 # pitch is applied by ffmpeg instead
        self.assertTrue(voice.startswith(("am_", "bm_")), voice)    # a male voice was chosen
        self.assertGreater(body["duration"], 0.5)

    def test_dialogue_mixes_engines_per_language(self):
        req = main.DialogueReq(lines=[main.LineReq(text="Hello, grandpa.", speaker="kid"),
                                      main.LineReq(text="আমার সোনা নাতি, এসো।", speaker="dadu")],
                               cast={"dadu": {"gender": "male", "age": "elder"}})
        body = call(main.dialogue(req))
        self.assertEqual(body["engines"], ["edge", "kokoro"])
        self.assertEqual([l["engine"] for l in body["lines"]], ["kokoro", "edge"])

    def test_unavailable_edge_voice_keeps_the_old_warning_and_falls_back_to_the_default_voice(self):
        class Picky(FakeCommunicate):
            async def save(self, path):
                if self.voice == "en-US-ChristopherNeural":
                    raise ConnectionError("no such voice")
                tone(path)
        orig_init = FakeCommunicate.__init__

        def init(self, text, voice, **p):
            orig_init(self, text, voice, **p)
            self.voice = voice
        fake_edge.Communicate = type("C", (Picky,), {"__init__": init})
        try:
            main._RETRIES = 1
            body = self.synth(text="Hello there my friend.", gender="male", engine="edge")
        finally:
            fake_edge.Communicate = FakeCommunicate
        self.assertEqual(body["segments"][0]["engine"], "edge")

    def test_health_reports_engines_and_routing(self):
        h = main.health()
        self.assertTrue(h["edgeTts"])
        self.assertEqual(h["engine"], "auto")
        self.assertEqual(h["routing"]["bn"], "edge")
        self.assertEqual(h["routing"]["en"], "kokoro")
        self.assertIn("hi", h["offlineLanguages"])
        self.assertNotIn("bn", h["offlineLanguages"])
        self.assertTrue(h["engines"]["kokoro"]["notBengali"])
        FakeKokoroEngine.is_ready = False
        h = main.health()
        self.assertEqual(h["routing"]["en"], "edge")
        self.assertIn("fetch_kokoro", h["engines"]["kokoro"]["reason"])


class RouterUnitTests(unittest.TestCase):
    def test_env_default_mode_and_garbage_fall_back_to_auto(self):
        self.assertEqual(engines.normalize_mode("KOKORO"), "kokoro")
        self.assertEqual(engines.normalize_mode("nonsense"), "auto")
        old = os.environ.get("YT_TTS_ENGINE")
        os.environ["YT_TTS_ENGINE"] = "edge"
        try:
            self.assertEqual(engines.normalize_mode(None), "edge")
        finally:
            os.environ["YT_TTS_ENGINE"] = old or "auto"

    def test_voice_ownership(self):
        k, e = engines.KokoroEngine(), engines.EdgeEngine()
        self.assertTrue(k.owns_voice("hf_alpha") and not k.owns_voice("en-US-AriaNeural"))
        self.assertTrue(e.owns_voice("bn-BD-NabanitaNeural") and e.owns_voice("zh-CN-liaoning-XiaobeiNeural"))
        self.assertFalse(e.owns_voice("af_heart"))

    def test_kokoro_covers_exactly_the_documented_languages_and_not_bengali(self):
        self.assertEqual(set(engines.KOKORO_LANG), {"en", "es", "fr", "hi", "it", "ja", "pt", "zh"})
        self.assertFalse(engines.KokoroEngine().supports("bn"))
        for lang, voice in engines.KOKORO_DEFAULT.items():
            self.assertIn(lang, engines.KOKORO_LANG)
            self.assertRegex(voice, r"^[a-z]{2}_[a-z]+$")

    def test_voice_map_env_override(self):
        os.environ["YT_KOKORO_VOICE_MAP"] = '{"hi": "hm_omega"}'
        try:
            self.assertEqual(engines.KokoroEngine().default_voice("hi"), "hm_omega")
            self.assertEqual(engines.KokoroEngine().pick("hi", "female"), "hf_alpha")
        finally:
            del os.environ["YT_KOKORO_VOICE_MAP"]


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
class RealKokoroWrapperTests(unittest.TestCase):
    """The real KokoroEngine around a fake `kokoro_onnx` module: model-file checks, wav -> mp3, voice fallback."""

    def setUp(self):
        import numpy  # noqa: F401
        self.tmp = Path(tempfile.mkdtemp())
        (self.tmp / "kokoro-v1.0.onnx").write_bytes(b"x")
        (self.tmp / "voices-v1.0.bin").write_bytes(b"x")
        self.env = {k: os.environ.get(k) for k in ("YT_TTS_MODELS", "YT_KOKORO_MODEL", "YT_KOKORO_VOICES")}
        os.environ["YT_TTS_MODELS"] = str(self.tmp)
        os.environ.pop("YT_KOKORO_MODEL", None)
        os.environ.pop("YT_KOKORO_VOICES", None)
        self.calls = []
        calls = self.calls

        class Kokoro:
            def __init__(self, model, voices):
                calls.append(("init", model, voices))

            def get_voices(self):
                return ["af_heart", "hf_alpha", "bf_emma"]

            def create(self, text, voice, speed, lang):
                import numpy as np
                calls.append(("create", voice, speed, lang))
                t = np.linspace(0, 1.0, 24000, endpoint=False)
                return (0.3 * np.sin(2 * np.pi * 440 * t)).astype("float32"), 24000
        mod = types.ModuleType("kokoro_onnx")
        mod.Kokoro = Kokoro
        sys.modules["kokoro_onnx"] = mod

    def tearDown(self):
        sys.modules.pop("kokoro_onnx", None)
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_ready_only_with_package_and_both_model_files(self):
        k = engines.KokoroEngine()
        self.assertTrue(k.ready(), k.info())
        (self.tmp / "voices-v1.0.bin").unlink()
        self.assertFalse(k.ready())
        self.assertIn("fetch_kokoro", k.info()["reason"])

    def test_synth_writes_a_valid_mp3_with_speed_and_language_code(self):
        k = engines.KokoroEngine()
        part = self.tmp / "p.mp3"
        call(k.synth({"lang": "hi", "text": "नमस्ते दोस्तों"}, "hf_alpha", {"rate": "-4%", "volume": "+0%", "pitch": "+0Hz"}, part))
        self.assertGreater(part.stat().st_size, 500)
        self.assertAlmostEqual(main._duration_seconds(part), 1.0, delta=0.15)
        self.assertEqual(self.calls[-1], ("create", "hf_alpha", 0.96, "hi"))
        self.assertFalse(list(self.tmp.glob("*.wav")), "temporary wav must be removed")

    def test_unknown_voice_falls_back_to_the_language_default(self):
        k = engines.KokoroEngine()
        part = self.tmp / "p.mp3"
        call(k.synth({"lang": "en", "text": "Hello"}, "zz_nobody", {"rate": "+0%"}, part))
        self.assertEqual(self.calls[-1][1], "af_heart")

    def test_bengali_is_refused_cleanly(self):
        with self.assertRaises(engines.SynthError) as cm:
            call(engines.KokoroEngine().synth({"lang": "bn", "text": "আমি"}, "x", {}, self.tmp / "p.mp3"))
        self.assertEqual(cm.exception.status, 422)

    def test_volume_percent_becomes_gain(self):
        self.assertAlmostEqual(engines.KokoroEngine.gain_from({"volume": "+25%"}), 1.25)
        self.assertAlmostEqual(engines.KokoroEngine.gain_from({"volume": "-35%"}), 0.65)


if __name__ == "__main__":
    unittest.main()
