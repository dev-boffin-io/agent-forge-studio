"""Run with:  python -m unittest test_expressive   (needs ffmpeg; edge-tts is faked, no network, no HTTP server)

Covers voice casting (gender / age / emotion), inline markup, multi-speaker dialogue timings, the audio effect
chain and the mood music generator. Endpoint functions are called directly, so only fastapi + pydantic are needed."""
import asyncio, math, shutil, struct, subprocess, sys, tempfile, types, unittest, wave
from pathlib import Path

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


class FakeCommunicate:
    calls: list = []
    bad_voices: set = set()

    def __init__(self, text, voice, **prosody):
        self.text, self.voice, self.prosody = text, voice, prosody
        type(self).calls.append((text, voice, prosody))

    async def save(self, path):
        if self.voice in type(self).bad_voices:
            raise ConnectionError("no such voice")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=1",
                        "-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", str(path)], check=True)


fake = types.ModuleType("edge_tts")
fake.Communicate = FakeCommunicate
sys.modules["edge_tts"] = fake

import os
os.environ["YT_TTS_ENGINE"] = "edge"      # these tests fake edge-tts only; test_engines.py covers Kokoro routing

import main  # noqa: E402
import musicgen  # noqa: E402
import voicecast  # noqa: E402


def run(coro):
    return asyncio.run(coro)


def dominant_hz(path: Path) -> float:
    pcm = Path(str(path) + ".wav")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(path), "-ac", "1", "-ar", "24000", str(pcm)], check=True)
    with wave.open(str(pcm)) as w:
        data = struct.unpack(f"<{w.getnframes()}h", w.readframes(w.getnframes()))
        sr = w.getframerate()
    crossings = sum(1 for a, b in zip(data, data[1:]) if a < 0 <= b)
    return crossings / (len(data) / sr)


