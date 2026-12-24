// V2.2 Resonance dimension (READ-ONLY).
// BSC only. Counts distinct GMGN smart-money + KOL wallets (simulation universe) that BOUGHT the same token
// within the last `windowMinutes`. Same wallet buying several times in the window counts once.
// Runs inside v2_monitor and uses gmgn_enrich's shared, budgeted read-only CLI runner (same 600/h cap, same cooldown).
// Never trades, never sends alerts by itself.
import fs from 'node:fs';
import { gmgnReadOnly } from './gmgn_enrich.mjs';

import { MEME_DIR, CODE_MEME_DIR } from '../core/paths.mjs';
const DIR = MEME_DIR;   // runtime data
const CODE = CODE_MEME_DIR;
const EVENTS_FILE = DIR + 'resonance_events_bsc.json';
const STATE_FILE = DIR + 'resonance_state.json';
const LOG_FILE = DIR + 'resonance_signals.jsonl';

const EXCLUDE_CA = new Set([
  '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', '0x55d398326f99059ff775485246999027b3197955',
  '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', '0xe9e7cea3dedca5984780bafc599bd69add087d56',
  '0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d', '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c',
  '0x2170ed0880ac9a755fd29b2688956bd959f933f8',
]);
const EXCLUDE_SYM = new Set(['WBNB', 'BNB', 'USDT', 'USDC', 'BUSD', 'USD1', 'BTCB', 'ETH', 'WETH', 'FDUSD']);

const bj = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19) + ' 北京时间';

let universe = null; // Set of wallet addresses
let wash = new Set();
let events = []; // { ts(sec), ca, w, usd, sym, src }
let seen = new Set();
let lastPollOkMs = 0;
let lastPollMs = 0;
const hitAt = new Map(); // ca -> last time (ms) the rolling window reached the threshold
const stats = { polls: 0, ok: 0, fail: 0, calls: 0, lastError: null, lastPollBj: null, events: 0, hitsNow: 0 };

function loadUniverse(cfg) {
  if (universe) return;
  const rc = cfg.resonance || {};
  const uf = rc.universeFile || 'resonance_universe_bsc.json';
  const u = JSON.parse(fs.readFileSync(fs.existsSync(DIR + uf) ? DIR + uf : CODE + 'seed/' + uf, 'utf8'));
  universe = new Set([...(u.smart || []), ...(u.kol || []), ...(u.all || [])].map((x) => String(x).toLowerCase()));
  try {
    const tf = fs.existsSync(DIR + 'resonance_wallet_tags_bsc.json') ? DIR + 'resonance_wallet_tags_bsc.json' : CODE + 'seed/resonance_wallet_tags_bsc.json';
    const tags = JSON.parse(fs.readFileSync(tf, 'utf8'));
    wash = new Set(Object.entries(tags).filter(([, t]) => Array.isArray(t) && t.includes('wash_trader')).map(([w]) => w.toLowerCase()));
  } catch {}
}

function loadEvents() {
  try {
    const j = JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8'));
    events = Array.isArray(j.events) ? j.events : [];
    for (const e of events) seen.add(e.k);
    lastPollOkMs = Number(j.lastPollOkMs) || 0;
    for (const [k, v] of Object.entries(j.hitAt || {})) hitAt.set(k, v);
  } catch {}
}
let loaded = false;

function listOf(j) {
  if (!j) return null;
  if (Array.isArray(j.list)) return j.list;
  if (Array.isArray(j?.data?.list)) return j.data.list;
  if (Array.isArray(j.data)) return j.data;
  return null;
}

function ingest(list, src) {
  let added = 0;
  for (const x of list || []) {
    if (String(x.side || '').toLowerCase() !== 'buy') continue;
    const w = String(x.maker || '').toLowerCase();
    const ca = String(x.base_address || '').toLowerCase();
    const ts = Number(x.timestamp || 0);
    if (!w || !/^0x[0-9a-f]{40}$/.test(ca) || !ts) continue;
    if (!universe.has(w)) continue;
    const sym = String(x?.base_token?.symbol || '');
    if (EXCLUDE_CA.has(ca) || EXCLUDE_SYM.has(sym.toUpperCase())) continue;
    const k = `${x.transaction_hash || ''}|${ca}|${w}`;
    if (seen.has(k)) continue;
    seen.add(k);
    events.push({ k, ts, ca, w, usd: Number(x.amount_usd || 0), sym, src });
    added += 1;
  }
  return added;
}

