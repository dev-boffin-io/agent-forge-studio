"""Voice casting for the TTS worker (pure Python, no dependencies).

edge-tts only knows rate / pitch / volume, so "a child", "an old man", "angry" or "whispering" are built
from three honest tools:

  1. the right neural voice for the language and gender (a real child voice where Microsoft has one),
  2. per-emotion prosody (speed, pitch, loudness) that changes sentence by sentence,
  3. an ffmpeg effect chain: formant-style pitch shift for age / gender, tremolo for fear, vibrato for old or
     crying voices, band-limiting for whispers, drive for shouting.

Nothing here talks to the network. The worker (main.py) applies the result.
"""

from __future__ import annotations

import math
import re

# ---------------------------------------------------------------------------------------------- voices
# language -> gender -> edge-tts voices, best first. A voice that does not exist on the service is skipped at
# run time (the worker falls back to the language's default voice), so a missing name never breaks a video.
VOICE_TABLE: dict[str, dict[str, list[str]]] = {
    "en": {"male": ["en-US-ChristopherNeural", "en-US-GuyNeural", "en-GB-RyanNeural", "en-US-EricNeural"],
           "female": ["en-US-AriaNeural", "en-US-JennyNeural", "en-GB-SoniaNeural", "en-US-MichelleNeural"],
           "child": ["en-US-AnaNeural"]},
    "bn": {"male": ["bn-BD-PradeepNeural", "bn-IN-BashkarNeural"], "female": ["bn-BD-NabanitaNeural", "bn-IN-TanishaaNeural"]},
    "hi": {"male": ["hi-IN-MadhurNeural"], "female": ["hi-IN-SwaraNeural"]},
    "mr": {"male": ["mr-IN-ManoharNeural"], "female": ["mr-IN-AarohiNeural"]},
    "gu": {"male": ["gu-IN-NiranjanNeural"], "female": ["gu-IN-DhwaniNeural"]},
    "ta": {"male": ["ta-IN-ValluvarNeural"], "female": ["ta-IN-PallaviNeural"]},
    "te": {"male": ["te-IN-MohanNeural"], "female": ["te-IN-ShrutiNeural"]},
    "kn": {"male": ["kn-IN-GaganNeural"], "female": ["kn-IN-SapnaNeural"]},
    "ml": {"male": ["ml-IN-MidhunNeural"], "female": ["ml-IN-SobhanaNeural"]},
    "si": {"male": ["si-LK-SameeraNeural"], "female": ["si-LK-ThiliniNeural"]},
    "ur": {"male": ["ur-PK-AsadNeural"], "female": ["ur-PK-UzmaNeural"]},
    "ar": {"male": ["ar-SA-HamedNeural"], "female": ["ar-SA-ZariyahNeural"]},
    "he": {"male": ["he-IL-AvriNeural"], "female": ["he-IL-HilaNeural"]},
    "th": {"male": ["th-TH-NiwatNeural"], "female": ["th-TH-PremwadeeNeural"]},
    "ja": {"male": ["ja-JP-KeitaNeural"], "female": ["ja-JP-NanamiNeural"]},
    "ko": {"male": ["ko-KR-InJoonNeural"], "female": ["ko-KR-SunHiNeural"]},
    "zh": {"male": ["zh-CN-YunxiNeural", "zh-CN-YunjianNeural"], "female": ["zh-CN-XiaoxiaoNeural", "zh-CN-XiaoyiNeural"]},
    "ru": {"male": ["ru-RU-DmitryNeural"], "female": ["ru-RU-SvetlanaNeural"]},
    "el": {"male": ["el-GR-NestorasNeural"], "female": ["el-GR-AthinaNeural"]},
    "es": {"male": ["es-ES-AlvaroNeural"], "female": ["es-ES-ElviraNeural"]},
    "fr": {"male": ["fr-FR-HenriNeural"], "female": ["fr-FR-DeniseNeural"]},
    "de": {"male": ["de-DE-ConradNeural"], "female": ["de-DE-KatjaNeural"]},
    "pt": {"male": ["pt-BR-AntonioNeural"], "female": ["pt-BR-FranciscaNeural"]},
    "it": {"male": ["it-IT-DiegoNeural"], "female": ["it-IT-ElsaNeural"]},
    "id": {"male": ["id-ID-ArdiNeural"], "female": ["id-ID-GadisNeural"]},
    "tr": {"male": ["tr-TR-AhmetNeural"], "female": ["tr-TR-EmelNeural"]},
    "vi": {"male": ["vi-VN-NamMinhNeural"], "female": ["vi-VN-HoaiMyNeural"]},
    "nl": {"male": ["nl-NL-MaartenNeural"], "female": ["nl-NL-ColetteNeural"]},
    "pl": {"male": ["pl-PL-MarekNeural"], "female": ["pl-PL-ZofiaNeural"]},
}

