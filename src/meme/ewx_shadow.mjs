// 先手 E/W/X SHADOW runner — 只读链上 + 读 live.mjs 的日志，绝不交易、不签名、不调用 baw/ft。
// usage: node meme/ewx_shadow.mjs            (tails live_decisions.jsonl, logs to ewx_shadow.jsonl)
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs'; import { ethers } from 'ethers'; import * as P from './rpcpool.mjs'; import * as X from './ewx.mjs'; import * as H from './xheat.mjs'; import * as XN from './xheat_notify.mjs'; import * as QP from './quote_px.mjs';
const D = MEME_DIR, F = { dec: D + 'live_decisions.jsonl', nt: D + 'new_tokens.jsonl', out: D + 'ewx_shadow.jsonl', snap: D + 'ewx_snap.jsonl', hist: D + 'ewx_hist.json', st: D + 'ewx_shadow_state.json', status: D + 'ewx_status.json' };
const ts = () => new Date().toLocaleString('sv-SE', { timeZone: process.env.DISPLAY_TZ || 'Asia/Shanghai' });
const jl = (f, o) => fs.appendFileSync(f, JSON.stringify({ ts: ts(), ...o }) + '\n');
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', ZERO = ethers.ZeroAddress;
const PORTAL = '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0';
const PI = new ethers.Interface(['function quoteExactInput((address inputToken,address outputToken,uint256 inputAmount) p) returns (uint256)',
  'function getTokenV8Safe(address) view returns (tuple(uint8 status,uint256 reserve,uint256 circulatingSupply,uint256 price,uint8 tokenVersion,uint256 r,uint256 h,uint256 k,uint256 dexSupplyThresh,address quoteTokenAddress,bool nativeToQuoteSwapEnabled,bytes32 extensionID,uint256 buyTaxRate,uint256 sellTaxRate,address pool,uint256 progress,uint8 lpFeeProfile,uint8 dexId) s)']);
