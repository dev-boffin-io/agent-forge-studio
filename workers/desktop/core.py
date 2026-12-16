"""agent-forge-studio desktop worker core (port 8106).

Screen capture + mouse/keyboard control, behind a hard gate:

  * every call needs the PyQt6 desktop shell to be running (it sends a heartbeat by polling /shell/pending);
  * every click/type/key/hotkey is held until the person confirms it in the shell (clicks can be auto-approved for a
    few minutes; typing and key presses never can);
  * a kill switch (`Gate.stop`) cancels everything pending and refuses all further calls until the person resumes
    from the shell. The agent cannot resume.

Nothing here imports pyautogui / mss at import time, so `afs-workers check` works on machines without a display.
"""
from __future__ import annotations

import base64
import io
import json
import os
import re
import secrets
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path


class DesktopError(Exception):
    def __init__(self, message: str, status_code: int = 500):
        super().__init__(message)
        self.status_code = status_code


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


MAX_SIDE = max(320, int(os.environ.get("YT_DESKTOP_MAX_SIDE", "1280")))
CONFIRM_TIMEOUT = max(5.0, float(os.environ.get("YT_DESKTOP_CONFIRM_TIMEOUT", "120")))
SHELL_STALE = 6.0                       # seconds without a shell poll before the shell counts as gone
MAX_TYPE_CHARS = 2000
MAX_GRANT_SECONDS = 900                 # auto-approve window is capped at 15 minutes
ACTIVE_WINDOW = 4.0                     # seconds an action keeps the "agent is controlling" border lit

ACTIONS = ("click", "double_click", "right_click", "move", "drag", "scroll", "type", "key", "hotkey", "wait")
GRANTABLE = frozenset({"click", "double_click", "right_click", "move", "drag", "scroll", "wait"})   # never type/key/hotkey
ALIASES = {"left_click": "click", "type_text": "type", "press": "key", "keypress": "key", "doubleclick": "double_click",
           "rightclick": "right_click", "mouse_move": "move"}
KEY_ALIASES = {"control": "ctrl", "return": "enter", "escape": "esc", "windows": "win", "super": "win", "meta": "win",
               "del": "delete", "pgup": "pageup", "pgdn": "pagedown", "spacebar": "space"}

# combos the agent may never press: they would break the kill switch or strand the session
_BLOCKED_BASE = {frozenset({"ctrl", "alt", "esc"}), frozenset({"ctrl", "alt", "delete"}), frozenset({"win", "l"})}


def blocked_hotkeys() -> set[frozenset]:
    extra = set()
    for combo in (os.environ.get("YT_DESKTOP_BLOCK_KEYS") or "").split(","):
        keys = frozenset(normalize_key(k) for k in combo.split("+") if k.strip())
        if keys:
            extra.add(keys)
    return _BLOCKED_BASE | extra


# windows whose title says "credentials are being typed here": the agent must not type into them
LOGIN_TITLE_RE = re.compile(
    r"password|passcode|sign[ -]?in|log[ -]?in|credential|user account control|windows security|পাসওয়ার্ড|লগ ?ইন|সাইন ?ইন", re.I)


def normalize_key(k) -> str:
    k = str(k).strip().lower()
    return KEY_ALIASES.get(k, k)


def split_keys(value) -> list[str]:
    if isinstance(value, str):
        value = [p for p in re.split(r"\s*\+\s*", value.strip()) if p]
    if not isinstance(value, (list, tuple)):
        raise DesktopError("keys must be a list like [\"ctrl\", \"s\"] or a string like \"ctrl+s\"", 422)
    return [normalize_key(k) for k in value if str(k).strip()]


# ---------------------------------------------------------------------------------------------------- paths / secrets

def home_dir() -> Path:
    base = os.environ.get("AFS_DESKTOP_HOME")
    if base:
        return Path(base)
    appdata = os.environ.get("APPDATA")
    return Path(appdata) / "afs-desktop" if appdata else Path.home() / ".afs-desktop"


def shell_key() -> str:
    """Shared secret between the worker and the desktop shell (a file only the logged-in user can read)."""
    path = home_dir() / "shell.key"
    try:
        key = path.read_text(encoding="utf-8").strip()
        if key:
            return key
    except OSError:
        pass
    key = secrets.token_urlsafe(32)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".shell.key.{uuid.uuid4().hex[:6]}")
    tmp.write_text(key, encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)
    return key


