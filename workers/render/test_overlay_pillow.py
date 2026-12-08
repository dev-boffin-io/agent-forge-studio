"""Run with:  python -m unittest test_overlay_pillow   (needs Pillow; ffmpeg+ffprobe for the burn tests)"""
import shutil, subprocess, tempfile, unittest
from pathlib import Path
from unittest import mock

import overlay_pillow as op

HAVE_PIL = op.Image is not None
HAVE_FF = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))

HEAD = (
    "[Script Info]\nPlayResX: 540\nPlayResY: 960\n{lang}\n\n[V4+ Styles]\n"
    "Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,"
    "StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\n"
    "Style: S,DejaVu Sans,60,&H00FFFFFF,&HFF000000,&H00101010,&H8C000000,-1,0,0,0,100,100,0,0,1,3,1,5,40,40,40,1\n\n"
    "[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n"
)


def ass(text, lang=""):
    return HEAD.format(lang=f"; kinetic-lang: {lang}" if lang else "") + text + "\n"


def alpha_sum(img):
    return sum(img.getchannel("A").tobytes()) if img else 0


class ParseTests(unittest.TestCase):
    @unittest.skipUnless(HAVE_PIL, "Pillow missing")
    def test_tags_transforms_and_karaoke(self):
        s = op.parse_ass(ass(
            r"Dialogue: 1,0:00:00.00,0:00:02.00,S,,0,0,0,,{\an5\pos(270,300)\fscx40\alpha&HFF&"
            r"\t(0,160,\fscx112\alpha&H00&)\fad(0,300)}{\k20}Hello {\k30}world"))
        ev = s.events[0]
        self.assertEqual((s.play_w, s.play_h), (540, 960))
        self.assertEqual(ev.tags["pos"], (270.0, 300.0))
        self.assertEqual(ev.tags["fscx"], 40.0)
        self.assertEqual(ev.tags["alpha"], 255.0)
        self.assertEqual(ev.tags["transforms"][0][:2], (0.0, 160.0))
        self.assertEqual(ev.tags["fad"], (0.0, 300.0))
        self.assertTrue(ev.karaoke)
        reveal = {ch: r for ch, r in ev.chars}
        self.assertEqual(reveal["H"], 0.0)
        self.assertAlmostEqual(reveal["w"], 0.2)          # after the first 20cs

    @unittest.skipUnless(HAVE_PIL, "Pillow missing")
    def test_bad_lines_are_ignored(self):
        s = op.parse_ass(ass("Dialogue: nonsense\nDialogue: 1,0:00:00.00,0:00:01.00,S,,0,0,0,,plain"))
        self.assertEqual(len(s.events), 1)
        self.assertEqual("".join(c for c, _ in s.events[0].chars), "plain")


@unittest.skipUnless(HAVE_PIL, "Pillow missing")
class FrameTests(unittest.TestCase):
    def test_nothing_outside_the_event(self):
        s = op.parse_ass(ass(r"Dialogue: 1,0:00:01.00,0:00:02.00,S,,0,0,0,,{\an5\pos(270,480)}Hi"))
        self.assertIsNone(op.render_frame(s, 0.5, 540, 960))
        self.assertGreater(alpha_sum(op.render_frame(s, 1.5, 540, 960)), 0)

    def test_fade_in_is_dimmer_than_full(self):
        s = op.parse_ass(ass(r"Dialogue: 1,0:00:00.00,0:00:02.00,S,,0,0,0,,{\an5\pos(270,480)\fad(1000,0)}Hi"))
        early, late = op.render_frame(s, 0.2, 540, 960), op.render_frame(s, 1.5, 540, 960)
        self.assertLess(alpha_sum(early), alpha_sum(late))

    def test_karaoke_reveals_words_over_time(self):
        s = op.parse_ass(ass(
            r"Dialogue: 1,0:00:00.00,0:00:03.00,S,,0,0,0,,{\an5\pos(270,480)}{\k100}one {\k100}two {\k100}three"))
        a, b, c = (alpha_sum(op.render_frame(s, t, 540, 960)) for t in (0.5, 1.5, 2.5))
        self.assertLess(a, b)
        self.assertLess(b, c)

    def test_wipe_clip_limits_the_visible_area(self):
        s = op.parse_ass(ass(
            r"Dialogue: 1,0:00:00.00,0:00:02.00,S,,0,0,0,,{\an4\pos(20,480)\clip(20,0,20,960)"
            r"\t(0,500,\clip(20,0,520,960))}A fairly long caption line"))
        self.assertLess(alpha_sum(op.render_frame(s, 0.1, 540, 960)), alpha_sum(op.render_frame(s, 1.0, 540, 960)))

    def test_text_outside_the_frame_does_not_crash(self):
        s = op.parse_ass(ass(r"Dialogue: 1,0:00:00.00,0:00:02.00,S,,0,0,0,,{\an5\move(-900,480,-800,480)}Off"))
        op.render_frame(s, 1.0, 540, 960)           # must simply not raise

    def test_bengali_text_draws_pixels_when_a_font_exists(self):
        if not op.find_font("Noto Sans Bengali", "bn", False):
            self.skipTest("no Bengali-capable font installed")
        s = op.parse_ass(ass("Dialogue: 1,0:00:00.00,0:00:02.00,S,,0,0,0,,{\\an5\\pos(270,480)}বাংলা ভাষা", lang="bn"))
        self.assertGreater(alpha_sum(op.render_frame(s, 1.0, 540, 960)), 0)

    def test_font_pick_prefers_regular_over_bold_and_condensed(self):
        path = op.find_font("DejaVu Sans", "", False)
        if not path:
            self.skipTest("DejaVu Sans not installed")
        self.assertNotIn("Bold", Path(path).name)
        self.assertNotIn("Condensed", Path(path).name)