export const hist = fs.existsSync(F.hist) ? JSON.parse(fs.readFileSync(F.hist)) : {};
const saveHist = () => fs.writeFileSync(F.hist, JSON.stringify(hist));
export function addHist(plat, ageS, buyers, inflow) { const k = `${plat}|${X.bucket(ageS)}`; const h = hist[k] ||= { inflow: [], buyers: [] }; h.inflow.push(+inflow.toFixed(4)); h.buyers.push(buyers); if (h.inflow.length > 500) { h.inflow.shift(); h.buyers.shift(); } }
const S = fs.existsSync(F.st) ? JSON.parse(fs.readFileSync(F.st)) : { spent: 0, pos: {} }; const saveS = () => fs.writeFileSync(F.st, JSON.stringify(S, null, 1));
const meta = new Map(); // token -> new_tokens row
let ntOff = 0; function readNT() { const sz = fs.statSync(F.nt).size; if (sz <= ntOff) return; const b = Buffer.alloc(sz - ntOff); const fd = fs.openSync(F.nt, 'r'); fs.readSync(fd, b, 0, b.length, ntOff); fs.closeSync(fd); const txt = b.toString(); const cut = txt.lastIndexOf('\n') + 1; ntOff += Buffer.byteLength(txt.slice(0, cut)); for (const l of txt.slice(0, cut).split('\n')) { try { const r = JSON.parse(l); meta.set(r.token.toLowerCase(), r); } catch {} } }
// ---------- fast path: real buy events ----------
const T = new Map(); // token -> tracker
export function newTracker(r, m) { return { token: r.token.toLowerCase(), platform: r.platform, kw: r.kw, row: r, creator: (m?.creator || '').toLowerCase(), born: (m?.blockTime || Date.now() / 1000), from: Number(m?.block || 0), next: Number(m?.block || 0), curve: null, cnt: {}, buys: new Map(), sold: new Map(), txv: new Map(), gross: 0, order: [], snaps: [], stage: 'T0', nextAt: 0, price0: null, enrich: null }; }
export function ingest(t, logs, txValue = () => null) { // pure-ish: update tracker from Transfer logs (+tx values in BNB)
  for (const l of logs) { const f = '0x' + l.topics[1].slice(26); t.cnt[f] = (t.cnt[f] || 0) + 1; }
  if (!t.curve) t.curve = Object.entries(t.cnt).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  for (const l of logs) { const f = '0x' + l.topics[1].slice(26), to = '0x' + l.topics[2].slice(26), amt = Number(BigInt(l.data || '0x0')) / 1e18;
    if (!(amt > 0)) continue;                                   // zero-amount transfers excluded
    if (f === t.curve && to !== t.curve && to !== ZERO.toLowerCase()) { const b = t.buys.get(to) || { tok: 0, bnb: 0, block: Number(l.blockNumber), n: 0 }; const v = txValue(l.transactionHash); b.tok += amt; b.n++; if (v > 0) { b.bnb += v; t.gross += v; } t.buys.set(to, b); if (!t.order.includes(to)) t.order.push(to); }
    else if (to === t.curve && f !== t.curve) t.sold.set(f, (t.sold.get(f) || 0) + amt);   // sells back to curve
    // transfers between non-curve wallets (airdrops / dispersal) are ignored for buyer counts
  }
}
export function metrics(t) { // distinct net buyers, early exit, concentration, bots
  let buyers = 0, tokB = 0, top = 0; const byBlock = {};
  for (const [a, b] of t.buys) { const net = b.tok - (t.sold.get(a) || 0); if (net > b.tok * 0.05) buyers++; tokB += b.tok; top = Math.max(top, b.tok); (byBlock[b.block] ||= []).push(b.tok); }
  let bot = 0; for (const arr of Object.values(byBlock)) { if (arr.length < 3) continue; arr.sort((x, y) => x - y); for (let i = 0; i + 2 < arr.length; i++) if (arr[i + 2] / arr[i] < 1.02) { bot += arr.length; break; } }
  const first = t.order.slice(0, 10); const earlyExit = first.length ? first.filter((a) => (t.sold.get(a) || 0) > 0.5 * t.buys.get(a).tok).length / first.length : 0;
  const sellers = [...t.sold.keys()].length;
  return { buyers, sellers, top1Share: tokB ? top / tokB : 0, botShare: t.buys.size ? bot / t.buys.size : 0, creatorBuy: t.buys.has(t.creator), earlyExit };
}
async function fetchLogs(t) { const head = Number(await P.call('eth_blockNumber', [])); if (t.next > head) return; const to = Math.min(head, t.next + 3000);
  const logs = await P.call('eth_getLogs', [{ address: t.token, topics: [TRANSFER], fromBlock: '0x' + t.next.toString(16), toBlock: '0x' + to.toString(16) }], { span: to - t.next });
  const need = [...new Set(logs.filter((l) => !t.txv.has(l.transactionHash)).map((l) => l.transactionHash))].slice(0, 60);
  await Promise.all(need.map(async (h) => { try { const tx = await P.call('eth_getTransactionByHash', [h]); t.txv.set(h, Number(BigInt(tx?.value || '0x0')) / 1e18); } catch { t.txv.set(h, null); } }));
  ingest(t, logs, (h) => t.txv.get(h)); t.next = to + 1; }
// NVDAB-quoted Flap curves report reserve/price in NVDAB -> convert to BNB with the NVDAB price (quote_px.mjs)
// (2026-11-24): same for every tokenized-stock quote (ANTB, QQQB, SPCXB …) — price of THAT quote token
async function flapInfo(t) { try { const s = await P.read(PORTAL, PI, 'getTokenV8Safe', [t.token]); const isBnb = s.quoteTokenAddress === ZERO;
  const k = isBnb ? 1 : QP.isStock(s.quoteTokenAddress) ? (await QP.quotePx(s.quoteTokenAddress).then((x) => x.bnb).catch(() => QP.lastBnb(s.quoteTokenAddress))) : null;
  return { grad: Number(s.status) !== 1, progress: Number(s.status) === 1 ? Number(s.progress) / 1e16 : 100, reserve: k != null ? Number(s.reserve) / 1e18 * k : null, price: k != null ? Number(s.price) / 1e18 * k : Number(s.price) / 1e18, quoteK: k, bt: Number(s.buyTaxRate) / 1e4, st: Number(s.sellTaxRate) / 1e4, isBnb }; } catch { return null; } }