GENDER_ALIASES = {
    "m": "male", "man": "male", "boy": "male", "male": "male", "he": "male", "ছেলে": "male", "পুরুষ": "male",
    "f": "female", "woman": "female", "girl": "female", "female": "female", "she": "female", "মেয়ে": "female", "নারী": "female",
}
AGE_ALIASES = {
    "child": "child", "kid": "child", "baby": "child", "boy": "child", "girl": "child", "বাচ্চা": "child", "শিশু": "child",
    "young": "young", "teen": "young", "youth": "young", "ইয়ং": "young", "তরুণ": "young",
    "adult": "adult", "middle": "adult", "normal": "adult", "প্রাপ্তবয়স্ক": "adult",
    "elder": "elder", "old": "elder", "elderly": "elder", "senior": "elder", "grandpa": "elder", "grandma": "elder", "বুড়ো": "elder", "বৃদ্ধ": "elder",
}


def norm_gender(g) -> str | None:
    return GENDER_ALIASES.get(str(g or "").strip().lower()) if g else None


def norm_age(a) -> str:
    return AGE_ALIASES.get(str(a or "").strip().lower(), "adult") if a else "adult"


def pick_voice(lang: str, gender: str | None, age: str, default_voice: str, variant: int = 0) -> tuple[str, str | None, bool, str | None]:
    """-> (voice, voice_gender, is_child_voice, warning). `variant` picks a different voice of the same kind
    (two characters of the same gender and age then do not sound identical)."""
    table = VOICE_TABLE.get(lang)
    if not table:
        return default_voice, None, False, f"no gender voices for '{lang}', used the default voice with pitch shaping"
    gender = gender or ("female" if default_voice in table.get("female", []) else "male" if default_voice in table.get("male", []) else "female")
    if age == "child" and table.get("child"):
        return table["child"][variant % len(table["child"])], "female", True, None
    pool = table.get(gender) or table.get("male" if gender == "female" else "female") or [default_voice]
    voice_gender = gender if table.get(gender) else ("male" if gender == "female" else "female")
    return pool[variant % len(pool)], voice_gender, False, None


