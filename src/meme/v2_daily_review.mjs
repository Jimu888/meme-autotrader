#!/usr/bin/env node
// V2 daily review (read-only). Looks back at the tokens V2 alerted on (>= 60 points) and the V2 positions,
// and compares each with its current market cap / liquidity on DexScreener.
//   node src/meme/v2_daily_review.mjs [--days 1|7] [--no-fetch]
// Output: printed summary + data/meme/v2_daily_review_<days>d.json
// P&L of positions is measured against the actual BNB spent on that position. Paper and real positions are reported separately.
import fs from 'node:fs';
import { MEME_DIR } from '../core/paths.mjs';

const args = process.argv.slice(2);
const days = Number(args[args.indexOf('--days') + 1]) || 1;
const noFetch = args.includes('--no-fetch');
const since = Date.now() - days * 86400e3;
const readJsonl = (f) => { try { return fs.readFileSync(MEME_DIR + f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(MEME_DIR + f, 'utf8')); } catch { return d; } };

async function dsBatch(addrs) {
  const out = new Map();
  for (let i = 0; i < addrs.length; i += 30) {
    const part = addrs.slice(i, i + 30);
    try {
      const r = await fetch('https://api.dexscreener.com/tokens/v1/bsc/' + part.join(','), { signal: AbortSignal.timeout(15000) });
      const j = r.ok ? await r.json() : [];
      for (const p of Array.isArray(j) ? j : []) {
        const a = String(p?.baseToken?.address || '').toLowerCase();
        const liq = Number(p?.liquidity?.usd || 0);
        const prev = out.get(a);
        if (!prev || liq > prev.liq) out.set(a, { mc: Number(p?.marketCap || p?.fdv || 0), liq, chg24: Number(p?.priceChange?.h24 ?? 0) });
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return out;
}

const alerts = readJsonl('v2_alerts.jsonl').filter((a) => Date.parse(a.ts) >= since);
const blocked = readJsonl('v2_blocked.jsonl').filter((a) => Date.parse(a.ts) >= since);
const byAddr = new Map();
for (const a of alerts) {
  const k = String(a.address).toLowerCase();
  const prev = byAddr.get(k);
  if (!prev) byAddr.set(k, { address: k, symbol: a.symbol, firstScore: a.score, maxScore: a.score, firstBj: a.bj });
  else prev.maxScore = Math.max(prev.maxScore, a.score);
}
const bought = readJson(fs.existsSync(MEME_DIR + 'v2_live_bought.json') ? 'v2_live_bought.json' : '', {});
const trades = readJsonl('v2_live_trades.jsonl');
const reviews = readJsonl('v2_reviews.jsonl');
const tpSnap = readJson('v2_tp_status.json', {})?.positions || {};

const addrs = [...new Set([...byAddr.keys(), ...Object.keys(bought)])];
const now = noFetch ? new Map() : await dsBatch(addrs);

const rows = [...byAddr.values()].map((r) => { const n = now.get(r.address); return { ...r, bought: Boolean(bought[r.address]), nowMc: n ? Math.round(n.mc) : null, nowLiq: n ? Math.round(n.liq) : null, chg24: n ? n.chg24 : null }; });
const dead = rows.filter((r) => r.nowMc == null || r.nowMc < 30000 || (r.nowLiq != null && r.nowLiq < 5000));
const over1m = rows.filter((r) => (r.nowMc || 0) >= 1e6);

function pnl(paper) {
  const pos = Object.entries(bought).filter(([, p]) => p && p.status === 'filled' && Boolean(p.paper) === paper);
  const list = pos.map(([token, p]) => {
    const cost = Number(p.bnbSpent) || 0;
    const sold = trades.filter((t) => String(t.token).toLowerCase() === token && ['take_profit', 'stop_loss'].includes(t.action) && t.ok).reduce((s, t) => s + (Number(t.bnbNetDelta ?? t.bnbReceived) || 0), 0);
    const closed = Boolean(p.slDone);
    let holding = 0;
    if (!closed) {
      const n = now.get(token);
      if (p.paper) {
        const snap = tpSnap[token];
        if (snap && Number(snap.valBnb) > 0) holding = Number(snap.valBnb);   // latest quote from the take-profit watcher
        else { const frac = p.tp2xHalfPrincipalDone ? 1 - Number(p.tp2xSoldFrac || 0) : 1; holding = n && p.entryMcapUsd ? cost * frac * (n.mc / p.entryMcapUsd) : cost * frac; }
      } else holding = null; // real holdings are valued by v2_tp_watch quotes; left null here
    }
    const total = holding == null ? null : sold + holding - cost;
    return { symbol: p.symbol, token, score: p.score, costBnb: cost, soldBnb: +sold.toFixed(6), holdingBnb: holding == null ? null : +holding.toFixed(6), pnlBnb: total == null ? null : +total.toFixed(6), pnlPct: total == null || !cost ? null : +((total / cost) * 100).toFixed(1), closed };
  });
  const known = list.filter((x) => x.pnlBnb != null);
  return { count: list.length, costBnb: +list.reduce((s, x) => s + x.costBnb, 0).toFixed(6), pnlBnb: known.length === list.length ? +known.reduce((s, x) => s + x.pnlBnb, 0).toFixed(6) : null, positions: list };
}

const summary = {
  generatedAt: new Date().toISOString(), days,
  alerts: { tokens: rows.length, bought: rows.filter((r) => r.bought).length, deadOrGone: dead.length, nowOver1M: over1m.map((r) => ({ symbol: r.symbol, address: r.address, nowMc: r.nowMc })) },
  blocked: { total: blocked.length, byCode: blocked.reduce((m, b) => ((m[b.code] = (m[b.code] || 0) + 1), m), {}) },
  reviews: { pass: reviews.filter((r) => r.verdict === 'pass').length, fail: reviews.filter((r) => r.verdict === 'fail').length },
  paperPnl: pnl(true), realPnl: pnl(false),
  topNow: [...rows].sort((a, b) => (b.nowMc || 0) - (a.nowMc || 0)).slice(0, 8),
  rows,
};
fs.writeFileSync(MEME_DIR + `v2_daily_review_${days}d.json`, JSON.stringify(summary, null, 2));
const f = (x) => (x == null ? '?' : x >= 1e6 ? (x / 1e6).toFixed(2) + 'M' : Math.round(x / 1e3) + 'K');
console.log(`先手 V2 复盘（最近 ${days} 天）`);
console.log(`- 60 分以上提醒：${rows.length} 个币，其中买了 ${summary.alerts.bought} 个；现在已死/查不到 ${dead.length} 个；现在市值超过 100 万的 ${over1m.length} 个`);
console.log(`- 被拦截：${blocked.length} 次 ${JSON.stringify(summary.blocked.byCode)}`);
console.log(`- X 复评：通过 ${summary.reviews.pass}，不通过 ${summary.reviews.fail}`);
for (const [label, p] of [['模拟盘', summary.paperPnl], ['实盘', summary.realPnl]]) {
  console.log(`- ${label}持仓 ${p.count} 个，投入 ${p.costBnb} BNB${p.pnlBnb == null ? '' : '，盈亏 ' + p.pnlBnb + ' BNB（按各自买入成本）'}`);
  for (const x of [...p.positions].sort((a, b) => (b.pnlBnb ?? -9) - (a.pnlBnb ?? -9))) console.log(`    ${x.symbol}: 成本 ${x.costBnb} BNB，盈亏 ${x.pnlBnb ?? '?'} BNB${x.pnlPct == null ? '' : '（' + x.pnlPct + '%）'}`);
}
console.log('- 现在市值最高的提醒币：' + summary.topNow.slice(0, 5).map((r) => `${r.symbol} $${f(r.nowMc)}`).join('，'));
