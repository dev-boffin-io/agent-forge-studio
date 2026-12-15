"""Run with:  python -m unittest test_core   (needs ffmpeg + ffprobe)"""
import json, math, shutil, subprocess, tempfile, unittest
from pathlib import Path
from unittest import mock

import core

def _usable(binary):
    if not shutil.which(binary):
        return False
    try:
        return subprocess.run([binary, "-version"], capture_output=True, timeout=10).returncode == 0
    except Exception:
        return False

HAVE_FFMPEG = _usable("ffmpeg") and _usable("ffprobe")


def _has_filter(name):
    if not HAVE_FFMPEG:
        return False
    r = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, timeout=20)
    return any(parts[1] == name for parts in (line.split() for line in (r.stdout or "").splitlines()) if len(parts) > 1)


HAVE_ASS = _has_filter("ass")


def ff(*args):
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=True)


class PureTests(unittest.TestCase):
    def test_parse_aspect(self):
        self.assertEqual(core.parse_aspect("portrait"), "9:16")
        self.assertEqual(core.parse_aspect("Shorts"), "9:16")
        self.assertEqual(core.parse_aspect("9x16"), "9:16")
        self.assertEqual(core.parse_aspect("1:1"), "1:1")
        self.assertEqual(core.parse_aspect("nonsense"), "16:9")
        self.assertEqual(core.parse_aspect(None), "16:9")

    def test_target_size_even_and_correct(self):
        self.assertEqual(core.target_size("16:9", 1080), (1920, 1080))
        self.assertEqual(core.target_size("9:16", 1080), (1080, 1920))
        self.assertEqual(core.target_size("1:1", 720), (720, 720))
        self.assertEqual(core.target_size("4:5", 1080), (1080, 1350))
        for a in core.ASPECTS:
            w, h = core.target_size(a, 721)
            self.assertEqual((w % 2, h % 2), (0, 0))

    def test_plan_fills_audio_and_never_uses_whole_long_clip(self):
        clips = [{"file": "long.mp4", "duration": 600, "want": None},
                 {"file": "short.mp4", "duration": 4, "want": None}]
        cuts = core.plan_segments(clips, 30.0, seg=6)
        self.assertAlmostEqual(sum(c["dur"] for c in cuts), 30.0, places=3)
        self.assertTrue(all(c["dur"] <= 6.5 for c in cuts))
        self.assertTrue(all(c["loop"] for c in cuts if c["file"] == "short.mp4"))
        # a long clip advances through its footage instead of repeating the first seconds
        starts = [c["start"] for c in cuts if c["file"] == "long.mp4"]
        self.assertEqual(starts, sorted(starts))
        self.assertGreater(len(set(starts)), 1)

    def test_plan_without_audio_uses_each_clip_once_and_capped(self):
        cuts = core.plan_segments([{"file": "a", "duration": 300, "want": None},
                                   {"file": "b", "duration": 3, "want": 5}], None, seg=6)
        self.assertEqual(len(cuts), 2)
        self.assertLessEqual(cuts[0]["dur"], 12)
        self.assertLessEqual(cuts[1]["dur"], 3)

    def test_scene_weights_drive_the_timeline(self):
        clips = [{"file": "intro", "duration": 40, "want": 4},
                 {"file": "body", "duration": 40, "want": 12}]
        cuts = core.plan_segments(clips, 16.0, seg=6)
        self.assertAlmostEqual(sum(c["dur"] for c in cuts), 16.0, places=3)
        intro = sum(c["dur"] for c in cuts if c["file"] == "intro")
        body = sum(c["dur"] for c in cuts if c["file"] == "body")
        self.assertAlmostEqual(intro, 4.0, places=3)
        self.assertAlmostEqual(body, 12.0, places=3)

    def test_audio_filter_normalises_voice_and_ducks_music(self):
        voice = core.build_audio_filter(20.0, music=False)
        self.assertIn("loudnorm", voice)
        self.assertNotIn("sidechaincompress", voice)
        mixed = core.build_audio_filter(20.0, music=True, duck=True)
        self.assertIn("sidechaincompress", mixed)
        self.assertIn("volume=0.1200", mixed)
        self.assertIn("afade=t=out:st=18.000", mixed)

    def test_one_missing_weight_does_not_disable_the_others(self):
        clips = [{"file": "a", "duration": 60, "want": 4},
                 {"file": "b", "duration": 60, "want": None},     # no start/end given
                 {"file": "c", "duration": 60, "want": 12}]
        cuts = core.plan_segments(clips, 16.0, seg=6)
        share = {f: sum(c["dur"] for c in cuts if c["file"] == f) for f in "abc"}
        self.assertAlmostEqual(sum(share.values()), 16.0, places=3)
        self.assertLess(share["a"], share["c"])                    # weights still apply
        self.assertGreater(share["b"], 0)                          # and b is not dropped

    def test_project_layout_uses_project_settings_and_track_order(self):
        project = {
            "settings": {"fps": 24, "aspect": "portrait", "resolution": 360},
            "tracks": [
                {"id": "v", "type": "video", "volume": 1},
                {"id": "t", "type": "text", "volume": 1},
                {"id": "a", "type": "voice", "volume": 1},
            ],
            "clips": [
                {"id": "c1", "trackId": "v", "type": "video", "start": 0, "in": 0, "out": 2, "speed": 1, "file": __file__},
                {"id": "c2", "trackId": "t", "type": "text", "start": 1, "in": 0, "out": 2, "speed": 1, "text": "hello"},
                {"id": "c3", "trackId": "a", "type": "voice", "start": 0.5, "in": 0, "out": 1, "speed": 1, "file": __file__},
            ],
        }
        layout = core.project_layout(project, 240)
        self.assertEqual((layout["width"], layout["height"]), (240, 426))
        self.assertEqual(layout["fps"], 24)
        self.assertAlmostEqual(layout["duration"], 3.0, places=3)
        self.assertEqual([c["type"] for c in layout["clips"]], ["video", "text", "voice"])
        with self.assertRaises(core.RenderError):
            core.project_layout({"settings": {}, "tracks": [], "clips": []})

    def test_project_text_ass_shapes_bengali_and_animates(self):
        project = {
            "settings": {"fps": 30, "aspect": "9:16", "width": 1080, "height": 1920},
            "tracks": [{"id": "t", "type": "text", "volume": 1}],
            "clips": [{
                "id": "c1", "trackId": "t", "type": "text", "start": 0.5, "in": 0, "out": 2, "speed": 1,
                "text": "মহাকাশ কীভাবে কাজ করে", "effects": {"animation": "wordPop", "bg": ""},
            }],
        }
        layout = core.project_layout(project, 360)
        ass = core.project_text_ass(layout)
        self.assertIn("; kinetic-lang: bn", ass)
        self.assertIn("PlayResX: 1080", ass)
        self.assertIn("PlayResY: 1920", ass)
        self.assertIn("Dialogue: 1,0:00:00.50,0:00:02.50", ass)
        self.assertIn("\\k", ass)
        self.assertNotRegex(ass, r":60\.")

    def test_project_text_ass_caption_animation(self):
        project = {
            "settings": {"fps": 30, "aspect": "9:16", "width": 1080, "height": 1920},
            "tracks": [{"id": "t", "type": "text", "volume": 1}],
            "clips": [{
                "id": "c1", "trackId": "t", "type": "text", "start": 0.5, "in": 0, "out": 1, "speed": 1,
                "text": "50% FASTER", "effects": {"animation": "caption", "bg": ""},
            }],
        }
        layout = core.project_layout(project, 360)
        ass = core.project_text_ass(layout)
        self.assertIn("\\fscx72", ass)
        self.assertIn("\\t(0,90,\\fscx108\\fscy108)", ass)
        self.assertIn("\\pos(540,1267)", ass)                 # centred, 0.66 of the 1920px height
        self.assertNotRegex(ass, r"\\k\d+")                 # one chunk, not a word-by-word reveal

    def test_hidden_audio_track_is_not_mixed(self):
        project = {
            "settings": {"fps": 24, "aspect": "16:9", "resolution": 360, "sampleRate": 44100},
            "tracks": [
                {"id": "t", "type": "text", "volume": 1},
                {"id": "a", "type": "voice", "volume": 1, "hidden": True},
            ],
            "clips": [
                {"id": "c1", "trackId": "t", "type": "text", "start": 0, "in": 0, "out": 1, "speed": 1, "text": "hello"},
                {"id": "c2", "trackId": "a", "type": "voice", "start": 0, "in": 0, "out": 1, "speed": 1, "file": __file__},
            ],
        }
        layout = core.project_layout(project)
        with mock.patch.object(core, "_run") as run:
            warnings = core._render_project_audio(layout, Path("unused.wav"))
        cmd = run.call_args.args[0]
        self.assertEqual(warnings, [])
        self.assertNotIn(__file__, cmd)
        self.assertTrue(any(str(part).startswith("anullsrc") for part in cmd))

    def test_weighted_cuts_follow_segment_length(self):
        clips = [{"file": f, "duration": 600, "want": 60} for f in "abc"]
        cuts = core.plan_segments(clips, 180.0, seg=6)
        self.assertEqual(len(cuts), 30)                            # was 120 one-to-three-second cuts
        self.assertTrue(all(core.MIN_SEGMENT <= c["dur"] <= 6.5 for c in cuts))

    def test_unknown_clip_duration_loops_instead_of_running_dry(self):
        cuts = core.plan_segments([{"file": "x", "duration": 0, "want": None}], 12.0, seg=6)
        self.assertTrue(all(c["loop"] for c in cuts))

    def test_frame_counts_are_cumulative_and_never_short(self):
        cuts = [{"dur": 7 / 3, "start": 0, "loop": False, "file": "x"} for _ in range(90)]
        total = 90 * 7 / 3
        core._assign_frames(cuts, total, fps=30)
        frames = sum(c["frames"] for c in cuts)
        self.assertGreaterEqual(frames, round(total * 30))
        self.assertLessEqual(frames - total * 30, 1.0)             # within one frame, no drift


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg/ffprobe unavailable or unusable")
class RenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        cls.land = cls.tmp / "land.mp4"      # 40 s landscape 4:3 (odd ratio on purpose)
        cls.port = cls.tmp / "port.mp4"      # 3 s portrait
        cls.audio = cls.tmp / "voice.mp3"    # 14 s
        ff("-f", "lavfi", "-i", "testsrc=size=640x480:rate=25:duration=40", "-pix_fmt", "yuv420p", str(cls.land))
        ff("-f", "lavfi", "-i", "testsrc=size=360x640:rate=25:duration=3", "-pix_fmt", "yuv420p", str(cls.port))
        ff("-f", "lavfi", "-i", "sine=frequency=440:duration=14", "-c:a", "libmp3lame", str(cls.audio))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _render(self, aspect, name):
        out = self.tmp / name
        shots = [{"file": str(self.land), "start": 0, "end": 5},
                 {"file": str(self.port), "start": 5, "end": 8},
                 {"file": str(self.tmp / "missing.mp4"), "start": 8, "end": 10}]
        return core.render(shots, str(self.audio), out, aspect=aspect, short_side=360), out

    def test_landscape_matches_audio_and_aspect(self):
        res, out = self._render("16:9", "o169.mp4")
        info = core.probe(out)
        self.assertEqual((info["width"], info["height"]), (640, 360))
        self.assertAlmostEqual(info["duration"], 14.0, delta=0.6)    # not 43 s of raw footage
        self.assertEqual(res["aspect"], "16:9")

    def test_portrait_vertical_frame(self):
        res, out = self._render("portrait", "o916.mp4")
        info = core.probe(out)
        self.assertEqual((info["width"], info["height"]), (360, 640))
        self.assertAlmostEqual(info["duration"], 14.0, delta=0.6)

    def test_audio_stream_present(self):
        _, out = self._render("1:1", "o11.mp4")
        p = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
                            "stream=codec_name", "-of", "json", str(out)], capture_output=True, text=True)
        self.assertEqual(json.loads(p.stdout)["streams"][0]["codec_name"], "aac")

    def test_music_is_mixed_and_original_audio_is_muted(self):
        music = self.tmp / "music.mp3"
        ff("-f", "lavfi", "-i", "sine=frequency=220:duration=5", "-c:a", "libmp3lame", str(music))
        out = self.tmp / "music-mix.mp4"
        res = core.render([{"file": str(self.land), "start": 0, "end": 5}], str(self.audio), out,
                          aspect="16:9", short_side=240, music=str(music), music_volume=0.1)
        info = core.probe(out)
        self.assertTrue(res["originalAudioMuted"])
        self.assertEqual(res["music"], str(music))
        self.assertAlmostEqual(info["duration"], 14.0, delta=0.6)

    def test_no_audio_each_clip_once(self):
        out = self.tmp / "noaudio.mp4"
        res = core.render([{"file": str(self.land)}, {"file": str(self.port), "start": 0, "end": 3}],
                          None, out, aspect="16:9", short_side=240)
        self.assertLess(res["duration"], 20)


    def test_missing_audio_is_an_error_not_a_silent_video(self):
        with self.assertRaises(core.RenderError) as cm:
            core.render([{"file": str(self.land)}], str(self.tmp / "nope.mp3"), self.tmp / "m.mp4", short_side=240)
        self.assertEqual(cm.exception.status, 400)

    def test_unreadable_audio_is_an_error(self):
        bad = self.tmp / "bad.mp3"
        bad.write_bytes(self.audio.read_bytes()[:50])
        with self.assertRaises(core.RenderError) as cm:
            core.render([{"file": str(self.land)}], str(bad), self.tmp / "b.mp4", short_side=240)
        self.assertEqual(cm.exception.status, 422)

    def test_missing_shots_and_music_are_reported(self):
        res, _ = self._render("16:9", "warn.mp4")
        self.assertEqual(len(res["missing"]), 1)
        self.assertTrue(any("not found" in w for w in res["warnings"]))
        res = core.render([{"file": str(self.land), "start": 0, "end": 5}], str(self.audio),
                          self.tmp / "nm.mp4", short_side=240, music=str(self.tmp / "gone.mp3"))
        self.assertIsNone(res["music"])
        self.assertTrue(any("music" in w for w in res["warnings"]))

    def test_video_is_never_shorter_than_the_voiceover_and_leaves_no_temp_files(self):
        out = self.tmp / "sync" / "sync.mp4"
        shots = [{"file": str(self.land), "start": 0, "end": 3}, {"file": str(self.port), "start": 3, "end": 5},
                 {"file": str(self.land), "start": 5, "end": 9}]
        core.render(shots, str(self.audio), out, short_side=240)
        info = core.probe(out)
        self.assertGreaterEqual(info["duration"], 14.0 - 0.05)
        self.assertEqual([p.name for p in out.parent.iterdir()], ["sync.mp4"])

    def test_failed_render_does_not_clobber_existing_output(self):
        out = self.tmp / "keep.mp4"
        out.write_bytes(b"previous good render")
        with self.assertRaises(core.RenderError):
            core.render([{"file": str(self.land)}], str(self.tmp / "nope.mp3"), out)
        self.assertEqual(out.read_bytes(), b"previous good render")

    def test_no_clips_is_an_error(self):
        with self.assertRaises(core.RenderError):
            core.render([{"file": "/nope.mp4"}], None, self.tmp / "x.mp4")

    def test_project_render_composites_layers_and_mixes_voice(self):
        project = {
            "settings": {"fps": 30, "aspect": "16:9", "resolution": 240, "sampleRate": 44100, "channels": 2},
            "tracks": [
                {"id": "video", "type": "video", "volume": 1},
                {"id": "overlay", "type": "overlay", "volume": 1},
                {"id": "text", "type": "text", "volume": 1},
                {"id": "voice", "type": "voice", "volume": 1},
            ],
            "clips": [
                {"id": "c1", "trackId": "video", "type": "video", "start": 0, "in": 0, "out": 3, "speed": 1, "file": str(self.land)},
                {"id": "c2", "trackId": "overlay", "type": "overlay", "start": 1, "in": 0, "out": 2, "speed": 1, "file": str(self.land)},
                {"id": "c3", "trackId": "text", "type": "text", "start": 0.5, "in": 0, "out": 2, "speed": 1, "text": "project render", "effects": {"fontSize": 32, "color": "#ffffff", "bg": "rgba(0,0,0,.5)"}},
                {"id": "c4", "trackId": "voice", "type": "voice", "start": 0, "in": 0, "out": 3, "speed": 1, "file": str(self.audio)},
            ],
        }
        out = self.tmp / "project.mp4"
        res = core.render_project(project, out)
        info = core.probe(out)
        self.assertEqual((info["width"], info["height"]), (426, 240))
        self.assertAlmostEqual(info["duration"], 3.0, delta=0.2)
        self.assertGreaterEqual(res["chunks"], 3)
        if HAVE_ASS:
            self.assertTrue(res["textAnimation"])
        p = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
                            "stream=codec_name", "-of", "json", str(out)], capture_output=True, text=True)
        self.assertEqual(json.loads(p.stdout)["streams"][0]["codec_name"], "aac")
        with self.assertRaises(core.RenderError):
            core.render_project({"settings": {}, "tracks": [], "clips": []}, self.tmp / "none.mp4")


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg/ffprobe unavailable or unusable")
class TimelineTests(unittest.TestCase):
    """plan() / explicit cuts / segment cache / progress / cancel."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        cls.a = cls.tmp / "a.mp4"
        cls.b = cls.tmp / "b.mp4"
        cls.audio = cls.tmp / "voice.mp3"
        ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=20", "-pix_fmt", "yuv420p", str(cls.a))
        ff("-f", "lavfi", "-i", "smptebars=size=320x240:rate=25:duration=8", "-pix_fmt", "yuv420p", str(cls.b))
        ff("-f", "lavfi", "-i", "sine=frequency=440:duration=10", "-c:a", "libmp3lame", str(cls.audio))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self._old_cache = core.os.environ.get("YT_RENDER_CACHE")
        self.cache = self.tmp / f"cache-{id(self)}"
        core.os.environ["YT_RENDER_CACHE"] = str(self.cache)

    def tearDown(self):
        if self._old_cache is None:
            core.os.environ.pop("YT_RENDER_CACHE", None)
        else:
            core.os.environ["YT_RENDER_CACHE"] = self._old_cache

    def _render(self, cuts, name, **kw):
        return core.render([], str(self.audio), self.tmp / name, short_side=240, cuts=cuts, **kw)

    def test_plan_returns_editable_cuts_without_encoding(self):
        p = core.plan([{"file": str(self.a)}, {"file": str(self.b)}], str(self.audio))
        self.assertAlmostEqual(sum(c["dur"] for c in p["cuts"]), p["total"], delta=0.01)
        self.assertAlmostEqual(p["total"], 10.0, delta=0.1)       # mp3 encoders pad a little
        self.assertEqual([c["id"] for c in p["cuts"]], list(range(len(p["cuts"]))))
        self.assertTrue(all(c["srcDuration"] > 0 for c in p["cuts"]))
        self.assertFalse(self.cache.exists() and any(self.cache.iterdir()))     # nothing was encoded

    def test_frame_extracts_a_jpeg_thumbnail(self):
        data = core.frame(str(self.a), 1.0, 160)
        self.assertTrue(data.startswith(b"\xff\xd8"))
        self.assertGreater(len(data), 500)
        with self.assertRaises(core.RenderError) as cm:
            core.frame(str(self.tmp / "gone.mp4"), 0)
        self.assertEqual(cm.exception.status, 404)

    def test_plan_without_playable_shots_is_an_error(self):
        with self.assertRaises(core.RenderError) as cm:
            core.plan([{"file": "/nope.mp4"}], None)
        self.assertEqual(cm.exception.status, 400)

    def test_explicit_cuts_are_rendered_and_fit_the_voiceover(self):
        cuts = [{"file": str(self.a), "start": 2, "dur": 4}, {"file": str(self.b), "start": 0, "dur": 3}]
        res = self._render(cuts, "explicit.mp4")             # 7 s of cuts vs a 10 s voiceover
        self.assertEqual(res["segments"], 2)
        self.assertAlmostEqual(core.probe(self.tmp / "explicit.mp4")["duration"], 10.0, delta=0.6)
        self.assertTrue(any("shorter than the voiceover" in w for w in res["warnings"]))
        target = math.ceil(core.probe_audio_duration(self.audio) * core.FPS - 1e-6)
        self.assertEqual(sum(c["frames"] for c in res["cuts"]), target)       # never shorter than the audio
        self.assertEqual(res["cuts"][0]["frames"], 4 * core.FPS)              # the first cut is untouched

    def test_contain_fit_preserves_the_whole_frame_in_a_vertical_render(self):
        cuts = [{"file": str(self.a), "start": 0, "dur": 2, "fit": "contain"}]
        res = self._render(cuts, "contain.mp4", aspect="9:16")
        self.assertEqual(res["segments"], 1)
        info = core.probe(self.tmp / "contain.mp4")
        self.assertEqual((info["width"], info["height"]), core.target_size("9:16", 240))
        self.assertEqual(res["cuts"][0]["fit"], "contain")
        contain = dict(cuts[0], frames=48, loop=False)
        cover = dict(contain, fit="cover")
        self.assertNotEqual(core.segment_key(contain, info["width"], info["height"]),
                            core.segment_key(cover, info["width"], info["height"]))

    def test_timeline_longer_than_the_voiceover_is_trimmed(self):
        cuts = [{"file": str(self.a), "start": 0, "dur": 8}, {"file": str(self.a), "start": 8, "dur": 8},
                {"file": str(self.b), "start": 0, "dur": 5}]
        res = self._render(cuts, "trim.mp4")
        self.assertEqual(res["segments"], 2)                  # the third cut starts after the audio ended
        self.assertTrue(any("dropped" in w for w in res["warnings"]))
        self.assertAlmostEqual(core.probe(self.tmp / "trim.mp4")["duration"], 10.0, delta=0.6)

    def test_bad_cuts_are_left_out_and_all_bad_is_an_error(self):
        cuts = [{"file": "/nope.mp4", "dur": 3}, {"file": str(self.a), "start": 999, "dur": 10}]
        res = self._render(cuts, "bad.mp4")
        self.assertTrue(any("restarted at 0" in w for w in res["warnings"]))
        self.assertTrue(any("not found" in w for w in res["warnings"]))
        with self.assertRaises(core.RenderError) as cm:
            self._render([{"file": "/nope.mp4", "dur": 3}], "none.mp4")
        self.assertEqual(cm.exception.status, 400)

    def test_editing_one_cut_reuses_the_other_segments_from_the_cache(self):
        base = [{"file": str(self.a), "start": 0, "dur": 3}, {"file": str(self.a), "start": 3, "dur": 3},
                {"file": str(self.b), "start": 0, "dur": 4}]
        first = self._render(base, "c1.mp4")
        self.assertEqual(first["cached"], 0)
        again = self._render(base, "c2.mp4")
        self.assertEqual(again["cached"], 3)                 # identical timeline: nothing re-encoded
        edited = [dict(base[0]), dict(base[1], start=5), dict(base[2])]
        third = self._render(edited, "c3.mp4")
        self.assertEqual(third["cached"], 2)                 # only the edited cut was encoded again

    def test_changing_one_duration_does_not_invalidate_earlier_cuts(self):
        base = [{"file": str(self.a), "start": 0, "dur": 3}, {"file": str(self.b), "start": 0, "dur": 3},
                {"file": str(self.a), "start": 6, "dur": 3}]
        self._render(base, "d1.mp4")
        longer = [dict(base[0]), dict(base[1], dur=3.5), dict(base[2])]
        res = self._render(longer, "d2.mp4")
        self.assertGreaterEqual(res["cached"], 1)            # the untouched first cut came from the cache

    def test_cache_can_be_switched_off(self):
        core.os.environ["YT_RENDER_CACHE"] = "off"
        cuts = [{"file": str(self.a), "start": 0, "dur": 5}]
        self.assertEqual(self._render(cuts, "off1.mp4")["cached"], 0)
        self.assertEqual(self._render(cuts, "off2.mp4")["cached"], 0)

    def test_progress_reports_stages_in_order_and_never_goes_backwards(self):
        seen = []
        self._render([{"file": str(self.a), "start": 0, "dur": 4}, {"file": str(self.b), "start": 0, "dur": 4}],
                     "prog.mp4", on_progress=lambda v, st, d: seen.append((v, st, d)))
        values = [v for v, _, _ in seen]
        self.assertEqual(values, sorted(values))
        stages = [st for _, st, _ in seen]
        self.assertEqual(stages[0], "probing")
        self.assertEqual(stages[-1], "done")
        self.assertIn("encoding", stages)
        self.assertTrue(any("segment 2/2" in d for _, _, d in seen))

    def test_cancel_stops_a_render_and_leaves_no_output(self):
        out = self.tmp / "cancelled.mp4"
        calls = {"n": 0}

        def cancel():
            calls["n"] += 1
            return calls["n"] > 3
        with self.assertRaises(core.RenderError) as cm:
            core.render([], str(self.audio), out, short_side=240, cancel=cancel,
                        cuts=[{"file": str(self.a), "start": i, "dur": 2} for i in range(5)])
        self.assertEqual(cm.exception.status, 499)
        self.assertFalse(out.exists())
        self.assertEqual([p.name for p in self.tmp.glob(".cancelled*")], [])

    def test_run_kills_the_process_when_cancelled(self):
        t0 = time.monotonic()
        with self.assertRaises(core.RenderError) as cm:
            core._run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=600",
                       "-c:v", "libx264", "-preset", "veryslow", "-f", "null", "-"], "slow encode",
                      cancel=lambda: time.monotonic() - t0 > 0.5)
        self.assertEqual(cm.exception.status, 499)
        self.assertLess(time.monotonic() - t0, 10)

    def test_prune_drops_oldest_segments_but_keeps_the_current_ones(self):
        cache = self.tmp / "prune"
        cache.mkdir()
        old, mid, new = (cache / f"{n}.mp4" for n in ("old", "mid", "new"))
        for i, f in enumerate((old, mid, new)):
            f.write_bytes(b"x" * 1000)
            core.os.utime(f, (time.time() - 5000 + i, time.time() - 5000 + i))
        core._prune_cache(cache, keep={old}, max_bytes=2000, min_age=60)
        self.assertTrue(old.exists())            # in `keep`
        self.assertFalse(mid.exists())           # oldest unprotected file went first
        self.assertTrue(new.exists())            # budget reached


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg/ffprobe unavailable or unusable")
class MediaTests(unittest.TestCase):
    """Editor proxies, thumbnail strips and waveforms."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        cls.clip = cls.tmp / "clip.mp4"
        ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=4",
           "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.clip))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self._old = {k: core.os.environ.get(k) for k in ("YT_MEDIA_CACHE", "YT_PROXY_CACHE", "YT_STRIP_CACHE", "YT_WAVEFORM_CACHE")}
        self.cache = self.tmp / f"cache-{id(self)}"
        core.os.environ["YT_PROXY_CACHE"] = str(self.cache / "proxy")
        core.os.environ["YT_STRIP_CACHE"] = str(self.cache / "strip")
        core.os.environ["YT_WAVEFORM_CACHE"] = str(self.cache / "wave")

    def tearDown(self):
        for k, v in self._old.items():
            if v is None:
                core.os.environ.pop(k, None)
            else:
                core.os.environ[k] = v

    def test_proxy_is_small_cached_and_playable(self):
        out = self.tmp / "proxy.mp4"
        res = core.proxy(self.clip, out, short_side=180)
        self.assertTrue(out.is_file())
        self.assertEqual((res["width"], res["height"]), (240, 180))
        self.assertFalse(res["cached"])
        info = core.probe(out)
        self.assertEqual((info["width"], info["height"]), (240, 180))
        again = core.proxy(self.clip, self.tmp / "proxy2.mp4", short_side=180)
        self.assertTrue(again["cached"])
        self.assertTrue((self.tmp / "proxy2.mp4").is_file())

    def test_thumbnail_strip_is_a_contact_sheet(self):
        out = self.tmp / "strip.jpg"
        res = core.thumbnail_strip(self.clip, out, count=6, width=120, columns=3)
        data = out.read_bytes()
        self.assertTrue(data.startswith(b"\xff\xd8"))
        self.assertGreater(len(data), 1000)
        self.assertEqual((res["count"], res["columns"], res["rows"]), (6, 3, 2))
        self.assertFalse(res["cached"])
        self.assertTrue(core.thumbnail_strip(self.clip, self.tmp / "strip2.jpg", 6, 120, 3)["cached"])

    def test_waveform_png_and_validation(self):
        out = self.tmp / "wave.png"
        res = core.waveform(self.clip, out, width=320, height=80, color="#ff0000")
        self.assertTrue(out.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertEqual((res["width"], res["height"]), (320, 80))
        self.assertTrue(core.waveform(self.clip, self.tmp / "wave2.png", 320, 80, "#ff0000")["cached"])
        with self.assertRaises(core.RenderError) as cm:
            core.waveform(self.tmp / "none.mp3", self.tmp / "x.png")
        self.assertEqual(cm.exception.status, 404)
        with self.assertRaises(core.RenderError) as cm:
            core.proxy(self.tmp / "none.mp4", self.tmp / "x.mp4")
        self.assertEqual(cm.exception.status, 404)


class OverlayTests(unittest.TestCase):
    ASS = (
        "[Script Info]\n; kinetic-lang: en\n; kinetic-fonts: DejaVu Sans\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n"
        "[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,"
        "StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\n"
        "Style: Main,DejaVu Sans,80,&H00FFFFFF,&H00000000,&H00101010,&H99000000,-1,0,0,0,100,100,0,0,1,4,3,5,40,40,40,1\n\n"
        "[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n"
        "Dialogue: 1,0:00:00.20,0:00:02.00,Main,,0,0,0,,{\\an5\\fad(200,200)}Hello\n"
    )

    def test_prepare_overlay_missing_file_is_skipped(self):
        with tempfile.TemporaryDirectory() as d:
            out, warnings = core.prepare_overlay(Path(d) / "nope.ass", Path(d))
            self.assertIsNone(out)
            self.assertTrue(warnings)

    @unittest.skipUnless(HAVE_ASS, "ffmpeg has no libass/ass filter")
    def test_render_burns_in_text_animation(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            clip = d / "c.mp4"
            voice = d / "v.mp3"
            ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4", "-pix_fmt", "yuv420p", str(clip))
            ff("-f", "lavfi", "-i", "sine=f=300:d=3", str(voice))
            ass = d / "t.ass"
            ass.write_text(self.ASS, encoding="utf-8")
            res = core.render([], str(voice), d / "o.mp4", cuts=[{"file": str(clip), "start": 0, "dur": 3}],
                              overlay_ass=str(ass), short_side=360)
            self.assertTrue(res["video"])
            self.assertIs(res["textAnimation"], True)
            self.assertGreater((d / "o.mp4").stat().st_size, 0)

    @unittest.skipUnless(HAVE_ASS, "ffmpeg has no libass/ass filter")
    def test_overlay_is_burned_in_without_a_voiceover(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            clip = d / "c.mp4"
            ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3", "-pix_fmt", "yuv420p", str(clip))
            ass = d / "t.ass"
            ass.write_text(self.ASS, encoding="utf-8")
            res = core.render([], None, d / "o.mp4", cuts=[{"file": str(clip), "start": 0, "dur": 2}],
                              overlay_ass=str(ass), short_side=360)
            self.assertIs(res["textAnimation"], True)
            self.assertGreater((d / "o.mp4").stat().st_size, 0)


import time



class StillMotionTests(unittest.TestCase):
    def test_apply_motion_cycles_stills_and_leaves_video_alone(self):
        cuts = [{"file": "a.png"}, {"file": "b.jpg"}, {"file": "c.mp4"}, {"file": "d.webp", "motion": "none"},
                {"file": "e.png", "fit": "contain"}, {"file": "f.png", "motion": "panLeft"}, {"file": "g.png"}]
        core._apply_motion(cuts)
        self.assertEqual([c["motion"] for c in cuts],
                         ["zoomIn", "panRight", "none", "none", "none", "panLeft", "zoomOut"])

    def test_unknown_motion_falls_back_to_none(self):
        cuts = [{"file": "a.png", "motion": "spin"}]
        core._apply_motion(cuts)
        self.assertEqual(cuts[0]["motion"], "none")

    def test_motion_is_part_of_the_cache_key(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "a.png"
            f.write_bytes(b"x")
            base = {"file": str(f), "start": 0, "frames": 30, "loop": True}
            self.assertNotEqual(core.segment_key(dict(base, motion="none"), 540, 960),
                                core.segment_key(dict(base, motion="zoomIn"), 540, 960))

    @unittest.skipUnless(HAVE_FFMPEG, "needs ffmpeg")
    def test_a_still_cut_really_moves(self):
        try:
            from PIL import Image, ImageChops
        except Exception:
            self.skipTest("needs Pillow (PIL)")
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            ff("-f", "lavfi", "-i", "testsrc2=s=800x800:d=1", "-frames:v", "1", str(d / "a.png"))
            ff("-f", "lavfi", "-i", "sine=f=300:d=3", "-c:a", "libmp3lame", str(d / "v.mp3"))
            r = core.render([], str(d / "v.mp3"), d / "o.mp4", aspect="1:1", short_side=360,
                            cuts=[{"file": str(d / "a.png"), "start": 0, "dur": 3}])
            self.assertEqual(r["movingCuts"], 1)
            ff("-ss", "0.1", "-i", str(d / "o.mp4"), "-frames:v", "1", str(d / "f0.png"))
            ff("-ss", "2.8", "-i", str(d / "o.mp4"), "-frames:v", "1", str(d / "f1.png"))
            diff = ImageChops.difference(Image.open(d / "f0.png").convert("L"), Image.open(d / "f1.png").convert("L"))
            self.assertGreater(sum(diff.histogram()[10:]), 500)


if __name__ == "__main__":
    unittest.main()


class RunProgressTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_run_reports_ffmpeg_progress(self):
        seen = []
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "o.mp4"
            core._run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=320x180:d=3:r=30",
                       "-pix_fmt", "yuv420p", str(out)], "test encode", expected=3.0, tick=seen.append)
            self.assertTrue(out.exists())
        self.assertTrue(all(0.0 <= f <= 1.0 for f in seen))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_run_stops_an_encode_that_makes_no_progress(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(core, "STALL_SECONDS", 2):
            # `-re` + a silent source paced far slower than the stall window: no new out_time for > 2 s
            cmd = ["ffmpeg", "-y", "-v", "error", "-re", "-f", "lavfi", "-i", "anullsrc", "-t", "60",
                   "-af", "atrim=start=100", str(Path(d) / "idle.m4a")]
            with self.assertRaises(core.RenderError) as cm:
                core._run(cmd, "idle encode", expected=1000.0, tick=lambda f: None)
            self.assertIn("no progress", str(cm.exception))
