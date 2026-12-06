'use strict';

// proc-guard — run helper binaries (ffmpeg / ffprobe) so that they can NEVER hang the studio.
//
//  - every child has a hard timeout; on timeout/abort the whole PROCESS GROUP is killed (SIGKILL),
//  - stdin is closed, output is capped, 'exit' (not 'close') settles the promise so a daemonised
//    grandchild holding the pipes open cannot block us,
//  - all live children are tracked: killAll() (used on shutdown and when an agent run is aborted)
//    leaves nothing running in the background.

const { spawn, execFile } = require('node:child_process');
const log = require('./log');

const win = process.platform === 'win32';
const live = new Set();
const MAX_OUTPUT = 8 * 1024 * 1024;

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (win) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

/**
 * @param {string} bin
 * @param {string[]} args
 * @param {{timeoutMs?:number, signal?:AbortSignal, cwd?:string, input?:string|Buffer, binary?:boolean, tag?:string}} [opts]
 * @returns {Promise<{ok:boolean, code:number|null, stdout:string|Buffer, stderr:string, timedOut:boolean, aborted:boolean, error?:string}>}
 *          never rejects: a missing binary / timeout / abort is reported in the result.
 */
function run(bin, args, opts = {}) {
  const { timeoutMs = 60000, signal, cwd, input, binary = false, tag } = opts;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, detached: !win, stdio: [input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, code: null, stdout: binary ? Buffer.alloc(0) : '', stderr: '', timedOut: false, aborted: false, error: e.message });
    }
    live.add(child);
    const out = [];
    let outBytes = 0;
    let err = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spawnError = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      live.delete(child);
      const buf = Buffer.concat(out);
      resolve({
        ok: code === 0 && !timedOut && !aborted && !spawnError,
        code, stdout: binary ? buf : buf.toString('utf8'), stderr: err.slice(-4000), timedOut, aborted,
        ...(spawnError ? { error: spawnError.code === 'ENOENT' ? `${bin} is not installed` : spawnError.message } : {}),
        ...(timedOut ? { error: `${tag || bin} timed out after ${Math.round(timeoutMs / 1000)}s and was killed` } : {}),
      });
    };
    const kill = () => { killTree(child); setTimeout(() => finish(null), 800).unref(); };
    const onAbort = () => { aborted = true; kill(); };
    const timer = setTimeout(() => { timedOut = true; log.warn('proc-guard', `${tag || bin} exceeded ${timeoutMs}ms — killing it`); kill(); }, Math.max(1000, timeoutMs));
    timer.unref();
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }

    child.stdout.on('data', (d) => { if (outBytes < MAX_OUTPUT) { out.push(d); outBytes += d.length; } });
    child.stderr.on('data', (d) => { if (err.length < 200000) err += d.toString(); });
    child.on('error', (e) => { spawnError = e; finish(-1); });
    child.on('exit', (code) => setTimeout(() => finish(code), 100));
    if (input != null && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}

/** Kill every child started through run() — shutdown hook / aborted agent run. */
function killAll() {
  let n = 0;
  for (const child of live) { killTree(child); n++; }
  live.clear();
  return n;
}

function liveCount() { return live.size; }

let hooked = false;
/** Make sure no helper process outlives the studio (Ctrl-C, SIGTERM, crash). Idempotent. */
function installExitHooks() {
  if (hooked) return;
  hooked = true;
  // lib/procs.js already turns SIGINT/SIGTERM/SIGHUP into process.exit(); the 'exit' hook is enough
  // (and adding more signal listeners here could change the default Ctrl-C behaviour).
  process.on('exit', () => { killAll(); });
}

module.exports = { run, killAll, liveCount, installExitHooks, killTree };
