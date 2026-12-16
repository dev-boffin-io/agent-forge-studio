'use strict';

const log = require('./log');
const { explain, isRetryable: isRetryableError, isTimeoutPressure } = require('./errors');

const llm = require('./llm');
const mcp = require('./mcp');
const { toolDefsFor, executeTool } = require('./tools');
const { parseToolArguments } = require('./tool-args');
const A = require('./agents');
const P = require('./permission');
const sessions = require('./sessions');
const recall = require('./recall');
const attach = require('./attach');
const { withWorkDir } = require('./config');
const worktree = require('./worktree');
const verify = require('./verify');
const renderGuard = require('./render-guard');
const LG = require('./loopguard');

const MAX_STEPS_PROMPT = `CRITICAL - MAXIMUM STEPS REACHED
The maximum number of steps allowed for this task has been reached. Tools are disabled until the next user message. Respond with text only.
1. Do NOT make any tool calls.
2. You MUST reply with a text summary: state that the step limit was reached, what has been accomplished, what remains, and what should be done next.`;

// The model sometimes announces a step (\"করছি\", \"করব\", \"I will ...\") or stops with unfinished todos
// and makes no tool call. Nudge it to continue, a few times per turn at most.
const UNFINISHED_NUDGE = 'Your task is not finished. Continue working now: make the next tool call. Do not describe what you are about to do. When the work is complete, mark every todo item completed with todo_write and then give a short final summary.';
const INTENT_RE = /(করতে\s*চলেছি|করতেছি|করছি|করব|দেখব|দেখছি|খুঁজছি|চেক\s*করছি|শুরু\s*করছি|\b(?:i\s*will|i'?ll|i\s*am\s*going\s*to|i'?m\s*going\s*to|let\s*me|now\s*i'?ll)\b)/i;
const MAX_NUDGES_PER_TURN = 3;
const NUDGE_CONTINUE = 'Yes, continue';
const NUDGE_STOP = 'No, stop';

/* ---------- retry with backoff for flaky tunnels / overloaded servers ---------- */

const RETRY_MAX = 5;
const retryDelay = (attempt) => Math.min(30000, Math.ceil(2000 * 2 ** (attempt - 1) * (1 + 0.25 * Math.random())));
const isRetryable = (err) => isRetryableError(err);

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal && signal.aborted) return reject(new Error('aborted'));
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
});

/**
 * One model call with retries. Transient failures (tunnel hiccups, 5xx, rate limits) are retried with backoff.
 * When the server times out on a big prompt (Cloudflare 524 / 504), re-sending the identical prompt just times out again,
 * so before the 2nd retry `args.shrink()` (prune + summarise) is asked to make it smaller.
 */
async function chatWithRetry(args, emit, signal) {
  let shrunk = false;
  for (let attempt = 1; ; attempt++) {
    try {
      if (args.onAttempt) args.onAttempt();
      return await llm.chatStream(args);
    } catch (err) {
      if ((signal && signal.aborted) || attempt > RETRY_MAX || !isRetryable(err)) throw err;
      const delay = retryDelay(attempt);
      const where = args.provider && args.provider.endpoint;
      let message = explain(err, where).slice(0, 300);
      if (isTimeoutPressure(err) && !shrunk && attempt >= 2 && args.shrink) {
        shrunk = true;
        try {
          emit({ type: 'compacting' });
          const smaller = await args.shrink();
          if (smaller) { args = { ...args, messages: smaller }; message += ' — shortening the prompt before retrying'; }
        } catch (e) { log.warn('agent', 'could not shorten the prompt after a gateway timeout', e); }
      }
      log.info('agent', `model call failed (attempt ${attempt}/${RETRY_MAX}), retrying in ${delay}ms`, err);
      emit({ type: 'retry', attempt, max: RETRY_MAX, delayMs: delay, message });
      await sleep(delay, signal);
    }
  }
}

/** Big tool results are sent to the model in full, but the browser only needs a preview (huge DOM nodes freeze phones). */
function capForUi(value, max = 12000) {
  try {
    if (typeof value === 'string') return value.length > max ? value.slice(0, max) + `\n… (${(value.length - max).toLocaleString()} more characters not shown here)` : value;
    if (Array.isArray(value)) return value.length > 300 ? [...value.slice(0, 300).map((v) => capForUi(v, max)), `… ${value.length - 300} more items`] : value.map((v) => capForUi(v, max));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = capForUi(v, max);
      return out;
    }
  } catch (e) { log.debug('agent', 'capForUi failed', e); }
  return value;
}

/* ---------- context management ---------- */

const estimateTokens = (messages) =>
  Math.ceil(messages.reduce((n, m) => n + String(m.content || '').length + JSON.stringify(m.tool_calls || '').length, 0) / 3.5);

const toolArgs = (v) => {
  try { return parseToolArguments(v); } catch { return {}; }
};

