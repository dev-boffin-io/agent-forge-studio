"""agent-forge-studio desktop worker (port 8106): sees the screen, moves the mouse, types.

Runs on the PC whose screen it controls (Windows is the supported target). The studio can live anywhere and reach this
worker over the LAN; see workers/desktop/README.md for the safety model (shell heartbeat, per-action confirmation,
kill switch, token).

    uvicorn main:app --host 127.0.0.1 --port 8106        # from workers/desktop
    python workers/afs_workers.py run desktop
"""
from __future__ import annotations

import hmac
import os
import sys
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core

app = FastAPI(title="agent-forge-studio desktop worker")
DESKTOP = core.Desktop()
_LOOPBACK = {"127.0.0.1", "::1", "localhost", "testclient"}


class ScreenshotReq(BaseModel):
    maxSide: int | None = None
    format: str | None = None
    out: str | None = None
    inline: bool | None = None


class ActionReq(BaseModel):
    action: str
    x: float | None = None
    y: float | None = None
    to_x: float | None = None
    to_y: float | None = None
    amount: int | None = None
    text: str | None = None
    key: str | None = None
    keys: list[str] | str | None = None
    seconds: float | None = None
    button: str | None = None


class DecideReq(BaseModel):
    id: str
    decision: str


class GrantReq(BaseModel):
    kinds: list[str] = []
    seconds: float = 0


def _fail(e: core.DesktopError):
    raise HTTPException(status_code=e.status_code, detail=str(e))


def agent_auth(request: Request) -> None:
    """The studio / agent. With YT_DESKTOP_TOKEN set the header x-afs-token must match; without a token only this machine may call."""
    token = os.environ.get("YT_DESKTOP_TOKEN", "")
    if token:
        if not hmac.compare_digest(request.headers.get("x-afs-token", ""), token):
            raise HTTPException(status_code=401, detail="missing or wrong x-afs-token (set desktopToken in the studio config)")
        return
    host = request.client.host if request.client else ""
    if host not in _LOOPBACK:
        raise HTTPException(status_code=403, detail="remote callers need YT_DESKTOP_TOKEN set on this worker (and desktopToken in the studio config)")


def shell_auth(request: Request) -> None:
    """The desktop shell only: it holds the key file the agent has no business reading."""
    if not hmac.compare_digest(request.headers.get("x-afs-shell", ""), core.shell_key()):
        raise HTTPException(status_code=401, detail="shell key required")


@app.get("/health")
def health() -> dict:
    out = DESKTOP.health()
    out["tokenRequired"] = bool(os.environ.get("YT_DESKTOP_TOKEN"))
    return out


@app.get("/probe", dependencies=[Depends(agent_auth)])
def probe() -> dict:
    """Screen size + active window; touches nothing. Does not need the shell."""
    try:
        return DESKTOP.probe()
    except core.DesktopError as e:
        _fail(e)


@app.post("/screenshot", dependencies=[Depends(agent_auth)])
def screenshot(req: ScreenshotReq) -> dict:
    try:
        return DESKTOP.screenshot(max_side=req.maxSide, fmt=req.format or "png", out=req.out,
                                  inline=True if req.inline is None else req.inline)
    except core.DesktopError as e:
        _fail(e)


@app.post("/action", dependencies=[Depends(agent_auth)])
def action(req: ActionReq) -> dict:
    try:
        return DESKTOP.act(req.model_dump(exclude_none=True))
    except core.DesktopError as e:
        _fail(e)


@app.post("/stop")
def stop(request: Request) -> dict:
    """Kill switch. Anyone who may call the worker may press it (it only ever makes things safer)."""
    agent_auth(request)
    DESKTOP.gate.stop()
    return {"ok": True, "stopped": True}


# ---- desktop shell (PyQt6): heartbeat + confirmations + resume

@app.get("/shell/pending", dependencies=[Depends(shell_auth)])
def shell_pending() -> dict:
    DESKTOP.gate.touch_shell()
    return DESKTOP.gate.snapshot()


@app.post("/shell/decide", dependencies=[Depends(shell_auth)])
def shell_decide(req: DecideReq) -> dict:
    try:
        return {"ok": DESKTOP.gate.decide(req.id, req.decision)}
    except core.DesktopError as e:
        _fail(e)


@app.post("/shell/grant", dependencies=[Depends(shell_auth)])
def shell_grant(req: GrantReq) -> dict:
    return {"ok": True, "grants": DESKTOP.gate.grant(req.kinds, req.seconds)}


@app.post("/shell/stop", dependencies=[Depends(shell_auth)])
def shell_stop() -> dict:
    DESKTOP.gate.stop()
    return {"ok": True, "stopped": True}


@app.post("/shell/resume", dependencies=[Depends(shell_auth)])
def shell_resume() -> dict:
    DESKTOP.gate.resume()
    return {"ok": True, "stopped": False}
