# Desktop worker + shell (port 8106)

Lets the agent **see your screen and use the real mouse and keyboard**, with a PyQt6 shell that keeps you in control.
Supported target: **Windows** (pyautogui + mss). Linux works on an X11 session; Wayland restricts capture and input; macOS needs the
Accessibility and Screen Recording permissions. **Termux/proot has no display**: the worker answers `503 no graphical session` there, and
the Android screen cannot be reached from proot. Run this on the PC, and let the studio live anywhere.

## Install (on the PC)

```bash
python -m pip install -r workers/requirements.txt            # fastapi, uvicorn, pydantic, pillow ...
python -m pip install -r workers/desktop/requirements.txt    # pyautogui, mss, PyQt6
python workers/desktop/shell.py                              # starts the worker if it is not running, shows tray + STOP button
```

Studio on the same PC: nothing else to set (`workers.desktop` defaults to `http://127.0.0.1:8106`).

Studio elsewhere (a phone in Termux, another PC): start the shell with `--lan`. It binds the worker to `0.0.0.0` and generates a token
(tray menu → *Copy LAN token*). In the studio `config.json`:

```json
{ "workers": { "desktop": "http://<pc-ip>:8106" }, "desktopToken": "<token>" }
```

Without `YT_DESKTOP_TOKEN` the worker only answers calls from the machine it runs on (403 for anyone else). Allow port 8106 in the Windows firewall
for your LAN only.

## How the agent uses it

1. `desktop_look { question }` — screenshot + the vision model (`visionModel` in the config, else the chat model if it can see images) →
   `{answer, points:[{label,x,y}]}` in screenshot pixels.
2. `desktop_act { action: "click", x, y }` / `type` / `key` / `hotkey` / `scroll` / `drag` / `wait`.
3. Look again to confirm, repeat.

Screenshots are scaled to at most 1280 px on the long side (`YT_DESKTOP_MAX_SIDE`); the worker maps coordinates back to the real screen, so
neither you nor the model do any scaling. Screenshots are saved in the workspace's `desktop/` folder (newest 20 kept).

## Safety model

| Layer | What it does |
| --- | --- |
| Studio permission | `desktop_read` and `desktop_write` default to `ask` (once per session with "always"); `"desktop": "deny"` switches both off; read-only agents (plan, explore, reviewer, analyze, scout) cannot use them at all |
| Shell heartbeat | every call is refused unless the shell polled in the last 6 s: close the shell and the agent is blind and handless |
| Per-action confirmation | every click / type / key / hotkey waits (120 s) for *Allow* in a native dialog; **Deny is the default button**; the dialog shows the exact text that would be typed |
| Auto-approve | *Allow mouse actions for 5 min* covers click / move / drag / scroll / wait only. `type`, `key` and `hotkey` always ask |
| Kill switch | the red STOP button (always on top), tray → Stop, or **Ctrl+Alt+Esc** anywhere: cancels pending confirmations, refuses everything until you press RESUME. Only the shell (it holds `shell.key`) can resume; the agent cannot. The agent can stop itself (`desktop_stop`) |
| Blocked | `ctrl+alt+esc`, `ctrl+alt+delete`, `win+l` (extend with `YT_DESKTOP_BLOCK_KEYS=alt+f4,win+r`). Typing into a window whose title says sign in / log in / password / credential / User Account Control / Windows Security is refused (`YT_DESKTOP_ALLOW_LOGIN_TYPING=1` turns that off) |
| Log | `%APPDATA%\afs-desktop\logs\actions.jsonl`: one line per executed action; typed text is logged as a length only |
| Visible | orange border while the agent is in control; the shell's own windows are excluded from screenshots (Windows 10 2004+) |
| Failsafe | pyautogui failsafe: throw the mouse into a screen corner to abort |

Limits you should know: a normal process cannot drive elevated (admin) windows or the UAC prompt; passwords are for you to type, not the agent;
the sign-in check reads the window title, so it is a safety net and not a guarantee.

## Voice

The 🎤 button in the panel records 16 kHz mono audio with Qt (no browser, no HTTPS needed), sends the file to the **captions worker running on
this PC** (`afs-workers run captions`, default `http://127.0.0.1:8103`; it receives a local file path like every worker) and puts the Whisper text into the
box. Check it, press *Send to studio*; the studio starts a chat turn and the agent's confirmations appear in the shell. For Bengali, use a larger Whisper
model (`YT_CAPTIONS_MODEL=small` or `medium`) and set the language to `bn`. If the studio cannot be reached, the text is copied to the clipboard.
(A studio started with `--require-token` is not supported by *Send to studio*: paste the text there yourself.)

## Environment

`YT_DESKTOP_TOKEN` (LAN token) · `YT_DESKTOP_MAX_SIDE` (1280) · `YT_DESKTOP_CONFIRM` (1; `0` only for tests) · `YT_DESKTOP_REQUIRE_SHELL` (1; `0` only for tests) ·
`YT_DESKTOP_CONFIRM_TIMEOUT` (120 s) · `YT_DESKTOP_BLOCK_KEYS` · `YT_DESKTOP_ALLOW_LOGIN_TYPING` · `YT_DESKTOP_SETTLE` (0.4 s wait after an action) · `AFS_DESKTOP_HOME`

## Tests

`cd workers/desktop && python -m unittest test_core test_api` — a fake backend, no display or Qt needed.
