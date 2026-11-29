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

    def start(self, fn, name: str = "") -> dict:
        job_id = uuid.uuid4().hex
        now = time.time()
        job = {
            "jobId": job_id,
            "status": "queued",
            "progress": 0,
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
        try:
            result = fn(lambda value: self.progress(job_id, value))
        except Exception as e:
            self._finish(job_id, "failed", error=str(e), status_code=getattr(e, "status_code", 500))
        else:
            self._finish(job_id, "succeeded", result=result)
        finally:
            self._slots.release()

    def progress(self, job_id: str, value) -> None:
        with self._changed:
            job = self._jobs.get(job_id)
            if job and job["status"] in ("queued", "running"):
                job["progress"] = max(0.0, min(1.0, float(value)))
                self._changed.notify_all()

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

    def snapshot(self) -> dict:
        with self._lock:
            counts = {"queued": 0, "running": 0, "succeeded": 0, "failed": 0}
            for job in self._jobs.values():
                counts[job["status"]] = counts.get(job["status"], 0) + 1
            return counts