# ---------------------------------------------------------------------------------------------- emotions
# name -> (rate %, pitch Hz, volume %, fx). fx keys: tremolo=(Hz, depth), vibrato=(Hz, depth), lowpass, highpass, drive, breathy
EMOTIONS: dict[str, dict] = {
    "neutral": dict(rate=0, pitch=0, volume=0),
    "happy": dict(rate=6, pitch=12, volume=5),
    "excited": dict(rate=16, pitch=22, volume=12),
    "playful": dict(rate=10, pitch=14, volume=5),
    "sad": dict(rate=-14, pitch=-12, volume=-12, lowpass=6000),
    "crying": dict(rate=-18, pitch=-4, volume=-8, vibrato=(5.5, 0.22), lowpass=6500),
    "angry": dict(rate=8, pitch=-6, volume=25, drive=True),
    "shouting": dict(rate=5, pitch=10, volume=40, drive=True),
    "scared": dict(rate=14, pitch=20, volume=-5, tremolo=(7.0, 0.3)),
    "whisper": dict(rate=-10, pitch=-8, volume=-35, highpass=260, lowpass=4800),
    "calm": dict(rate=-10, pitch=-4, volume=-5),
    "serious": dict(rate=-6, pitch=-8, volume=0),
    "tired": dict(rate=-18, pitch=-12, volume=-15, lowpass=6500),
    "romantic": dict(rate=-10, pitch=-2, volume=-10, lowpass=7500),
    "sarcastic": dict(rate=-4, pitch=-4, volume=0),
    "curious": dict(rate=0, pitch=8, volume=0),
    "proud": dict(rate=-2, pitch=2, volume=10),
    "narrator": dict(rate=-6, pitch=-2, volume=0),
}
EMOTION_ALIASES = {
    "joy": "happy", "joyful": "happy", "cheerful": "happy", "glad": "happy", "খুশি": "happy", "আনন্দ": "happy",
    "thrilled": "excited", "energetic": "excited", "উত্তেজিত": "excited",
    "funny": "playful", "laugh": "playful", "laughing": "playful", "joking": "playful", "মজা": "playful",
    "unhappy": "sad", "sorrow": "sad", "grief": "sad", "depressed": "sad", "দুঃখ": "sad", "কষ্ট": "sad",
    "cry": "crying", "sobbing": "crying", "weeping": "crying", "কান্না": "crying",
    "mad": "angry", "furious": "angry", "rage": "angry", "annoyed": "angry", "রাগ": "angry",
    "yell": "shouting", "yelling": "shouting", "shout": "shouting", "scream": "shouting", "screaming": "shouting", "চিৎকার": "shouting",
    "afraid": "scared", "fear": "scared", "frightened": "scared", "nervous": "scared", "terrified": "scared", "ভয়": "scared",
    "whispering": "whisper", "quiet": "whisper", "soft": "whisper", "ফিসফিস": "whisper",
    "relaxed": "calm", "peaceful": "calm", "gentle": "calm", "শান্ত": "calm",
    "stern": "serious", "grave": "serious", "formal": "serious", "news": "serious",
    "sleepy": "tired", "exhausted": "tired", "bored": "tired", "weak": "tired",
    "love": "romantic", "loving": "romantic", "tender": "romantic", "প্রেম": "romantic",
    "sarcasm": "sarcastic", "mocking": "sarcastic", "ironic": "sarcastic",
    "question": "curious", "wondering": "curious", "surprised": "curious", "wow": "excited",
    "confident": "proud", "bold": "proud", "heroic": "proud",
    "story": "narrator", "storytelling": "narrator", "narration": "narrator", "neutral voice": "neutral", "normal": "neutral",
}


def norm_emotion(e) -> str | None:
    if not e:
        return None
    k = str(e).strip().lower()
    k = EMOTION_ALIASES.get(k, k)
    return k if k in EMOTIONS else None


# ---------------------------------------------------------------------------------------------- inline markup
_TAG = re.compile(r"\[\s*([^\[\]:=]{2,30}?)\s*(?:[:=]\s*([0-9]*\.?[0-9]+))?\s*\]")


def parse_markup(text: str) -> list[dict]:
    """Split `[sad] ... [happy:0.6] ... [pause:0.8]` text into [{text, emotion, intensity, pause_after}].
    Unknown bracket tags are left as ordinary text."""
    out: list[dict] = []
    emotion, intensity = None, None
    pos = 0
    pending = {"text": "", "emotion": None, "intensity": None}

    def flush(pause=None):
        t = pending["text"].strip()
        if t:
            out.append({"text": t, "emotion": pending["emotion"], "intensity": pending["intensity"], "pause": pause})
        elif pause is not None and out:
            out[-1]["pause"] = (out[-1]["pause"] or 0) + pause
        pending["text"] = ""

    for m in _TAG.finditer(text or ""):
        name = m.group(1).strip().lower()
        val = float(m.group(2)) if m.group(2) else None
        if name == "pause":
            pending["text"] += text[pos:m.start()]
            flush(pause=min(5.0, val if val is not None else 0.6))
            pending["emotion"], pending["intensity"] = emotion, intensity
            pos = m.end()
            continue
        emo = norm_emotion(name)
        if not emo:
            continue                                   # not ours: keep as text
        pending["text"] += text[pos:m.start()]
        flush()
        emotion, intensity = emo, (min(2.0, val) if val is not None else None)
        pending["emotion"], pending["intensity"] = emotion, intensity
        pos = m.end()
    pending["text"] += (text or "")[pos:]
    flush()
    return out


