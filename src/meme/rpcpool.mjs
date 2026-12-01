// Read-only BSC RPC pool: rotation + per-endpoint cooldown/backoff + per-endpoint getLogs range limits.
import { ethers } from 'ethers';
import fs from 'fs';
import { MEME_DIR } from '../core/paths.mjs';
try {
  const { Agent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new Agent({ connections: 8, pipelining: 0, connect: { timeout: 2000 }, headersTimeout: 4000, bodyTimeout: 4000, keepAliveTimeout: 10e3 }));
} catch {}
// FREE public BSC nodes by default. Optional: set BSC_RPC_PRIVATE in .env to add your own RPC (never logged).
const CU = { eth_blockNumber: 5, eth_chainId: 5, eth_getBlockByNumber: 15, eth_getTransactionReceipt: 15, eth_getBalance: 15, eth_getCode: 15, eth_call: 20, eth_getLogs: 50 };
const CUPS = +(process.env.PRIVATE_RPC_CUPS || 100), DAILY = +(process.env.PRIVATE_RPC_DAILY_CU || 320000);
const CUF = MEME_DIR + 'private_rpc_cu.json';
const day = () => new Date().toISOString().slice(0, 10);
let cu = fs.existsSync(CUF) ? JSON.parse(fs.readFileSync(CUF)) : {}; if (cu.day !== day()) cu = { day: day(), used: 0, month: (cu.month && cu.month.slice(0, 7) === day().slice(0, 7)) ? cu.month : day().slice(0, 7), monthUsed: cu.monthUsed && cu.month === day().slice(0, 7) ? cu.monthUsed : 0 };
let bucket = CUPS, bt = Date.now(), lastSave = 0;
function privOk(method) { const c = CU[method] ?? 20; const n = Date.now(); bucket = Math.min(CUPS, bucket + (n - bt) / 1000 * CUPS); bt = n; if (cu.day !== day()) cu = { day: day(), used: 0, month: day().slice(0, 7), monthUsed: cu.month === day().slice(0, 7) ? cu.monthUsed : 0 }; return bucket >= c && cu.used + c <= DAILY; }
function privSpend(method) { const c = CU[method] ?? 20; bucket -= c; cu.used += c; cu.monthUsed = (cu.monthUsed || 0) + c; if (Date.now() - lastSave > 10000) { lastSave = Date.now(); fs.writeFileSync(CUF, JSON.stringify(cu)); } }
export const cuStats = () => (process.env.BSC_RPC_PRIVATE ? { ...cu, dailyBudget: DAILY, cups: CUPS } : { disabled: true, note: 'free public nodes only' });
// FREE public endpoints only (tested 2026-11):
//   logRange = widest eth_getLogs span that worked; maxAddr = max addresses per getLogs filter (publicnode: 10).
//   logRange 0 = node refuses eth_getLogs ("limit exceeded") -> eth_call / blockNumber / receipts only.
// Dropped: 1rpc.io (plan usage limit), drpc/ankr/blockpi/nodies/onfinality (key or paid plan required), NodeReal (quota).
export const ENDPOINTS = [
  { url: 'https://bsc-rpc.publicnode.com', logRange: 2000, maxAddr: 10 },     // ~140ms, getLogs 1000 blk ~0.5s
  { url: 'https://bsc.publicnode.com', logRange: 2000, maxAddr: 10 },         // ~140ms
  { url: 'https://public-bsc-mainnet.fastnode.io', logRange: 2000 },          // ~250ms, all methods ok
  { url: 'https://rpc-bsc.48.club', logRange: 1000 },                         // ~150ms, wide getLogs slow (2-4s)
  { url: 'https://0.48.club', logRange: 1000 },                               // ~165ms
  { url: 'https://bsc.blockrazor.xyz', logRange: 25 },                        // fast eth_call, getLogs <=25 blocks, rate-limited
  { url: 'https://bsc-dataseed.bnbchain.org', logRange: 0 },
  { url: 'https://bsc-dataseed1.bnbchain.org', logRange: 0 },
  { url: 'https://bsc-dataseed2.bnbchain.org', logRange: 0 },
  { url: 'https://bsc-dataseed3.bnbchain.org', logRange: 0 },
  { url: 'https://bsc-dataseed4.bnbchain.org', logRange: 0 },
  { url: 'https://bsc-dataseed1.defibit.io', logRange: 0 },
  { url: 'https://bsc-dataseed2.defibit.io', logRange: 0 },
  { url: 'https://bsc-dataseed1.ninicoin.io', logRange: 0 },
  { url: 'https://bsc-dataseed2.ninicoin.io', logRange: 0 },
  { url: 'https://bsc-mainnet.public.blastapi.io', logRange: 0, archiveOnly: true },  // free archive eth_call (historical/backtest only)
];
if (process.env.BSC_RPC_PRIVATE) ENDPOINTS.push({ url: process.env.BSC_RPC_PRIVATE, logRange: 5000, priv: true });
export const WSS = [...(process.env.BSC_WSS_PRIVATE ? [process.env.BSC_WSS_PRIVATE] : []), 'wss://bsc-rpc.publicnode.com', 'wss://bsc.publicnode.com'];
const st = ENDPOINTS.map((e, i) => ({ ...e, i, until: 0, fails: 0, ok: 0, err: 0, lat: 0, range0: e.logRange, lastErr: null }));
let rr = 0; let id = 1;
const hostOf = (e) => e.priv ? 'private-rpc' : new URL(e.url).host;
export const stats = () => st.map((e) => ({ url: e.priv ? 'private-rpc' : e.url, ok: e.ok, err: e.err, slowOk: e.slowOk || 0, cooling: e.until > Date.now(), ms: Math.round(e.lat), lastDt: e.lastDt || 0, logRange: e.logRange, lastErr: e.lastErr }));
// error classes: lag (node behind head / bad range for its head) -> retry elsewhere quickly; range -> shrink that node's logRange;
// filter (too many addresses/topics) -> try another node; rate/quota -> exponential cooldown
const classify = (m) => ({
  lag: /beyond current head|invalid block range|header not found|unknown block|block not found/i.test(m),
  filter: /maximum of \d+ addresses|max addresses|topics per search|too many addresses/i.test(m),
  range: /range must not exceed|max results|block range|range too (large|wide)|query returned more than|response size/i.test(m) && !/beyond current head|invalid block range/i.test(m),
  rate: /limit|rate|too many|exceed|usage|quota|upgrade|plan|timeout|aborted|HTTP/i.test(m),
});
// AbortController alone did not bound hung public nodes (28–150s *successful* EWMA overnight).
// Every attempt is Promise.race'd against a hard timer (survives ignored abort / stalled body). Budget applies to try 1 too.
export const POST_MS = { eth_getLogs: 4000, default: 2500 };
export const CALL_BUDGET_MS = { eth_getLogs: 8000, default: 6000 };
export const SLOW_MS = 2000;            // 48.club ~2.1s must quarantine when a faster node exists
export const SLOW_QUARANTINE_MS = 15e3;
export const PINNED_HOSTS = ['bsc-rpc.publicnode.com', 'bsc.publicnode.com'];
export const GETLOGS_DEADLINE_MS = 6000;
export const GETLOGS_PAR = 4;
const isPinned = (e) => PINNED_HOSTS.includes(hostOf(e));
const logNodes = () => st.filter((e) => e.logRange > 0 && !e.priv && !e.archiveOnly);
export function __testSetUntil(msFromNow) { const u = Date.now() + msFromNow; for (const e of st) e.until = u; }
function canCool(e) {
  const now = Date.now();
  // never cool the last idle pinned getLogs node — otherwise the pool throws "no rpc available"
  if (isPinned(e) && !logNodes().some((x) => x.i !== e.i && isPinned(x) && x.until <= now)) return false;
  return true;
}
function setCool(e, ms, reason) {
  if (!canCool(e)) { e.lastErr = `${hostOf(e)}: ${reason} (kept as fallback)`; return; }
  e.until = Date.now() + ms;
}
const abortErr = () => Object.assign(new Error('timeout'), { rate: true, name: 'AbortError' });
// Orphaned fetches after Promise.race must not JSON.parse a huge body and block the event loop
// .
async function readBody(r, ac, maxBytes) {
  if (r.body && typeof r.body.getReader === 'function') {
    const reader = r.body.getReader();
    const chunks = []; let n = 0;
    try {
      for (;;) {
        if (ac.signal.aborted) throw abortErr();
        const { done, value } = await reader.read();
        if (done) break;
        n += value?.byteLength || value?.length || 0;
        if (n > maxBytes) throw abortErr();
        chunks.push(value);
      }
    } catch (e) { try { await reader.cancel(); } catch {} throw e; }
    return Buffer.concat(chunks.map((u) => Buffer.from(u))).toString('utf8');
  }
  const txt = await r.text();
  if (ac.signal.aborted || (txt && txt.length > maxBytes)) throw abortErr();
  return txt;
}
async function post(e, method, params, maxMs) {
  const t = Date.now();
  const cap = POST_MS[method] || POST_MS.default;
  const ms = Math.max(200, Math.min(cap, maxMs ?? cap));
  const ac = new AbortController();
  let timer;
  const hard = new Promise((_, rej) => { timer = setTimeout(() => { try { ac.abort(); } catch {} rej(abortErr()); }, ms); });
  const work = (async () => {
    const r = await fetch(e.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }), signal: ac.signal });
    if (ac.signal.aborted) throw abortErr();
    const txt = await readBody(r, ac, 4_000_000);
    if (ac.signal.aborted) throw abortErr();
    let j; try { j = JSON.parse(txt); } catch { throw Object.assign(new Error('HTTP ' + r.status + ' ' + txt.slice(0, 60)), { rate: true }); }
    if (j.error) { const m = String(j.error.message || j.error); throw Object.assign(new Error(m), classify(m)); }
    return j.result;
  })();
  work.catch(() => {});   // orphan after race must not become an unhandled rejection
  try {
    const result = await Promise.race([work, hard]);
    const dt = Date.now() - t;
    if (dt > ms) throw abortErr();
    return { result, dt };
  } catch (err) {
    if (err?.name === 'AbortError' || /aborted|timeout|This operation was aborted/i.test(String(err?.message || err))) throw abortErr();
    throw err;
  } finally { clearTimeout(timer); }
}
// call(method, params, {span}) — span = block range for eth_getLogs (picks endpoints whose logRange >= span)
export let TAG = null; export const setTag = (t) => { TAG = t; };   // historical eth_call (archive -> NodeReal only)
export async function call(method, params = [], { span = 0, tries = st.length + 2, budgetMs } = {}) {
  let last; const hist = TAG && method === 'eth_call' && params[1] === 'latest'; if (hist) params = [params[0], TAG];
  const nAddr = method === 'eth_getLogs' && Array.isArray(params[0]?.address) ? params[0].address.length : 1;
  const tried = new Set();
  const t0 = Date.now();
  const budget = budgetMs ?? (CALL_BUDGET_MS[method] || CALL_BUDGET_MS.default);
  for (let i = 0; i < tries; i++) {
    const remain = budget - (Date.now() - t0);
    if (remain < 200) break;
    const now = Date.now();
    const able = (e) => (method !== 'eth_getLogs' || (e.logRange >= span && e.logRange > 0 && (!e.maxAddr || nAddr <= e.maxAddr)));
    let cand = st.filter((e) => e.until <= now && able(e));
    let pub = hist ? cand.filter((e) => e.archiveOnly) : cand.filter((e) => !e.priv && !e.archiveOnly);
    const pv = cand.find((e) => e.priv && privOk(method));
    if (!pub.length && !pv) {
      const ableAll = st.filter((e) => able(e) && !e.priv && (hist ? e.archiveOnly : !e.archiveOnly));
      const pinned = ableAll.filter(isPinned).sort((a, b) => (a.lat || 1e9) - (b.lat || 1e9) || a.until - b.until);
      const cool = ableAll.sort((a, b) => a.until - b.until);
      // if a pinned publicnode can serve this span, use it immediately even while "cooling"
      if (pinned.length) pub = [pinned[0]];
      else if (!cool.length) throw last || new Error(`no rpc can serve ${method} span ${span} addrs ${nAddr}`);
      else {
        const wait = Math.min(1500, Math.max(150, cool[0].until - now));
        if (Date.now() - t0 + wait >= budget) pub = [cool[0]];   // still try; never idle-out into "no rpc available"
        else { await new Promise((r) => setTimeout(r, wait)); pub = [cool[0]]; }
      }
    }
    const fresh = pub.filter((e) => !tried.has(e.i)); const pool0 = fresh.length ? fresh : pub;
    const quick = pool0.filter((e) => !e.lat || e.lat < SLOW_MS);
    const pool = quick.length ? quick : pool0;
    const fast = pool.slice().sort((x, y) => (x.lat || 150 + x.i * 10) - (y.lat || 150 + x.i * 10)).slice(0, 3);
    const e = fast.length ? fast[(rr++) % fast.length] : pv; if (!e) { last = last || new Error('no rpc available'); continue; }
    if (e.priv) privSpend(method); tried.add(e.i);
    try {
      const { result, dt } = await post(e, method, params, remain);
      e.ok++; e.fails = 0; e.lastErr = null; e.lastDt = dt;
      e.lat = e.lat ? e.lat * 0.8 + dt * 0.2 : dt;
      if (dt >= SLOW_MS) { e.slowOk = (e.slowOk || 0) + 1; e.lastErr = `${hostOf(e)}: slow ${dt}ms (quarantine)`; setCool(e, SLOW_QUARANTINE_MS, e.lastErr); }
      return result;
    } catch (err) {
      last = err; e.err++; e.lastErr = `${hostOf(e)}: ${String(err.message).slice(0, 80)}`; e.lastDt = Date.now() - now;
      if (/revert|execution reverted|invalid opcode/i.test(err.message)) throw err;
      if (err.lag) { setCool(e, 1500, e.lastErr); continue; }
      if (err.filter && method === 'eth_getLogs') { e.maxAddr = Math.max(1, Math.min(e.maxAddr || 99, nAddr - 1)); continue; }
      if (err.range && method === 'eth_getLogs') {
        const floor = isPinned(e) ? 200 : 25;   // keep publicnode able to serve catch-up chunks
        e.logRange = Math.max(floor, Math.min(e.logRange, span) >> 1);
        setCool(e, 5e3, e.lastErr); continue;
      }
      e.fails++; setCool(e, Math.min(8e3, 1000 * 2 ** Math.min(e.fails, 3)), e.lastErr);
    }
  }
  throw last || new Error('no rpc available');
}
// slowly restore shrunk getLogs ranges (a node can recover from a transient size limit)
setInterval(() => { for (const e of st) if (e.logRange < e.range0) e.logRange = Math.min(e.range0, e.logRange * 2); }, 10 * 60e3).unref?.();
export async function ethCall(to, data) { return call('eth_call', [{ to, data }, 'latest']); }
export async function read(to, iface, fn, args = []) { const r = await ethCall(to, iface.encodeFunctionData(fn, args)); const d = iface.decodeFunctionResult(fn, r); return d.length === 1 ? d[0] : d; }
// getLogs over [from,to] split into chunks the pool can serve; address arrays > 10 are split (publicnode limit)
async function mapPool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) { const j = i++; if (j >= items.length) return; out[j] = await fn(items[j], j); }
  }));
  return out;
}
// deadline is an absolute Date.now() timestamp (optional); recursive splits share it so a 600-block catch-up cannot run for minutes
export async function getLogs(filter, from, to, chunk = 2000, deadline) {
  const dl = deadline ?? (Date.now() + GETLOGS_DEADLINE_MS);
  const sortLogs = (a) => a.flat().sort((x, y) => parseInt(x.blockNumber, 16) - parseInt(y.blockNumber, 16) || parseInt(x.logIndex, 16) - parseInt(y.logIndex, 16));
  const remain = () => dl - Date.now();
  if (remain() < 200) throw Object.assign(new Error('timeout'), { rate: true, name: 'AbortError' });
  if (Array.isArray(filter.address) && filter.address.length > 10) {
    const parts = []; for (let i = 0; i < filter.address.length; i += 10) parts.push(filter.address.slice(i, i + 10));
    const res = await mapPool(parts, GETLOGS_PAR, (a) => getLogs({ ...filter, address: a }, from, to, chunk, dl));
    return sortLogs(res);
  }
  const ranges = [];
  for (let a = from; a <= to; a += chunk) ranges.push([a, Math.min(a + chunk - 1, to)]);
  const parts = await mapPool(ranges, GETLOGS_PAR, async ([a, b]) => {
    const budgetMs = remain();
    if (budgetMs < 200) throw Object.assign(new Error('timeout'), { rate: true, name: 'AbortError' });
    try { return await call('eth_getLogs', [{ ...filter, fromBlock: ethers.toQuantity(a), toBlock: ethers.toQuantity(b) }], { span: b - a + 1, budgetMs }); }
    catch (e) {
      if (chunk > 25 && remain() >= 200 && /max results|exceed|range|no rpc can serve/i.test(e.message) && !/beyond current head/i.test(e.message))
        return getLogs(filter, a, b, Math.max(25, chunk >> 2), dl);
      throw e;
    }
  });
  return sortLogs(parts);
}