class VoiceCasting(unittest.TestCase):
    def setUp(self):
        sys.modules["edge_tts"] = fake

    def test_inline_markup_pause_and_unknown_tags(self):
        segs = voicecast.parse_markup("Hello. [sad] I miss you. [pause:0.8] [happy:0.5] We won! [ON SCREEN: x]")
        self.assertEqual([s["emotion"] for s in segs], [None, "sad", "happy"])
        self.assertEqual(segs[1]["pause"], 0.8)
        self.assertEqual(segs[2]["intensity"], 0.5)
        self.assertIn("[ON SCREEN: x]", segs[2]["text"])

    def test_auto_emotion_is_explainable(self):
        self.assertEqual(voicecast.auto_emotion("Wow, that is amazing!")[0], "excited")
        self.assertEqual(voicecast.auto_emotion("আমি খুব একা।")[0], "sad")
        self.assertEqual(voicecast.auto_emotion("Is anyone there?")[0], "curious")
        self.assertIsNone(voicecast.auto_emotion("The river flows south.")[0])

    def test_gender_age_shape_pitch_and_voice(self):
        v, g, child, _ = voicecast.pick_voice("en", "female", "child", "en-US-AriaNeural")
        self.assertTrue(child)
        v2, g2, child2, _ = voicecast.pick_voice("bn", "male", "adult", "bn-BD-NabanitaNeural")
        self.assertEqual((v2, g2, child2), ("bn-BD-PradeepNeural", "male", False))
        base = {"rate": "-4%", "pitch": "+0Hz", "volume": "+0%"}
        _, boy = voicecast.shape(base, gender="male", age="child", emotion=None, intensity=None, voice_gender="male", child_voice=False)
        _, old = voicecast.shape(base, gender="male", age="elder", emotion=None, intensity=None, voice_gender="male", child_voice=False)
        self.assertGreater(boy["semitones"], 4)
        self.assertLess(old["semitones"], 0)
        self.assertIn("vibrato", old)
        pro, fx = voicecast.shape(base, gender="female", age="adult", emotion="whisper", intensity=1.0, voice_gender="female", child_voice=False)
        self.assertTrue(pro["volume"].startswith("-"))
        self.assertIn("highpass", fx)

    def test_every_emotion_makes_valid_prosody(self):
        import re
        base = {"rate": "-4%", "pitch": "+0Hz", "volume": "+0%"}
        for emo in voicecast.EMOTIONS:
            for age in ("child", "young", "adult", "elder"):
                p, fx = voicecast.shape(base, gender="male", age=age, emotion=emo, intensity=2.0, voice_gender="female", child_voice=False)
                self.assertTrue(re.match(r"^[+-]\d+%$", p["rate"]) and re.match(r"^[+-]\d+%$", p["volume"]) and re.match(r"^[+-]\d+Hz$", p["pitch"]), (emo, age, p))
                voicecast.audio_filter(fx)

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
    def test_pitch_shift_filter_raises_pitch_and_keeps_length(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            src = tmp / "a.mp3"
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=2", "-ar", "24000", "-ac", "1", str(src)], check=True)
            before = dominant_hz(src)
            self.assertIsNone(main._apply_af(src, voicecast.audio_filter({"semitones": 12.0})))
            self.assertAlmostEqual(dominant_hz(src) / before, 2.0, delta=0.15)
            self.assertAlmostEqual(main._duration_seconds(src), 2.0, delta=0.25)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
class Dialogue(unittest.TestCase):
    def setUp(self):
        sys.modules["edge_tts"] = fake
        self.tmp = Path(tempfile.mkdtemp())
        main._out_dir = lambda: self.tmp
        main._RETRIES = 1
        FakeCommunicate.calls, FakeCommunicate.bad_voices = [], set()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_two_speakers_get_different_voices_and_timings(self):
        req = main.DialogueReq(lines=[main.LineReq(text="Come here, my child.", speaker="dadu"),
                                      main.LineReq(text="Coming, grandpa!", speaker="khuku", emotion="happy")],
                               cast={"dadu": {"gender": "male", "age": "elder"}, "khuku": {"gender": "female", "age": "child"}})
        body = run(main.dialogue(req))
        self.assertEqual([l["speaker"] for l in body["lines"]], ["dadu", "khuku"])
        self.assertLess(body["lines"][0]["end"], body["lines"][1]["start"])           # a gap sits between speakers
        voices = [c[1] for c in FakeCommunicate.calls]
        self.assertEqual(voices, ["en-US-ChristopherNeural", "en-US-AnaNeural"])
        self.assertEqual(body["lines"][1]["emotion"], "happy")
        self.assertAlmostEqual(body["duration"], body["lines"][1]["end"], delta=0.4)
        self.assertTrue(Path(body["audio"]).exists())
        self.assertEqual(sorted(p.suffix for p in self.tmp.iterdir() if p.is_file() and p.suffix == ".mp3"), [".mp3"])

    def test_emotion_changes_prosody_per_sentence(self):
        body = run(main.synth(main.TTSReq(text="It is a quiet day. [angry] Get out of my house! [whisper] Please, be quiet.", gender="male")))
        pros = [c[2] for c in FakeCommunicate.calls]
        self.assertEqual(len(pros), 3)
        self.assertGreater(int(pros[1]["volume"][:-1]), int(pros[0]["volume"][:-1]))
        self.assertLess(int(pros[2]["volume"][:-1]), int(pros[0]["volume"][:-1]))
        self.assertEqual([l["emotion"] for l in body["lines"]], ["neutral", "angry", "whisper"])

    def test_plain_request_still_uses_the_old_path(self):
        body = run(main.synth(main.TTSReq(text="Just a plain sentence.")))
        self.assertNotIn("lines", body)
        self.assertEqual(FakeCommunicate.calls[0][1], "en-US-AriaNeural")

    def test_unknown_voice_falls_back_with_a_warning(self):
        FakeCommunicate.bad_voices = {"en-US-ChristopherNeural"}
        body = run(main.synth(main.TTSReq(text="Hello there.", gender="male")))
        self.assertIn("en-US-AriaNeural", [c[1] for c in FakeCommunicate.calls])
        self.assertTrue(any("not available" in w for w in body["warnings"]))

    def test_bengali_gender_voice_and_cache(self):
        a = run(main.synth(main.TTSReq(text="আজ আমরা নতুন কিছু শিখব।", gender="male", age="young")))
        self.assertEqual(FakeCommunicate.calls[0][1], "bn-BD-PradeepNeural")
        n = len(FakeCommunicate.calls)
        b = run(main.synth(main.TTSReq(text="আজ আমরা নতুন কিছু শিখব।", gender="male", age="young")))
        self.assertTrue(b["cached"])
        self.assertEqual(len(FakeCommunicate.calls), n)
        self.assertEqual(a["audio"], b["audio"])

    def test_music_follows_the_emotions_of_the_story(self):
        body = run(main.synth(main.TTSReq(text="[calm] A quiet village at dawn. [pause:5][pause:2] [scared] Something moved in the dark! [pause:5][pause:2] [happy] Oh, it was only the cat.",
                                          music="auto")))
        self.assertIn("music", body, body.get("musicError"))
        moods = [s["mood"] for s in body["music"]["sections"]]
        self.assertEqual(moods[0], "calm")
        self.assertIn("scary", moods)
        self.assertTrue(Path(body["mix"]).exists() and Path(body["music"]["audio"]).exists())
        self.assertAlmostEqual(main._duration_seconds(Path(body["mix"])), body["duration"], delta=0.6)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg unavailable")
class MusicGen(unittest.TestCase):
    def setUp(self):
        sys.modules["edge_tts"] = fake

    def test_each_mood_renders_the_requested_length(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            for mood in musicgen.MOODS:
                r = musicgen.generate(tmp / f"{mood}.mp3", mood=mood, seconds=7)
                self.assertAlmostEqual(main._duration_seconds(Path(r["audio"])), 7.0, delta=0.4, msg=mood)
            self.assertNotEqual((tmp / "happy.mp3").read_bytes(), (tmp / "scary.mp3").read_bytes())
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_same_seed_is_repeatable_and_mood_words_are_understood(self):
        self.assertEqual(musicgen.resolve_mood("creepy"), "scary")
        self.assertEqual(musicgen.resolve_mood(None, "গ্রামের ভূত আর অন্ধকার"), "scary")
        self.assertEqual(musicgen.resolve_mood("zzz qqq"), "calm")
        a = musicgen._build_loop("calm", 5)[0]
        self.assertEqual(a, musicgen._build_loop("calm", 5)[0])
        self.assertNotEqual(a, musicgen._build_loop("calm", 6)[0])

    def test_sections_crossfade_into_one_file(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            r = musicgen.generate(tmp / "s.mp3", sections=[{"mood": "calm", "seconds": 8}, {"mood": "epic", "seconds": 8}])
            self.assertEqual([s["mood"] for s in r["sections"]], ["calm", "epic"])
            self.assertAlmostEqual(main._duration_seconds(Path(r["audio"])), 16.0, delta=0.5)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_music_endpoint_caches(self):
        tmp = Path(tempfile.mkdtemp())
        main._out_dir = lambda: tmp
        try:
            a = run(main.music(main.MusicReq(mood="sad", seconds=6)))
            b = run(main.music(main.MusicReq(mood="sad", seconds=6)))
            self.assertFalse(a["cached"])
            self.assertTrue(b["cached"])
            with self.assertRaises(Exception):
                run(main.music(main.MusicReq(mood="sad", seconds=1)))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_music_endpoint_rejects_sections_over_six_hundred_seconds(self):
        with self.assertRaises(Exception):
            run(main.music(main.MusicReq(sections=[{"mood": "calm", "seconds": 300}] * 3)))


if __name__ == "__main__":
    unittest.main()
