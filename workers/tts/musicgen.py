"""Mood-driven background music, generated locally (pure Python synthesis + ffmpeg polish, no downloads).

A mood (happy, sad, calm, romantic, epic, tense, mysterious, scary, playful, energetic, inspiring, nostalgic)
picks a tempo, key, scale, chord progression and instruments. One seamless loop is synthesised (pad, bass,
arpeggio, melody, soft drums), then ffmpeg loops it to the requested length with reverb, filtering and fades.
Several moods in a row (`sections`) are crossfaded, so the music can follow the story.

This is real, original, royalty-free music, but it is simple synthesised music (think calm game / documentary
underscore), not a recorded band. For a recorded or vocal track use a Wan2GP audio model or drop files in music/.
"""

from __future__ import annotations

import math
import os
import random
import re
import shutil
import subprocess
import tempfile
import wave
from array import array
from itertools import accumulate, repeat
from operator import mul
from pathlib import Path

SR = 22050
_N = 4096
_MASK = _N - 1
_SIN = [math.sin(2 * math.pi * i / _N) for i in range(_N)]

SCALES = {
    "major": [0, 2, 4, 5, 7, 9, 11], "minor": [0, 2, 3, 5, 7, 8, 10], "dorian": [0, 2, 3, 5, 7, 9, 10],
    "phrygian": [0, 1, 3, 5, 7, 8, 10], "lydian": [0, 2, 4, 6, 7, 9, 11], "harmonic": [0, 2, 3, 5, 7, 8, 11],
}

# root = MIDI note of the tonic (pads/bass sit around it); prog = chord degrees (0-based); bpc = bars per chord
MOODS: dict[str, dict] = {
    "happy": dict(bpm=112, root=48, scale="major", prog=[0, 4, 5, 3], bpc=1, pad=0.5, bass="rootfifth", arp="broken", melody=0.6, inst="pluck", oct=1, drums="soft", lp=9500, echo=0.22),
    "sad": dict(bpm=66, root=45, scale="minor", prog=[0, 5, 3, 4], bpc=1, pad=1.0, bass="long", arp="slow", melody=0.34, inst="soft", oct=1, drums="none", lp=4800, echo=0.4),
    "calm": dict(bpm=72, root=48, scale="major", prog=[0, 5, 3, 4], bpc=1, pad=1.0, bass="long", arp="updown", melody=0.25, inst="bell", oct=1, drums="none", lp=6800, echo=0.38),
    "romantic": dict(bpm=78, root=53, scale="major", prog=[0, 5, 1, 4], bpc=1, pad=0.9, bass="long", arp="broken", melody=0.4, inst="soft", oct=1, drums="none", lp=7000, echo=0.35),
    "epic": dict(bpm=96, root=50, scale="minor", prog=[0, 5, 2, 6], bpc=1, pad=1.0, bass="eighths", arp="none", melody=0.5, inst="brass", oct=1, drums="march", lp=8500, echo=0.3),
    "tense": dict(bpm=100, root=52, scale="phrygian", prog=[0, 1, 0, 6], bpc=1, pad=0.6, bass="pulse", arp="none", melody=0.18, inst="bell", oct=1, drums="pulse", lp=5200, echo=0.3),
    "mysterious": dict(bpm=70, root=48, scale="harmonic", prog=[0, 3, 0, 4], bpc=1, pad=0.8, bass="drone", arp="slow", melody=0.22, inst="bell", oct=2, drums="none", lp=5600, echo=0.5),
    "scary": dict(bpm=58, root=40, scale="phrygian", prog=[0, 1, 0, 1], bpc=1, pad=0.7, bass="drone", arp="none", melody=0.1, inst="bell", oct=2, drums="heart", lp=3600, echo=0.5),
    "playful": dict(bpm=128, root=55, scale="major", prog=[0, 3, 0, 4], bpc=1, pad=0.25, bass="bounce", arp="up", melody=0.7, inst="pluck", oct=1, drums="offbeat", lp=10000, echo=0.15),
    "energetic": dict(bpm=128, root=45, scale="minor", prog=[0, 5, 2, 6], bpc=1, pad=0.5, bass="eighths", arp="up", melody=0.5, inst="pluck", oct=1, drums="drive", lp=9500, echo=0.2),
    "inspiring": dict(bpm=90, root=50, scale="major", prog=[0, 4, 5, 3], bpc=1, pad=0.9, bass="rootfifth", arp="broken", melody=0.45, inst="soft", oct=1, drums="soft", lp=8500, echo=0.3),
    "nostalgic": dict(bpm=80, root=55, scale="major", prog=[0, 2, 5, 4], bpc=1, pad=0.6, bass="long", arp="slow", melody=0.5, inst="bell", oct=1, drums="none", lp=6000, echo=0.4),
}

