// GMGN OpenAPI enrichment for BSC Meme V2.1 (READ-ONLY).
// Wraps gmgn-cli read commands only (token info / token security / market trending).
// Never calls swap / order / cooking. Never prints or logs API keys.
import { execFile } from 'node:child_process';
import fs from 'node:fs';

import { MEME_DIR } from '../core/paths.mjs';
import '../core/env.mjs';
const CLI = process.env.GMGN_CLI || 'gmgn-cli';   // install: npm i -g gmgn-cli ; your GMGN API key stays in gmgn-cli's own config
const DIR = MEME_DIR;
const TREND_SNAPSHOT = DIR + 'gmgn_trending_snapshot.json';

const TOKEN_TTL_MS = 10 * 60 * 1000;     // per-token cache (10m, Plus plan)
const TREND_TTL_MS = 150 * 1000;          // trending cache (2.5m for 3m poll)
const MIN_GAP_MS = 1000;                  // 1s spacing (Plus plan weight 20 ~= 20 req/s)
const MAX_CALLS_PER_HOUR = 600;           // Plus plan rolling-hour safety cap
const MAX_CALLS_PER_5MIN = 60;            // Plus plan 5-minute burst safety cap
const MAX_QUEUE = 20;                     // concurrency cap
const CALL_TIMEOUT_MS = 15000;

// Persist cooldown across restarts so a restarted monitor does not re-hit a banned account.
const COOLDOWN_FILE = DIR + 'gmgn_cooldown.json';
function loadCooldown() {
  try { const j = JSON.parse(fs.readFileSync(COOLDOWN_FILE, 'utf8')); return Number(j.until) || 0; } catch { return 0; }
}
function saveCooldown(until, why) {
  try { fs.writeFileSync(COOLDOWN_FILE, JSON.stringify({ until, untilBj: new Date(until + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19), why: String(why || '').slice(0, 80) })); } catch {}
}

const stats = {
  calls: 0, ok: 0, errors: 0, rateLimited: 0, cacheHits: 0, skippedQueue: 0,
  enrichOk: 0, enrichFail: 0, lastError: null, lastErrorAt: null, cooldownUntil: loadCooldown(),
};

const tokenCache = new Map(); // addr -> { ts, data }
const trendCache = new Map(); // interval -> { ts, list }
const trendIndex = new Map(); // addr -> trending row (latest seen)

let queueLen = 0;
let chain = Promise.resolve();
let lastCallAt = 0;
const callTimestamps = []; // rolling timestamps for hourly & 5-min budget
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function budgetExceeded() {
  const now = Date.now();
  while (callTimestamps.length && now - callTimestamps[0] > 3600 * 1000) callTimestamps.shift();
  if (callTimestamps.length >= MAX_CALLS_PER_HOUR) return true;
  const recent5m = callTimestamps.filter((t) => now - t <= 5 * 60 * 1000).length;
  return recent5m >= MAX_CALLS_PER_5MIN;
}

function noteError(msg) {
  stats.lastError = String(msg || '').replace(/gmgn_[A-Za-z0-9]+/g, '[redacted]').slice(0, 180);
  stats.lastErrorAt = new Date().toISOString();
}

