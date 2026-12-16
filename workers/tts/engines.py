"""Speech engines for the TTS worker, behind one small interface.

    edge    edge-tts   online (Microsoft websocket). Covers ~30 languages incl. Bengali. Prosody via SSML.
    kokoro  Kokoro-82M offline (kokoro-onnx + two model files). en, es, fr, hi, it, ja, pt, zh. NO Bengali.

Selection (env YT_TTS_ENGINE, or "engine" in a request):
    auto     (default) Kokoro for the languages it speaks, when installed and its model files exist;
             edge-tts for everything else (Bengali ...). Each chunk falls back to the other engine on failure.
    kokoro   offline only: edge-tts is never contacted. A language Kokoro cannot speak is an error.
    edge     edge-tts only (the old behaviour).

This module has no FastAPI/pydantic dependency, so it is unit-testable on its own.
"""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import wave
from pathlib import Path
from typing import Callable

import langvoice

MODES = ("auto", "kokoro", "edge")


class SynthError(Exception):
    """An engine could not produce audio. `status` is the HTTP status the worker reports."""

    def __init__(self, message: str, *, status: int = 502, retryable: bool = True):
        super().__init__(message)
        self.status = status
        self.retryable = retryable


def normalize_mode(value: str | None) -> str:
    v = (value or os.environ.get("YT_TTS_ENGINE") or "auto").strip().lower()
    return v if v in MODES else "auto"


def _num(v, default: int | float):
    return v() if callable(v) else (default if v is None else v)


# ---------------------------------------------------------------------------------------------- edge-tts
_EDGE_VOICE_RE = re.compile(r"^[a-z]{2,3}-[A-Za-z]{2,4}(-[A-Za-z]+)?-\w*Neural$")


class EdgeEngine:
    name = "edge"
    online = True

    def __init__(self, retries: int | Callable[[], int] | None = None, timeout: float | Callable[[], float] | None = None):
        self._retries, self._timeout = retries, timeout

    def _module(self):
        try:
            return importlib.import_module("edge_tts")      # looked up per call: tests swap it, installs can appear later
        except ImportError:
            return None

    def installed(self) -> bool:
        return self._module() is not None

    def ready(self) -> bool:
        return self.installed()

    def supports(self, lang: str) -> bool:
        return lang in langvoice.VOICES

    def owns_voice(self, voice: str | None) -> bool:
        return bool(voice) and bool(_EDGE_VOICE_RE.match(str(voice)))

    def info(self) -> dict:
        ok = self.installed()
        return {"installed": ok, "ready": ok, "online": True, "languages": sorted(langvoice.VOICES),
                "reason": None if ok else "edge-tts is not installed (pip install edge-tts)"}

    async def synth(self, chunk: dict, voice: str, prosody: dict, part: Path) -> None:
        """One edge-tts request with a timeout and retries (timeouts, dropped sockets and
        'no audio received' happen now and then)."""
        mod = self._module()
        if mod is None:
            raise SynthError("edge-tts is not installed", status=503, retryable=False)
        retries, timeout = max(1, int(_num(self._retries, 3))), float(_num(self._timeout, 90.0))
        last: BaseException | None = None
        for attempt in range(1, retries + 1):
            try:
                await asyncio.wait_for(mod.Communicate(chunk["text"], voice, **prosody).save(str(part)), timeout)
                if part.exists() and part.stat().st_size > 0:
                    return
                last = RuntimeError("empty audio file")
            except ValueError as e:                         # bad voice/prosody: retrying cannot help
                raise SynthError(f"edge-tts rejected {voice}: {e}", status=422, retryable=False)
            except Exception as e:                          # timeout, websocket, NoAudioReceived, ...
                last = e
            part.unlink(missing_ok=True)
            if attempt < retries:
                await asyncio.sleep(min(8.0, 1.5 ** attempt) + random.random() * 0.5)
        raise SynthError(f"edge-tts failed for {chunk['lang']} text with {voice} after {retries} attempts: "
                         f"{type(last).__name__}: {last}".rstrip(": "), status=502)