# ---------------------------------------------------------------------------------------------------- geometry

def fit_size(width: int, height: int, max_side: int) -> tuple[int, int]:
    scale = min(1.0, max_side / max(width, height))
    return max(1, round(width * scale)), max(1, round(height * scale))


@dataclass
class Geometry:
    """Maps coordinates in the (downscaled) screenshot the model saw back to real screen pixels."""
    real_w: int
    real_h: int
    shot_w: int
    shot_h: int
    left: int = 0
    top: int = 0

    def to_screen(self, x: float, y: float) -> tuple[int, int]:
        if not (0 <= x <= self.shot_w and 0 <= y <= self.shot_h):
            raise DesktopError(f"({x}, {y}) is outside the screenshot ({self.shot_w}x{self.shot_h}); "
                               "use coordinates from the latest screenshot", 422)
        sx = self.left + min(self.real_w - 1, round(x * self.real_w / self.shot_w))
        sy = self.top + min(self.real_h - 1, round(y * self.real_h / self.shot_h))
        return sx, sy

    def info(self) -> dict:
        return {"screenWidth": self.real_w, "screenHeight": self.real_h, "width": self.shot_w, "height": self.shot_h,
                "scale": self.real_w / self.shot_w}


# ---------------------------------------------------------------------------------------------------- action validation

def _num(raw: dict, key: str) -> float:
    try:
        v = raw[key]
        if isinstance(v, bool):
            raise TypeError
        return float(v)
    except (KeyError, TypeError, ValueError):
        raise DesktopError(f"'{key}' must be a number (pixels in the latest screenshot)", 422) from None


def validate_action(raw: dict, geo: Geometry | None) -> dict:
    if not isinstance(raw, dict):
        raise DesktopError("action must be an object", 422)
    kind = str(raw.get("action") or "").strip().lower().replace("-", "_")
    kind = ALIASES.get(kind, kind)
    if kind not in ACTIONS:
        raise DesktopError(f"unknown action '{raw.get('action')}'; use one of: {', '.join(ACTIONS)}", 422)
    act: dict = {"action": kind}
    if kind != "wait" and kind not in ("type", "key", "hotkey") and geo is None:
        raise DesktopError("take a screenshot first (desktop_screenshot): coordinates refer to it", 409)
    if kind in ("click", "double_click", "right_click", "move"):
        act["x"], act["y"] = _num(raw, "x"), _num(raw, "y")
    elif kind == "drag":
        for k in ("x", "y", "to_x", "to_y"):
            act[k] = _num(raw, k)
    elif kind == "scroll":
        amount = int(_num(raw, "amount"))
        if amount == 0:
            raise DesktopError("scroll amount must not be 0 (positive = up, negative = down)", 422)
        act["amount"] = max(-50, min(50, amount))
        if raw.get("x") is not None and raw.get("y") is not None:
            act["x"], act["y"] = _num(raw, "x"), _num(raw, "y")
    elif kind == "type":
        text = raw.get("text")
        if not isinstance(text, str) or not text:
            raise DesktopError("'text' must be a non-empty string", 422)
        if len(text) > MAX_TYPE_CHARS:
            raise DesktopError(f"text is too long ({len(text)} > {MAX_TYPE_CHARS} characters); type it in pieces", 422)
        act["text"] = text
    elif kind == "key":
        keys = split_keys(raw.get("key") if raw.get("key") is not None else raw.get("keys"))
        if len(keys) != 1:
            raise DesktopError("'key' is a single key such as enter, tab or esc; use hotkey for combinations", 422)
        act["keys"] = keys
    elif kind == "hotkey":
        keys = split_keys(raw.get("keys") if raw.get("keys") is not None else raw.get("key"))
        if not 2 <= len(keys) <= 4:
            raise DesktopError("'keys' needs 2-4 keys, e.g. [\"ctrl\", \"s\"]", 422)
        if frozenset(keys) in blocked_hotkeys():
            raise DesktopError(f"the combination {'+'.join(keys)} is blocked", 403)
        act["keys"] = keys
    elif kind == "wait":
        act["seconds"] = max(0.0, min(10.0, _num(raw, "seconds")))
    if kind in ("click", "double_click", "right_click") and raw.get("button") in ("left", "right", "middle"):
        act["button"] = raw["button"]
    if geo is not None:                                    # bounds check now, before the person is asked
        for kx, ky in (("x", "y"), ("to_x", "to_y")):
            if kx in act:
                geo.to_screen(act[kx], act[ky])
    return act