/** Real prompt size from the last model call + an estimate for what was appended since. */
function contextSize(session) {
  const est = estimateTokens(session.messages);
  if (!session.lastPrompt || session.lastCount > session.messages.length) return est;
  return Math.max(est, session.lastPrompt + estimateTokens(session.messages.slice(session.lastCount)));
}

const KEEP_READ_CHARS = 12000;
const KEEP_READ_TOTAL = 36000;
const MUTATING_CALLS = new Set(['write_file', 'edit_file', 'multi_edit', 'json_edit', 'move_file', 'delete_file']);
const BASH_WRITE_RE = /(?:^|[;&|]\s*)(?:rm|mv|cp|mkdir|touch|tee|sed\s+-i|perl\s+-pi|chmod|git\s+(?:checkout|reset|apply|am|rebase|merge|stash|clean)|npm\s+(?:i|install|uninstall|ci|run|test)|yarn|pnpm|make|gradle)\b|>\s*[^&]|[|]\s*tee\b/i;

function keepableReads(messages) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const calls = new Map();
  const lastRead = new Map();
  const lastChange = new Map();
  let invalidAll = false;
  messages.forEach((m, i) => { for (const c of m.tool_calls || []) calls.set(c.id, c); });
  messages.forEach((m, i) => {
    if (m.role !== 'tool' || !calls.has(m.tool_call_id)) return;
    const c = calls.get(m.tool_call_id);
    const a = toolArgs(c.function.arguments);
    const name = c.function.name;
    if (name === 'read_file') for (const p of (Array.isArray(a.paths) && a.paths.length ? a.paths : [a.path]).filter(Boolean)) lastRead.set(norm(p), i);
    else if (MUTATING_CALLS.has(name)) for (const p of [a.path, a.from, a.to].filter(Boolean)) lastChange.set(norm(p), i);
    else if (name === 'bash' && BASH_WRITE_RE.test(String(a.command || ''))) invalidAll = true;
  });
  const keep = new Set();
  if (invalidAll) return keep;
  const byIdx = [...lastRead.entries()].filter(([p, i]) => !(lastChange.has(p) && lastChange.get(p) > i)).sort((x, y) => y[1] - x[1]);
  let total = 0;
  for (const [, i] of byIdx) {
    const len = String(messages[i].content).length;
    if (len > KEEP_READ_CHARS || total + len > KEEP_READ_TOTAL) continue;
    total += len;
    keep.add(i);
  }
  return keep;
}

/** Stub out OLD big tool outputs only; the most recent `protectTokens` of context are never touched. */
function pruneToolOutputs(messages, protectTokens = 2000) {
  let acc = 0;
  let boundary = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    acc += estimateTokens([messages[i]]);
    if (acc >= protectTokens) { boundary = i; break; }
  }
  const keep = keepableReads(messages);
  let pruned = 0;
  for (let i = 0; i < boundary; i++) {
    const m = messages[i];
    if (m.role === 'tool' && !m.pruned && String(m.content).length > 600 && !keep.has(i)) {
      m.full = m.content;
      m.content = JSON.stringify({ note: 'old tool output pruned to save context; re-run the tool (e.g. read_file) before relying on or editing that content' });
      m.pruned = true;
      pruned++;
    }
  }
  return pruned;
}

function serialize(m) {
  if (m.role === 'tool') return `[tool ${m.tool_name || ''} result]\n${String(m.content).slice(0, 20000)}`;
  const calls = (m.tool_calls || []).map((c) => `[calls ${c.function.name} ${JSON.stringify(c.function.arguments).slice(0, 4000)}]`).join('\n');
  return `[${m.role}]\n${String(m.content || '').slice(0, 40000)}${calls ? '\n' + calls : ''}`;
}

/** Keep the most recent turns that fit a token budget; never split a tool call from its results. */
function chooseTailStart(messages, budget) {
  const userIdx = messages.map((m, i) => (m.role === 'user' && !m.summary && !m.notice ? i : -1)).filter((i) => i > 0);
  let start = -1;
  for (let k = userIdx.length - 1; k >= 0; k--) {
    if (estimateTokens(messages.slice(userIdx[k])) <= budget) start = userIdx[k]; else break;
  }
  if (start > 0) return start;
  // single huge turn: cut inside it at an assistant message
  const asst = messages.map((m, i) => (m.role === 'assistant' && !m.summary ? i : -1)).filter((i) => i > 0);
  for (let k = asst.length - 1; k >= 0; k--) {
    if (estimateTokens(messages.slice(asst[k])) <= budget) start = asst[k]; else break;
  }
  return start > 0 ? start : -1;
}

/** UI event: the newest summary, so the chat can fold it into a "Compaction" line where the older messages ended. */
const compactedEvent = (session) => {
  const last = (session.summaries || [])[(session.summaries || []).length - 1];
  return { type: 'compacted', n: last ? last.n : session.compactions, covered: last ? last.covered : null, text: last ? last.text : '' };
};