# ---------------------------------------------------------------------------------------------- Kokoro
# language -> kokoro-onnx `lang` code
KOKORO_LANG = {"en": "en-us", "es": "es", "fr": "fr-fr", "hi": "hi", "it": "it", "ja": "ja", "pt": "pt-br", "zh": "cmn"}
KOKORO_DEFAULT = {"en": "af_heart", "es": "ef_dora", "fr": "ff_siwis", "hi": "hf_alpha", "it": "if_sara",
                  "ja": "jf_alpha", "pt": "pf_dora", "zh": "zf_xiaoxiao"}
KOKORO_BY_GENDER: dict[str, dict[str, list[str]]] = {
    "en": {"female": ["af_heart", "af_bella", "af_nicole", "af_sarah"], "male": ["am_adam", "am_michael", "bm_fable", "bm_george"]},
    "es": {"female": ["ef_dora"], "male": ["em_alex"]},
    "fr": {"female": ["ff_siwis"]},
    "hi": {"female": ["hf_alpha", "hf_beta"], "male": ["hm_omega", "hm_psi"]},
    "it": {"female": ["if_sara"], "male": ["im_nicola"]},
    "ja": {"female": ["jf_alpha"], "male": ["jm_kumo"]},
    "pt": {"female": ["pf_dora"], "male": ["pm_alex", "pm_santa"]},
    "zh": {"female": ["zf_xiaoxiao", "zf_xiaobei"], "male": ["zm_yunjian"]},
}
_KOKORO_VOICE_RE = re.compile(r"^[abefhijpz][fm]_[a-z0-9]+$")
_PCT_RE = re.compile(r"^([+-]?\d{1,3})%$")


def models_dir() -> Path:
    return Path(os.environ.get("YT_TTS_MODELS") or Path.home() / ".cache" / "ytforge" / "kokoro")


def _first_existing(*paths: Path) -> Path | None:
    return next((p for p in paths if p.is_file() and p.stat().st_size > 0), None)