MOOD_ALIASES = {
    "joy": "happy", "joyful": "happy", "cheerful": "happy", "fun": "playful", "funny": "playful", "comedy": "playful", "comic": "playful",
    "sorrow": "sad", "sorrowful": "sad", "melancholy": "sad", "emotional": "sad", "cry": "sad", "crying": "sad", "loss": "sad",
    "peaceful": "calm", "relax": "calm", "relaxing": "calm", "soft": "calm", "ambient": "calm", "chill": "calm", "sleep": "calm", "neutral": "calm", "documentary": "calm",
    "love": "romantic", "heroic": "epic", "cinematic": "epic", "battle": "epic", "war": "epic", "trailer": "epic", "adventure": "epic",
    "suspense": "tense", "thriller": "tense", "angry": "tense", "anger": "tense", "danger": "tense", "serious": "tense", "conflict": "tense", "dramatic": "tense",
    "mystery": "mysterious", "curious": "mysterious", "magic": "mysterious", "whisper": "mysterious", "secret": "mysterious", "detective": "mysterious",
    "horror": "scary", "fear": "scary", "scared": "scary", "creepy": "scary", "dark": "scary", "ghost": "scary", "spooky": "scary",
    "excited": "energetic", "action": "energetic", "sport": "energetic", "sports": "energetic", "fast": "energetic", "party": "energetic", "dance": "energetic", "hype": "energetic",
    "motivational": "inspiring", "uplifting": "inspiring", "hope": "inspiring", "success": "inspiring", "proud": "inspiring", "corporate": "inspiring",
    "memory": "nostalgic", "childhood": "nostalgic", "retro": "nostalgic", "vintage": "nostalgic", "old": "nostalgic", "past": "nostalgic",
}

# keywords (English + Bengali) used to guess a mood from a script or idea
MOOD_WORDS = {
    "happy": ("happy", "joy", "celebrate", "celebration", "birthday", "festival", "smile", "খুশি", "আনন্দ", "উৎসব"),
    "sad": ("sad", "cry", "lonely", "lost", "grief", "death", "died", "goodbye", "miss", "দুঃখ", "কান্না", "একা", "হারিয়ে", "বিদায়"),
    "calm": ("calm", "peace", "relax", "nature", "morning", "meditat", "শান্ত", "প্রকৃতি", "ভোর"),
    "romantic": ("love", "romance", "wedding", "heart", "প্রেম", "ভালোবাসা", "বিয়ে"),
    "epic": ("epic", "hero", "battle", "war", "legend", "king", "empire", "বীর", "যুদ্ধ", "রাজা", "ইতিহাস"),
    "tense": ("danger", "threat", "chase", "escape", "crime", "attack", "angry", "বিপদ", "রাগ", "হামলা"),
    "mysterious": ("mystery", "secret", "hidden", "treasure", "ancient", "unknown", "রহস্য", "গোপন", "গুপ্তধন", "অজানা"),
    "scary": ("horror", "ghost", "scary", "haunted", "dark", "monster", "ভূত", "ভয়", "অন্ধকার", "দানব"),
    "playful": ("funny", "joke", "game", "kids", "cartoon", "prank", "মজা", "হাসি", "খেলা"),
    "energetic": ("fast", "race", "sport", "workout", "fight", "action", "দৌড়", "প্রতিযোগিতা", "লড়াই"),
    "inspiring": ("success", "dream", "learn", "growth", "motivat", "future", "সাফল্য", "স্বপ্ন", "শেখা", "ভবিষ্যৎ"),
    "nostalgic": ("remember", "childhood", "memories", "old days", "village", "স্মৃতি", "ছোটবেলা", "গ্রাম"),
}


def resolve_mood(mood: str | None = None, text: str | None = None, default: str = "calm") -> str:
    k = (mood or "").strip().lower()
    k = MOOD_ALIASES.get(k, k)
    if k in MOODS:
        return k
    hay = f"{mood or ''} {text or ''}".lower()
    best, score = default, 0
    for name, words in MOOD_WORDS.items():
        s = sum(hay.count(w) for w in words)
        if s > score:
            best, score = name, s
    return best if best in MOODS else default