# ---------------------------------------------------------------------------------------------- auto emotion
_KEYWORDS = [
    ("scared", 0.8, ("help!", "afraid", "scared", "terrified", "run!", "ভয়", "বাঁচাও", "পালাও")),
    ("angry", 0.8, ("angry", "furious", "hate", "how dare", "stop it", "রাগ", "ঘৃণা")),
    ("sad", 0.8, ("sad", "sorry", "cry", "lost", "alone", "miss you", "goodbye", "died", "দুঃখ", "কান্না", "হারিয়ে", "একা", "মন খারাপ")),
    ("excited", 0.8, ("wow", "amazing", "incredible", "yay", "unbelievable", "দারুণ", "অসাধারণ", "বাহ")),
    ("happy", 0.7, ("happy", "glad", "thank you", "wonderful", "great news", "love it", "খুশি", "আনন্দ", "ধন্যবাদ")),
    ("romantic", 0.7, ("my love", "darling", "i love you", "ভালোবাসি", "প্রিয়")),
]


def auto_emotion(sentence: str) -> tuple[str | None, float]:
    """Cheap, explainable guess from words and punctuation. Returns (emotion or None, intensity)."""
    s = (sentence or "").strip()
    low = s.lower()
    for emo, inten, words in _KEYWORDS:
        if any(w in low for w in words):
            return emo, inten
    if s.endswith(("!", "！")) or "!!" in s:
        return "excited", 0.6
    if s.endswith(("?", "？", "؟")):
        return "curious", 0.6
    if s.endswith(("...", "…")):
        return "calm", 0.6
    letters = [c for c in s if c.isalpha()]
    if len(letters) >= 6 and sum(c.isupper() for c in letters) / len(letters) > 0.8:
        return "shouting", 0.6
    return None, 1.0


def expand(text: str, expressive: bool, split_sentences) -> list[dict]:
    """Inline markup first; with `expressive`, untagged text is split into sentences and given an auto emotion
    (adjacent sentences with the same emotion are merged so the voice is not re-started needlessly)."""
    segs = parse_markup(text) or [{"text": (text or "").strip(), "emotion": None, "intensity": None, "pause": None}]
    segs = [s for s in segs if s["text"]]
    if not expressive:
        return segs
    out: list[dict] = []
    for seg in segs:
        if seg["emotion"]:
            out.append(seg)
            continue
        for sent in split_sentences(seg["text"]) or [seg["text"]]:
            emo, inten = auto_emotion(sent)
            if out and out[-1].get("_auto") and out[-1]["emotion"] == emo and len(out[-1]["text"]) < 600:
                out[-1]["text"] += " " + sent
            else:
                out.append({"text": sent, "emotion": emo, "intensity": inten, "pause": seg["pause"], "_auto": True})
    for s in out:
        s.pop("_auto", None)
    return out


# ---------------------------------------------------------------------------------------------- shaping
AGE_SHAPE = {  # semitones (adult voice, child voice), rate %, pitch Hz, fx
    "child": dict(st=6.0, st_child_voice=1.0, rate=6, pitch=0),
    "young": dict(st=0.5, st_child_voice=0.0, rate=2, pitch=0),
    "adult": dict(st=0.0, st_child_voice=0.0, rate=0, pitch=0),
    "elder": dict(st=-1.5, st_child_voice=0.0, rate=-12, pitch=-4, vibrato=(4.6, 0.12), lowpass=6800),
}


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def _pct(s, default=0) -> int:
    m = re.match(r"^\s*([+-]?\d+)", str(s or ""))
    return int(m.group(1)) if m else default