function runCli(args) {
  if (Date.now() < stats.cooldownUntil) return Promise.resolve(null);
  if (budgetExceeded()) { stats.skippedQueue += 1; return Promise.resolve(null); }
  if (queueLen >= MAX_QUEUE) { stats.skippedQueue += 1; return Promise.resolve(null); }
  queueLen += 1;
  const p = chain.then(async () => {
    try {
      if (Date.now() < stats.cooldownUntil || budgetExceeded()) return null;
      const jitter = Math.floor(Math.random() * 300);
      const wait = lastCallAt + MIN_GAP_MS + jitter - Date.now();
      if (wait > 0) await sleep(wait);
      if (Date.now() < stats.cooldownUntil || budgetExceeded()) return null;
      lastCallAt = Date.now();
      callTimestamps.push(lastCallAt);
      stats.calls += 1;
      return await new Promise((resolve) => {
        execFile(CLI, args, { timeout: CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: process.env }, (err, stdout, stderr) => {
          if (err) {
            stats.errors += 1;
            const e = String(stderr || err.message || '');
            if (/RATE_LIMIT|FREE_SOFT_BANNED|HTTP 429|\b429\b/.test(e)) {
              stats.rateLimited += 1;
              const m = e.match(/~(\d+)s remaining/);
              const ra = e.match(/retry after (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) GMT([+-]\d{2}):?(\d{2})/);
              let secs;
              if (m) secs = Number(m[1]) + 60;
              else if (ra) secs = Math.max(60, (Date.parse(`${ra[1]}T${ra[2]}${ra[3]}:${ra[4]}`) - Date.now()) / 1000 + 60);
              else secs = 90;
              // honor the full ban window the API states (free-tier soft bans can last ~24h); cap at 26h
              secs = Math.min(26 * 3600, secs);
              stats.cooldownUntil = Date.now() + secs * 1000;
              saveCooldown(stats.cooldownUntil, /FREE_SOFT_BANNED/.test(e) ? 'FREE_SOFT_BANNED' : 'RATE_LIMIT');
            }
            noteError(e.split('\n')[0] || 'gmgn-cli error');
            return resolve(null);
          }
          try {
            const j = JSON.parse(String(stdout || '').trim());
            stats.ok += 1;
            resolve(j);
          } catch {
            stats.errors += 1;
            noteError('gmgn-cli non-JSON output');
            resolve(null);
          }
        });
      });
    } finally {
      queueLen -= 1;
    }
  });
  chain = p.catch(() => null);
  return p;
}

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const tri = (v) => {
  if (v === true || v === 1 || v === '1' || v === 'true') return true;
  if (v === false || v === 0 || v === '0' || v === 'false') return false;
  return null;
};

function indexTrending(list) {
  for (const r of list || []) {
    const a = String(r?.address || '').toLowerCase();
    if (a) trendIndex.set(a, r);
  }
  if (trendIndex.size > 3000) {
    for (const k of Array.from(trendIndex.keys()).slice(0, 1000)) trendIndex.delete(k);
  }
}

/** Build compact GMGN summary from token info + security (+ trending row if seen). */
export function buildGmgnSummary(info, sec, trend) {
  if (!info && !sec && !trend) return null;
  const st = info?.stat || {};
  const wt = info?.wallet_tags_stat || {};
  const dev = info?.dev || {};
  const ls = sec?.lock_summary || {};
  const pick = (...vals) => { for (const v of vals) { const n = num(v); if (n !== null) return n; } return null; };
  const g = {
    ok: true,
    symbol: info?.symbol ?? trend?.symbol ?? null,
    holderCount: pick(info?.holder_count, st.holder_count, trend?.holder_count),
    top10: pick(sec?.top_10_holder_rate, st.top_10_holder_rate, dev.top_10_holder_rate, trend?.top_10_holder_rate),
    buyTax: pick(sec?.buy_tax, trend?.buy_tax),
    sellTax: pick(sec?.sell_tax, trend?.sell_tax),
    honeypot: tri(sec?.is_honeypot) ?? tri(sec?.honeypot) ?? tri(trend?.is_honeypot),
    blacklist: tri(sec?.is_blacklist) ?? tri(sec?.blacklist),
    canNotSell: tri(sec?.can_not_sell),
    openSource: tri(sec?.is_open_source) ?? tri(trend?.is_open_source),
    renounced: tri(sec?.is_renounced) ?? tri(trend?.is_renounced),
    locked: tri(ls.is_locked),
    lockPercent: pick(ls.lock_percent, trend?.lock_percent),
    showAlert: tri(sec?.is_show_alert) ?? tri(trend?.is_show_alert),
    imageDup: pick(info?.image_dup_count, trend?.image_dup),
    twitterDup: pick(trend?.twitter_dup),
    smartWallets: pick(wt.smart_wallets, trend?.smart_degen_count),
    renownedWallets: pick(wt.renowned_wallets, trend?.renowned_count),
    ratRate: pick(st.top_rat_trader_percentage, trend?.rat_trader_amount_rate),
    bundlerRate: pick(st.top_bundler_trader_percentage, trend?.bundler_rate),
    entrapmentRate: pick(st.top_entrapment_trader_percentage, trend?.entrapment_ratio),
    botDegenRate: pick(st.bot_degen_rate, trend?.bot_degen_rate),
    freshWalletRate: pick(st.fresh_wallet_rate),
    devHoldRate: pick(st.dev_team_hold_rate, trend?.dev_team_hold_rate),
    creatorStatus: dev.creator_token_status ?? trend?.creator_token_status ?? null,
    launchpad: info?.launchpad || info?.launchpad_platform || trend?.launchpad_platform || null,
    visitingCount: pick(info?.visiting_count, trend?.visiting_count),
    partial: !(info && sec),
  };
  return g;
}