class KokoroEngine:
    name = "kokoro"
    online = False

    def __init__(self):
        self._k = None
        self._lock = threading.Lock()                       # one synthesis at a time: the phonemizer is not thread-safe
        self._voices: set[str] | None = None
        self._warned_pitch = False

    # --- configuration
    def model_files(self) -> tuple[Path | None, Path | None]:
        d = models_dir()
        env_m, env_v = os.environ.get("YT_KOKORO_MODEL"), os.environ.get("YT_KOKORO_VOICES")
        model = Path(env_m) if env_m else _first_existing(d / "kokoro-v1.0.onnx", d / "kokoro-v1.0.int8.onnx")
        voices = Path(env_v) if env_v else _first_existing(d / "voices-v1.0.bin")
        if model and not model.is_file():
            model = None
        if voices and not voices.is_file():
            voices = None
        return model, voices

    def installed(self) -> bool:
        if "kokoro_onnx" in sys.modules:
            return True
        try:
            return importlib.util.find_spec("kokoro_onnx") is not None
        except (ImportError, ValueError):
            return False

    def _problem(self) -> str | None:
        if not self.installed():
            return "kokoro-onnx is not installed (pip install -r workers/requirements-kokoro.txt)"
        model, voices = self.model_files()
        if not model or not voices:
            return (f"Kokoro model files not found in {models_dir()} (need kokoro-v1.0.onnx and voices-v1.0.bin; "
                    "run: python fetch_kokoro.py)")
        if not shutil.which("ffmpeg"):
            return "ffmpeg is missing (needed to write mp3)"
        return None

    def ready(self) -> bool:
        return self._problem() is None

    def supports(self, lang: str) -> bool:
        return lang in KOKORO_LANG

    def owns_voice(self, voice: str | None) -> bool:
        return bool(voice) and bool(_KOKORO_VOICE_RE.match(str(voice)))

    def info(self) -> dict:
        problem = self._problem()
        model, voices = self.model_files()
        return {"installed": self.installed(), "ready": problem is None, "online": False, "languages": sorted(KOKORO_LANG),
                "model": str(model) if model else None, "voicesFile": str(voices) if voices else None, "reason": problem,
                "notBengali": True}

    # --- voices
    def _voice_map(self) -> dict[str, str]:
        m = dict(KOKORO_DEFAULT)
        try:
            m.update({k: v for k, v in json.loads(os.environ.get("YT_KOKORO_VOICE_MAP", "{}")).items() if isinstance(v, str)})
        except (ValueError, TypeError, AttributeError):
            pass
        return m

    def default_voice(self, lang: str) -> str | None:
        return self._voice_map().get(lang)

    def pick(self, lang: str, gender: str | None = None, variant: int = 0) -> str | None:
        """A voice for `lang`; with a gender, one of that gender (variant spreads characters over the pool)."""
        default = self.default_voice(lang)
        pool = (KOKORO_BY_GENDER.get(lang) or {}).get(gender or "")
        if pool:
            return pool[variant % len(pool)]
        return default

    # --- synthesis
    def _load(self):
        if self._k is None:
            model, voices = self.model_files()
            from kokoro_onnx import Kokoro                    # heavy: onnxruntime session, loaded on first use
            self._k = Kokoro(str(model), str(voices))
            try:
                self._voices = set(self._k.get_voices())
            except Exception:                                 # older kokoro-onnx: no listing, trust the names
                self._voices = None
        return self._k

    @staticmethod
    def speed_from(prosody: dict) -> float:
        m = _PCT_RE.match(str((prosody or {}).get("rate") or "0%"))
        pct = int(m.group(1)) if m else 0
        return max(0.5, min(2.0, 1.0 + pct / 100.0))

    @staticmethod
    def gain_from(prosody: dict) -> float:
        m = _PCT_RE.match(str((prosody or {}).get("volume") or "0%"))
        pct = int(m.group(1)) if m else 0
        return max(0.05, min(4.0, 1.0 + pct / 100.0))

    def _synth_blocking(self, text: str, voice: str, lang: str, prosody: dict, part: Path) -> None:
        import numpy as np
        with self._lock:
            k = self._load()
            if self._voices is not None and voice not in self._voices:
                fallback = self.default_voice(lang)
                if not fallback or fallback not in self._voices:
                    raise SynthError(f"Kokoro has no voice '{voice}'", status=422, retryable=False)
                voice = fallback
            samples, rate = k.create(text, voice=voice, speed=self.speed_from(prosody), lang=KOKORO_LANG[lang])
        data = np.clip(np.asarray(samples, dtype="float32"), -1.0, 1.0)
        if data.size == 0:
            raise SynthError("Kokoro produced no samples", retryable=False)
        pcm = (data * 32767.0).astype("<i2")
        wav = part.with_suffix(".kokoro.wav")
        try:
            with wave.open(str(wav), "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(int(rate))
                w.writeframes(pcm.tobytes())
            gain = self.gain_from(prosody)
            cmd = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", str(wav)]
            if abs(gain - 1.0) > 0.01:
                cmd += ["-af", f"volume={gain:.3f}"]
            cmd += ["-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", str(part)]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
            if proc.returncode != 0 or not part.exists() or part.stat().st_size == 0:
                tail = (proc.stderr or "").strip().splitlines()[-1:] or ["no output"]
                raise SynthError(f"ffmpeg could not encode Kokoro audio ({tail[0]})", retryable=False)
        finally:
            wav.unlink(missing_ok=True)

    async def synth(self, chunk: dict, voice: str, prosody: dict, part: Path) -> None:
        lang = chunk["lang"]
        if lang not in KOKORO_LANG:
            raise SynthError(f"Kokoro cannot speak '{lang}'", status=422, retryable=False)
        problem = self._problem()
        if problem:
            raise SynthError(problem, status=503, retryable=False)
        try:
            await asyncio.to_thread(self._synth_blocking, chunk["text"], voice, lang, prosody, part)
        except SynthError:
            part.unlink(missing_ok=True)
            raise
        except Exception as e:
            part.unlink(missing_ok=True)
            raise SynthError(f"Kokoro failed for {lang} text with {voice}: {type(e).__name__}: {e}", retryable=False)


# ---------------------------------------------------------------------------------------------- router
class Router:
    """Chooses which engine speaks a chunk, and in which order to try them."""

    def __init__(self, edge: EdgeEngine, kokoro: KokoroEngine):
        self.edge, self.kokoro = edge, kokoro

    def chain(self, lang: str, *, explicit: str | None = None, mode: str | None = None, gender: str | None = None,
              variant: int = 0, edge_voice: str | None = None, edge_default: str | None = None) -> list[tuple[object, str]]:
        """[(engine, voice), ...] in the order to try. `edge_voice` is the edge-tts voice the caller picked
        (language / gender / age rules), `edge_default` the language's plain voice used as a last resort.
        Raises SynthError when nothing can speak `lang` in this mode."""
        mode = normalize_mode(mode)
        explicit = None if (not explicit or explicit.lower() == "auto") else explicit
        k_ok = self.kokoro.ready() and self.kokoro.supports(lang)
        e_ok = self.edge.installed()
        edge_entries: list[tuple[object, str]] = []
        if edge_voice:
            edge_entries.append((self.edge, edge_voice))
            if edge_default and edge_default != edge_voice:
                edge_entries.append((self.edge, edge_default))
        kokoro_entries: list[tuple[object, str]] = []
        if k_ok:
            kv = explicit if (explicit and self.kokoro.owns_voice(explicit)) else self.kokoro.pick(lang, gender, variant)
            if kv:
                kokoro_entries.append((self.kokoro, kv))

        if mode == "edge":
            order = edge_entries if e_ok else []
        elif mode == "kokoro":
            if not kokoro_entries:
                why = (f"Kokoro cannot speak '{lang}' (it covers {', '.join(sorted(KOKORO_LANG))})" if not self.kokoro.supports(lang)
                       else (self.kokoro._problem() or "Kokoro is not ready"))
                raise SynthError(f"engine 'kokoro' (offline only) cannot be used: {why}. Use engine 'auto' or 'edge' for this language.",
                                 status=422 if not self.kokoro.supports(lang) else 503, retryable=False)
            order = kokoro_entries
        else:                                                # auto
            if explicit and self.edge.owns_voice(explicit):  # the caller named an edge voice: honour it first
                order = (edge_entries if e_ok else []) + kokoro_entries
            else:
                order = kokoro_entries + (edge_entries if e_ok else [])
        if not order:
            raise SynthError(f"no speech engine can speak '{lang}' (mode {mode}): "
                             f"edge-tts {'ok' if e_ok else 'not installed'}, Kokoro "
                             f"{'ready' if self.kokoro.ready() else (self.kokoro._problem() or 'not ready')}", status=503, retryable=False)
        return order

    async def synth(self, chain: list[tuple[object, str]], chunk: dict, prosody: dict, part: Path,
                    sem: asyncio.Semaphore, warnings: list[str]) -> dict:
        """Try the chain in order; returns {"engine", "voice"} of the one that produced `part`."""
        last: SynthError | None = None
        for i, (engine, voice) in enumerate(chain):
            try:
                async with sem:
                    await engine.synth(chunk, voice, prosody, part)
                if part.exists() and part.stat().st_size > 0:
                    if i and last is not None:
                        prev_engine, prev_voice = chain[i - 1]
                        if prev_engine is engine:           # same engine, plain voice: the old wording callers/tests rely on
                            msg = f"voice {prev_voice} is not available on the service, used {voice}"
                        else:
                            msg = f"{prev_engine.name} failed ({_short(last)}); used {engine.name} ({voice})"
                        if msg not in warnings:
                            warnings.append(msg)
                    return {"engine": engine.name, "voice": voice}
                last = SynthError(f"{engine.name} produced an empty file")
            except SynthError as e:
                last = e
            part.unlink(missing_ok=True)
        assert last is not None
        tried = " -> ".join(f"{e.name}:{v}" for e, v in chain)
        raise SynthError(f"all speech engines failed for {chunk['lang']} text [{tried}]: {last}", status=last.status, retryable=False)

    # --- reporting
    def routing(self, mode: str | None = None) -> dict[str, str]:
        out: dict[str, str] = {}
        for lang in sorted(langvoice.VOICES):
            try:
                voice = langvoice.VOICES[lang]
                first = self.chain(lang, mode=mode, edge_voice=voice, edge_default=voice)[0][0]
                out[lang] = first.name
            except SynthError:
                out[lang] = "none"
        return out

    def describe(self, mode: str | None = None) -> dict:
        m = normalize_mode(mode)
        routing = self.routing(m)
        return {"engine": m, "engines": {"edge": self.edge.info(), "kokoro": self.kokoro.info()}, "routing": routing,
                "offlineLanguages": sorted(l for l, e in routing.items() if e == "kokoro")}


def _short(e: BaseException, limit: int = 140) -> str:
    s = str(e).replace("\n", " ")
    return s if len(s) <= limit else s[: limit - 1] + "…"