# ---------------------------------------------------------------------------------------------- synthesis
def _hz(m: float) -> float:
    return 440.0 * 2 ** ((m - 69) / 12.0)


def _scale_note(root: int, scale: list[int], idx: int) -> int:
    octave, deg = divmod(idx, 7)
    return root + scale[deg] + 12 * octave


def _osc(freq: float, n: int, harmonics) -> list[float]:
    """Additive tone from the sine table, fixed-point phase (fast list comprehensions only)."""
    incs = [(int(freq * r / SR * _N * 65536), a) for r, a in harmonics if freq * r < SR / 2.2]
    if not incs:
        return [0.0] * n
    if len(incs) == 1:
        (i1, a1), = incs
        return [a1 * _SIN[(k * i1 >> 16) & _MASK] for k in range(n)]
    if len(incs) == 2:
        (i1, a1), (i2, a2) = incs
        return [a1 * _SIN[(k * i1 >> 16) & _MASK] + a2 * _SIN[(k * i2 >> 16) & _MASK] for k in range(n)]
    (i1, a1), (i2, a2), (i3, a3) = incs[:3]
    return [a1 * _SIN[(k * i1 >> 16) & _MASK] + a2 * _SIN[(k * i2 >> 16) & _MASK] + a3 * _SIN[(k * i3 >> 16) & _MASK] for k in range(n)]