/** Enrich one BSC token. Returns compact summary or null (never throws). */
export async function enrichToken(address, opts = {}) {
  const a = String(address || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  const c = tokenCache.get(a);
  if (c && Date.now() - c.ts < TOKEN_TTL_MS) { stats.cacheHits += 1; return c.data; }
  const trend = trendIndex.get(a) || null;
  // Zero-call fast path: trending rows already carry holders, top10, tax, honeypot, smart/KOL, rat, bundler, imageDup.
  // Only spend a single security call when explicitly requested for a high-score buy candidate missing security fields.
  if (trend) {
    const fromTrend = buildGmgnSummary(null, null, trend);
    const needSec = opts.fetchSecurityIfMissing && (fromTrend.honeypot === null || fromTrend.buyTax === null);
    if (!needSec) {
      stats.cacheHits += 1;
      tokenCache.set(a, { ts: Date.now(), data: fromTrend });
      return fromTrend;
    }
    try {
      const sec = await runCli(['token', 'security', '--chain', 'bsc', '--address', a, '--raw']);
      const g = buildGmgnSummary(null, sec && sec.address ? sec : null, trend);
      tokenCache.set(a, { ts: Date.now(), data: g });
      if (sec) stats.enrichOk += 1;
      return g;
    } catch (e) {
      noteError(e?.message || e);
      return fromTrend;
    }
  }
  // Non-trending token (fastLaunch / secondWave): single security call only (info is optional) to halve API usage.
  try {
    const sec = await runCli(['token', 'security', '--chain', 'bsc', '--address', a, '--raw']);
    const info = (sec && opts.includeInfo) ? await runCli(['token', 'info', '--chain', 'bsc', '--address', a, '--raw']) : null;
    const g = buildGmgnSummary(info && info.address ? info : null, sec && sec.address ? sec : null, null);
    if (g && (info || sec)) {
      stats.enrichOk += 1;
      tokenCache.set(a, { ts: Date.now(), data: g });
      return g;
    }
    stats.enrichFail += 1;
    // negative cache for 10m to avoid hammering
    tokenCache.set(a, { ts: Date.now() - TOKEN_TTL_MS + 10 * 60 * 1000, data: null });
    return null;
  } catch (e) {
    stats.enrichFail += 1;
    noteError(e?.message || e);
    return null;
  }
}

/** BSC trending list for an interval ('5m' | '1h'). Returns [] on failure. */
export async function getTrending(interval = '5m', limit = 100) {
  const c = trendCache.get(interval);
  if (c && Date.now() - c.ts < TREND_TTL_MS) { stats.cacheHits += 1; return c.list; }
  const j = await runCli(['market', 'trending', '--chain', 'bsc', '--interval', interval, '--limit', String(limit), '--raw']);
  const list = Array.isArray(j?.data?.rank) ? j.data.rank : (Array.isArray(j?.rank) ? j.rank : null);
  if (!list) return c ? c.list : [];
  trendCache.set(interval, { ts: Date.now(), list });
  indexTrending(list);
  try {
    const snap = {};
    for (const [k, v] of trendCache) snap[k] = { ts: v.ts, count: v.list.length };
    const rows = [];
    const seen = new Set();
    for (const [, v] of trendCache) for (const r of v.list) {
      const a = String(r.address || '').toLowerCase();
      if (seen.has(a)) continue;
      seen.add(a);
      rows.push({ address: a, symbol: r.symbol, launchpad: r.launchpad_platform, mc: r.market_cap, liq: r.liquidity, holders: r.holder_count, top10: r.top_10_holder_rate, smart: r.smart_degen_count, kol: r.renowned_count, rat: r.rat_trader_amount_rate, bundler: r.bundler_rate, imgDup: r.image_dup, honeypot: r.is_honeypot });
    }
    fs.writeFileSync(TREND_SNAPSHOT, JSON.stringify({ updatedAt: new Date().toISOString(), intervals: snap, rows }, null, 1));
  } catch {}
  return list;
}

export function getGmgnStats() {
  return { ...stats, cooldownUntil: stats.cooldownUntil ? new Date(stats.cooldownUntil).toISOString() : null, inCooldown: Date.now() < stats.cooldownUntil, tokenCacheSize: tokenCache.size };
}

/** Shared budgeted read-only GMGN CLI runner (same queue, 600/h cap and cooldown). Used by resonance.mjs. */
export function gmgnReadOnly(args) {
  return runCli(args);
}
