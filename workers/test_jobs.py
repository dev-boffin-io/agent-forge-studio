"""Run with:  python -m unittest test_jobs   (no third-party dependencies)"""
import threading
import time
import unittest

import jobs


def wait_for(registry, job_id, statuses=("succeeded", "failed"), timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = registry.get(job_id)
        if job["status"] in statuses:
            return job
        time.sleep(0.01)
    raise AssertionError(f"job did not reach {statuses}: {registry.get(job_id)}")


class JobRegistryTests(unittest.TestCase):
    def test_progress_carries_stage_and_detail(self):
        reg = jobs.JobRegistry("t")
        gate, seen = threading.Event(), threading.Event()

        def fn(update):
            update(0.4, "encoding", "segment 2/5")
            seen.set()
            gate.wait(5)
            return {"ok": True}

        started = reg.start(fn)
        self.assertTrue(seen.wait(5))
        job = reg.get(started["jobId"])
        self.assertEqual((job["progress"], job["stage"], job["detail"]), (0.4, "encoding", "segment 2/5"))
        gate.set()
        done = wait_for(reg, started["jobId"])
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["progress"], 1)

    def test_old_single_argument_progress_calls_still_work(self):
        reg = jobs.JobRegistry("t")
        started = reg.start(lambda update: (update(0.5), "x")[1])
        self.assertEqual(wait_for(reg, started["jobId"])["result"], "x")

    def test_detail_is_truncated(self):
        reg = jobs.JobRegistry("t")
        started = reg.start(lambda update: (update(0.1, "s", "x" * 5000), None)[1])
        self.assertLessEqual(len(wait_for(reg, started["jobId"])["detail"]), 300)

    def test_cancel_a_running_job(self):
        reg = jobs.JobRegistry("t")
        running = threading.Event()

        def fn(update):
            running.set()
            while not update.cancelled():
                time.sleep(0.01)
            raise jobs.JobError("cancelled", 499)

        started = reg.start(fn)
        self.assertTrue(running.wait(5))
        reg.cancel(started["jobId"])
        job = wait_for(reg, started["jobId"])
        self.assertEqual((job["status"], job["error"], job["statusCode"]), ("failed", "cancelled", 499))

    def test_cancel_a_queued_job_never_runs_it(self):
        reg = jobs.JobRegistry("t", slots=1)
        hold, ran = threading.Event(), []

        first = reg.start(lambda update: hold.wait(5))
        wait_for(reg, first["jobId"], ("running",))
        second = reg.start(lambda update: ran.append(1))
        reg.cancel(second["jobId"])
        hold.set()
        job = wait_for(reg, second["jobId"])
        self.assertEqual((job["status"], job["statusCode"]), ("failed", 499))
        self.assertEqual(ran, [])
        wait_for(reg, first["jobId"])
        # the slot was handed back: a new job still runs
        third = reg.start(lambda update: "fine")
        self.assertEqual(wait_for(reg, third["jobId"])["result"], "fine")

    def test_cancel_unknown_and_finished_jobs(self):
        reg = jobs.JobRegistry("t")
        self.assertIsNone(reg.cancel("nope"))
        started = reg.start(lambda update: "done")
        wait_for(reg, started["jobId"])
        self.assertEqual(reg.cancel(started["jobId"])["status"], "succeeded")


if __name__ == "__main__":
    unittest.main()
