#!/usr/bin/env python3
"""Agent Forge Desktop shell (PyQt6) — the safety layer for the `desktop` worker.

    python workers/desktop/shell.py                 # start the worker if needed, then show tray + Stop button
    python workers/desktop/shell.py --lan           # worker reachable from the LAN (token generated and shown in the tray menu)

What it gives you:
  * a tray icon and an always-on-top STOP button (also Ctrl+Alt+Esc anywhere) that cancel everything at once;
  * a native confirmation dialog before every click / type / key press the agent wants to do (Deny is the default button);
  * an orange border around the screen while the agent is in control;
  * a small panel to speak or type an instruction: the mic records locally, the captions worker (Whisper) transcribes it,
    and the text is sent to the studio chat.

The worker refuses to do anything while this shell is not running, so closing it is also a kill switch.
"""
from __future__ import annotations

import argparse
import json
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402

from PyQt6.QtCore import QObject, QSettings, Qt, QThread, QTimer, pyqtSignal  # noqa: E402
from PyQt6.QtGui import QColor, QGuiApplication, QIcon, QPainter, QPen, QPixmap  # noqa: E402
from PyQt6.QtWidgets import (QApplication, QCheckBox, QComboBox, QDialog, QFormLayout, QHBoxLayout, QLabel, QLineEdit,  # noqa: E402
                             QMenu, QPlainTextEdit, QPushButton, QSystemTrayIcon, QVBoxLayout, QWidget)

APP = "Agent Forge Desktop"
HOTKEY_TEXT = "Ctrl+Alt+Esc"
GRANT_SECONDS = 300
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))      # localhost must never go through a system proxy


# ------------------------------------------------------------------------------------------------------------ http

def http_json(method: str, url: str, body=None, headers=None, timeout: float = 4.0) -> dict:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"content-type": "application/json", **(headers or {})})
    with _OPENER.open(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else {}


class WorkerApi:
    def __init__(self, base: str):
        self.base = base.rstrip("/")
        self.headers = {"x-afs-shell": core.shell_key()}

    def call(self, method: str, path: str, body=None, timeout: float = 4.0) -> dict:
        return http_json(method, self.base + path, body, self.headers, timeout)

    def state(self) -> dict:
        return self.call("GET", "/shell/pending", timeout=3)

    def health(self) -> dict:
        return http_json("GET", self.base + "/health", timeout=2)


# ------------------------------------------------------------------------------------------------------------ helpers

def hide_from_capture(widget: QWidget) -> None:
    """Windows 10 2004+: keep our own overlay / buttons out of the screenshots the agent takes (best effort)."""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        from ctypes import wintypes
        fn = ctypes.windll.user32.SetWindowDisplayAffinity
        fn.argtypes = [wintypes.HWND, wintypes.DWORD]
        fn(int(widget.winId()), 0x11)                         # WDA_EXCLUDEFROMCAPTURE
    except Exception:
        pass


def tray_pixmap(color: str) -> QPixmap:
    pm = QPixmap(64, 64)
    pm.fill(Qt.GlobalColor.transparent)
    p = QPainter(pm)
    p.setRenderHint(QPainter.RenderHint.Antialiasing)
    p.setBrush(QColor(color))
    p.setPen(QPen(QColor("#202020"), 3))
    p.drawEllipse(6, 6, 52, 52)
    p.end()
    return pm


class HotkeyThread(QThread):
    """Global kill hotkey. Windows: RegisterHotKey message loop. Elsewhere: pynput if it is installed."""
    hit = pyqtSignal()
    failed = pyqtSignal(str)

    def __init__(self):
        super().__init__()
        self._tid = 0
        self._listener = None

    def run(self):
        if sys.platform == "win32":
            import ctypes
            from ctypes import wintypes
            user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
            self._tid = kernel32.GetCurrentThreadId()
            MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_ESCAPE, WM_HOTKEY = 0x1, 0x2, 0x4000, 0x1B, 0x0312
            if not user32.RegisterHotKey(None, 1, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_ESCAPE):
                self.failed.emit(f"{HOTKEY_TEXT} is taken by another program")
                return
            msg = wintypes.MSG()
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                if msg.message == WM_HOTKEY:
                    self.hit.emit()
            user32.UnregisterHotKey(None, 1)
            return
        try:
            from pynput import keyboard
        except ImportError:
            self.failed.emit("global hotkey needs pynput on this OS (the Stop button and tray still work)")
            return
        self._listener = keyboard.GlobalHotKeys({"<ctrl>+<alt>+<esc>": self.hit.emit})
        self._listener.start()
        self._listener.join()

    def shutdown(self):
        if sys.platform == "win32" and self._tid:
            import ctypes
            ctypes.windll.user32.PostThreadMessageW(self._tid, 0x0012, 0, 0)     # WM_QUIT
        elif self._listener:
            self._listener.stop()
        self.wait(1500)


class Poller(QThread):
    state = pyqtSignal(dict)
    offline = pyqtSignal(str)

    def __init__(self, api: WorkerApi):
        super().__init__()
        self.api = api
        self._run = True

    def run(self):
        while self._run:
            try:
                self.state.emit(self.api.state())
            except urllib.error.HTTPError as e:
                self.offline.emit(f"worker answered {e.code}" + (" (shell key mismatch?)" if e.code == 401 else ""))
            except Exception as e:                                           # noqa: BLE001
                self.offline.emit(str(getattr(e, "reason", e)))
            self.msleep(350)

    def shutdown(self):
        self._run = False
        self.wait(3000)


# ------------------------------------------------------------------------------------------------------------ widgets

class BorderOverlay(QWidget):
    """Click-through frame around the primary screen while the agent is in control."""

    def __init__(self):
        super().__init__()
        self.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint | Qt.WindowType.Tool
                            | Qt.WindowType.WindowTransparentForInput | Qt.WindowType.WindowDoesNotAcceptFocus)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)

    def paintEvent(self, _):
        p = QPainter(self)
        p.setPen(QPen(QColor("#ff8c00"), 10))
        p.drawRect(self.rect().adjusted(3, 3, -4, -4))

    def present(self, on: bool):
        if on and not self.isVisible():
            screen = QGuiApplication.primaryScreen()
            if screen:
                self.setGeometry(screen.geometry())
            self.show()
            hide_from_capture(self)
        elif not on and self.isVisible():
            self.hide()