async function flapSlip(t, size) { try { const a = Number(await P.read(PORTAL, PI, 'quoteExactInput', [[ZERO, t.token, ethers.parseEther('0.001')]])), b = Number(await P.read(PORTAL, PI, 'quoteExactInput', [[ZERO, t.token, ethers.parseEther(String(size))]]));
  return a > 0 ? Math.max(0, 1 - b / (a * size / 0.001)) : null; } catch { return null; } }
export async function snapshot(t) {
  await fetchLogs(t); const m = metrics(t); const ageS = Date.now() / 1000 - t.born; let fi = null, slip = null;
  if (t.platform === 'flap') { fi = await flapInfo(t); if (fi && !fi.grad) slip = await flapSlip(t, 0.1); }
  const inflow = fi?.reserve ?? t.gross;      // flap: curve reserve (net, real BNB); four: gross BNB paid by buy txs
  if (fi?.price && t.price0 == null) t.price0 = fi.price;
  const s = { ageS: +ageS.toFixed(1), buyers: m.buyers, sellers: m.sellers, inflow: +inflow.toFixed(4), gross: +t.gross.toFixed(4), progress: fi?.progress ?? null, price: fi?.price ?? null, grad: fi?.grad ?? false, slip, bt: fi?.bt ?? 0, st: fi?.st ?? 0, ...m };
  t.snaps.push(s); jl(F.snap, { token: t.token, sym: t.row.sym, platform: t.platform, ...s });
  for (const b of [10, 30, 60, 180, 600, 1800]) if (ageS >= b && !(t.hb ||= {})[b]) { t.hb[b] = 1; addHist(t.platform, b, m.buyers, inflow); }
  return s; }
// ---------- stages ----------
const groups = () => { const g = {}; for (const t of T.values()) (g[t.kw] ||= []).push(t); return g; };
function wGroup(kw) { const g = groups()[kw] || []; const rows = g.filter((t) => t.snaps.length).map((t) => { const s = t.snaps.at(-1), p = t.snaps.at(-2); const hc = H.getCache()[t.token]; return { token: t.token, platform: t.platform, ageS: s.ageS, buyers: s.buyers, inflow: s.inflow, gross: s.gross, mcap: s.price ? s.price * 1e9 : null, heat: hc?.heat ?? null, prev: p && { ageS: p.ageS, inflow: p.inflow, buyers: p.buyers, gross: p.gross, mcap: p.price ? p.price * 1e9 : null }, enrich: t.enrich || { top1Share: s.top1Share, botShare: s.botShare, creatorBuy: s.creatorBuy } }; });
  const w = rows.length ? X.scoreW(rows, hist) : null;
  if (w && rows.length >= 2) for (const r of [...w.rows].sort((a, b) => a.rank - b.rank).slice(0, 2)) { try { H.want(r.token, { kw, platform: r.platform }); const tr = T.get(r.token); XN.notify({ ca: r.token, name: tr?.row?.name, symbol: tr?.row?.sym, platform: r.platform, score: tr?.row?.score, kw, reason: `leader${r.rank}` }); } catch {} }   // 龙一龙二 → X 热度（入队，限流+缓存）
  return w; }
function xOf(t, kw) { const s = t.snaps.at(-1) || {}; const first = Math.min(...(groups()[kw] || [t]).map((x) => x.born));
  return X.scoreX({ runUp: t.price0 && s.price ? s.price / t.price0 : 1, buyTax: s.bt, sellTax: s.st, slip: s.slip || 0, delayS: Math.max(0, t.born - first) + Math.max(0, s.ageS || 0), progress: s.progress || 0 }); }
const heldOn = (plat, kw) => Object.values(S.pos).filter((p) => !p.closed && p.kw === kw && p.platform === plat).length;
function hypoBuy(t, amt, E, why, act) { if (!X.capOk(S.spent, amt, E)) return jl(F.out, { stage: t.stage, token: t.token, sym: t.row.sym, act: 'skip', why: `总额上限 已用${S.spent.toFixed(3)}` });
  const p = S.pos[t.token] ||= { kw: t.kw, platform: t.platform, sym: t.row.sym, cost: 0, adds: 0, at: Date.now(), peak: 0, last: 0 }; if (act === 'add') p.adds++; p.cost = +(p.cost + amt).toFixed(4); S.spent = +(S.spent + amt).toFixed(4); saveS();
  jl(F.out, { stage: t.stage, token: t.token, sym: t.row.sym, platform: t.platform, act, size: amt, E, why, hypoSpent: S.spent }); }