async function summarize({ session, model, config, signal }) {
  const m = session.messages;
  const usable = (config.numCtx || 8192) * 0.75;
  const budget = Math.min(60000, Math.max(2000, Math.floor(usable * 0.25)));
  const cut = chooseTailStart(m, budget);
  if (cut <= 0) return false;
  const hasPrior = m[0] && m[0].summary && m[0].role === 'user';
  const prior = hasPrior ? m[0].content.replace(/^Summary of the earlier conversation:\n/, '') : '';
  const head = m.slice(hasPrior ? 2 : 0, cut);
  if (!head.length) return false;
  const maxChars = Math.floor((config.numCtx || 8192) * 3 * 0.55);
  let conversation = head.map(serialize).join('\n\n');
  if (conversation.length > maxChars) conversation = '[...older part omitted...]\n' + conversation.slice(-maxChars);
  const prompt = [
    A.SUMMARY_TEMPLATE,
    prior ? `${A.SUMMARY_UPDATE}\n\n<prior-summary>\n${prior}\n</prior-summary>` : '',
    `<conversation>\n${conversation}\n</conversation>`,
  ].filter(Boolean).join('\n\n');
  const small = llm.resolve(config, config.smallModel || model);
  const res = await llm.chatStream({
    provider: small.provider, model: small.model, signal, timeoutMs: config.requestTimeoutMs,
    options: { temperature: 0.1, num_ctx: config.numCtx, num_predict: Math.min(8192, Math.floor((config.numCtx || 8192) / 4)) },
    messages: [{ role: 'system', content: A.COMPACTION_SYSTEM }, { role: 'user', content: prompt }],
  });
  const text = res.content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!text) return false;
  // keep everything that is about to leave the live context (verbatim) so /export still has the whole session
  const dropped = m.slice(0, cut);
  await sessions.archiveAppend(session.id, dropped, session.archived || 0);
  session.archived = (session.archived || 0) + dropped.length;
  session.summaries = [...(session.summaries || []), { n: (session.compactions || 0) + 1, ts: Date.now(), text, covered: head.length, archived: session.archived }];
  session.messages = [
    { role: 'user', summary: true, content: 'Summary of the earlier conversation:\n' + text },
    { role: 'assistant', summary: true, content: 'Understood. I will continue from this summary.' },
    ...m.slice(cut),
  ];
  session.compactions = (session.compactions || 0) + 1;
  session.lastPrompt = 0;
  return true;
}

/** Config with numCtx resolved for the model that will actually run (auto-detect). */
async function resolveConfig(config, ref) {
  const { provider, model } = llm.resolve(config, ref);
  return { ...config, numCtx: await llm.contextWindow(config, provider, model) };
}

async function compactSession(args) {
  args = { ...args, config: await resolveConfig(args.config, args.model) };
  const { session } = args;
  const pruned = pruneToolOutputs(session.messages, Math.floor(args.config.numCtx * 0.15));
  const summarized = await summarize(args);
  await sessions.save(session);
  return { pruned, summarized, messages: session.messages.length };
}