class StopButton(QWidget):
    clicked = pyqtSignal()

    def __init__(self):
        super().__init__()
        self.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint | Qt.WindowType.Tool
                            | Qt.WindowType.WindowDoesNotAcceptFocus)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.btn = QPushButton("■ STOP")
        self.btn.setMinimumSize(150, 38)
        self.btn.clicked.connect(self.clicked)
        self.status = QLabel("")
        self.status.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.status.setStyleSheet("color:#fff;font-size:10px")
        lay = QVBoxLayout(self)
        lay.setContentsMargins(4, 4, 4, 2)
        lay.setSpacing(1)
        lay.addWidget(self.btn)
        lay.addWidget(self.status)
        self.setStyleSheet("StopButton{background:#222;border-radius:8px}")
        self.set_mode("offline")

    def set_mode(self, mode: str, note: str = ""):
        look = {"idle": ("■ STOP", "#c62828"), "active": ("■ STOP — agent working", "#e65100"),
                "stopped": ("▶ RESUME", "#2e7d32"), "offline": ("worker offline", "#616161")}[mode]
        self.btn.setText(look[0])
        self.btn.setStyleSheet(f"QPushButton{{background:{look[1]};color:white;font-weight:bold;border:0;border-radius:6px;padding:6px 12px}}")
        self.status.setText(note or f"{HOTKEY_TEXT} = stop")
        self.adjustSize()

    def place(self):
        screen = QGuiApplication.primaryScreen()
        if screen:
            g = screen.availableGeometry()
            self.move(g.center().x() - self.width() // 2, g.top() + 6)


class ConfirmDialog(QDialog):
    choice = pyqtSignal(str, str)           # pending id, allow | allow_grant | deny | stop

    def __init__(self, p: dict):
        super().__init__()
        self.pid = p["id"]
        self._answered = False
        self.setWindowTitle(f"{APP}: allow this?")
        self.setWindowFlag(Qt.WindowType.WindowStaysOnTopHint, True)
        lay = QVBoxLayout(self)
        head = QLabel("The agent wants to:")
        what = QLabel(f"<b style='font-size:16px'>{_esc(p['summary'])}</b>")
        lay.addWidget(head)
        lay.addWidget(what)
        if p.get("text"):
            box = QPlainTextEdit(p["text"])
            box.setReadOnly(True)
            box.setMaximumHeight(110)
            lay.addWidget(QLabel("Text that will be typed:"))
            lay.addWidget(box)
        row = QHBoxLayout()
        self.deny = QPushButton("Deny")
        self.deny.setDefault(True)                       # a stray Enter / Space can only say no
        allow = QPushButton("Allow once")
        stop = QPushButton("■ Stop everything")
        stop.setStyleSheet("background:#c62828;color:white;font-weight:bold")
        self.deny.clicked.connect(lambda: self._send("deny"))
        allow.clicked.connect(lambda: self._send("allow"))
        stop.clicked.connect(lambda: self._send("stop"))
        row.addWidget(self.deny)
        row.addWidget(allow)
        if p.get("grantable"):
            grant = QPushButton(f"Allow mouse actions for {GRANT_SECONDS // 60} min")
            grant.clicked.connect(lambda: self._send("allow_grant"))
            row.addWidget(grant)
        row.addWidget(stop)
        lay.addLayout(row)
        self.setMinimumWidth(460)

    def _send(self, what: str):
        self._answered = True
        self.choice.emit(self.pid, what)
        self.accept()

    def closeEvent(self, e):                             # closing the window = deny
        if not self._answered:
            self._answered = True
            self.choice.emit(self.pid, "deny")
        super().closeEvent(e)

    def dismiss(self):
        self._answered = True
        self.close()


def _esc(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


# ------------------------------------------------------------------------------------------------------------ voice

class Recorder(QObject):
    """Microphone -> 16 kHz mono WAV (Qt Multimedia, no browser, no HTTPS needed)."""

    def __init__(self):
        super().__init__()
        self.src = None
        self.dev = None
        self.chunks: list[bytes] = []

    def start(self) -> None:
        from PyQt6.QtMultimedia import QAudioFormat, QAudioSource, QMediaDevices
        device = QMediaDevices.defaultAudioInput()
        if device.isNull():
            raise RuntimeError("no microphone found")
        fmt = QAudioFormat()
        fmt.setSampleRate(16000)
        fmt.setChannelCount(1)
        fmt.setSampleFormat(QAudioFormat.SampleFormat.Int16)
        self.chunks = []
        self.src = QAudioSource(device, fmt)
        self.dev = self.src.start()
        self.dev.readyRead.connect(lambda: self.chunks.append(bytes(self.dev.readAll())))

    def stop(self) -> Path | None:
        if not self.src:
            return None
        self.chunks.append(bytes(self.dev.readAll()))
        self.src.stop()
        self.src = self.dev = None
        pcm = b"".join(self.chunks)
        if len(pcm) < 16000 * 2 * 0.4:                   # shorter than 0.4 s: nothing said
            return None
        out = core.home_dir() / "voice"
        out.mkdir(parents=True, exist_ok=True)
        path = out / f"say-{int(time.time())}.wav"
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(16000)
            w.writeframes(pcm)
        return path


class Background(QObject):
    """Run a function in a thread and hand the result back to the UI thread."""
    done = pyqtSignal(object, str)           # result, error

    def run(self, fn):
        def target():
            try:
                self.done.emit(fn(), "")
            except Exception as e:                                       # noqa: BLE001
                self.done.emit(None, str(getattr(e, "reason", e)) or e.__class__.__name__)
        threading.Thread(target=target, daemon=True).start()


def transcribe(captions_url: str, wav: Path, lang: str) -> str:
    base = captions_url.rstrip("/")
    body = {"audio": str(wav), "wordTimestamps": False, "out": str(wav.with_suffix(""))}
    if lang and lang != "auto":
        body["lang"] = lang
    job = http_json("POST", base + "/jobs", body, timeout=15)
    deadline = time.time() + 300
    while time.time() < deadline:
        st = http_json("GET", f"{base}/jobs/{job['jobId']}", timeout=15)
        if st["status"] == "succeeded":
            res = st["result"] or {}
            if res.get("text"):
                return res["text"].strip()
            return json.loads(Path(res["json"]).read_text(encoding="utf-8")).get("text", "").strip()
        if st["status"] == "failed":
            raise RuntimeError(st.get("error") or "transcription failed")
        time.sleep(0.8)
    raise RuntimeError("transcription timed out")


def send_to_studio(studio_url: str, text: str) -> str:
    """Start a studio chat turn. The agent keeps running after we disconnect; open the studio to follow it."""
    req = urllib.request.Request(studio_url.rstrip("/") + "/api/chat", data=json.dumps({"text": text}).encode("utf-8"),
                                 method="POST", headers={"content-type": "application/json"})
    with _OPENER.open(req, timeout=20) as r:
        r.read(1)
    return "sent to the studio"


# ------------------------------------------------------------------------------------------------------------ main app

class Shell(QObject):
    def __init__(self, args, app: QApplication):
        super().__init__()
        self.app, self.args = app, args
        self.api = WorkerApi(args.worker)
        self.settings = QSettings("dev-boffin-io", "afs-desktop-shell")
        self.worker_proc: subprocess.Popen | None = None
        self.dialogs: dict[str, ConfirmDialog] = {}
        self.seen: set[str] = set()
        self.stopped = False
        self.recorder = Recorder()
        self.bg = Background()
        self.bg.done.connect(self._bg_done)
        self._bg_kind = ""
        self.lan_token = ""

        self.stop_btn = StopButton()
        self.stop_btn.clicked.connect(self.toggle_stop)
        self.overlay = BorderOverlay()
        self.panel = self._build_panel()
        self.tray = self._build_tray()

        self.hotkey = HotkeyThread()
        self.hotkey.hit.connect(self.kill)
        self.hotkey.failed.connect(lambda m: self.tray.showMessage(APP, m))
        self.poller = Poller(self.api)
        self.poller.state.connect(self.on_state)
        self.poller.offline.connect(self.on_offline)

    # ---- startup / shutdown
    def start(self):
        self.ensure_worker()
        self.stop_btn.show()
        self.stop_btn.place()
        hide_from_capture(self.stop_btn)
        self.tray.show()
        self.hotkey.start()
        self.poller.start()
        if not self.args.hidden:
            self.panel.show()

    def ensure_worker(self):
        if self.args.no_spawn:
            return
        try:
            self.api.health()
            return
        except Exception:                                                    # noqa: BLE001
            pass
        env = dict(__import__("os").environ)
        host = "0.0.0.0" if self.args.lan else "127.0.0.1"
        if self.args.lan:
            token_file = core.home_dir() / "agent.token"
            if token_file.exists():
                self.lan_token = token_file.read_text(encoding="utf-8").strip()
            if not self.lan_token:
                self.lan_token = secrets.token_urlsafe(24)
                token_file.parent.mkdir(parents=True, exist_ok=True)
                token_file.write_text(self.lan_token, encoding="utf-8")
            env["YT_DESKTOP_TOKEN"] = self.lan_token
        port = self.api.base.rsplit(":", 1)[-1].split("/")[0]
        if getattr(sys, "frozen", False):
            cmd = [str(Path(sys.executable).parent / ("afs-workers.exe" if sys.platform == "win32" else "afs-workers"))]
        else:
            cmd = [sys.executable, str(Path(__file__).resolve().parents[1] / "afs_workers.py")]
        cmd += ["run", "desktop", "--host", host, "--port", port]
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            self.worker_proc = subprocess.Popen(cmd, env=env, creationflags=flags, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as e:
            self.tray.showMessage(APP, f"could not start the desktop worker: {e}")

    def quit(self):
        self.kill()
        self.hotkey.shutdown()
        self.poller.shutdown()
        if self.worker_proc and self.worker_proc.poll() is None:
            self.worker_proc.terminate()
        self.tray.hide()
        self.app.quit()

    # ---- kill switch
    def _post(self, path: str, body=None):
        threading.Thread(target=lambda: self._try(lambda: self.api.call("POST", path, body or {})), daemon=True).start()

    @staticmethod
    def _try(fn):
        try:
            fn()
        except Exception:                                                    # noqa: BLE001
            pass

    def kill(self):
        self.stopped = True
        self._apply_mode("stopped")
        self._post("/shell/stop")

    def toggle_stop(self):
        if self.stopped:
            self.stopped = False
            self._apply_mode("idle")
            self._post("/shell/resume")
        else:
            self.kill()

    # ---- state from the worker
    def on_state(self, s: dict):
        self.stopped = bool(s.get("stopped"))
        pending = {p["id"]: p for p in s.get("pending", [])}
        for pid in [k for k in self.dialogs if k not in pending]:
            self.dialogs.pop(pid).dismiss()
        for pid, p in pending.items():
            if pid not in self.dialogs and pid not in self.seen:
                self.seen.add(pid)
                self._open_dialog(p)
        self.seen &= set(pending) | set(self.dialogs)
        mode = "stopped" if self.stopped else "active" if s.get("agentActive") else "idle"
        grants = s.get("grants") or {}
        note = f"auto-approve {max(grants.values())}s" if grants else ""
        self._apply_mode(mode, note)
        self.panel_status.setText("● worker online" + ("  — STOPPED" if self.stopped else ""))
        self.auto_box.blockSignals(True)
        self.auto_box.setChecked(bool(grants))
        self.auto_box.blockSignals(False)

    def on_offline(self, why: str):
        self.overlay.present(False)
        self.stop_btn.set_mode("offline", why[:40])
        self.tray.setIcon(QIcon(tray_pixmap("#9e9e9e")))
        self.panel_status.setText(f"○ worker offline ({why})")

    def _apply_mode(self, mode: str, note: str = ""):
        self.stop_btn.set_mode(mode, note)
        self.stop_btn.place()
        self.overlay.present(mode == "active")
        self.tray.setIcon(QIcon(tray_pixmap({"idle": "#2e7d32", "active": "#ff8c00", "stopped": "#c62828"}[mode])))
        self.tray.setToolTip(f"{APP}: {mode}")

    def _open_dialog(self, p: dict):
        dlg = ConfirmDialog(p)
        dlg.choice.connect(self._answer)
        self.dialogs[p["id"]] = dlg
        dlg.show()
        dlg.raise_()
        dlg.activateWindow()
        hide_from_capture(dlg)

    def _answer(self, pid: str, what: str):
        self.dialogs.pop(pid, None)
        if what == "stop":
            self.kill()
        elif what == "allow_grant":
            self._post("/shell/grant", {"kinds": sorted(core.GRANTABLE), "seconds": GRANT_SECONDS})
            self._post("/shell/decide", {"id": pid, "decision": "allow"})
        else:
            self._post("/shell/decide", {"id": pid, "decision": what})

    # ---- tray + panel
    def _build_tray(self) -> QSystemTrayIcon:
        tray = QSystemTrayIcon(QIcon(tray_pixmap("#9e9e9e")))
        menu = QMenu()
        menu.addAction("Open panel", self.panel.show)
        menu.addAction("■ Stop everything", self.kill)
        menu.addAction("▶ Resume", lambda: (setattr(self, "stopped", False), self._post("/shell/resume")))
        if self.args.lan:
            menu.addAction("Copy LAN token", lambda: QGuiApplication.clipboard().setText(self.lan_token or _read(core.home_dir() / "agent.token")))
        menu.addSeparator()
        menu.addAction("Quit", self.quit)
        tray.setContextMenu(menu)
        tray.activated.connect(lambda r: self.panel.show() if r == QSystemTrayIcon.ActivationReason.Trigger else None)
        self._menu = menu
        return tray

    def _build_panel(self) -> QWidget:
        w = QWidget()
        w.setWindowTitle(APP)
        self.panel_status = QLabel("…")
        self.cmd = QPlainTextEdit()
        self.cmd.setPlaceholderText("Say or type what the agent should do on this PC…")
        self.cmd.setFixedHeight(90)
        self.mic = QPushButton("🎤 Speak")
        self.mic.setCheckable(True)
        self.mic.toggled.connect(self.toggle_mic)
        self.lang = QComboBox()
        self.lang.addItems(["auto", "bn", "en", "hi"])
        self.lang.setCurrentText(self.settings.value("lang", "auto"))
        send = QPushButton("Send to studio")
        send.clicked.connect(self.send)
        self.auto_box = QCheckBox(f"Auto-approve mouse actions for {GRANT_SECONDS // 60} min (typing and keys always ask)")
        self.auto_box.toggled.connect(lambda on: self._post("/shell/grant", {"kinds": sorted(core.GRANTABLE), "seconds": GRANT_SECONDS if on else 0}))
        self.studio = QLineEdit(self.args.studio or self.settings.value("studio", "http://127.0.0.1:4312"))
        self.captions = QLineEdit(self.args.captions or self.settings.value("captions", "http://127.0.0.1:8103"))
        self.msg = QLabel("")
        self.msg.setWordWrap(True)
        form = QFormLayout()
        form.addRow("Studio", self.studio)
        form.addRow("Captions worker (this PC)", self.captions)
        row = QHBoxLayout()
        row.addWidget(self.mic)
        row.addWidget(QLabel("language"))
        row.addWidget(self.lang)
        row.addStretch()
        row.addWidget(send)
        lay = QVBoxLayout(w)
        for item in (self.panel_status, self.cmd):
            lay.addWidget(item)
        lay.addLayout(row)
        lay.addWidget(self.auto_box)
        lay.addLayout(form)
        lay.addWidget(self.msg)
        w.setMinimumWidth(460)
        return w

    # ---- voice / send
    def toggle_mic(self, on: bool):
        if on:
            try:
                self.recorder.start()
                self.mic.setText("⏹ Stop and transcribe")
                self.msg.setText("recording…")
            except Exception as e:                                           # noqa: BLE001
                self.mic.blockSignals(True)
                self.mic.setChecked(False)
                self.mic.blockSignals(False)
                self.msg.setText(f"microphone: {e}")
            return
        self.mic.setText("🎤 Speak")
        wav = self.recorder.stop()
        if not wav:
            self.msg.setText("nothing recorded")
            return
        self.settings.setValue("captions", self.captions.text())
        self.settings.setValue("lang", self.lang.currentText())
        self.msg.setText("transcribing…")
        self._bg_kind = "voice"
        url, lang = self.captions.text(), self.lang.currentText()
        self.bg.run(lambda: transcribe(url, wav, lang))

    def send(self):
        text = self.cmd.toPlainText().strip()
        if not text:
            return
        self.settings.setValue("studio", self.studio.text())
        self.msg.setText("sending…")
        self._bg_kind = "send"
        url = self.studio.text()
        self.bg.run(lambda: send_to_studio(url, text))

    def _bg_done(self, result, error: str):
        if self._bg_kind == "voice":
            if error:
                self.msg.setText(f"voice failed: {error} (is the captions worker running on this PC?)")
            else:
                self.cmd.setPlainText(result or "")
                self.msg.setText("transcribed: check the text, then press Send")
        else:
            if error:
                QGuiApplication.clipboard().setText(self.cmd.toPlainText())
                self.msg.setText(f"could not reach the studio ({error}); the text is on the clipboard")
            else:
                self.msg.setText(f"{result}: follow it in the studio; confirmations appear here")


def _read(p: Path) -> str:
    try:
        return p.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--worker", default="http://127.0.0.1:8106", help="desktop worker URL")
    ap.add_argument("--studio", default="", help="studio URL (default http://127.0.0.1:4312)")
    ap.add_argument("--captions", default="", help="captions worker URL on this PC (default http://127.0.0.1:8103)")
    ap.add_argument("--lan", action="store_true", help="start the worker on 0.0.0.0 with a generated token")
    ap.add_argument("--no-spawn", action="store_true", help="do not start the worker (it is started elsewhere)")
    ap.add_argument("--hidden", action="store_true", help="start in the tray without the panel")
    args = ap.parse_args(argv)
    app = QApplication(sys.argv[:1])
    app.setQuitOnLastWindowClosed(False)
    app.setApplicationName(APP)
    shell = Shell(args, app)
    shell.start()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