async function step(t) {
  const s = await snapshot(t); const E0 = t.t0.E; const w = wGroup(t.kw); const me = w?.rows.find((r) => r.token === t.token);
  const e = X.scoreE(t.row); const E = X.bnCap(e.E, e, s.buyers); const x = xOf(t, t.kw); const pos = S.pos[t.token];
  if (t.stage === 'T0' && s.ageS >= 15) { t.stage = 'T1';
    if (!pos && heldOn(t.platform, t.kw) >= X.CFG.maxPerPlat) { jl(F.out, { stage: 'T1', token: t.token, sym: t.row.sym, act: 'skip', why: `${t.platform} 同名已持2个` }); }
    else { const d = X.sizeT1(E, me, x.X, pos?.cost || 0); jl(F.out, { stage: 'T1', token: t.token, sym: t.row.sym, platform: t.platform, E, W: me.W, role: me.role, rank: me.rank, X: x.X, xParts: x.parts, buyers: s.buyers, inflow: s.inflow, leader: w.leader, challenger: w.challenger, decision: d });
      if (d.size > 0) hypoBuy(t, d.size, E, `T1 ${me.role}#${me.rank}`, d.act); }
    t.nextAt = Date.now() + 40e3; return; }
  if (t.stage === 'T0') { t.nextAt = Date.now() + 5e3; return; }
  // hold review (also for not-held: watch for challenger to enter)
  t.stage = 'H'; const prevLeader = t.lastLeader; t.lastLeader = w.leader; const p0 = t.snaps.at(-2) || s;
  if (pos && !pos.closed) { pos.peak = Math.max(pos.peak, s.progress || 0); pos.last = s.progress || 0;
    const d = X.review(E, { w: me, X: x.X, inflowDelta: s.inflow - p0.inflow, sellersDelta: s.sellers - p0.sellers, earlyExit: s.earlyExit, leaderSwitched: prevLeader && prevLeader !== w.leader, peak: pos.peak, last: pos.last, ageH: (Date.now() - pos.at) / 3600e3, graduated: s.grad, adds: pos.adds });
    if (Date.now() - (S.firstBuy?.[t.kw] || Date.now()) >= X.CFG.cullMs && !t.culled) { t.culled = 1; const held = w.rows.filter((r) => S.pos[r.token] && !S.pos[r.token].closed); const c = X.cull(held); if (c.sell.some((r) => r.token === t.token)) { d.act = 'sell'; d.why = '30分钟同名对比 不在前2'; } }
    jl(F.out, { stage: 'H', token: t.token, sym: t.row.sym, ageS: s.ageS, E, W: me.W, role: me.role, rank: me.rank, X: x.X, buyers: s.buyers, inflow: s.inflow, earlyExit: +s.earlyExit.toFixed(2), decision: d });
    if (d.act === 'add' && d.size > 0) hypoBuy(t, d.size, E, d.why, 'add'); if (d.act === 'sell') { pos.closed = true; pos.closeWhy = d.why; saveS(); }
  } else if (me && me.role === 'challenger' && E >= X.CFG.eGate && heldOn(t.platform, t.kw) >= X.CFG.maxPerPlat && s.ageS < 1800) {
    // 平台已满 → 挑战者替换该平台 W 最低的；买新与卖旧同时进行（Promise.all，不等旧的卖完）
    const heldRows = w.rows.filter((r) => S.pos[r.token] && !S.pos[r.token].closed); const weak = X.replaceWeakest(heldRows, me);
    const d = X.sizeT1(E, me, x.X, 0);
    if (weak && d.size > 0) { jl(F.out, { stage: 'H', token: t.token, sym: t.row.sym, act: 'replace', E, W: me.W, out: weak.token, outW: weak.W, ch: me.ch, decision: d });
      await Promise.all([Promise.resolve().then(() => hypoBuy(t, d.size, E, `挑战者替换 ${weak.token.slice(0, 8)}`, 'buy')), Promise.resolve().then(() => { const wp = S.pos[weak.token]; wp.closed = true; wp.closeWhy = '被挑战者替换'; saveS(); })]); }
  } else if (me && (me.role === 'leader' || me.role === 'challenger') && E >= X.CFG.eGate && heldOn(t.platform, t.kw) < X.CFG.maxPerPlat && s.ageS < 1800) {
    const d = X.sizeT1(E, me, x.X, 0); if (d.size > 0) { jl(F.out, { stage: 'H', token: t.token, sym: t.row.sym, act: 'late-entry', E, W: me.W, role: me.role, X: x.X, decision: d }); hypoBuy(t, d.size, E, `复评 ${me.role}`, 'buy'); } }
  if (pos && !S.firstBuy?.[t.kw]) { (S.firstBuy ||= {})[t.kw] = pos.at; saveS(); }
  const age = s.ageS, keepWatching = (pos && !pos.closed) ? age < 12 * 3600 : age < 1800;
  t.nextAt = keepWatching ? Date.now() + (age < 200 ? 60e3 : age < 1800 ? 120e3 : 600e3) : Infinity; if (!keepWatching) T.delete(t.token);
}
// async enrichment (fresh wallets among top buyers) — never blocks T0/T1
async function enrich(t) { const top = [...t.buys.entries()].sort((a, b) => b[1].tok - a[1].tok).slice(0, 8); let fresh = 0;
  for (const [a] of top) { try { if (Number(await P.call('eth_getTransactionCount', [a, 'latest'])) <= 3) fresh++; } catch {} }
  const m = metrics(t); t.enrich = { top1Share: m.top1Share, botShare: m.botShare, creatorBuy: m.creatorBuy, freshShare: top.length ? fresh / top.length : 0 }; }
