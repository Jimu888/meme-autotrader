// Early small-scale smart-money/KOL resonance alerts for BSC new tokens under $100K (ALERT ONLY).
// Added 2026-12-26: early resonance reminder for new tokens under 100K mcap.
// - Reuses buy events already collected by resonance.mjs (resonance_events_bsc.json). Adds NO GMGN feed calls.
// - Never trades, never touches v2_autobuy, never changes the 15-wallet resonance scoring dimension.
// - Alerts -> v2_early_resonance_alerts.jsonl ; dedupe/baseline state -> v2_early_resonance_state.json
import fs from 'node:fs';
import { gmgnReadOnly } from './gmgn_enrich.mjs';

import { MEME_DIR, CODE_MEME_DIR } from '../core/paths.mjs';
const DIR = MEME_DIR;   // runtime data (data/meme/)
const CODE = CODE_MEME_DIR;

export const DEFAULTS = {
  enabled: true,
  chain: 'bsc',
  alertOnly: true,
  windowMinutes: 15,
  minDistinctWallets: 4,
  minMcapUsd: 10000,
  maxMcapUsd: 100000,
  minLiquidityUsd: 5000,
  allowUnknownLiquidity: true,
  maxAgeHours: 24,
  allowUnknownAge: false,
  maxTax: 0.1,
  maxImageDup: 5,
  checkSameNameLeader: true,
  sameSymbolCooldownHours: 6,
  baselineRecentMinutes: 30,
  recheckMinutes: 5,
  maxChecksPerRun: 6,
  maxSecurityCallsPerHour: 20,
  eventsFile: 'resonance_events_bsc.json',
  alertsFile: 'v2_early_resonance_alerts.jsonl',
  stateFile: 'v2_early_resonance_state.json',
  logFile: 'v2_early_resonance_log.jsonl',
};

const bj = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19) + ' 北京时间';
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const num = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const tri = (v) => { if (v === true || v === 1 || v === '1' || v === 'true') return true; if (v === false || v === 0 || v === '0' || v === 'false') return false; return null; };
const r4 = (v) => (v === null || v === undefined ? null : Math.round(v * 10000) / 10000);

function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dflt; } }
function writeJsonAtomic(p, obj) { const tmp = p + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj, null, 1)); fs.renameSync(tmp, p); }
function appendJsonl(p, obj) { fs.appendFileSync(p, JSON.stringify(obj) + '\n'); }