function compute(cfg, nowMs = Date.now()) {
  const rc = cfg.resonance || {};
  const win = (rc.windowMinutes ?? 15) * 60;
  const thr = rc.minDistinctWallets ?? 15;
  const validMs = (rc.validMinutesAfterHit ?? 60) * 60e3;
  const now = Math.floor(nowMs / 1000);
  const keepSec = Math.max(win, validMs / 1000) + 3600;
  events = events.filter((e) => e.ts >= now - keepSec - 6 * 3600);
  seen = new Set(events.map((e) => e.k));
  const byTok = new Map();
  for (const e of events) {
    if (!(now - win < e.ts && e.ts <= now + 60)) continue;
    if (!byTok.has(e.ca)) byTok.set(e.ca, { ws: new Set(), sym: e.sym, usd: 0 });
    const t = byTok.get(e.ca);
    t.ws.add(e.w); t.usd += e.usd;
  }
  const tokens = {};
  for (const [ca, t] of byTok) {
    const n = t.ws.size;
    if (n >= thr && (!hitAt.has(ca) || nowMs - hitAt.get(ca) > 15 * 60e3)) {
      // new episode (or re-hit after 15 min): log once
      try { fs.appendFileSync(LOG_FILE, JSON.stringify({ bj: bj(nowMs), ca, symbol: t.sym, wallets: n, threshold: thr, windowMin: win / 60, washWallets: [...t.ws].filter((w) => wash.has(w)).length, usd: Math.round(t.usd) }) + '\n'); } catch {}
    }
    if (n >= thr) hitAt.set(ca, nowMs);
    tokens[ca] = { symbol: t.sym, wallets: n, washWallets: [...t.ws].filter((w) => wash.has(w)).length, usd: Math.round(t.usd) };
  }
  for (const [ca, v] of hitAt) if (nowMs - v > validMs + 6 * 3600e3) hitAt.delete(ca);
  stats.events = events.length;
  stats.hitsNow = Object.values(tokens).filter((t) => t.wallets >= thr).length;
  const fresh = lastPollOkMs > 0 && nowMs - lastPollOkMs <= (rc.maxStateAgeMinutes ?? 20) * 60e3;
  const state = {
    chain: 'bsc', windowMinutes: win / 60, minDistinctWallets: thr, validMinutesAfterHit: rc.validMinutesAfterHit ?? 60,
    updatedAtBj: bj(nowMs), lastPollOkBj: lastPollOkMs ? bj(lastPollOkMs) : null, fresh,
    universeSize: universe ? universe.size : 0, stats: { ...stats },
    recentHits: Object.fromEntries([...hitAt].filter(([, v]) => nowMs - v <= validMs).map(([k, v]) => [k, bj(v)])),
    tokens,
  };
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); } catch {}
  try { fs.writeFileSync(EVENTS_FILE, JSON.stringify({ lastPollOkMs, hitAt: Object.fromEntries(hitAt), events })); } catch {}
  return state;
}

/** Called from v2_monitor loop. Polls at most every pollIntervalSec. Never throws. */
export async function pollResonance(cfg) {
  const rc = cfg.resonance || {};
  if (rc.enabled === false) return;
  if ((rc.chain || 'bsc') !== 'bsc') return; // BSC only
  if (!loaded) { loadEvents(); loaded = true; }
  try { loadUniverse(cfg); } catch (e) { stats.lastError = 'universe: ' + String(e?.message || e).slice(0, 100); return; }
  const iv = (rc.pollIntervalSec ?? 300) * 1000;
  if (Date.now() - lastPollMs < iv) return;
  lastPollMs = Date.now();
  stats.polls += 1;
  const lim = String(rc.feedLimit ?? 200);
  let okAny = false;
  for (const src of ['smartmoney', 'kol']) {
    stats.calls += 1;
    const j = await gmgnReadOnly(['track', src, '--chain', 'bsc', '--limit', lim, '--raw']);
    const list = listOf(j);
    if (list) { okAny = true; ingest(list, src); }
  }
  if (okAny) { stats.ok += 1; lastPollOkMs = Date.now(); } else { stats.fail += 1; stats.lastError = 'feed unavailable (cooldown/budget/error)'; }
  stats.lastPollBj = bj();
  const st = compute(cfg);
  if (st.stats.hitsNow) console.log(`[${bj()}] Resonance: ${st.stats.hitsNow} token(s) with >=${st.minDistinctWallets} distinct wallets in ${st.windowMinutes}m`);
}

let cache = { ts: 0, st: null };
function readState() {
  if (Date.now() - cache.ts < 20e3 && cache.st) return cache.st;
  try { cache = { ts: Date.now(), st: JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch { cache = { ts: Date.now(), st: null }; }
  return cache.st;
}

/** Local file read only (no API). Returns resonance info for a token, or null if disabled/stale. */
export function getResonance(address, cfg) {
  const rc = cfg.resonance || {};
  if (rc.enabled === false) return null;
  const st = readState();
  if (!st) return null;
  const maxAge = (rc.maxStateAgeMinutes ?? 20) * 60e3;
  const okMs = st.lastPollOkBj ? Date.parse(st.lastPollOkBj.replace(' 北京时间', '').replace(' ', 'T') + '+08:00') : 0;
  if (!okMs || Date.now() - okMs > maxAge) return { stale: true, active: false };
  const ca = String(address || '').toLowerCase();
  const t = st.tokens?.[ca];
  const thr = rc.minDistinctWallets ?? 15;
  const hit = st.recentHits?.[ca] || null;
  const wallets = t ? t.wallets : 0;
  return { stale: false, wallets, washWallets: t ? t.washWallets : 0, threshold: thr, lastHitBj: hit, active: wallets >= thr || Boolean(hit) };
}

export function getResonanceStats() { return { ...stats, lastPollOkBj: lastPollOkMs ? bj(lastPollOkMs) : null }; }