def describe(act: dict) -> str:
    k = act["action"]
    if k in ("click", "double_click", "right_click", "move"):
        return f"{k.replace('_', ' ')} at ({act['x']:.0f}, {act['y']:.0f})"
    if k == "drag":
        return f"drag ({act['x']:.0f}, {act['y']:.0f}) → ({act['to_x']:.0f}, {act['to_y']:.0f})"
    if k == "scroll":
        return f"scroll {'up' if act['amount'] > 0 else 'down'} {abs(act['amount'])}"
    if k == "type":
        return f"type {len(act['text'])} characters"
    if k in ("key", "hotkey"):
        return f"press {'+'.join(act['keys'])}"
    return f"wait {act['seconds']:.1f}s"


# ---------------------------------------------------------------------------------------------------- gate

class Gate:
    """Confirmation queue, kill switch and shell heartbeat. All state lives behind one condition variable."""

    def __init__(self, require_shell: bool | None = None, confirm: bool | None = None, timeout: float | None = None):
        self.require_shell = _env_bool("YT_DESKTOP_REQUIRE_SHELL", True) if require_shell is None else require_shell
        self.confirm = _env_bool("YT_DESKTOP_CONFIRM", True) if confirm is None else confirm
        self.timeout = CONFIRM_TIMEOUT if timeout is None else timeout
        self._cond = threading.Condition()
        self._shell_seen = 0.0
        self._pending: dict[str, dict] = {}
        self._grants: dict[str, float] = {}
        self._last_active = 0.0
        self.stopped = False

    # -- shell side
    def touch_shell(self) -> None:
        with self._cond:
            self._shell_seen = time.time()

    def shell_attached(self) -> bool:
        return time.time() - self._shell_seen < SHELL_STALE

    def decide(self, pid: str, decision: str) -> bool:
        if decision not in ("allow", "deny"):
            raise DesktopError("decision must be allow or deny", 422)
        with self._cond:
            p = self._pending.get(pid)
            if not p or p["decision"] is not None:
                return False
            p["decision"] = decision
            self._cond.notify_all()
            return True

    def grant(self, kinds, seconds: float) -> dict:
        seconds = max(0.0, min(float(seconds), MAX_GRANT_SECONDS))
        with self._cond:
            self._grants = {}
            if seconds > 0:
                self._grants = {k: time.time() + seconds for k in kinds if k in GRANTABLE}
            self._cond.notify_all()
            return self._grant_view()

    def stop(self) -> None:
        with self._cond:
            self.stopped = True
            self._grants = {}
            for p in self._pending.values():
                if p["decision"] is None:
                    p["decision"] = "stop"
            self._cond.notify_all()

    def resume(self) -> None:
        with self._cond:
            self.stopped = False
            self._cond.notify_all()

    def _grant_view(self) -> dict:
        now = time.time()
        return {k: round(t - now) for k, t in self._grants.items() if t > now}

    def snapshot(self) -> dict:
        now = time.time()
        with self._cond:
            pending = [{k: v for k, v in p.items() if k != "decision"} for p in self._pending.values() if p["decision"] is None]
            return {"pending": pending, "stopped": self.stopped, "grants": self._grant_view(),
                    "agentActive": bool(pending) or now - self._last_active < ACTIVE_WINDOW, "confirm": self.confirm}

    # -- agent side
    def mark_active(self) -> None:
        with self._cond:
            self._last_active = time.time()

    def check_open(self) -> None:
        """Cheap checks for read-only calls (screenshot): not stopped, shell running."""
        with self._cond:
            self._check_open_locked()
            self._last_active = time.time()

    def _check_open_locked(self) -> None:
        if self.stopped:
            raise DesktopError("stopped by the user with the kill switch; the user must resume it from the desktop shell", 423)
        if self.require_shell and not self.shell_attached():
            raise DesktopError("the desktop shell is not running; start workers/desktop/shell.py on this PC "
                               "(desktop control only works while its Stop button and confirmations are on screen)", 409)

    def authorize(self, act: dict) -> None:
        kind = act["action"]
        with self._cond:
            self._check_open_locked()
            self._last_active = time.time()
            if not self.confirm:
                return
            if kind in GRANTABLE and self._grants.get(kind, 0) > time.time():
                return
            pid = uuid.uuid4().hex[:10]
            entry = {"id": pid, "kind": kind, "summary": describe(act), "createdAt": time.time(), "decision": None,
                     "timeout": self.timeout, "grantable": kind in GRANTABLE}
            if kind == "type":
                entry["text"] = act["text"][:300] + ("…" if len(act["text"]) > 300 else "")
            self._pending[pid] = entry
            deadline = time.time() + self.timeout
            try:
                while entry["decision"] is None:
                    if self.require_shell and not self.shell_attached():
                        raise DesktopError("the desktop shell went away while waiting for your confirmation", 409)
                    left = deadline - time.time()
                    if left <= 0:
                        raise DesktopError("no answer from the person in time; action not performed", 408)
                    self._cond.wait(min(left, 1.0))
            finally:
                self._pending.pop(pid, None)
            decision = entry["decision"]
        if decision == "stop":
            raise DesktopError("stopped by the user with the kill switch", 423)
        if decision != "allow":
            raise DesktopError("the person denied this action", 403)