@unittest.skipUnless(HAVE_PIL and HAVE_FF, "needs Pillow and ffmpeg")
class BurnTests(unittest.TestCase):
    def test_burn_overlay_draws_text_and_keeps_length(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            bg, out = d / "bg.mp4", d / "out.mp4"
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=270x480:r=15:d=2",
                            "-pix_fmt", "yuv420p", str(bg)], check=True)
            a = d / "t.ass"
            a.write_text(ass(r"Dialogue: 1,0:00:00.00,0:00:01.00,S,,0,0,0,,{\an5\pos(270,480)}Hi"), encoding="utf-8")
            op.burn_overlay(bg, a, out)
            dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of",
                                        "default=nw=1:nk=1", str(out)], capture_output=True, text=True).stdout)
            self.assertAlmostEqual(dur, 2.0, delta=0.2)
            frames = {}
            for t in (0.5, 1.5):
                png = d / f"f{t}.png"
                subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", str(t), "-i", str(out), "-frames:v", "1",
                                str(png)], check=True)
                frames[t] = op.Image.open(png).convert("L").getextrema()[1]
            self.assertGreater(frames[0.5], 100)      # white text while the event is on
            self.assertLess(frames[1.5], 40)          # black afterwards

    def test_cancel_stops_the_burn(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            bg = d / "bg.mp4"
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=270x480:r=15:d=2",
                            "-pix_fmt", "yuv420p", str(bg)], check=True)
            a = d / "t.ass"
            a.write_text(ass(r"Dialogue: 1,0:00:00.00,0:00:01.00,S,,0,0,0,,{\an5\pos(270,480)}Hi"), encoding="utf-8")
            with self.assertRaises(op.OverlayCancelled):
                op.burn_overlay(bg, a, d / "o.mp4", cancel=lambda: True)


@unittest.skipUnless(HAVE_PIL and HAVE_FF, "needs Pillow and ffmpeg")
class CoreFallbackTests(unittest.TestCase):
    def test_render_uses_pillow_when_ffmpeg_has_no_libass(self):
        import core
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            clip = d / "c.mp4"
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3",
                            "-pix_fmt", "yuv420p", str(clip)], check=True)
            a = d / "t.ass"
            a.write_text(ass(r"Dialogue: 1,0:00:00.20,0:00:02.00,S,,0,0,0,,{\an5\fad(200,200)}Hello"), encoding="utf-8")
            with mock.patch.object(core, "_has_ass_filter", return_value=False):
                res = core.render([], None, d / "o.mp4", cuts=[{"file": str(clip), "start": 0, "dur": 2}],
                                  overlay_ass=str(a), short_side=360)
            self.assertIs(res["textAnimation"], True)
            self.assertTrue(any("Pillow" in w for w in res["warnings"]))
            self.assertGreater((d / "o.mp4").stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