async function fetchJson(url, timeoutMs = 10000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

let uniCache = null;
function loadUniverse() {
  if (uniCache) return uniCache;
  const pick = (f) => (fs.existsSync(DIR + f) ? DIR + f : CODE + 'seed/' + f);
  const u = readJson(pick('resonance_universe_bsc.json'), {});
  const tags = readJson(pick('resonance_wallet_tags_bsc.json'), {});
  uniCache = {
    smart: new Set((u.smart || []).map((x) => String(x).toLowerCase())),
    kol: new Set((u.kol || []).map((x) => String(x).toLowerCase())),
    tags: Object.fromEntries(Object.entries(tags).map(([k, v]) => [k.toLowerCase(), v])),
  };
  return uniCache;
}

async function dexTokens(addrs) {
  const out = new Map();
  for (let i = 0; i < addrs.length; i += 30) {
    const data = await fetchJson('https://api.dexscreener.com/tokens/v1/bsc/' + addrs.slice(i, i + 30).join(','));
    if (!Array.isArray(data)) continue;
    for (const p of data) {
      if (p?.chainId !== 'bsc') continue;
      const a = String(p?.baseToken?.address || '').toLowerCase();
      if (!a) continue;
      const cur = out.get(a) || { symbol: p?.baseToken?.symbol || '', name: p?.baseToken?.name || '', mcapUsd: null, liqUsd: null, liqKnown: false, pairCreatedMs: null, dexId: null, quote: null, vol1h: null };
      const mc = num(p.marketCap) ?? num(p.fdv);
      const liq = p?.liquidity && p.liquidity.usd !== undefined && p.liquidity.usd !== null ? num(p.liquidity.usd) : null;
      const pc = num(p.pairCreatedAt);
      const better = (liq ?? 0) >= (cur.liqUsd ?? 0);
      if (mc !== null && (cur.mcapUsd === null || better)) cur.mcapUsd = mc;
      if (liq !== null) { cur.liqKnown = true; cur.liqUsd = Math.max(cur.liqUsd ?? 0, liq); }
      if (pc && (!cur.pairCreatedMs || pc < cur.pairCreatedMs)) cur.pairCreatedMs = pc;
      if (!cur.dexId || better) { cur.dexId = p.dexId || cur.dexId; cur.quote = p?.quoteToken?.symbol || cur.quote; }
      const v1 = num(p?.volume?.h1); if (v1 !== null) cur.vol1h = Math.max(cur.vol1h ?? 0, v1);
      if (!cur.symbol) cur.symbol = p?.baseToken?.symbol || '';
      if (!cur.name) cur.name = p?.baseToken?.name || '';
      out.set(a, cur);
    }
  }
  return out;
}

function trendingRow(addr) {
  const snap = readJson(DIR + 'gmgn_trending_snapshot.json', null);
  if (!snap || !Array.isArray(snap.rows)) return null;
  return snap.rows.find((r) => String(r.address || '').toLowerCase() === addr) || null;
}

async function bornFromNewTokens(addr) {
  return await new Promise((resolve) => {
    let found = null;
    const needle = '"token":"' + addr + '"';
    let rs;
    try { rs = fs.createReadStream(DIR + 'new_tokens.jsonl', { encoding: 'utf8' }); } catch { return resolve(null); }
    let tail = '';
    rs.on('data', (chunk) => {
      const s = tail + chunk;
      const idx = s.toLowerCase().indexOf(needle);
      if (idx >= 0) {
        const ls = s.lastIndexOf('\n', idx) + 1;
        let le = s.indexOf('\n', idx);
        if (le < 0) le = s.length;
        try { const j = JSON.parse(s.slice(ls, le)); if (j.blockTime) found = Number(j.blockTime) * 1000; } catch {}
        rs.destroy();
      }
      tail = s.slice(-400);
    });
    rs.on('close', () => resolve(found));
    rs.on('error', () => resolve(found));
  });
}

const sameNameCache = new Map();
// Same rule as v2_monitor findSameName1MLeader: another BSC token with same symbol/name, MC >= $1M and liquidity >= $30K.
async function sameNameLeader(addr, symbol, name) {
  const normSym = String(symbol || '').trim().toLowerCase();
  const normName = String(name || '').trim().toLowerCase();
  if (!normSym && !normName) return null;
  const qKey = normSym || normName;
  let pairs = null;
  const c = sameNameCache.get(qKey);
  if (c && Date.now() - c.ts < 15 * 60e3) pairs = c.pairs;
  else {
    const j = await fetchJson('https://api.dexscreener.com/latest/dex/search?q=' + encodeURIComponent(symbol || name), 8000);
    if (!j) return undefined;
    pairs = Array.isArray(j?.pairs) ? j.pairs : [];
    sameNameCache.set(qKey, { ts: Date.now(), pairs });
  }
  let best = null;
  for (const x of pairs) {
    if (x?.chainId !== 'bsc') continue;
    const xa = String(x?.baseToken?.address || '').toLowerCase();
    if (!xa || xa === addr) continue;
    const xs = String(x?.baseToken?.symbol || '').trim().toLowerCase();
    const xn = String(x?.baseToken?.name || '').trim().toLowerCase();
    const same = (normSym && xs === normSym) || (normName && normName.length >= 2 && xn === normName);
    if (!same) continue;
    const mc = Number(x?.marketCap || x?.fdv || 0);
    const liq = Number(x?.liquidity?.usd || 0);
    if (mc >= 1_000_000 && liq >= 30_000 && (!best || mc > best.mc)) best = { addr: xa, symbol: x?.baseToken?.symbol || '', mc, liq };
  }
  return best;
}

export function defaultSources() {
  return {
    now: () => Date.now(),
    readEvents: (file) => { const j = readJson(DIR + file, null); return j && Array.isArray(j.events) ? j.events : null; },
    dexTokens,
    trendingRow,
    bornFromNewTokens,
    gmgnSecurity: (a) => gmgnReadOnly(['token', 'security', '--chain', 'bsc', '--address', a, '--raw']),
    gmgnInfo: (a) => gmgnReadOnly(['token', 'info', '--chain', 'bsc', '--address', a, '--raw']),
    sameNameLeader,
    universe: loadUniverse,
    dir: DIR,
  };
}

export function createEarlyResonance(opts = {}) {
  const src = { ...defaultSources(), ...(opts.sources || {}) };
  const dir = opts.dir || src.dir || DIR;
  let state = null;
  let running = false;
  const secCalls = [];
  const stats = { runs: 0, candidates: 0, alerts: 0, rejected: 0, baseline: 0, gmgnCalls: 0, lastRunBj: null, lastError: null, lastAlertBj: null };
  const P = (f) => dir + f;

  function loadState(ec) {
    if (state) return;
    state = readJson(P(ec.stateFile), null);
    if (!state) state = { version: 1, initializedAt: null, tokens: {}, symbols: {}, pending: {} };
    state.tokens ||= {}; state.symbols ||= {}; state.pending ||= {};
  }
  const saveState = (ec) => { try { writeJsonAtomic(P(ec.stateFile), state); } catch (e) { stats.lastError = 'save state: ' + e.message; } };
  const log = (ec, obj) => { try { appendJsonl(P(ec.logFile), { ts: iso(src.now()), bj: bj(src.now()), ...obj }); } catch {} };

  function budgetOk(ec) {
    const now = src.now();
    while (secCalls.length && now - secCalls[0] > 3600e3) secCalls.shift();
    return secCalls.length < (ec.maxSecurityCallsPerHour ?? 20);
  }

  function findCandidates(events, ec, nowMs) {
    const win = (ec.windowMinutes ?? 15) * 60;
    const thr = ec.minDistinctWallets ?? 4;
    const now = Math.floor(nowMs / 1000);
    const byTok = new Map();
    for (const e of events) {
      if (!(now - win < e.ts && e.ts <= now + 60)) continue;
      if (!byTok.has(e.ca)) byTok.set(e.ca, []);
      byTok.get(e.ca).push(e);
    }
    const out = [];
    for (const [ca, es] of byTok) {
      es.sort((a, b) => a.ts - b.ts);
      const ws = new Set(es.map((e) => e.w));
      if (ws.size < thr) continue;
      let crossTs = es[es.length - 1].ts;
      for (let i = 0; i < es.length; i++) {
        const s = new Set(es.slice(0, i + 1).filter((x) => x.ts > es[i].ts - win).map((x) => x.w));
        if (s.size >= thr) { crossTs = es[i].ts; break; }
      }
      out.push({ ca, es, wallets: [...ws], crossTs, symbol: es[es.length - 1].sym || '' });
    }
    return out;
  }

  async function evaluate(c, ec, nowMs) {
    const a = c.ca;
    const res = { reasons: [], retry: false, info: {} };
    const dexMap = await src.dexTokens([a]);
    const d = dexMap.get(a) || null;
    const tr = src.trendingRow(a);
    const symbol = (d && d.symbol) || (tr && tr.symbol) || c.symbol || '';
    const name = (d && d.name) || symbol;
    let mcap = d ? d.mcapUsd : null;
    if (mcap === null && tr) mcap = num(tr.mc);
    let liq = d && d.liqKnown ? d.liqUsd : null;
    let liqSource = liq !== null ? 'dexscreener' : null;
    if (liq === null && tr && num(tr.liq) !== null) { liq = num(tr.liq); liqSource = 'gmgn_trending'; }
    res.info = { symbol, name, mcapUsd: mcap, liqUsd: liq, liqSource, dexId: d?.dexId ?? null, quote: d?.quote ?? null, vol1h: d?.vol1h ?? null };

    if (!d && !tr) { res.retry = true; res.reasons.push('market_data_unavailable'); return res; }
    if (mcap === null) { res.retry = true; res.reasons.push('mcap_unknown'); return res; }
    if (mcap > (ec.maxMcapUsd ?? 100000)) { res.reasons.push('mcap_above_max'); return res; }
    if (mcap < (ec.minMcapUsd ?? 10000)) { res.retry = true; res.reasons.push('mcap_below_min'); return res; }
    if (liq !== null && liq < (ec.minLiquidityUsd ?? 5000)) { res.retry = true; res.reasons.push('liquidity_below_min'); return res; }
    if (liq === null && ec.allowUnknownLiquidity === false) { res.retry = true; res.reasons.push('liquidity_unknown'); return res; }

    let bornMs = d?.pairCreatedMs || null;
    let ageSource = bornMs ? 'dexscreener_pairCreatedAt' : null;
    if (!bornMs) { bornMs = await src.bornFromNewTokens(a); if (bornMs) ageSource = 'new_tokens_blockTime'; }
    const ageHours = bornMs ? (nowMs - bornMs) / 3600e3 : null;
    res.info.ageHours = ageHours; res.info.ageSource = ageSource; res.info.bornBj = bornMs ? bj(bornMs) : null;
    if (ageHours === null) { if (!ec.allowUnknownAge) { res.reasons.push('age_unknown'); return res; } }
    else if (ageHours > (ec.maxAgeHours ?? 24)) { res.reasons.push('age_over_limit'); return res; }

    const symKey = String(symbol || '').trim().toLowerCase();
    const cd = (ec.sameSymbolCooldownHours ?? 0) * 3600e3;
    if (symKey && cd > 0 && state.symbols[symKey] && state.symbols[symKey].ca !== a && nowMs - state.symbols[symKey].ts < cd) {
      res.reasons.push('same_symbol_recent_alert'); res.info.sameSymbolPrev = state.symbols[symKey].ca; return res;
    }

    const g = { honeypot: null, buyTax: null, sellTax: null, imgDup: null, holders: null, rat: null, bundler: null, top10: null, canNotSell: null, sources: [] };
    if (tr) {
      g.honeypot = tri(tr.honeypot); g.imgDup = num(tr.imgDup); g.holders = num(tr.holders); g.rat = num(tr.rat); g.bundler = num(tr.bundler); g.top10 = num(tr.top10);
      g.sources.push('gmgn_trending_snapshot');
    }
    const needSec = g.honeypot === null || g.buyTax === null;
    if (needSec || g.imgDup === null) {
      if (!budgetOk(ec)) { res.retry = true; res.reasons.push('gmgn_budget'); return res; }
      if (needSec) {
        secCalls.push(src.now()); stats.gmgnCalls += 1;
        const sec = await src.gmgnSecurity(a);
        if (sec && sec.address) {
          g.honeypot = tri(sec.is_honeypot) ?? tri(sec.honeypot) ?? g.honeypot;
          g.buyTax = num(sec.buy_tax); g.sellTax = num(sec.sell_tax);
          g.canNotSell = tri(sec.can_not_sell);
          g.top10 = g.top10 ?? num(sec.top_10_holder_rate);
          g.sources.push('gmgn_security');
        }
      }
      if (g.imgDup === null || g.holders === null) {
        if (budgetOk(ec)) {
          secCalls.push(src.now()); stats.gmgnCalls += 1;
          const info = await src.gmgnInfo(a);
          if (info && info.address) {
            g.imgDup = g.imgDup ?? num(info.image_dup_count);
            g.holders = g.holders ?? num(info.holder_count);
            const st = info.stat || {};
            g.rat = g.rat ?? num(st.top_rat_trader_percentage);
            g.bundler = g.bundler ?? num(st.top_bundler_trader_percentage);
            g.sources.push('gmgn_info');
          }
        }
      }
    }
    res.info.safety = g;
    if (g.honeypot === null) { res.retry = true; res.reasons.push('security_unavailable'); return res; }
    if (g.honeypot === true || g.canNotSell === true) { res.reasons.push('honeypot'); return res; }
    const tax = Math.max(g.buyTax ?? 0, g.sellTax ?? 0);
    if (tax > (ec.maxTax ?? 0.1)) { res.reasons.push('high_tax'); return res; }
    if (g.imgDup !== null && g.imgDup >= (ec.maxImageDup ?? 5)) { res.reasons.push('image_dup_copycat'); return res; }

    if (ec.checkSameNameLeader !== false) {
      const leader = await src.sameNameLeader(a, symbol, name);
      if (leader) { res.reasons.push('same_name_1m_leader'); res.info.leader = leader; return res; }
    }
    return res;
  }

  function buildAlert(c, ec, ev, nowMs) {
    const uni = src.universe();
    const ws = c.wallets;
    const smart = ws.filter((w) => uni.smart.has(w)).length;
    const kol = ws.filter((w) => uni.kol.has(w)).length;
    const wash = ws.filter((w) => Array.isArray(uni.tags[w]) && uni.tags[w].includes('wash_trader')).length;
    const srcCount = { smartmoney: new Set(), kol: new Set() };
    for (const e of c.es) if (srcCount[e.src]) srcCount[e.src].add(e.w);
    const g = ev.info.safety || {};
    const mcap = ev.info.mcapUsd, liq = ev.info.liqUsd;
    const k = (v) => (v === null || v === undefined ? '?' : Math.round(v / 1000) + 'K');
    const pct = (v) => (v === null || v === undefined ? '?' : (v * 100).toFixed(1) + '%');
    const age = ev.info.ageHours;
    const summary = `${ev.info.symbol}：${ec.windowMinutes}分钟内 ${ws.length} 个聪明钱/KOL 钱包买入（聪明钱${smart}、KOL${kol}${wash ? '、其中刷单标记' + wash : ''}），` +
      `市值 $${k(mcap)}，流动性 ${liq === null ? '未知(发射台内盘)' : '$' + k(liq)}，币龄 ${age === null ? '未知' : age < 1 ? Math.round(age * 60) + '分钟' : age.toFixed(1) + '小时'}。` +
      `安全：貔貅${g.honeypot === true ? '是' : '否'}，税 ${pct(g.buyTax)}/${pct(g.sellTax)}，头像复用 ${g.imgDup ?? '?'}，持币 ${g.holders ?? '?'}，老鼠仓 ${pct(g.rat)}，捆绑 ${pct(g.bundler)}。只提醒，不自动买。`;
    return {
      ts: iso(nowMs), bj: bj(nowMs), type: 'early_resonance', chain: 'bsc', alertOnly: true, autoBuy: false,
      address: c.ca, symbol: ev.info.symbol, name: ev.info.name,
      mcapUsd: mcap === null ? null : Math.round(mcap), liqUsd: liq === null ? null : Math.round(liq), liqSource: ev.info.liqSource,
      ageHours: age === null ? null : Math.round(age * 100) / 100, ageSource: ev.info.ageSource, bornBj: ev.info.bornBj,
      dexId: ev.info.dexId, quote: ev.info.quote, vol1hUsd: ev.info.vol1h === null ? null : Math.round(ev.info.vol1h),
      windowMinutes: ec.windowMinutes, threshold: ec.minDistinctWallets, distinctWallets: ws.length,
      walletBreakdown: { smartUniverse: smart, kolUniverse: kol, washTagged: wash, fromSmartmoneyFeed: srcCount.smartmoney.size, fromKolFeed: srcCount.kol.size },
      windowBuyUsd: Math.round(c.es.reduce((s, e) => s + (Number(e.usd) || 0), 0)),
      windowBuys: c.es.length,
      firstBuyBj: bj(c.es[0].ts * 1000), lastBuyBj: bj(c.es[c.es.length - 1].ts * 1000), crossBj: bj(c.crossTs * 1000),
      wallets: ws.slice(0, 12).map((w) => ({ w, tags: uni.tags[w] || [] })),
      safety: { honeypot: g.honeypot, buyTax: r4(g.buyTax), sellTax: r4(g.sellTax), imgDup: g.imgDup, holders: g.holders, top10: r4(g.top10), rat: r4(g.rat), bundler: r4(g.bundler), sources: g.sources },
      summary,
      notified: false,
    };
  }

  async function run(cfg, o = {}) {
    const ec = { ...DEFAULTS, ...((cfg && cfg.earlyResonance) || {}) };
    if (ec.enabled === false) return null;
    if ((ec.chain || 'bsc') !== 'bsc') return null;
    if (running) return null;
    running = true;
    try {
      loadState(ec);
      const nowMs = src.now();
      const events = src.readEvents(ec.eventsFile);
      if (!events) return null;
      const cands = findCandidates(events, ec, nowMs);
      stats.runs += 1; stats.lastRunBj = bj(nowMs);

      if (!state.initializedAt) {
        state.initializedAt = iso(nowMs);
        for (const c of cands) {
          if (nowMs - c.crossTs * 1000 > (ec.baselineRecentMinutes ?? 30) * 60e3) {
            state.tokens[c.ca] = { status: 'baseline', bj: bj(nowMs), symbol: c.symbol, wallets: c.wallets.length };
            stats.baseline += 1;
          }
        }
        log(ec, { event: 'init', baseline: stats.baseline, candidatesNow: cands.length, params: { windowMinutes: ec.windowMinutes, minDistinctWallets: ec.minDistinctWallets } });
        saveState(ec);
      }

      let checks = 0;
      const emitted = [];
      for (const c of cands) {
        const t = state.tokens[c.ca];
        if (t && t.status !== 'pending') continue;
        const p = state.pending[c.ca];
        if (p && nowMs - p.lastCheckMs < (ec.recheckMinutes ?? 5) * 60e3) continue;
        if (checks >= (ec.maxChecksPerRun ?? 6)) break;
        checks += 1; stats.candidates += 1;
        let ev;
        try { ev = await evaluate(c, ec, src.now()); } catch (e) { ev = { reasons: ['eval_error'], retry: true, info: {} }; }
        if (!ev.reasons.length) {
          const alert = buildAlert(c, ec, ev, src.now());
          if (!o.dryRun) appendJsonl(P(ec.alertsFile), alert);
          state.tokens[c.ca] = { status: 'alerted', bj: alert.bj, symbol: alert.symbol, wallets: c.wallets.length };
          const sk = String(alert.symbol || '').trim().toLowerCase();
          if (sk) state.symbols[sk] = { ca: c.ca, ts: src.now() };
          delete state.pending[c.ca];
          stats.alerts += 1; stats.lastAlertBj = alert.bj;
          emitted.push(alert);
          log(ec, { event: 'alert', ca: c.ca, symbol: alert.symbol, wallets: c.wallets.length, mcapUsd: alert.mcapUsd, dryRun: Boolean(o.dryRun) });
          console.log(`[${bj()}] EARLY_RESONANCE alert ${alert.symbol} (${c.ca.slice(0, 10)}…) wallets=${c.wallets.length} MC=$${Math.round((alert.mcapUsd || 0) / 1000)}K (alert only)`);
        } else if (ev.retry) {
          state.pending[c.ca] = { lastCheckMs: src.now(), reasons: ev.reasons, tries: ((p && p.tries) || 0) + 1 };
          log(ec, { event: 'retry_later', ca: c.ca, symbol: ev.info.symbol || c.symbol, wallets: c.wallets.length, reasons: ev.reasons, mcapUsd: ev.info.mcapUsd ?? null });
        } else {
          state.tokens[c.ca] = { status: 'rejected', bj: bj(src.now()), symbol: ev.info.symbol || c.symbol, reasons: ev.reasons, mcapUsd: ev.info.mcapUsd ?? null };
          delete state.pending[c.ca];
          stats.rejected += 1;
          log(ec, { event: 'rejected', ca: c.ca, symbol: ev.info.symbol || c.symbol, wallets: c.wallets.length, reasons: ev.reasons, mcapUsd: ev.info.mcapUsd ?? null, ageHours: ev.info.ageHours ?? null });
        }
        saveState(ec);
      }
      for (const [ca, p] of Object.entries(state.pending)) if (nowMs - p.lastCheckMs > 2 * 3600e3) delete state.pending[ca];
      saveState(ec);
      return { candidates: cands.length, emitted };
    } catch (e) {
      stats.lastError = String(e?.message || e).slice(0, 160);
      return null;
    } finally { running = false; }
  }

  return { run, stats, findCandidates, getState: () => state };
}

let singleton = null;
/** Called from v2_monitor loop right after pollResonance. Never throws. */
export async function runEarlyResonance(cfg) {
  if (!singleton) singleton = createEarlyResonance();
  return singleton.run(cfg);
}
export function getEarlyResonanceStats() { return singleton ? { ...singleton.stats } : null; }