/** Short thread title from the first user message (best effort). */
async function generateTitle({ session, model, config, signal }) {
  const first = session.messages.find((x) => x.role === 'user' && !x.summary);
  if (!first) return null;
  try {
    const small = llm.resolve(config, config.smallModel || model);
    const res = await llm.chatStream({
      provider: small.provider, model: small.model, signal, timeoutMs: 30000,
      options: { temperature: 0.5, num_ctx: Math.min(config.numCtx || 4096, 4096), num_predict: 40 },
      messages: [{ role: 'system', content: A.TITLE_SYSTEM }, { role: 'user', content: String(first.content).slice(0, 800) }],
    });
    const t = res.content.replace(/<think>[\s\S]*?<\/think>/g, '').split('\n').map((x) => x.trim()).find(Boolean) || '';
    const clean = t.replace(/^["'`#*\s]+|["'`*\s]+$/g, '').slice(0, 50);
    return clean || null;
  } catch (e) { log.debug('agent', 'title generation failed', e); return null; }
}

/** After abort/crash an assistant tool call may lack a result; stub it so the history stays valid. */
function repairSession(session) {
  const answered = new Set(session.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  const out = [];
  for (const m of session.messages) {
    out.push(m);
    for (const c of m.tool_calls || []) {
      if (!answered.has(c.id)) out.push({ role: 'tool', tool_name: c.function.name, tool_call_id: c.id, content: JSON.stringify({ error: 'interrupted by the user before this tool finished; re-run it if it is still needed' }) });
    }
  }
  session.messages = out;
}

/* ---------- the agent loop ---------- */

/* ---------- tool watchdog: a tool call can never hang a run ---------- */

const MIN = 60 * 1000;
// interactive / self-supervising tools wait on a person or have their own limits
const WATCHDOG_EXEMPT = new Set(['question', 'task', 'plan_exit', 'bash', 'process', 'photos_picker_wait', 'desktop_act']);
// long but legitimate: encodes, AI generation, bulk footage download
const LONG_TOOLS = new Set(['render_video', 'video_generate', 'image_generate', 'audio_generate', 'captions_generate', 'graphics_render', 'scene_render', 'blender_render', 'blender_shot', 'video_pipeline', 'layer_render', 'story_render', 'layer_merge', 'tts_synth', 'tts_dialogue', 'music_generate', 'footage_gather', 'footage_match', 'find_stock_footage', 'footage_import']);

function toolTimeoutMs(name, config) {
  const per = config && config.toolTimeouts && Number(config.toolTimeouts[name]);
  if (per > 0) return per;
  const base = Number(config && config.toolTimeoutMs);
  if (name === 'blender_render' || name === 'blender_shot') return Math.max(base || 0, 4 * 60 * MIN);   // 3D renders (CPU especially) can take hours
  if (name === 'video_pipeline') return Math.max(base || 0, 6 * 60 * MIN);   // up to 12 scenes: voice + 3D shot each, then the final encode
  if (LONG_TOOLS.has(name)) return Math.max(base || 0, 45 * MIN);
  return base > 0 ? base : 15 * MIN;
}

/**
 * Run `fn(signal)` under a deadline. On timeout the tool's AbortSignal fires (workers / downloads / ffmpeg stop) and
 * the call fails with a clear error instead of leaving the agent run waiting forever. The clock is paused while the
 * person is asked for permission, and a heartbeat tells the studio the tool is still alive.
 */
function createToolWatchdog({ name, signal, timeoutMs, emit }) {
  const ac = new AbortController();
  const relay = () => ac.abort(signal && signal.reason);
  if (signal) { if (signal.aborted) ac.abort(signal.reason); else signal.addEventListener('abort', relay, { once: true }); }
  let remaining = timeoutMs;
  let startedAt = Date.now();
  let timer = null;
  let rejectTimeout = null;
  let paused = 0;
  const fire = () => {
    ac.abort(new Error('tool timed out'));
    if (rejectTimeout) rejectTimeout(new Error(`tool "${name}" timed out after ${Math.round(timeoutMs / MIN)} min and was stopped — nothing is left running. Retry with a smaller step.`));
  };
  const arm = () => { startedAt = Date.now(); timer = setTimeout(fire, Math.max(1000, remaining)); };   // not unref'd: it must keep the loop alive until the tool settles (cleared in finally)
  const heartbeat = setInterval(() => { try { emit({ type: 'heartbeat', tool: name }); } catch { /* ignore */ } }, MIN);
  if (heartbeat.unref) heartbeat.unref();
  return {
    signal: ac.signal,
    pause() { if (paused++ === 0 && timer) { clearTimeout(timer); timer = null; remaining -= Date.now() - startedAt; } },
    resume() { if (paused > 0 && --paused === 0 && !timer) arm(); },
    async run(fn) {
      const timeout = new Promise((_, rej) => { rejectTimeout = rej; });
      timeout.catch(() => {});
      arm();
      const work = Promise.resolve().then(() => fn());
      work.catch(() => {});                       // a late failure after the timeout must not become an unhandled rejection
      try { return await Promise.race([work, timeout]); }
      finally { clearTimeout(timer); clearInterval(heartbeat); if (signal) signal.removeEventListener('abort', relay); }
    },
  };
}

/**
 * One agent run on a persisted session. Saved after every step so abort/crash never loses work.
 * `root` is the top-level session (owns the undo journal); subagents get their own child session.
 */
async function runAgent({ session, root, agent, model, config, emit, signal, askPermission, askUser, canPrompt, inherited = [], isChild = false }) {
  root = root || session;
  repairSession(session);
  const useModel = agent.model || model;                 // model ref ("provider/model" or bare name)
  const { provider, model: modelName } = llm.resolve(config, useModel);
  if (!isChild) await mcp.ensureStarted(config);
  config = { ...config, numCtx: await llm.contextWindow(config, provider, modelName) };
  const maxIterations = agent.maxIterations || config.maxIterations || 200;
  const options = { temperature: agent.temperature ?? config.temperature ?? 0.2, num_ctx: config.numCtx };
  P.normalizeGrants(session);
  let tools = toolDefsFor(agent, config, { isChild, inherited, projectId: session.projectId || null });

  const runSubagent = async ({ agent: subName, description, prompt, taskId }) => {
    let child;
    let sub;
    if (taskId) {
      child = await sessions.get(taskId);
      if (child.parentId !== session.id) throw new Error('task_id does not belong to this session');
      sub = A.getAgent(child.agent);
    } else {
      sub = A.getAgent(subName);
      if (!sub || sub.mode === 'primary') throw new Error(`unknown subagent "${subName}"`);
      child = await sessions.create({ agent: sub.name, model: useModel, title: description || 'subtask', parentId: session.id });
    }
    child.grants = session.grants; // approvals carry into the subagent
    if (session.projectId) child.projectId = session.projectId;
    child.messages.push({ role: 'user', content: String(prompt || '') });
    emit({ type: 'subagent', phase: 'start', sessionId: child.id, agent: sub.name, description, resumed: !!taskId });
    const childInherited = [
      ...P.rulesFor(agent, config, inherited),
    ].filter((r) => r.action === 'deny' && (r.permission === 'edit' || r.pattern !== '*'));
    let wt = null;
    if (config && config.workflow && config.workflow.isolateWorktrees) {
      wt = await worktree.ensureWorktree(child.id).catch((e) => ({ ok: false, reason: e && e.message ? e.message : String(e) }));
      if (wt && wt.ok) emit({ type: 'info', text: `subagent ${child.id} isolated in worktree ${wt.path}` });
      else if (wt && wt.reason) emit({ type: 'warning', message: `worktree isolation unavailable for ${child.id}: ${wt.reason}` });
    }
    const run = () => runAgent({
      session: child, root, agent: sub, model: useModel, config, signal, askPermission, askUser,
      inherited: childInherited, isChild: true,
      emit: (ev) => { if (ev.type === 'tool_call' || ev.type === 'tool_result') emit({ type: 'sub_event', sessionId: child.id, event: ev }); },
    });
    const out = (wt && wt.ok) ? await withWorkDir(wt.path, run) : await run();
    emit({ type: 'subagent', phase: 'done', sessionId: child.id });
    return { report: out.final || '(subagent produced no final message)', task_id: child.id, ...(wt && wt.ok ? { worktree: wt.path } : {}) };
  };

  // Zero-model long-term memory: keyword-retrieve older context that no longer fits (see lib/recall.js)
  let recalledBlock = '';
  if (!isChild && config.recallAuto !== false && recall.available()) {
    try {
      recall.indexSession(session);
      const lastUser = [...session.messages].reverse().find((m) => m.role === 'user' && !m.summary);
      const r = lastUser ? recall.auto(session, String(lastUser.content || '')) : { hits: [], block: '' };
      if (r.hits.length) { recalledBlock = r.block; emit({ type: 'recall', count: r.hits.length }); }
    } catch (e) { log.debug('agent', 'automatic recall failed', e); }
  }

  let nudges = 0;
  let nudgeAsked = false;
  let thinkStrikes = 0;                                  // runaway-thinking interruptions in a row
  const grantsVer = () => JSON.stringify(session.grants || []);   // changes whenever the user approves something ("always")
  const denials = LG.createDenialTracker({ version: grantsVer() });   // kinds of call the agent keeps making without permission
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    if (signal && signal.aborted) throw new Error('aborted');
    try { recall.indexSession(session); } catch (e) { log.debug('agent', 'recall indexing failed', e); }   // index everything BEFORE it can be pruned/summarised
    emit({ type: 'iteration', iteration: iteration + 1, max: maxIterations });

    const budget = (config.numCtx || 8192) * 0.75;
    if (config.autoCompact !== false && contextSize(session) > budget) {
      pruneToolOutputs(session.messages, Math.floor(config.numCtx * 0.35));
      if (contextSize(session) > budget) {
        emit({ type: 'compacting' });
        try { if (await summarize({ session, model: useModel, config, signal })) emit(compactedEvent(session)); } catch (e) {
          if (signal && signal.aborted) throw e;
          log.warn('agent', 'summarising the conversation failed; continuing without it', e);
          emit({ type: 'info', text: `⚠ could not summarise the older messages (${explain(e)}) — continuing with the full history` });
        }
      }
    }

    const lastStep = iteration === maxIterations - 1;
    const rules = P.rulesFor(agent, config, inherited);
    let system = A.composeSystem({ agent, config, canDelegate: !isChild, rules, session });
    if (recalledBlock) system += '\n\n' + recalledBlock;
    if (lastStep) system += '\n\n' + MAX_STEPS_PROMPT;
    // images attached to recent user messages go to the model only if it can actually see them
    let imgs = new Map();
    if (!isChild && session.messages.some((x) => x.attachments)) {
      try { if (await llm.supportsVision(config, provider, modelName)) imgs = await attach.nativeImages(session.messages); } catch (e) { log.debug('agent', 'image check failed; sending text only', e); }
    }
    const buildConvo = () => [{ role: 'system', content: system }, ...session.messages.map(({ pruned, summary, turn, display, thinking, full, attachments, notice, ...m }, i) => (imgs.has(i) ? { ...m, images: imgs.get(i) } : m))];
    const convo = buildConvo();
    // after a gateway timeout: shrink the history (prune old tool output, then summarise) and rebuild the request
    const shrink = async () => {
      imgs = new Map();                                    // indexes shift after compaction; drop images for the retry
      pruneToolOutputs(session.messages, Math.floor(config.numCtx * 0.15));
      try { if (await summarize({ session, model: useModel, config, signal })) emit(compactedEvent(session)); } catch (e) { log.debug('agent', 'summary for shrink failed', e); }
      await sessions.save(session);
      return buildConvo();
    };

    let partial = '';
    let result;
    const t0 = Date.now();
    // watchdog: a model that thinks forever / repeats itself is cut off (the user's own Stop still works as before)
    const watch = LG.createThinkWatch({ maxChars: config.maxThinkChars === 0 ? 0 : (config.maxThinkChars || LG.DEFAULT_THINK_MAX_CHARS) });
    const cut = new AbortController();
    const onUserAbort = () => cut.abort();
    if (signal) { if (signal.aborted) cut.abort(); else signal.addEventListener('abort', onUserAbort, { once: true }); }
    let answering = false;                                 // content or a tool call has started: no longer "just thinking"
    try {
      const callChat = (messages) => chatWithRetry({
        provider, model: modelName, messages, tools: lastStep ? [] : tools, options, think: thinkStrikes >= 2 ? false : undefined, signal: cut.signal, shrink,
        timeoutMs: config.requestTimeoutMs || 600000,
        onAttempt: () => { partial = ''; },
        onDelta: (d) => {
          if (d.type === 'content') { answering = true; partial += d.text; emit({ type: 'token', text: d.text }); }
          else if (d.type === 'thinking') {
            emit({ type: 'thinking', text: d.text });
            if (!answering && watch.feed(d.text)) cut.abort();     // stop the stream: the catch below turns this into a nudge
          }
        },
      }, emit, cut.signal);
      try { result = await callChat(convo); } catch (e) {
        // Ollama could not decode one of the attached images (damaged / truncated / unsupported file): do not lose the whole turn —
        // retry once without pictures and tell the model and the user what happened.
        if (!imgs.size || !/failed to load (image|audio)|unable to (load|decode) image|image decode/i.test(String((e && e.message) || e))) throw e;
        imgs = new Map();
        emit({ type: 'info', text: '⚠ the model server could not load an attached image (file damaged, cut off or unsupported) — continuing without the picture(s)' });
        system += '\n\n[Notice: an image attached earlier could not be loaded by the model server, so no picture is visible to you now, even where a message says an image was provided. Tell the user, and work from the text and the file path in the attachment note; ask them to re-send the image if it is essential.]';
        result = await callChat(buildConvo());
      }
      if (signal) signal.removeEventListener('abort', onUserAbort);
    } catch (err) {
      if (signal) signal.removeEventListener('abort', onUserAbort);
      if (watch.tripped && !(signal && signal.aborted)) {
        // the model was stuck in its own thoughts: drop them, tell it to act, try again (3 strikes = give up, tell the user)
        thinkStrikes++;
        emit({ type: 'info', text: `⚠ the model was ${watch.tripped === 'repeating' ? 'repeating itself' : 'thinking too long'} (${watch.length.toLocaleString()} characters) — interrupted (${thinkStrikes}/3)` });
        if (thinkStrikes >= 3) {
          emit({ type: 'warning', message: 'The model keeps getting stuck while thinking. Stopped. Try a shorter instruction, a different model, or set "maxThinkChars" in the config.' });
          return { final: null, iterations: iteration + 1, truncated: true };
        }
        session.messages.push({ role: 'user', summary: false, notice: true, nudgeKind: 'thinkloop', turn: session.turn || 0, content: LG.thinkNudge(watch.tripped, thinkStrikes) });
        await sessions.save(session);
        continue;
      }
      // keep what the model had already written so "continue" can pick up from it
      if (signal && signal.aborted && partial.trim()) {
        session.messages.push({ role: 'assistant', content: partial + '\n\n[response interrupted by the user]' });
        await sessions.save(session);
      }
      throw err;
    }
    session.interrupted = false;
    thinkStrikes = 0;                                       // a normal step finished: strikes are only for steps in a row

    if (result.metrics) {
      const m = result.metrics;
      // generation speed: Ollama's own eval_duration when present, else wall-clock for the request
      const genSec = m.eval_duration ? m.eval_duration / 1e9 : (Date.now() - t0) / 1000;
      const tps = m.eval_count && genSec > 0 ? m.eval_count / genSec : 0;
      const used = (m.prompt_eval_count || 0) + (m.eval_count || 0);
      // the server accepted more tokens than the window we assumed: the real window is bigger — remember it (stops needless compaction)
      if (m.prompt_eval_count > (config.numCtx || 0) * 1.05) { llm.learnContextWindow(provider, modelName, m.prompt_eval_count); config = { ...config, numCtx: Math.max(config.numCtx || 0, m.prompt_eval_count) }; }
      if (!isChild) { session.lastCtx = config.numCtx || 0; session.lastUsed = used; session.lastTps = tps; }
      emit({ type: 'metrics', metrics: m, ctx: config.numCtx || 0, used, tps, child: isChild });
      session.lastPrompt = result.metrics.prompt_eval_count || 0;
      session.lastCount = session.messages.length;
      session.usage = {
        prompt: (session.usage?.prompt || 0) + (result.metrics.prompt_eval_count || 0),
        completion: (session.usage?.completion || 0) + (result.metrics.eval_count || 0),
      };
    }

    const assistantMsg = { role: 'assistant', content: result.content || '' };
    if (result.thinking && result.thinking.trim()) assistantMsg.thinking = result.thinking;   // shown in the UI, not re-sent
    if (result.toolCalls.length) assistantMsg.tool_calls = result.toolCalls;
    session.messages.push(assistantMsg);
    await sessions.save(session);

    if (!result.toolCalls.length) {
      const todos = session.todos || [];
      const turn = session.turn || 0;
      const openTodos = !isChild && todos.some((t) => t.status !== 'completed');
      // only todos written during THIS turn can force more work; a stale list from an earlier
      // turn must not keep nudging the model (the user may have moved on)
      const openThisTurn = !isChild && todos.some((t) => t.status !== 'completed' && t.turn === turn);
      const announcesWork = !isChild && INTENT_RE.test((result.content || '').slice(-240));   // only the closing lines: a finished answer may still mention doing things
      // a background job is running (or just ended and will wake the agent): ending the turn is intended
      let waitingOnJob = false;
      try { const rootId = session.parentId || session.id; waitingOnJob = require('./procs').hasPending(rootId); } catch { /* ignore */ }
      const wantsToContinue = !lastStep && !waitingOnJob && nudges < MAX_NUDGES_PER_TURN && (openThisTurn || announcesWork);
      let userStopped = false;
      if (wantsToContinue) {
        // Ask the user before forcing more work (once per turn), like a permission prompt.
        // Without an attached client (e.g. a wake turn) fall back to nudging automatically.
        let answer = null;
        if (!nudgeAsked && config.nudgePrompt !== false && typeof askUser === 'function' && (!canPrompt || canPrompt())) {
          nudgeAsked = true;
          const openCount = todos.filter((t) => t.status !== 'completed' && t.turn === turn).length;
          const why = openThisTurn
            ? `${openCount} task${openCount === 1 ? '' : 's'} in the list ${openCount === 1 ? 'is' : 'are'} still open.`
            : 'The agent said it would continue but made no tool call.';
          try {
            answer = await askUser({ question: `The agent stopped before finishing. ${why} Continue?`, options: [NUDGE_CONTINUE, NUDGE_STOP] });
          } catch (e) {
            if (signal && signal.aborted) throw e;
            log.debug('agent', 'nudge prompt failed; continuing automatically', e);
          }
        }
        const reply = answer == null ? '' : String(answer).trim();
        const choice = reply.toLowerCase();
        if (choice === NUDGE_STOP.toLowerCase()) {
          emit({ type: 'info', text: '■ stopped at your request' });
          userStopped = true;
        } else {
          nudges++;
          if (reply && choice !== NUDGE_CONTINUE.toLowerCase()) {
            emit({ type: 'info', text: '⟳ continuing with your instruction' });
            session.messages.push({ role: 'user', summary: false, turn, content: reply });
          } else {
            emit({ type: 'info', text: '⟳ কাজ এখনো শেষ হয়নি — এগিয়ে নেওয়া হচ্ছে (work is not finished yet — continuing)' });
            session.messages.push({ role: 'user', summary: false, notice: true, content: UNFINISHED_NUDGE });
          }
          await sessions.save(session);
          continue;
        }
      }
      if (!isChild && !lastStep && !waitingOnJob && !userStopped) {
        // the answer must not claim more than the render reports show (text, motion, all pictures)
        const claim = renderGuard.checkClaims(session, result.content, turn);
        if (claim && claim.retry) {
          session.messages.push({ role: 'user', summary: false, notice: true, nudgeKind: 'claims', turn, content: claim.message });
          await sessions.save(session);
          continue;
        }
        const v = await verify.finalCheck({ session, root, config, signal, emit });
        if (v && v.retry) {
          session.messages.push({ role: 'user', summary: false, notice: true, nudgeKind: 'verify', turn, content: v.message });
          await sessions.save(session);
          continue;
        }
      }
      // every item done: clear the checklist so it does not linger after the turn
      if (!isChild && todos.length && !openTodos) {
        session.todos = [];
        emit({ type: 'todos', todos: [] });
      }
      try { recall.indexSession(session); } catch (e) { log.debug('agent', 'final recall indexing failed', e); }
      if (lastStep) emit({ type: 'warning', message: `Reached the step limit (${maxIterations}). Send another message to continue.` });
      return { final: result.content, iterations: iteration + 1, truncated: lastStep };
    }

    // Run tool calls in order, but several `task` (subagent) calls in one message run in parallel.
    const exec = async (call) => {
      const { name, arguments: args } = call.function;
      if (denials.sync(grantsVer())) emit({ type: 'info', text: '✓ permission granted — earlier refusals are cleared' });   // a new approval lifts the blocks
      if (denials.isBlocked(name, args)) return { ok: false, payload: { error: `${name}: this kind of call was already refused twice (permission rule) and is not tried again. Other uses of "${name}" still work; otherwise use another approach or tell the user what permission you need.` } };
      try {
        if (WATCHDOG_EXEMPT.has(name) || (mcp.isMcpTool(name) && config.toolWatchdogMcp === false)) {
          return { ok: true, payload: await executeTool(name, args, { agent, config, session, root, inherited, emit, signal, askPermission, askUser, runSubagent }) };
        }
        const wd = createToolWatchdog({ name, signal, timeoutMs: toolTimeoutMs(name, config), emit });
        // waiting for the person's permission must not eat the tool's time budget
        const guardedAsk = askPermission ? (...a) => { wd.pause(); return Promise.resolve(askPermission(...a)).finally(() => wd.resume()); } : askPermission;
        const guardedUser = askUser ? (...a) => { wd.pause(); return Promise.resolve(askUser(...a)).finally(() => wd.resume()); } : askUser;
        return {
          ok: true,
          payload: await wd.run(() => executeTool(name, args, {
            agent, config: { ...config, signal: wd.signal }, session, root, inherited, emit, signal: wd.signal,
            askPermission: guardedAsk, askUser: guardedUser, runSubagent,
          })),
        };
      } catch (err) {
        return { ok: false, payload: { error: String(err && err.message ? err.message : err) } };
      }
    };
    for (const call of result.toolCalls) emit({ type: 'tool_call', id: call.id, name: call.function.name, args: call.function.arguments });
    const taskCalls = result.toolCalls.filter((c) => c.function.name === 'task');
    const started = new Map();
    if (taskCalls.length > 1) for (const c of taskCalls) started.set(c.id, exec(c));
    const denialNotes = [];
    let denialStop = false;
    for (const call of result.toolCalls) {
      const { ok, payload } = await (started.get(call.id) || exec(call));
      if (!ok && signal && signal.aborted) throw new Error('aborted');
      emit({ type: 'tool_result', id: call.id, name: call.function.name, ok, result: capForUi(payload) });
      session.messages.push({ role: 'tool', tool_name: call.function.name, tool_call_id: call.id, content: JSON.stringify(payload) });
      const dv = denials.note(call.function.name, payload, call.function.arguments);
      if (dv.newlyBlocked) { denialNotes.push(dv.message); emit({ type: 'info', text: `⚠ "${dv.key}" is not permitted — the agent will not retry it this turn` }); }
      if (dv.stop) denialStop = true;
    }
    if (denialStop) {
      // many refused calls in a row and nothing else worked: only the user can fix this (grant the permission or change the task)
      const msg = `I stopped because I kept trying actions that are not permitted:\n${denials.summary()}\n\nAllow these in the permission settings (or tell me a different way to do it) and send your message again.`;
      session.messages.push({ role: 'assistant', content: msg });
      await sessions.save(session);
      emit({ type: 'warning', message: 'The agent kept calling tools it has no permission for — stopped.' });
      return { final: msg, iterations: iteration + 1, truncated: false };
    }
    if (denialNotes.length) session.messages.push({ role: 'user', summary: false, notice: true, nudgeKind: 'denied', turn: session.turn || 0, content: denialNotes.join('\n') });

    // plan_exit approved -> continue as the build agent (with a mode-switch reminder)
    if (session.agent !== agent.name) {
      const next = A.getAgent(session.agent);
      if (next) {
        agent = next;
        tools = toolDefsFor(agent, config, { isChild, inherited, projectId: session.projectId || null });
        if (session.switchedFromPlan) session.messages.push({ role: 'user', summary: false, content: A.BUILD_SWITCH });
        session.switchedFromPlan = false;
        emit({ type: 'agent', name: agent.name });
      }
    }
    await sessions.save(session);
  }
  return { final: null, iterations: maxIterations, truncated: true };
}

module.exports = { createToolWatchdog, toolTimeoutMs, runAgent, compactSession, generateTitle, resolveConfig, contextSize, capForUi, chatWithRetry, pruneToolOutputs };