def _env_adsr(n: int, attack: int, release: int) -> list[float]:
    attack, release = max(1, min(attack, n // 2)), max(1, min(release, n // 2))
    up = [(i / attack) ** 2 * (3 - 2 * i / attack) for i in range(attack)]
    down = [(1 - i / release) ** 2 * (3 - 2 * (1 - i / release)) for i in range(release)]
    return up + [1.0] * (n - attack - release) + down


def _env_decay(n: int, tau: float, attack: int = 40) -> list[float]:
    d = math.exp(-1.0 / (tau * SR))
    body = list(accumulate(repeat(d, n - 1), mul, initial=1.0))
    a = max(1, min(attack, n))
    return [body[i] * (i / a) for i in range(a)] + body[a:]


INSTRUMENTS = {  # harmonics, envelope kind, tau
    "pluck": (((1, 1.0), (2, 0.35), (3, 0.15)), "decay", 0.22),
    "bell": (((1, 1.0), (2.76, 0.35), (5.4, 0.12)), "decay", 0.9),
    "soft": (((1, 1.0), (2, 0.25)), "adsr", 0.0),
    "brass": (((1, 1.0), (3, 0.4), (5, 0.2)), "adsr", 0.0),
}


class _Buf:
    """Circular mix buffer: anything that runs past the end wraps to the start, so the loop is seamless."""

    def __init__(self, n: int):
        self.n = n
        self.data = [0.0] * n

    def add(self, start: int, samples: list[float], gain: float) -> None:
        start %= self.n
        end = start + len(samples)
        if end <= self.n:
            self.data[start:end] = [b + gain * s for b, s in zip(self.data[start:end], samples)]
        else:
            cut = self.n - start
            self.add(start, samples[:cut], gain)
            self.add(0, samples[cut:], gain)


def _note(buf: _Buf, start: int, midi: float, dur: int, gain: float, inst: str, attack_s=0.01, release_s=0.08) -> None:
    harm, kind, tau = INSTRUMENTS[inst]
    wave_ = _osc(_hz(midi), dur, harm)
    if kind == "decay":
        env = _env_decay(dur, tau * (1.0 if midi < 80 else 0.7))
    else:
        env = _env_adsr(dur, int(attack_s * SR), int(release_s * SR))
    buf.add(start, [s * e for s, e in zip(wave_, env)], gain)


def _noise(n: int, rnd: random.Random) -> list[float]:
    return [rnd.uniform(-1, 1) for _ in range(n)]


def _kick(n_s: float = 0.16) -> list[float]:
    n = int(n_s * SR)
    out, ph = [], 0.0
    for i in range(n):
        f = 45 + 90 * math.exp(-i / (0.03 * SR))
        ph += f / SR
        out.append(math.sin(2 * math.pi * ph) * math.exp(-i / (0.06 * SR)))
    return out


def _hat(rnd: random.Random, n_s: float = 0.045) -> list[float]:
    n = int(n_s * SR)
    raw = _noise(n + 1, rnd)
    return [(raw[i + 1] - raw[i]) * 0.5 * math.exp(-i / (0.012 * SR)) for i in range(n)]


def _snare(rnd: random.Random, n_s: float = 0.14) -> list[float]:
    n = int(n_s * SR)
    return [(rnd.uniform(-1, 1) * 0.7 + math.sin(2 * math.pi * 190 * i / SR) * 0.4) * math.exp(-i / (0.04 * SR)) for i in range(n)]


def _build_loop(mood: str, seed: int, bpm: float | None = None) -> tuple[list[float], dict]:
    m = MOODS[mood]
    rnd = random.Random(f"{mood}:{seed}")
    bpm = float(bpm or m["bpm"])
    beat = 60.0 / bpm
    scale = SCALES[m["scale"]]
    bar_n = int(round(4 * beat * SR))
    bars_per_chord = m["bpc"]
    chord_n = bar_n * bars_per_chord
    reps = 2 if 4 * chord_n / SR <= 12.5 else 1
    chords = m["prog"] * reps
    total = chord_n * len(chords)
    buf = _Buf(total)
    root = m["root"]
    step = int(round(beat * SR / 2))                         # one eighth note
    steps_per_chord = chord_n // step

    def chord_tones(deg: int) -> list[int]:
        return [_scale_note(root, scale, deg + o) for o in (0, 2, 4)]

    last_melody = rnd.randrange(0, 4)
    for ci, deg in enumerate(chords):
        base = ci * chord_n
        tones = chord_tones(deg)
        # pad: slow swells, each chord overlaps into the next
        if m["pad"] > 0:
            n = int(chord_n * 1.18)
            for t in tones + [tones[0] + 12]:
                _note(buf, base, t + 12, n, 0.11 * m["pad"], "soft", attack_s=chord_n / SR * 0.35, release_s=chord_n / SR * 0.4)
        # bass
        bnote = tones[0] - 12
        kind = m["bass"]
        if kind == "long":
            _note(buf, base, bnote, int(chord_n * 0.98), 0.22, "soft", 0.04, 0.5)
        elif kind == "drone":
            _note(buf, base, bnote - 0 if mood != "scary" else bnote, int(chord_n * 1.1), 0.2, "soft", 0.6, 0.9)
            if mood in ("mysterious", "scary"):
                _note(buf, base, bnote + (6 if mood == "scary" else 7), int(chord_n * 1.1), 0.07, "soft", 0.8, 1.0)
        elif kind == "rootfifth":
            for s in range(0, steps_per_chord, 4):
                _note(buf, base + s * step, bnote + (7 if (s // 4) % 2 else 0), step * 3, 0.2, "pluck")
        elif kind == "bounce":
            for s in range(0, steps_per_chord, 2):
                _note(buf, base + s * step, bnote + (12 if (s // 2) % 2 else 0), int(step * 1.4), 0.2, "pluck")
        elif kind in ("eighths", "pulse"):
            for s in range(steps_per_chord):
                accent = 1.0 if s % 4 == 0 else 0.6
                _note(buf, base + s * step, bnote + (0 if kind == "eighths" or s % 2 == 0 else 1 if m["scale"] == "phrygian" else 0), int(step * 0.9), 0.15 * accent, "pluck")
        # arpeggio
        arp = m["arp"]
        if arp != "none":
            seq = tones + [tones[0] + 12]
            stepping = 1 if arp in ("broken", "up") else 2
            idx = 0
            order = [0, 1, 2, 3, 2, 1] if arp in ("updown", "slow") else [0, 2, 1, 3] if arp == "broken" else [0, 1, 2, 3]
            for s in range(0, steps_per_chord, stepping):
                note = seq[order[idx % len(order)]] + 12
                idx += 1
                inst = "bell" if arp in ("slow", "updown") else "pluck"
                _note(buf, base + s * step, note, int(step * (3 if arp == "slow" else 1.6)), 0.075, inst)
        # melody on the scale, chord tones on strong beats
        if m["melody"] > 0:
            s = 0
            while s < steps_per_chord:
                if rnd.random() < m["melody"]:
                    strong = s % 4 == 0
                    if strong:
                        cand = [tones[0], tones[1], tones[2]]
                        idx_deg = deg + rnd.choice([0, 2, 4]) + 7 * m["oct"]
                        note = _scale_note(root, scale, idx_deg)
                        if rnd.random() < 0.4:
                            note = cand[rnd.randrange(3)] + 12 * m["oct"]
                        last_melody = idx_deg
                    else:
                        last_melody = max(deg + 7, min(deg + 7 + 7 * m["oct"] + 4, last_melody + rnd.choice([-2, -1, 1, 2])))
                        note = _scale_note(root, scale, last_melody)
                    length = rnd.choice([1, 2, 2, 3]) if m["inst"] != "bell" else rnd.choice([2, 3, 4])
                    inst = m["inst"]
                    _note(buf, base + s * step, note + 12 * (0 if m["oct"] > 1 else 0), step * length, 0.13 if inst != "brass" else 0.08, inst,
                          attack_s=0.03 if inst in ("soft", "brass") else 0.01, release_s=0.15)
                    s += length if rnd.random() < 0.6 else 1
                else:
                    s += 1
        # drums
        drums = m["drums"]
        if drums != "none":
            kick, hat, snare = _kick(), _hat(rnd), _snare(rnd)
            for s in range(steps_per_chord):
                pos = base + s * step
                if drums == "soft":
                    if s % 8 == 0:
                        buf.add(pos, kick, 0.20)
                    if s % 2 == 1:
                        buf.add(pos, hat, 0.05)
                elif drums == "offbeat":
                    if s % 4 == 0:
                        buf.add(pos, kick, 0.2)
                    if s % 4 == 2:
                        buf.add(pos, hat, 0.09)
                elif drums == "drive":
                    if s % 2 == 0:
                        buf.add(pos, kick, 0.3)
                    if s % 4 == 2:
                        buf.add(pos, snare, 0.13)
                    buf.add(pos, hat, 0.06 if s % 2 else 0.04)
                elif drums == "march":
                    if s % 4 == 0:
                        buf.add(pos, kick, 0.34)
                    if s % 4 == 2:
                        buf.add(pos, snare, 0.2)
                elif drums == "pulse":
                    if s % 2 == 0:
                        buf.add(pos, hat, 0.06)
                    if s % 8 == 0:
                        buf.add(pos, kick, 0.14)
                elif drums == "heart":
                    if s % 8 == 0:
                        buf.add(pos, kick, 0.28)
                    if s % 8 == 1:
                        buf.add(pos, kick, 0.18)
    peak = max(max(buf.data), -min(buf.data), 1e-6)
    scale_k = 0.82 / peak
    info = {"bpm": bpm, "scale": m["scale"], "loop_seconds": round(total / SR, 2), "chords": chords}
    return [x * scale_k for x in buf.data], info


_LOOP_CACHE: dict[tuple, tuple[list[float], dict]] = {}


def _write_wav(path: Path, samples: list[float]) -> None:
    pcm = array("h", [int(max(-1.0, min(1.0, x)) * 32767) for x in samples])
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def _ffmpeg(args: list[str], timeout: int = 600) -> None:
    exe = shutil.which("ffmpeg")
    if not exe:
        raise RuntimeError("ffmpeg is required to finish the music (apt/pkg install ffmpeg)")
    proc = subprocess.run([exe, "-nostdin", "-y", "-v", "error", *args], capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + ((proc.stderr or "").strip().splitlines() or ["no output"])[-1])


def _render_section(mood: str, seconds: float, seed: int, bpm: float | None, tmp: Path, name: str, fade_in: float, fade_out: float) -> Path:
    key = (mood, seed, bpm)
    if key not in _LOOP_CACHE:
        if len(_LOOP_CACHE) > 8:
            _LOOP_CACHE.clear()
        _LOOP_CACHE[key] = _build_loop(mood, seed, bpm)
    samples, _ = _LOOP_CACHE[key]
    loop = tmp / f"{name}.loop.wav"
    _write_wav(loop, samples)
    m = MOODS[mood]
    out = tmp / f"{name}.wav"
    echo = float(m["echo"])
    delay = int(60000 / (bpm or m["bpm"]) * 0.75)
    chain = [f"lowpass=f={m['lp']}", f"aecho=0.8:0.55:{delay}|{delay * 2}:{echo:.2f}|{echo * 0.6:.2f}"]
    if fade_in > 0:
        chain.append(f"afade=t=in:d={fade_in:.2f}")
    if fade_out > 0:
        chain.append(f"afade=t=out:st={max(0.0, seconds - fade_out):.2f}:d={fade_out:.2f}")
    _ffmpeg(["-stream_loop", "-1", "-i", str(loop), "-t", f"{seconds:.3f}", "-af", ",".join(chain), "-ar", "44100", "-ac", "2", str(out)])
    return out


def generate(out: str | os.PathLike, *, mood: str | None = None, seconds: float = 30.0, seed: int = 0, bpm: float | None = None,
             sections: list[dict] | None = None, text: str | None = None, crossfade: float = 2.0, bitrate: str = "128k") -> dict:
    """Write an mp3 (or .wav) of `seconds` to `out`. `sections` = [{"mood", "seconds"}...] follows a story."""
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    plan: list[dict] = []
    if sections:
        for s in sections:
            plan.append({"mood": resolve_mood(s.get("mood"), s.get("text")), "seconds": max(3.0, min(300.0, float(s.get("seconds") or 10)))})
    else:
        plan.append({"mood": resolve_mood(mood, text), "seconds": max(3.0, min(600.0, float(seconds or 30)))})
    plan = _merge_short(plan, 6.0)
    tmp = Path(tempfile.mkdtemp(prefix="ytforge-music-"))
    try:
        cf = max(0.0, min(float(crossfade), 4.0))
        parts: list[Path] = []
        for i, sec in enumerate(plan):
            extra = cf if i < len(plan) - 1 else 0.0          # the overlap eaten by the crossfade
            length = sec["seconds"] + extra
            parts.append(_render_section(sec["mood"], length, seed + i, bpm, tmp, f"s{i}",
                                         fade_in=2.0 if i == 0 else 0.0, fade_out=3.0 if i == len(plan) - 1 else 0.0))
        merged = parts[0]
        for i, nxt in enumerate(parts[1:], start=1):
            dst = tmp / f"x{i}.wav"
            _ffmpeg(["-i", str(merged), "-i", str(nxt), "-filter_complex", f"acrossfade=d={cf:.2f}:c1=tri:c2=tri", str(dst)])
            merged = dst
        staged = out.with_name(f".{out.stem}.{os.getpid()}.part{out.suffix}")
        codec = ["-c:a", "libmp3lame", "-b:a", bitrate] if out.suffix.lower() == ".mp3" else []
        _ffmpeg(["-i", str(merged), "-af", "loudnorm=I=-18:TP=-2:LRA=11", "-ar", "44100", *codec, str(staged)])
        os.replace(staged, out)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    total = sum(p["seconds"] for p in plan)
    return {"audio": str(out), "duration": round(total, 2), "mood": plan[0]["mood"], "sections": plan,
            "bpm": float(bpm or MOODS[plan[0]["mood"]]["bpm"]), "seed": seed, "generated": True}


def _merge_short(plan: list[dict], minimum: float) -> list[dict]:
    """A section shorter than `minimum` seconds is folded into its neighbour; equal neighbours are joined."""
    out: list[dict] = []
    for sec in plan:
        if out and (out[-1]["mood"] == sec["mood"] or sec["seconds"] < minimum):
            out[-1] = {"mood": out[-1]["mood"], "seconds": out[-1]["seconds"] + sec["seconds"]}
        else:
            out.append(dict(sec))
    if len(out) > 1 and out[0]["seconds"] < minimum:
        out[1] = {"mood": out[1]["mood"], "seconds": out[1]["seconds"] + out[0]["seconds"]}
        out.pop(0)
    return out


def mix_under_voice(voice: str, music: str, out: str, volume: float = 0.16, duck: bool = True) -> None:
    """Voice on top, music underneath (ducked while someone speaks). Output is an mp3 as long as the voice."""
    vol = max(0.02, min(float(volume), 1.0))
    if duck:
        graph = (f"[0:a]asplit=2[v1][v2];[1:a]volume={vol}[m];"
                 f"[m][v2]sidechaincompress=threshold=0.03:ratio=8:attack=25:release=500[d];"
                 f"[v1][d]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[o]")
    else:
        graph = f"[1:a]volume={vol}[m];[0:a][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[o]"
    out_p = Path(out)
    staged = out_p.with_name(f".{out_p.stem}.{os.getpid()}.part{out_p.suffix}")
    args = ["-i", voice, "-i", music, "-filter_complex", graph, "-map", "[o]", "-c:a", "libmp3lame", "-b:a", "128k", str(staged)]
    try:
        _ffmpeg(args)
    except RuntimeError:                                        # old ffmpeg without amix normalize=
        _ffmpeg(["-i", voice, "-i", music, "-filter_complex", graph.replace(":normalize=0", "") + ";[o]volume=2[o2]", "-map", "[o2]",
                 "-c:a", "libmp3lame", "-b:a", "128k", str(staged)])
    os.replace(staged, out_p)
