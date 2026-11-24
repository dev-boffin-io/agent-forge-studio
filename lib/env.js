'use strict';

const SECRET_NAME = /(^|_)(API_?KEY|APIKEY|SECRET|SECRET_?KEY|ACCESS_?KEY|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_?KEY|CREDENTIALS?|SESSION_?TOKEN|AUTH_?TOKEN|COOKIE)($|_)/i;
const ALWAYS_DROP = /^(AGENT_STUDIO_TOKEN|YOUTUBE_STUDIO_TOKEN|OLLAMA_STUDIO_TOKEN)$/;

const globToRe = (g) => new RegExp('^' + String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');

function childEnv(config = {}, base = process.env) {
  const opts = (config && config.bashEnv) || {};
  if (opts.inherit === true) return { ...base };
  const allow = new Set((opts.allow || []).map((s) => String(s).toUpperCase()));
  const deny = (opts.deny || []).map(globToRe);
  const named = new Set();
  const provs = (config && config.providers) || {};
  for (const p of Object.values(provs)) if (p && p.apiKeyEnv) named.add(String(p.apiKeyEnv).toUpperCase());
  if (config && config.apiKeyEnv) named.add(String(config.apiKeyEnv).toUpperCase());

  const out = {};
  for (const [k, v] of Object.entries(base)) {
    const up = k.toUpperCase();
    if (ALWAYS_DROP.test(up)) continue;
    if (!allow.has(up) && (SECRET_NAME.test(k) || named.has(up))) continue;
    if (deny.some((re) => re.test(k))) continue;
    out[k] = v;
  }
  return out;
}

module.exports = { childEnv, SECRET_NAME };