# ---------------------------------------------------------------------------------------------------- backends

class Backend:
    """What the worker needs from the OS. The real one drives pyautogui + mss; tests plug in a fake."""
    name = "none"

    def screen(self) -> tuple[int, int, int, int]: raise NotImplementedError          # left, top, width, height
    def grab(self): raise NotImplementedError                                          # PIL.Image of the primary screen
    def click(self, x: int, y: int, button: str = "left", clicks: int = 1) -> None: raise NotImplementedError
    def move(self, x: int, y: int) -> None: raise NotImplementedError
    def drag(self, x1: int, y1: int, x2: int, y2: int) -> None: raise NotImplementedError
    def scroll(self, amount: int, x: int | None = None, y: int | None = None) -> None: raise NotImplementedError
    def write(self, text: str, should_stop) -> None: raise NotImplementedError
    def press(self, keys: list[str]) -> None: raise NotImplementedError                # one key
    def hotkey(self, keys: list[str]) -> None: raise NotImplementedError
    def window_title(self) -> str | None: return None


class PyAutoGuiBackend(Backend):
    name = "pyautogui+mss"

    def __init__(self):
        self._pag = None
        self._mss = None

    def _load(self):
        if self._pag is not None:
            return
        if sys.platform.startswith("linux") and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
            raise DesktopError("no graphical session (DISPLAY is not set). Termux/proot has no X server and cannot see or drive "
                               "the Android screen; run this worker on the Windows PC (or a Linux desktop session)", 503)
        if sys.platform == "win32":                          # same pixel space for mss (physical) and pyautogui
            try:
                import ctypes
                ctypes.windll.shcore.SetProcessDpiAwareness(2)
            except Exception:
                try:
                    ctypes.windll.user32.SetProcessDPIAware()
                except Exception:
                    pass
        try:
            import mss
            import pyautogui
        except ImportError as e:
            raise DesktopError(f"{e.name or 'pyautogui/mss'} is not installed: python -m pip install -r workers/desktop/requirements.txt", 503) from e
        pyautogui.FAILSAFE = True                            # slam the mouse into a screen corner to abort
        pyautogui.PAUSE = 0.05
        self._pag, self._mss = pyautogui, mss

    def screen(self):
        self._load()
        with self._mss.mss() as sct:
            m = sct.monitors[1]
            return int(m["left"]), int(m["top"]), int(m["width"]), int(m["height"])

    def grab(self):
        self._load()
        from PIL import Image
        with self._mss.mss() as sct:
            shot = sct.grab(sct.monitors[1])
            return Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")

    def click(self, x, y, button="left", clicks=1):
        self._load()
        self._pag.click(x, y, clicks=clicks, button=button)

    def move(self, x, y):
        self._load()
        self._pag.moveTo(x, y, duration=0.15)

    def drag(self, x1, y1, x2, y2):
        self._load()
        self._pag.moveTo(x1, y1, duration=0.15)
        self._pag.dragTo(x2, y2, duration=0.4, button="left")

    def scroll(self, amount, x=None, y=None):
        self._load()
        if x is not None:
            self._pag.moveTo(x, y, duration=0.1)
        self._pag.scroll(amount * 100)

    def write(self, text, should_stop):
        self._load()
        if sys.platform == "win32":
            _send_unicode_windows(text, should_stop, self._pag)
            return
        if not text.isascii():
            raise DesktopError("typing non-ASCII text (Bengali etc.) is only supported on Windows", 422)
        for chunk in re.findall(r"[^\n]+|\n", text):
            if should_stop():
                return
            if chunk == "\n":
                self._pag.press("enter")
            else:
                self._pag.write(chunk, interval=0.02)

    def press(self, keys):
        self._load()
        self._pag.press(keys[0])

    def hotkey(self, keys):
        self._load()
        self._pag.hotkey(*keys)

    def window_title(self):
        if sys.platform != "win32":
            return None
        try:
            import ctypes
            user32 = ctypes.windll.user32
            hwnd = user32.GetForegroundWindow()
            n = user32.GetWindowTextLengthW(hwnd)
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            return buf.value
        except Exception:
            return None