def shape(base: dict, *, gender: str | None, age: str, emotion: str | None, intensity: float | None,
          voice_gender: str | None, child_voice: bool, semitones: float = 0.0) -> tuple[dict, dict]:
    """-> (prosody strings for edge-tts, fx dict for ffmpeg). `base` holds the request's own rate/pitch/volume."""
    emo = EMOTIONS.get(emotion or "neutral", EMOTIONS["neutral"])
    k = _clamp(1.0 if intensity is None else float(intensity), 0.0, 2.0)
    ag = AGE_SHAPE.get(age, AGE_SHAPE["adult"])
    rate = _pct(base.get("rate"), -4) + emo["rate"] * k + ag["rate"]
    pitch = _pct(base.get("pitch"), 0) + emo["pitch"] * k + ag["pitch"]
    vol = _pct(base.get("volume"), 0) + emo["volume"] * k
    st = float(semitones or 0.0) + (ag["st_child_voice"] if child_voice else ag["st"])
    if gender and voice_gender and gender != voice_gender:
        st += -4.0 if gender == "male" else 4.0
    if age == "child" and gender == "male" and child_voice:
        st -= 1.0                                      # boy: a little lower than the (female) child voice
    if age == "elder" and gender == "female":
        st += 0.5                                      # old women drop less than old men
    fx: dict = {"semitones": round(_clamp(st, -8.0, 9.0), 2)}
    for key in ("tremolo", "vibrato"):
        for src in (emo, ag):
            if key in src:
                f, d = src[key]
                if key in fx:
                    d = max(d, fx[key][1])
                fx[key] = (f, round(_clamp(d * (k if src is emo else 1.0), 0.02, 0.6), 3))
    for key in ("lowpass", "highpass"):
        vals = [src[key] for src in (emo, ag) if key in src]
        if vals:
            fx[key] = min(vals) if key == "lowpass" else max(vals)
    if emo.get("drive") and k > 0.2:
        fx["drive"] = True
    prosody = {
        "rate": f"{int(round(_clamp(rate, -60, 80))):+d}%",
        "pitch": f"{int(round(_clamp(pitch, -80, 80))):+d}Hz",
        "volume": f"{int(round(_clamp(vol, -70, 60))):+d}%",
    }
    return prosody, fx


def audio_filter(fx: dict, sample_rate: int = 24000) -> str:
    """ffmpeg -af chain for the effects. Empty string when nothing needs doing."""
    chain: list[str] = []
    st = float(fx.get("semitones") or 0.0)
    if abs(st) >= 0.15:
        r = 2 ** (st / 12.0)                           # asetrate shifts pitch AND formants (child / adult / elder feel)
        chain += [f"aresample={sample_rate}", f"asetrate={sample_rate * r:.1f}", f"aresample={sample_rate}", f"atempo={1 / r:.5f}"]
    if fx.get("vibrato"):
        f, d = fx["vibrato"]
        chain.append(f"vibrato=f={f}:d={d}")
    if fx.get("tremolo"):
        f, d = fx["tremolo"]
        chain.append(f"tremolo=f={f}:d={d}")
    if fx.get("highpass"):
        chain.append(f"highpass=f={int(fx['highpass'])}")
    if fx.get("lowpass"):
        chain.append(f"lowpass=f={int(fx['lowpass'])}")
    if fx.get("drive"):
        chain += ["acompressor=threshold=0.15:ratio=4:attack=5:release=60:makeup=2", "asoftclip=type=tanh"]
    return ",".join(chain)


# ---------------------------------------------------------------------------------------------- music mood
EMOTION_TO_MOOD = {
    "neutral": None, "narrator": None, "happy": "happy", "excited": "energetic", "playful": "playful", "sad": "sad",
    "crying": "sad", "angry": "tense", "shouting": "tense", "scared": "scary", "whisper": "mysterious", "calm": "calm",
    "serious": "tense", "tired": "sad", "romantic": "romantic", "sarcastic": "playful", "curious": "mysterious",
    "proud": "inspiring",
}
