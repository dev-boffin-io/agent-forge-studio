'use strict';

// render-watch — server-side watcher for a render job (Editor export or chat render_start).
//
// It does what the browser used to be trusted to do, so nothing depends on a tab staying open:
//   * polls the render worker with a hard deadline; on timeout it CANCELS the job (ffmpeg is killed),
//   * when the final MP4 exists (verified non-empty) it deletes the job's temporary folder,
//   * when the render fails, is cancelled or times out the temporary files are KEPT so the person can retry,
//   * one watcher per job id (idempotent) and the temp folder is locked while the job runs.

const log = require('./log');
const tempwork = require('./tempwork');

const watching = new Map();           // jobId -> Promise
const DEFAULT_DEADLINE_MS = 45 * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {object} o.platform      lib/platform-tools (workerJobStatus / workerJobCancel)
 * @param {object} o.cfg
 * @param {string} o.jobId
 * @param {string} o.out           absolute path of the MP4 the job writes
 * @param {string} [o.tempId]      temp folder to delete after success
 * @param {(ev:object)=>void} [o.onEvent]
 */
function watch({ platform, cfg, jobId, out, tempId, onEvent, deadlineMs = DEFAULT_DEADLINE_MS, intervalMs = 1500 }) {
  if (watching.has(jobId)) return watching.get(jobId);
  const emit = (ev) => { try { if (onEvent) onEvent({ jobId, ...ev }); } catch (e) { log.debug('render-watch', 'listener failed', e); } };
  const release = tempId && tempwork.exists(tempId) ? tempwork.lock(tempId) : () => {};

  const p = (async () => {
    const deadline = Date.now() + deadlineMs;
    let consecutiveErrors = 0;
    try {
      while (Date.now() < deadline) {
        let job;
        try {
          job = await platform.workerJobStatus({ ...cfg, signal: undefined }, 'render', jobId);
          consecutiveErrors = 0;
        } catch (e) {
          // the worker may restart or hiccup; give up only after a run of failures
          if (++consecutiveErrors >= 8) { emit({ state: 'lost', error: e.message }); return { ok: false, state: 'lost', error: e.message }; }
          await sleep(intervalMs * 2);
          continue;
        }
        if (job && job.status === 'succeeded') {
          release();
          let cleaned = null;
          // verify the file the worker really wrote (job.result.video wins over the requested path); never clean blind
          const finalFile = (job.result && job.result.video) || out;
          if (tempId && finalFile) cleaned = tempwork.cleanup(tempId, { finalOutput: finalFile, reason: 'final video ready' });
          emit({ state: 'succeeded', cleaned });
          return { ok: true, state: 'succeeded', cleaned };
        }
        if (job && job.status === 'failed') {
          emit({ state: 'failed', error: job.error || 'render failed', kept: true });
          return { ok: false, state: 'failed', error: job.error };
        }
        await sleep(intervalMs);
      }
      // deadline: stop the encode so no ffmpeg keeps burning CPU, keep the footage for a retry
      try { await platform.workerJobCancel(cfg, 'render', jobId); } catch (e) { log.debug('render-watch', 'cancel after timeout failed', e); }
      emit({ state: 'timeout', error: `render did not finish within ${Math.round(deadlineMs / 60000)} min and was cancelled`, kept: true });
      return { ok: false, state: 'timeout' };
    } finally {
      release();                       // idempotent: a second unlock is harmless because lock count is per call
    }
  })().finally(() => watching.delete(jobId));

  watching.set(jobId, p);
  return p;
}

const active = () => [...watching.keys()];

module.exports = { watch, active, DEFAULT_DEADLINE_MS };