// ---------- intake ----------
function onScored(r) { const tok = r.token.toLowerCase(); if (T.has(tok)) return; readNT(); const m = meta.get(tok);
  const t = newTracker(r, m); t.t0 = X.stageT0(r); jl(F.out, { stage: 'T0', token: tok, sym: r.sym, platform: r.platform, kw: r.kw, liveScore: r.score, ...t.t0 });
  if (t.t0.act === 'probe') hypoBuy(t, t.t0.size, t.t0.E, 'T0 试探', 'buy');
  if (t.t0.E < X.CFG.eGate - 15 && !(groups()[r.kw] || []).length) return;   // no chance & no group: don't spend RPC
  T.set(tok, t); }
if (process.argv[1].endsWith('ewx_shadow.mjs')) {
  readNT(); let off = fs.statSync(F.dec).size, buf = '', busy = false, stats = { started: ts(), scored: 0, steps: 0, errs: 0 };
  setInterval(() => { try { const sz = fs.statSync(F.dec).size; if (sz < off) off = 0; if (sz > off) { const b = Buffer.alloc(sz - off); const fd = fs.openSync(F.dec, 'r'); fs.readSync(fd, b, 0, b.length, off); fs.closeSync(fd); off = sz; buf += b.toString(); const ls = buf.split('\n'); buf = ls.pop(); for (const l of ls) { try { const r = JSON.parse(l); if (r.act === 'scored') { stats.scored++; onScored(r); } } catch {} } } } catch {} }, 500);
  setInterval(async () => { if (busy) return; busy = true; try { for (const t of [...T.values()]) if (Date.now() >= t.nextAt) { try { await step(t); stats.steps++; } catch (e) { stats.errs++; stats.lastErr = String(e.message).slice(0, 120); t.nextAt = Date.now() + 15e3; } } } finally { busy = false; } }, 2000);
  setInterval(async () => { for (const t of T.values()) if (t.stage !== 'T0') await enrich(t).catch(() => {}); }, 90e3);
  setInterval(() => { saveHist(); fs.writeFileSync(F.status, JSON.stringify({ ...stats, at: ts(), tracking: [...T.values()].map((t) => ({ sym: t.row.sym, platform: t.platform, stage: t.stage, buyers: t.snaps.at(-1)?.buyers })), hypoSpent: S.spent, open: Object.values(S.pos).filter((p) => !p.closed).map((p) => ({ sym: p.sym, cost: p.cost })) }, null, 1)); }, 10e3);
  console.log(ts(), 'ewx shadow 启动（只读、不交易）');
}