def _send_unicode_windows(text: str, should_stop, pag) -> None:
    """Type any Unicode text (Bengali, emoji ...) with SendInput + KEYEVENTF_UNICODE; pyautogui.write only knows US keys."""
    import ctypes
    from ctypes import wintypes

    ulong_p = ctypes.POINTER(ctypes.c_ulong)

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                    ("time", wintypes.DWORD), ("dwExtraInfo", ulong_p)]

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                    ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ulong_p)]

    class _Union(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", wintypes.DWORD), ("u", _Union)]

    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE = 0x0002, 0x0004
    send = ctypes.windll.user32.SendInput

    def key(unit: int, up: bool) -> None:
        flags = KEYEVENTF_UNICODE | (KEYEVENTF_KEYUP if up else 0)
        inp = INPUT(type=1, u=_Union(ki=KEYBDINPUT(0, unit, flags, 0, None)))
        send(1, ctypes.byref(inp), ctypes.sizeof(INPUT))

    for line_part in re.findall(r"[^\n]+|\n", text):
        if should_stop():
            return
        if line_part == "\n":
            pag.press("enter")
            continue
        raw = line_part.encode("utf-16-le")
        for i in range(0, len(raw), 2):
            if should_stop():
                return
            unit = int.from_bytes(raw[i:i + 2], "little")
            key(unit, False)
            key(unit, True)
            time.sleep(0.012)


# ---------------------------------------------------------------------------------------------------- the worker state

class Desktop:
    def __init__(self, backend: Backend | None = None, gate: Gate | None = None, log_dir: Path | None = None):
        self.backend = backend or PyAutoGuiBackend()
        self.gate = gate or Gate()
        self.geo: Geometry | None = None
        self._log_dir = log_dir
        self._lock = threading.Lock()                     # one real input/capture at a time

    # -- info
    def health(self) -> dict:
        info = {"ok": True, "backend": self.backend.name, "platform": sys.platform, "confirm": self.gate.confirm,
                "shellAttached": self.gate.shell_attached(), "stopped": self.gate.stopped,
                "requireShell": self.gate.require_shell, "geometry": self.geo.info() if self.geo else None}
        if sys.platform.startswith("linux"):
            info["display"] = bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))
            if os.environ.get("WAYLAND_DISPLAY") and not os.environ.get("DISPLAY"):
                info["warning"] = "Wayland session: screen capture and input injection are restricted; use an X11 session"
        return info

    def probe(self) -> dict:
        left, top, w, h = self.backend.screen()
        return {"screen": {"left": left, "top": top, "width": w, "height": h}, "activeWindow": self.backend.window_title()}

    # -- screenshot
    def screenshot(self, max_side: int | None = None, fmt: str = "png", out: str | None = None, inline: bool = True) -> dict:
        self.gate.check_open()
        fmt = (fmt or "png").lower().replace("jpg", "jpeg")
        if fmt not in ("png", "jpeg"):
            raise DesktopError("format must be png or jpeg", 422)
        with self._lock:
            left, top, real_w, real_h = self.backend.screen()
            img = self.backend.grab()
        if img.size != (real_w, real_h):                   # a backend that returns another size: trust the image
            real_w, real_h = img.size
        shot_w, shot_h = fit_size(real_w, real_h, max(320, min(int(max_side or MAX_SIDE), 4096)))
        if (shot_w, shot_h) != img.size:
            from PIL import Image
            img = img.resize((shot_w, shot_h), Image.LANCZOS)
        self.geo = Geometry(real_w, real_h, shot_w, shot_h, left, top)
        buf = io.BytesIO()
        img.convert("RGB").save(buf, format=fmt.upper(), **({"quality": 82} if fmt == "jpeg" else {"optimize": True}))
        data = buf.getvalue()
        result = {"ok": True, "format": fmt, "bytes": len(data), **self.geo.info(), "activeWindow": self.backend.window_title()}
        if out:
            path = Path(out)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            result["path"] = str(path)
        if inline:
            result["image"] = base64.b64encode(data).decode("ascii")
        return result

    # -- actions
    def act(self, raw: dict) -> dict:
        geo = self.geo
        act = validate_action(raw, geo)
        if geo is not None:
            left, top, w, h = self.backend.screen()
            if (w, h) != (geo.real_w, geo.real_h) or (left, top) != (geo.left, geo.top):
                self.geo = None
                raise DesktopError("the screen size changed since the last screenshot; take a new one", 409)
        self.gate.authorize(act)
        stopped = lambda: self.gate.stopped                # noqa: E731
        kind = act["action"]
        if kind == "type" and not _env_bool("YT_DESKTOP_ALLOW_LOGIN_TYPING", False):
            title = self.backend.window_title() or ""
            if LOGIN_TITLE_RE.search(title):
                raise DesktopError(f"refusing to type into a sign-in / credentials window ('{title[:60]}'). "
                                   "Passwords are never typed by the agent; the person must enter them", 403)
        with self._lock:
            if stopped():
                raise DesktopError("stopped by the user with the kill switch", 423)
            self._perform(act, geo, stopped)
        self.gate.mark_active()
        self._audit(act)
        time.sleep(float(os.environ.get("YT_DESKTOP_SETTLE", "0.4")))   # let the UI react before the next screenshot
        res = {"ok": True, "action": kind, "did": describe(act)}
        if geo is not None and "x" in act:
            res["screen"] = dict(zip(("x", "y"), geo.to_screen(act["x"], act["y"])))
        return res

    def _perform(self, act: dict, geo: Geometry | None, stopped) -> None:
        b, kind = self.backend, act["action"]
        if kind in ("click", "double_click", "right_click"):
            x, y = geo.to_screen(act["x"], act["y"])
            button = "right" if kind == "right_click" else act.get("button", "left")
            b.click(x, y, button, 2 if kind == "double_click" else 1)
        elif kind == "move":
            b.move(*geo.to_screen(act["x"], act["y"]))
        elif kind == "drag":
            x1, y1 = geo.to_screen(act["x"], act["y"])
            x2, y2 = geo.to_screen(act["to_x"], act["to_y"])
            b.drag(x1, y1, x2, y2)
        elif kind == "scroll":
            pos = geo.to_screen(act["x"], act["y"]) if "x" in act and geo else (None, None)
            b.scroll(act["amount"], *pos)
        elif kind == "type":
            b.write(act["text"], stopped)
        elif kind == "key":
            b.press(act["keys"])
        elif kind == "hotkey":
            b.hotkey(act["keys"])
        elif kind == "wait":
            end = time.time() + act["seconds"]
            while time.time() < end and not stopped():
                time.sleep(0.1)

    def _audit(self, act: dict) -> None:
        """One JSON line per executed action. Typed text is logged as a length only, never its content."""
        try:
            d = self._log_dir or (home_dir() / "logs")
            d.mkdir(parents=True, exist_ok=True)
            line = {k: v for k, v in act.items() if k != "text"}
            if "text" in act:
                line["chars"] = len(act["text"])
            line["t"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            with (d / "actions.jsonl").open("a", encoding="utf-8") as f:
                f.write(json.dumps(line, ensure_ascii=False) + "\n")
        except OSError:
            pass
