'use strict';

// footage-session — "download as much footage as the script needs" into ONE temporary folder.
//
//   script → sentences → one short ENGLISH search phrase per sentence (LLM, batched; ASCII sentences
//   are used as they are) → stock search + download per phrase into <temp>/footage → every clip is
//   probed, muted and tagged with the sentence it was fetched for.
//
// The whole gather phase has a deadline and per-download timeouts: when time runs out it returns what it
// has instead of hanging the pipeline. Used by Auto-Forge, the footage_gather tool and the Editor agent.

const log = require('./log');
const stock = require('./stock');
const footage = require('./footage');
const { scriptLines } = require('./footage-match');

const DEFAULT_MAX_CLIPS = 90;          // short cuts need a wide pool: more clips = fewer repeats
const DEFAULT_DEADLINE_MS = 10 * 60 * 1000;
const isAscii = (t) => /^[\x20-\x7e]+$/.test(t);

function cleanPhrase(q) {
  return String(q || '').replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
}

/**
 * One short English, filmable search phrase per sentence (same order). Never throws; sentences the model
 * cannot handle fall back to their own ASCII words, then to `fallback`.
 */
async function lineQueries({ lines, topic = '', sendChat, provider, model, signal, fallback = 'cinematic b-roll' }) {
  const out = lines.map((l) => (isAscii(l) && l.split(/\s+/).length <= 5 ? l.replace(/[.!?]+$/, '') : ''));
  const todo = lines.map((l, i) => i).filter((i) => !out[i]);
  if (todo.length && sendChat && provider && model) {
    for (let at = 0; at < todo.length; at += 12) {
      const chunk = todo.slice(at, at + 12);
      try {
        const res = await sendChat(provider, {
          model,
          messages: [
            { role: 'system', content: 'You pick stock-footage search phrases for a video narration. For EACH numbered sentence reply with a short English phrase (2-4 words) describing something a camera can film that illustrates it. No abstract words, no people names. Reply with ONLY a JSON array of strings, same order and same length as the input.' },
            { role: 'user', content: `Video topic: ${topic}\n\n${chunk.map((i, n) => `${n + 1}. ${lines[i]}`).join('\n')}` },
          ],
          temperature: 0.2, timeoutMs: 60000, signal,
        });
        const m = /\[[\s\S]*\]/.exec((res && res.text) || '');
        const arr = m ? JSON.parse(m[0]) : [];
        chunk.forEach((i, n) => { const q = cleanPhrase(arr[n]); if (q.length > 1) out[i] = q; });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        log.warn('footage-session', 'could not derive English queries for a batch of sentences', e);
      }
    }
  }
  const topicAscii = cleanPhrase(isAscii(String(topic)) ? topic : '');
  return out.map((q) => q || topicAscii || fallback);
}

/**
 * Gather footage for a whole script.
 * @returns {{shots:Array, queries:string[], lines:string[], provider?:string, stub:boolean, reason?:string, partial:boolean}}
 */
async function gatherForScript({
  script, lines, topic = '', cfg = {}, workDir, destDir, sendChat, provider, model, signal,
  perLine, maxClips, deadlineMs, emit, exclude = new Set(), existingShots = [],
} = {}) {
  const sentences = Array.isArray(lines) && lines.length ? lines : scriptLines(script);
  if (!sentences.length) throw new Error('footage-session: the script has no sentences');
  const sf = cfg.stockFootage || {};
  const ceiling = Math.max(1, Math.min(Number(maxClips) || Number(sf.maxClips) || DEFAULT_MAX_CLIPS, 150));
  const deadline = Date.now() + (Number(deadlineMs) || Number(sf.gatherTimeoutMs) || DEFAULT_DEADLINE_MS);
  const per = Math.max(1, Math.min(Number(perLine) || Number(sf.perLine) || 2, 4));

  const queries = await lineQueries({ lines: sentences, topic, sendChat, provider, model, signal });
  const shots = Array.isArray(existingShots) ? existingShots.slice() : [];
  const doneQueries = new Map();       // phrase -> shots already fetched (many sentences share a phrase)
  let provId = null;
  let stubReason = null;
  let partial = false;

  for (let i = 0; i < sentences.length; i++) {
    if (signal && signal.aborted) throw new Error('aborted');
    if (shots.length >= ceiling) { partial = i < sentences.length; break; }
    if (Date.now() > deadline) { partial = true; log.warn('footage-session', `gather deadline reached after ${i}/${sentences.length} sentences`); break; }
    const q = queries[i];
    if (doneQueries.has(q)) continue;
    if (emit) emit('autoforge', { id: 'footage', status: 'progress', progress: i / sentences.length, stage: 'download', detail: `${i + 1}/${sentences.length}: ${q}` });
    const found = await stock.findStockFootage({
      topic: q, queries: [q], workDir, cfg: { ...cfg, signal }, count: Math.min(per, ceiling - shots.length),
      destDir, exclude, maxCount: ceiling,
    });
    if (found.stub) { stubReason = found.reason || stubReason; doneQueries.set(q, []); continue; }
    provId = provId || found.provider;
    const tagged = found.shots.map((s) => ({ ...s, line: i, query: q }));
    doneQueries.set(q, tagged);
    shots.push(...tagged);
  }

  if (!shots.length) {
    return { shots: [], queries, lines: sentences, stub: true, reason: stubReason || 'no stock footage could be downloaded', partial };
  }
  return { shots, queries, lines: sentences, provider: provId, stub: false, partial };
}

/** Verify + mute the downloaded clips (ffprobe/ffmpeg through footage.prepareFootage). */
function prepare({ shots, workDir, cfg, script = '' }) {
  return footage.prepareFootage({ shots, workDir, cfg, stripAudio: true, script });
}

module.exports = { lineQueries, gatherForScript, prepare, DEFAULT_MAX_CLIPS };
