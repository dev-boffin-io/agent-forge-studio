from __future__ import annotations

import copy
import threading
import time
import uuid


class JobError(Exception):
    def __init__(self, message: str, status_code: int = 500):
        super().__init__(message)
        self.status_code = status_code


class JobRegistry:
    def __init__(self, name: str, slots: int = 1, queue_wait: float = 900, ttl: float = 3600):
        self._name = name
        self._slots = threading.BoundedSemaphore(max(1, int(slots)))
        self._queue_wait = max(1.0, float(queue_wait))
        self._ttl = max(60.0, float(ttl))
        self._lock = threading.Lock()
        self._changed = threading.Condition(self._lock)
        self._jobs: dict[str, dict] = {}
        self._cancel: dict[str, threading.Event] = {}

    def start(self, fn, name: str = "") -> dict:
        job_id = uuid.uuid4().hex
        now = time.time()
        job = {
            "jobId": job_id,
            "status": "queued",
            "progress": 0,
            "stage": None,
            "detail": None,
            "result": None,
            "error": None,
            "statusCode": None,
            "createdAt": now,
            "startedAt": None,
            "finishedAt": None,
            "name": name,
        }
        with self._changed:
            self._cleanup_locked(now)
            self._jobs[job_id] = job
            self._cancel[job_id] = threading.Event()
        thread = threading.Thread(target=self._run, args=(job_id, fn), daemon=True,
                                  name=f"{self._name}-{job_id[:8]}")
        thread.start()
        return self.get(job_id)

    def _run(self, job_id: str, fn) -> None:
        acquired = self._slots.acquire(timeout=self._queue_wait)
        if not acquired:
            self._finish(job_id, "failed", error="queue is full, retry later", status_code=503)
            return
        with self._changed:
            job = self._jobs.get(job_id)
            if job:
                job["status"] = "running"
                job["startedAt"] = time.time()
                job["progress"] = 0.05
                self._changed.notify_all()
        if self._cancel_requested(job_id):
            self._finish(job_id, "failed", error="cancelled", status_code=499)
            self._slots.release()
            return

        def update(value, stage=None, detail=None):
            self.progress(job_id, value, stage, detail)

        # workers poll this between steps and while an ffmpeg process runs
        update.cancelled = lambda: self._cancel_requested(job_id)
        try:
            result = fn(update)
        except Exception as e:
            self._finish(job_id, "failed", error=str(e), status_code=getattr(e, "status_code", 500))
        else:
            self._finish(job_id, "succeeded", result=result)
        finally:
            self._slots.release()

    def progress(self, job_id: str, value, stage: str | None = None, detail: str | None = None) -> None:
        with self._changed:
            job = self._jobs.get(job_id)
            if job and job["status"] in ("queued", "running"):
                if value is not None:
                    job["progress"] = max(0.0, min(1.0, float(value)))
                if stage is not None:
                    job["stage"] = str(stage)
                if detail is not None:
                    job["detail"] = str(detail)[:300]
                self._changed.notify_all()

    def _cancel_requested(self, job_id: str) -> bool:
        with self._lock:
            ev = self._cancel.get(job_id)
            return bool(ev and ev.is_set())

    def cancel(self, job_id: str) -> dict | None:
        """Ask a queued/running job to stop. A queued job fails as soon as it reaches the front of the queue; a running one stops at its
        next checkpoint (core.render also kills the ffmpeg process it is waiting on). A finished job
        is returned unchanged. The job ends as status "failed", statusCode 499, error "cancelled", so
        existing pollers (which only know succeeded/failed) need no change."""
        with self._changed:
            job = self._jobs.get(str(job_id))
            if not job:
                return None
            if job["status"] in ("queued", "running"):
                ev = self._cancel.get(str(job_id))
                if ev:
                    ev.set()
                job["detail"] = "cancelling…"
                self._changed.notify_all()
            return copy.deepcopy(job)

    def _finish(self, job_id: str, status: str, result=None, error=None, status_code=None) -> None:
        with self._changed:
            job = self._jobs.get(job_id)
            if not job:
                return
            job["status"] = status
            job["finishedAt"] = time.time()
            if result is not None:
                job["result"] = result
            if error is not None:
                job["error"] = str(error)
            if status_code is not None:
                job["statusCode"] = int(status_code)
            job["progress"] = 1 if status == "succeeded" else job["progress"]
            self._changed.notify_all()

    def get(self, job_id: str) -> dict | None:
        with self._lock:
            job = self._jobs.get(str(job_id))
            return copy.deepcopy(job) if job else None

    def wait(self, job_id: str, timeout: float) -> dict | None:
        deadline = time.time() + max(0.0, float(timeout))
        with self._changed:
            while True:
                job = self._jobs.get(str(job_id))
                if not job or job["status"] in ("succeeded", "failed"):
                    return copy.deepcopy(job)
                remaining = deadline - time.time()
                if remaining <= 0:
                    return copy.deepcopy(job)
                self._changed.wait(remaining)

    def _cleanup_locked(self, now: float) -> None:
        for job_id, job in list(self._jobs.items()):
            if job["status"] in ("succeeded", "failed") and now - (job["finishedAt"] or now) > self._ttl:
                self._jobs.pop(job_id, None)
                self._cancel.pop(job_id, None)

    def snapshot(self) -> dict:
        with self._lock:
            counts = {"queued": 0, "running": 0, "succeeded": 0, "failed": 0}
            for job in self._jobs.values():
                counts[job["status"]] = counts.get(job["status"], 0) + 1
            return counts
