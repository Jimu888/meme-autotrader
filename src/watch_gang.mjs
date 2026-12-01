#!/usr/bin/env node
// watch_gang — no-LLM, event-driven daemon for launchpad inner pools (platform plugins in ./platforms; gang.fun live).
// Rules , wallet from watch_config.json:
//  * progress >= 50% -> buy 50U of BNB on the curve; >= 80% -> another 50U. Once per tier per token; only confirmed fills count.
//  * inner buy fails -> retry the inner buy (max 2 retries); if still unfilled (and not a no-retry error), then a 20U PancakeSwap buy (max once/token, no TP). Sequential to avoid nonce races with the inner retry.
// * after graduation, tiered TP per entry tier : 50% tier 3x->sell 50%, 5x->85% of rest; 80% tier 2x->50%, 5x->85% of rest
//    (cfg.take_profit.tiers, each step once, exact approval). Pancake-fallback positions have no TP.
// * post-graduation stops : no TP step yet -> grad+30min sell 50%, grad+24h sell 90% of rest; fallback buys too.
//  * keep >= 0.02 BNB; PTAH blocked; KILL file stops all trading. Fills/errors -> trades.jsonl, alerts -> alerts.jsonl.
// Flags: --dry (ft --dry / baw preview only; separate *.dry files)
import { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { execFile } from 'node:child_process';
import WebSocket from 'ws';
import * as L from './lib.mjs';
import * as FP from './fastpath.mjs';
import { ensureBnbWithGang } from './gang_bnb_topup.mjs';
import { decideRoute, impactFromSpot } from './route_guard.mjs';
import { getLegacy, statusLine, GANG_DIR } from './unified/loader.mjs';
const { ethers, erc20, read } = L;

const CODE = new URL('.', import.meta.url).pathname;   // code folder (ft.mjs)
const DIR = GANG_DIR;                                  // runtime data folder (data/gang/)
const DRY = process.argv.includes('--dry');
const sfx = DRY ? '.dry' : '';
const CFG_ARG = DRY ? process.argv.find((v) => v.startsWith('--config='))?.slice(9) : null;   // dry-only alternate config
const F = { cfg: CFG_ARG || DIR + 'watch_config.json', state: DIR + `watch_state${sfx}.json`, status: DIR + `watch_status${sfx}.json`, alerts: DIR + `alerts${sfx}.jsonl`, trades: DIR + `trades${sfx}.jsonl` };
const ts = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
const log = (...a) => console.log(ts(), ...a);
function readCfg() {
  if (CFG_ARG) return JSON.parse(readFileSync(F.cfg, 'utf8'));
  return getLegacy('watch_gang') || JSON.parse(readFileSync(F.cfg, 'utf8'));
}
let cfg = readCfg();
log('unified', statusLine('watch_gang'));
setInterval(() => { try { const next = readCfg(); if (JSON.stringify(next) !== JSON.stringify(cfg)) log('unified config reloaded', statusLine('watch_gang')); cfg = next; } catch (e) { log('config 读取失败，沿用旧配置', e.message); } }, 10_000);
const W = L.WALLETS.main;
const baw = L.makeBaw(W);

const PLATFORMS = [];
const PLAT_ARG = process.argv.find((v) => v.startsWith('--platforms='))?.slice(12).split(',');
for (const name of PLAT_ARG || cfg.platforms || ['gang']) PLATFORMS.push((await import(`./platforms/${name}.mjs`)).default);
const byAddr = new Map(); for (const p of PLATFORMS) for (const a of p.logAddresses) byAddr.set(a, p);
const ADDRS = [...byAddr.keys()];
const platOf = (x) => PLATFORMS.find((p) => p.name === (x?.platform || 'gang')) || PLATFORMS[0];
// position balance: ERC20 balance, or (Flap, before graduation) curve shares + any claimed tokens
const holdBal = (a, x) => { const p = platOf(x); return p.balanceOf ? p.balanceOf(a, x, W.address) : read(a, erc20, 'balanceOf', [W.address]); };

let state = { alerts: {}, positions: {}, fallback: {}, created: {}, lastBlock: 0 };
try { state = { ...state, ...JSON.parse(readFileSync(F.state, 'utf8')) }; state.fallback ||= {}; state.created ||= {}; } catch {}
function saveState() { writeFileSync(F.state + '.tmp', JSON.stringify(state, null, 1)); renameSync(F.state + '.tmp', F.state); }
let saveT = null; const saveStateSoon = () => { if (!saveT) saveT = setTimeout(() => { saveT = null; saveState(); }, 1000); };
const jl = (f, o) => appendFileSync(f, JSON.stringify({ ts: ts(), ...o }) + '\n');
const stats = { started: ts(), pid: process.pid, dry: DRY, platforms: PLATFORMS.map((p) => p.name), wsUrl: null, wsConnected: false, wsEvents: 0, backfillEvents: 0, lastEventAt: null, apiOkAt: null, apiErr: null, curveReads: 0, alerts: 0, buys: 0, fallbackBuys: 0, sells: 0, errors: 0 };

// ---------------- caches (keep the hot path free of slow reads) ----------------
const cache = { bnbUsd: 0, bnb: 0n, gangPerBnb: 0n, gang: 0n, gangAllow: 0n };
async function refreshCache() { try {
  const gb = cfg.gang_buffer;
  const [p, b, gp, g, ga] = await Promise.all([L.bnbUsd(), L.bnbBal(W.address), read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [10n ** 18n, [L.WBNB, L.GANG]]).then((o) => o[1]).catch(() => cache.gangPerBnb), read(L.GANG, erc20, 'balanceOf', [W.address]).catch(() => cache.gang), gb?.enabled ? read(L.GANG, erc20, 'allowance', [W.address, gb.pad]).catch(() => cache.gangAllow) : 0n]);
  cache.bnbUsd = p; cache.bnb = b; cache.gangPerBnb = gp; cache.gang = g; cache.gangAllow = ga; cache.at = Date.now(); } catch (e) { log('缓存刷新失败', e.message); } }
// Binance risk lock: while a tx waits for App confirmation the wallet is LOCKED; don't burn tiers during a lock
cache.locked = false;
async function refreshLock() { try { const r = await baw(['wallet', 'tx-lock', '--binanceChainId', '56'], 20_000); cache.locked = r?.status === 'LOCKED'; } catch {} }
const usdToBnb = (u) => ethers.parseEther((u / cache.bnbUsd).toFixed(8));

const tokens = new Map();   // token -> { platform, venue, pad, quote, quoteSymbol, symbol, progress, graduated, holders, volume24h, createdAt, fb }
const pending = new Map();  // token -> hint (refresh in flight / queued)
const inflight = new Set();
function upsert(addr, fields, platform) {
  const a = addr.toLowerCase(); const x = tokens.get(a) || { platform: platform.name };
  const wasGrad = x.graduated; const { apiProgress, ...rest } = fields; Object.assign(x, rest); noteGrad(a, x, wasGrad);
  if (fields.createdAt && !state.created[a]) state.created[a] = Number(fields.createdAt);
  if (x.progressSrc !== 'chain' && apiProgress != null) x.progress = apiProgress;
  tokens.set(a, x); onProgress(a);
}

// ---------------- WebSocket logs (failover across nodes) ----------------
let wsIdx = 0, ws = null; const wsBad = new Map();   // url -> skip until (rate-limited nodes)
function connectWs() {
  let url = L.WSS[wsIdx++ % L.WSS.length]; for (let i = 0; i < L.WSS.length && (wsBad.get(url) || 0) > Date.now(); i++) url = L.WSS[wsIdx++ % L.WSS.length]; stats.wsUrl = url;
  let sock; try { sock = new WebSocket(url, { handshakeTimeout: 8000 }); } catch (e) { log('ws 创建失败', e.message); return setTimeout(connectWs, 2000); }
  ws = sock; let alive = true; let lastHead = Date.now();
  // liveness: pong alone is not enough (publicnode subscriptions can go silent while still answering pings) -> also watch newHeads (~0.45s blocks)
  const ping = setInterval(() => { if (Date.now() - lastHead > 12_000) { log(`ws ${Math.round((Date.now() - lastHead) / 1000)}s 没收到新区块，重连并补扫`); sock.terminate(); backfill(); return; } if (!alive) { log('ws 心跳超时'); sock.terminate(); return; } alive = false; try { sock.ping(); } catch {} }, 4_000);
  sock.on('open', () => { stats.wsConnected = true; lastHead = Date.now(); log('ws 已连接', url); sock.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['logs', { address: ADDRS }] })); sock.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_subscribe', params: ['newHeads'] })); });
  sock.on('message', (buf) => { alive = true; let m; try { m = JSON.parse(buf); } catch { return; } if ((m.id === 1 || m.id === 2) && m.error) { log('订阅失败', JSON.stringify(m.error)); wsBad.set(url, Date.now() + 600_000); sock.terminate(); } const r = m.params?.result; if (r?.topics) { stats.wsEvents++; onLog(r, 'ws'); } else if (r?.parentHash) { lastHead = Date.now(); stats.lastHeadAt = ts(); } });
  sock.on('pong', () => { alive = true; });
  sock.on('error', (e) => log('ws error', url, e.message));
  sock.on('close', () => { stats.wsConnected = false; clearInterval(ping); if (ws === sock) { log('ws 断开，2s 后切换节点'); setTimeout(connectWs, 2000); } });
}
function onLog(lg, src) {
  stats.lastEventAt = ts();
  const bn = Number(lg.blockNumber); if (bn > state.lastBlock) state.lastBlock = bn;
  const p = byAddr.get(lg.address.toLowerCase()); if (!p) return;
  const ev = p.parseLog(lg); if (!ev) return;
  const x = tokens.get(ev.token) || { platform: p.name, venue: ev.venue, pad: ev.pad };
  if (ev.isCreate && !state.created[ev.token]) { state.created[ev.token] = src === 'ws' ? Math.floor(Date.now() / 1000) : null; if (state.created[ev.token] == null) { delete state.created[ev.token]; L.rpc((pr) => pr.getBlock(Number(lg.blockNumber))).then((bk) => { if (bk) state.created[ev.token] = bk.timestamp; }).catch(() => {}); } }
  x.lastEventMs = Date.now();
  tokens.set(ev.token, x);
  if (ev.isGrad && !x.gradTs) {   // graduation event: time it (ws = now, backfill = block time) so the 20U Pancake rule can judge recency
    if (src === 'ws') { x.gradTs = Math.floor(Date.now() / 1000); maybeGradFallback(ev.token); }
    else L.rpc((pr) => pr.getBlock(Number(lg.blockNumber))).then((bk) => { if (bk && !x.gradTs) { x.gradTs = bk.timestamp; maybeGradFallback(ev.token); } }).catch(() => {});
  }
  if (ev.progress != null && src === 'ws') { x.progress = ev.progress; x.progressSrc = 'chain'; onProgress(ev.token); }   // instant, no RPC
  refreshToken(ev.token, p);   // confirm with a curve read (graduated flag / quote / pad)
}
async function refreshToken(a, p) {
  if (inflight.has(a)) { pending.set(a, p); return; }
  inflight.add(a);
  try {
    const x = tokens.get(a); stats.curveReads++;
    const c = await p.readCurve(a, x); if (!c) return;
    const wasGrad = x.graduated; Object.assign(x, c, { progressSrc: 'chain' }); noteGrad(a, x, wasGrad);
    if (c.createdAt && !state.created[a]) state.created[a] = Number(c.createdAt);
    if (!x.symbol) x.symbol = await read(a, erc20, 'symbol').catch(() => '?');
    if (!x.quoteSymbol) x.quoteSymbol = c.quote?.toLowerCase() === L.WBNB.toLowerCase() ? 'BNB' : await read(c.quote, erc20, 'symbol').catch(() => '?');
    onProgress(a);
  } catch (e) { log('curve 读取失败', a, e.message); }
  finally { inflight.delete(a); if (pending.has(a)) { const q = pending.get(a); pending.delete(a); refreshToken(a, q); } }
}
async function backfill() {
  try {
    const head = await L.rpc((pr) => pr.getBlockNumber());
    let from = state.lastBlock ? state.lastBlock + 1 : head - 100; if (head - from > 6000) from = head - 6000;
    await L.getLogsChunked({ address: ADDRS }, from, head, 500, (b, logs) => { for (const lg of logs) { stats.backfillEvents++; onLog(lg, 'backfill'); } state.lastBlock = Math.max(state.lastBlock || 0, b); });
    state.lastBlock = Math.max(state.lastBlock, head);
  } catch (e) { log('backfill 失败', e.shortMessage || e.message); }
}
function fastPoll(p) {   // on-chain Reader discovery (Flap): no event stream, so poll every pollSec
  const run = async () => { try { await p.poll((addr, f) => upsert(addr, f, p)); stats.apiOkAt = ts(); (stats.pollOk ||= {})[p.name] = ts(); } catch (e) { stats.apiErr = `${p.name}: ${e.message}`; log('轮询失败', p.name, e.shortMessage || e.message); } setTimeout(run, p.pollSec * 1000); };
  return run();
}
async function pollApis() {
  for (const p of PLATFORMS) {
    if (p.pollSec) continue;   // fast-polled platforms have their own loop
    try { await p.poll((addr, f) => upsert(addr, f, p)); stats.apiOkAt = ts(); stats.apiErr = null; }
    catch (e) { stats.apiErr = `${p.name}: ${e.message}`; log('API 失败', p.name, e.message); }
  }
}

// ---------------- alerts + triggers ----------------
const killed = () => existsSync(cfg.kill_file);
// weekly_snipe hook (2026-11-11): tokens owned by the weekly-launch branch are skipped here (no double buy / TP)
const WEEKLY_SKIP = DIR + 'skip_tokens.json';   // optional: {"tokens":["0x…"]} tokens this watcher must never touch
 let wkSkip = { at: 0, set: new Set() };
const weeklySkip = (a) => { if (Date.now() - wkSkip.at > 2000) { let set = wkSkip.set; try { set = new Set((JSON.parse(readFileSync(WEEKLY_SKIP, 'utf8')).tokens || []).map((t) => String(t).toLowerCase())); } catch {} wkSkip = { at: Date.now(), set }; } return wkSkip.set.has(a); };
const blocked = (a) => L.BLOCKED.has(a) || (cfg.auto_trade.skip_tokens || []).map((s) => s.toLowerCase()).includes(a) || weeklySkip(a);
function onProgress(a) {
  const x = tokens.get(a); if (!x || x.graduated || x.progress == null) return;
  const done = (state.alerts[a] ||= []);
  for (const lv of cfg.alert_levels) if (x.progress >= lv && !done.includes(lv)) {
    done.push(lv); stats.alerts++;
    const al = { token: a, symbol: x.symbol, platform: x.platform, venue: x.venue, quote: x.quoteSymbol, level: lv, progress: x.progress, holders: x.holders, volume24h: x.volume24h, volume24hUsd: x.volume24hUsd, ageMin: x.createdAt ? Math.round((Date.now() / 1000 - x.createdAt) / 60) : null };
    jl(F.alerts, al); log('ALERT', JSON.stringify(al));
  }
  if (x.progress >= 50 && !x.fb) prebuildFallback(a, x);
  saveStateSoon();
  maybeBuy(a);
}
// pre-built PancakeSwap 20U fallback: candidate paths + value fixed in advance; only minOut is filled in at fire time
function prebuildFallback(a, x) {
  const q = x.quote && x.quote.toLowerCase() !== L.WBNB.toLowerCase() ? ethers.getAddress(x.quote) : null;
  const tk = ethers.getAddress(a);
  x.fb = { paths: q ? [[L.WBNB, q, tk], [L.WBNB, L.USDT, q, tk], [L.WBNB, tk]] : [[L.WBNB, tk]] };
}

// ---------------- graduation without our inner fill -> 20U PancakeSwap buy right after launch ----------------
// Fires when a token graduates and we hold no inner-curve fill (missed because it filled too fast, buy failed, wallet locked, or
// the box/daemon stalled). Recency guard: graduation must be seen live / timed within fallback.max_after_grad_sec (default 600s),
// so a restart's backfill or an API listing of long-graduated tokens never buys stale launches.
function noteGrad(a, x, wasGrad) {
  if (!x.graduated) { x.openSeenMs = Date.now(); return; }
  if (wasGrad === false && !x.gradTs && x.openSeenMs) x.gradTs = Math.floor(x.openSeenMs / 1000);   // last seen still on the curve -> graduated since then
  if (!wasGrad) maybeGradFallback(a);
}
function maybeGradFallback(a) {
  const fbc = cfg.fallback; const x = tokens.get(a);
  if (!fbc?.enabled || fbc.on_graduation === false || !x?.graduated || !x.gradTs) return;
  if (state.positions[a]?.buys?.length) return;   // we got inner fills -> normal TP rules, no fallback
  const f = state.fallback[a]; if (f && f.status !== 'armed') return;
  const age = Date.now() / 1000 - x.gradTs; const maxAge = fbc.max_after_grad_sec ?? 600;
  if (age > maxAge) { if (!x.gradOldLogged) { x.gradOldLogged = true; log(`已毕业但超过 ${maxAge}s 才发现，不追 ${x.symbol || a}`); } return; }
  log(`⚡ ${x.symbol || a} 已毕业且我们内盘没买到（毕业 ${Math.round(age)}s 前）→ Pancake ${fbc.pancake_usdt}U`);
  firePancake(a, f?.reason ? `${f.reason}；已毕业` : '内盘没买到就毕业了（极速发射/漏单），发射后立即买入');
}
// stall detector: if the box/process was paused, timers and the ws go silent -> log it and catch up at once
let tickMs = Date.now();
setInterval(() => { const gap = Date.now() - tickMs; tickMs = Date.now(); if (gap > 5000) { stats.stalls = (stats.stalls || 0) + 1; stats.lastStall = `${ts()} ${Math.round(gap / 1000)}s`; log(`⚠ 进程暂停/卡顿 ${Math.round(gap / 1000)}s，立即重连 ws 并补扫`); jl(F.trades, { type: 'stall', sec: Math.round(gap / 1000) }); try { ws?.terminate(); } catch {} backfill(); } }, 1000);

const queue = []; let busy = false; const queued = new Set();
function enqueue(key, job) { if (queued.has(key)) return; queued.add(key); queue.push({ key, job }); pump(); }
async function pump() { if (busy) return; const it = queue.shift(); if (!it) return; busy = true; try { await it.job(); } catch (e) { stats.errors++; log('任务异常', it.key, e.message); jl(F.trades, { type: 'error', key: it.key, error: e.message }); } finally { queued.delete(it.key); busy = false; pump(); } }

// age: from API createdAt / create event (cached in state.created). Unknown age = not in the platform's full token list at the
// last successful poll and no create event seen -> it was created after that poll, i.e. brand new.
function tooOld(a) {
  const c = state.created[a]; const h = cfg.max_token_age_hours ?? 12;
  if (c) return Date.now() / 1000 - c > h * 3600;
  return false;
}
function maybeBuy(a) {
  const at = cfg.auto_trade; if (!at?.enabled || killed() || blocked(a)) return;
  const x = tokens.get(a); if (!x || x.graduated || !(x.progress < at.max_progress)) return;
  if (state.positions[a]?.closed) return;
  if (tooOld(a)) { if (x.progress >= 50 && !x.oldLogged) { x.oldLogged = true; jl(F.trades, { type: 'skip', token: a, symbol: x.symbol, progress: x.progress, reason: `代币已创建超过 ${cfg.max_token_age_hours ?? 12} 小时仍未毕业，不买`, createdAt: state.created[a] }); } return; }
  if (at.allowed_quotes !== 'all' && !at.allowed_quotes.includes(x.quoteSymbol)) return;
  const crossed = at.buy_levels.filter((b) => x.progress >= b.level); if (!crossed.length) return;
  const pos = (state.positions[a] ||= { symbol: x.symbol, platform: x.platform, venue: x.venue, quote: x.quote, buys: [], costBnb: '0', levelsDone: [] });
  let todo = crossed.filter((b) => !pos.levelsDone.includes(b.level));
  if (at.only_highest_crossed_level && todo.length) {
    const hi = crossed.at(-1);
    for (const b of crossed) if (b.level < hi.level && !pos.levelsDone.includes(b.level)) { pos.levelsDone.push(b.level); jl(F.trades, { type: 'skip', token: a, symbol: x.symbol, level: b.level, reason: `发现时已到 ${x.progress}%（≥${hi.level}%），只买最高档` }); }
    todo = pos.levelsDone.includes(hi.level) ? [] : [hi];
  }
  for (const b of todo) { pos.levelsDone.push(b.level); x.trigMs ||= {}; x.trigMs[b.level] = Date.now(); enqueue(`buy:${a}:${b.level}`, () => doBuy(a, b)); }   // levelsDone set now = never fire twice
}
// gang V3 trial : V3 curve tokens buy cfg.v3_trial.buy_usdt per tier / fallback_usdt, entries only until cfg.v3_trial.until
const isV3 = (a) => { const x = tokens.get(String(a).toLowerCase()); return !!x && (L.isGangV3Pad(x.pad) || x.venue === 'gang-v3'); };
const v3Open = () => { const t = cfg.v3_trial; return !!t?.enabled && !existsSync(DIR + 'V3_KILL') && (!t.until || Date.now() < new Date(t.until.replace(' ', 'T') + '+08:00').getTime()); };   // V3_KILL = gang_fair loss kill switch 
function runFt(args, timeout = 300_000) {
  if (args[0] === 'sell' && isV3(args[1]) && !args.includes('--gas')) args = [...args, '--gas', String(cfg.v3_trial?.sell_gas ?? 800000)];   // taxed V3 pool sells need ~700k gas
  { const x = tokens.get(String(args[1] || '').toLowerCase()); if ((args[0] === 'buy' || args[0] === 'sell') && x?.pad && x.platform === 'gang' && !args.includes('--pad')) args = [...args, '--pad', x.pad]; }   // try the token's own launchpad first
  return new Promise((res) => {
    const t = Date.now();
    execFile(process.execPath, [CODE + 'ft.mjs', ...args, '--wallet', cfg.wallet, '--json', ...(DRY ? ['--dry'] : [])], { timeout, maxBuffer: 4 << 20, env: { ...process.env, HOME: W.home || process.env.HOME } }, (err, out, se) => {
      let j = null; try { j = JSON.parse(String(out).trim().split('\n').at(-1)); } catch {}
      const stages = String(se).split('\n').filter((l) => /^\s+\[/.test(l)).map((l) => l.trim());
      res({ ok: !err, json: j, out: String(out), stages, ms: Date.now() - t, err: String(se).split('\n').filter((l) => l.startsWith('✗')).join(' ') || err?.message });
    });
  });
}
const NO_RETRY = /BNB 不够|余额不足|黑名单|PTAH|1% 持仓上限|计价币不是 BNB|买不到报价币|Unsupported token pair|已毕业|单钱包持仓上限|wallet cap|发射中|NO_SHARES/;
async function doBuy(a, b) {
  const at = cfg.auto_trade; const x = tokens.get(a); const pos = state.positions[a];
  if (killed()) { jl(F.trades, { type: 'skip', token: a, level: b.level, reason: 'KILL 开关' }); return; }
  if (cache.locked) { pos.levelsDone = pos.levelsDone.filter((l) => l !== b.level); log(`钱包被币安风控锁定（等 App 确认），暂不买 ${x.symbol} ${b.level}%，解锁后重新触发`); jl(F.trades, { type: 'skip', token: a, symbol: x.symbol, level: b.level, reason: '钱包锁定中（等币安 App 确认），解锁后会重新触发' }); return; }
  if (!cache.bnbUsd) await refreshCache();
  if (!isV3(a) && existsSync(DIR + 'V2_KILL')) { jl(F.trades, { type: 'skip', venue: x.venue, token: a, symbol: x.symbol, level: b.level, reason: 'V2/Flap 亏损熔断（V2_KILL），不开新仓' }); saveState(); return; }
  if (isV3(a) && !v3Open()) { jl(F.trades, { type: 'skip', venue: 'gang-v3', token: a, symbol: x.symbol, level: b.level, reason: 'V3 新仓已停（亏损熔断或停用），只管已有仓位' }); saveState(); return; }
  const usdtEff = isV3(a) ? (cfg.v3_trial.buy_usdt_by_level?.[String(b.level)] ?? cfg.v3_trial.buy_usdt) : b.usdt;   // V3 80% tier 20U
  const value = usdToBnb(usdtEff);
  const reserve = ethers.parseEther(String(at.gas_reserve_bnb));
  if (cache.bnb < value + reserve) await refreshCache();
  // GANG-quoted buffered buys spend GANG, not BNB; only top up the gas reserve in that case 
  const gb0 = cfg.gang_buffer;
  const gangQ = gb0?.enabled && x.quote?.toLowerCase() === L.GANG.toLowerCase() && cache.gangPerBnb > 0n;
  const needG0 = gangQ ? (value * cache.gangPerBnb) / 10n ** 18n : 0n;
  const wouldUseBuf = gangQ && ((x.pad === gb0.pad.toLowerCase() && cache.gang >= needG0 && cache.gangAllow >= needG0) || (x.pad === L.GANG_V3_PAD.toLowerCase() && cache.gang >= needG0));
  const bnbForOrder = wouldUseBuf ? 0n : value;
  if (cache.bnb < bnbForOrder + reserve) {
    const tu = await ensureBnbWithGang({
      W, walletName: cfg.wallet, needWei: bnbForOrder, reserveWei: reserve,
      fundedToken: a, fundedSymbol: x.symbol, extra: { strategy: 'watch_gang', level: b.level, venue: x.venue },
      dry: DRY, log, logTrade: (o) => jl(F.trades, o),
      stillValid: async () => {
        if (killed()) return false;
        await refreshToken(a, platOf(x)).catch(() => {});
        const y = tokens.get(a);
        return !!(y && !y.graduated && y.progress < at.max_progress && !tooOld(a));
      },
    });
    await refreshCache();
    if (!tu.ok) { jl(F.trades, { type: 'skip', token: a, symbol: x.symbol, level: b.level, reason: tu.reason || 'BNB 余额不足（含 0.02 保留）', bnb: ethers.formatEther(cache.bnb) }); log(`余额不足，跳过 ${x.symbol} ${b.level}%${tu.reason ? '（' + tu.reason + '）' : ''}`); saveState(); return; }
  }
  const bnbAmt = ethers.formatEther(value);
  const tok0 = await holdBal(a, x).catch(() => 0n);
  const retries = cfg.fallback?.inner_retries ?? 2;
  let lastBuy = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const trigLag = Date.now() - (x.trigMs?.[b.level] || Date.now());
    log(`${attempt ? `重试#${attempt} ` : ''}内盘买入 ${x.symbol} ${a} 进度 ${x.progress}% 档位 ${b.level}%：${bnbAmt} BNB (≈${usdtEff}U @ ${cache.bnbUsd.toFixed(2)})${DRY ? ' [DRY]' : ''}`);
    // GANG-quoted on the buffered pad: spend pre-approved GANG (no BNB->GANG hop, no approve in the hot path), replenish afterwards
    const gb = cfg.gang_buffer; let useBuf = null;
    let bufV3 = false;
    if (gb?.enabled && x.quote?.toLowerCase() === L.GANG.toLowerCase() && x.pad === gb.pad.toLowerCase() && cache.gangPerBnb > 0n) {
      const need = (value * cache.gangPerBnb) / 10n ** 18n;
      if (cache.gang >= need && cache.gangAllow >= need) useBuf = need;
    } else if (gb?.enabled && x.quote?.toLowerCase() === L.GANG.toLowerCase() && x.pad === L.GANG_V3_PAD.toLowerCase() && cache.gangPerBnb > 0n) {
      // V3 GANG-quoted: spend held GANG; ft does an EXACT approve of this amount to the V3 pad (preview-guarded) before the buy
      const need = (value * cache.gangPerBnb) / 10n ** 18n;
      if (cache.gang >= need) { useBuf = need; bufV3 = true; }
    }
    const r = lastBuy = useBuf ? await runFt(['buy', a, ethers.formatEther(useBuf), '--in-quote', '--slip', String(at.buy_slippage_pct), '--reserve', String(at.gas_reserve_bnb)])
                     : await runFt(['buy', a, bnbAmt, '--slip', String(at.buy_slippage_pct), '--reserve', String(at.gas_reserve_bnb)]);
    if (useBuf) { cache.gang -= useBuf; if (!bufV3) cache.gangAllow -= useBuf; }
    if (DRY) {
      const ok = /预演\/模拟通过/.test(r.out);
      jl(F.trades, { type: 'dry-buy', token: a, symbol: x.symbol, level: b.level, progress: x.progress, bnb: bnbAmt, ok, error: ok ? undefined : r.err, trigToStartMs: trigLag, ftMs: r.ms, stages: r.stages });
      if (ok || NO_RETRY.test(r.err || '')) break; else continue;
    }
    let tokGot = 0n, cost = null, hashes = [];
    if (r.ok && r.json?.ok) { tokGot = ethers.parseUnits(r.json.dToken, 18); cost = -Number(r.json.dBnb) + (useBuf ? Number(bnbAmt) : 0); hashes = r.json.hashes; }
    else { const tok1 = await holdBal(a, x).catch(() => tok0); if (tok1 > tok0) { tokGot = tok1 - tok0; cost = Number(bnbAmt); } }
    if (tokGot > 0n) {
      if (useBuf) jl(F.trades, { type: 'info', note: `用缓冲 GANG ${ethers.formatEther(useBuf)} 买入，成本按 ${bnbAmt} BNB 计` });
      pos.buys.push({ level: b.level, ts: ts(), bnb: cost, tokens: ethers.formatEther(tokGot), hashes, progress: x.progress });
      pos.costBnb = String(Number(pos.costBnb) + cost); stats.buys++;
      jl(F.trades, { type: 'buy', venue: x.venue, token: a, symbol: x.symbol, quote: x.quoteSymbol, level: b.level, progress: x.progress, attempt, bnbSpent: cost, usdt: usdtEff, bnbUsd: cache.bnbUsd, tokens: ethers.formatEther(tokGot), priceBnbPerToken: cost / Number(ethers.formatEther(tokGot)), hashes, confirmedBy: r.json?.ok ? 'ft' : 'balance-check', trigToStartMs: trigLag, ftMs: r.ms, stages: r.stages });
      log(`✓ 内盘买入成交 ${x.symbol} ${ethers.formatEther(tokGot)} 枚，花 ${cost} BNB${useBuf ? '（用预授权 GANG 缓冲）' : ''}，用时 ${r.ms}ms`);
      if (!pos.firstBuyMs) pos.firstBuyMs = Date.now();
      if (useBuf && !bufV3) enqueue('gang-buffer', () => ensureGangBuffer(bnbAmt));
      refreshCache(); saveState(); return;
    }
    stats.errors++;
    jl(F.trades, { type: 'error', side: 'buy', venue: x.venue, token: a, symbol: x.symbol, level: b.level, attempt, error: r.err, ftMs: r.ms, stages: r.stages });
    log(`✗ 内盘买入失败 ${x.symbol} 档位 ${b.level}% 第 ${attempt + 1} 次（${r.ms}ms）：${r.err}`);
    if (/App 里确认|already in progress/.test(r.err || '')) { cache.locked = true; break; }
    if (NO_RETRY.test(r.err || '')) break;
  }
  // Only after inner retries are exhausted (avoids two in-flight txs racing the same wallet nonce).
  if (!NO_RETRY.test(lastBuy?.err || '') && !cache.locked) await firePancake(a, `内盘 ${b.level}% 档买入失败`);
  refreshCache(); saveState();
}

// ---------------- PancakeSwap 20U fallback (no TP), fired in parallel, once per token ----------------
const routerI = L.iface(['function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable']);
async function firePancake(a, reason) {
  const fbc = cfg.fallback; if (cache.locked) return;
  if (!fbc?.enabled || (state.fallback[a] && state.fallback[a].status !== 'armed') || killed() || blocked(a) || state.positions[a]?.closed) return;
  if (state.positions[a]?.buys?.length && state.fallback[a]?.status === 'armed') return;
  if (tooOld(a)) { jl(F.trades, { type: 'skip', venue: 'pancake-fallback', token: a, reason: '代币创建超过 12 小时，不做兜底' }); return; }
  const x = tokens.get(a); if (!x.fb) prebuildFallback(a, x);
  const prevTries = state.fallback[a]?.tries || 0;
  const rec = state.fallback[a] = { symbol: x.symbol, reason, firedAt: ts(), status: 'firing', takeProfit: false, tries: prevTries + 1 }; saveState();
  const t0 = Date.now(); const st = []; const lap = (n) => st.push(`${n}+${Date.now() - t0}ms`);
  try {
    if (isV3(a) && !v3Open()) throw new Error('V3 新仓已停（亏损熔断），不做兜底');
    if (!isV3(a) && existsSync(DIR + 'V2_KILL')) throw new Error('V2/Flap 亏损熔断（V2_KILL），不做兜底');
    const fbUsdt = isV3(a) ? cfg.v3_trial.fallback_usdt : fbc.pancake_usdt;
    const value = usdToBnb(fbUsdt);
    const reserve = ethers.parseEther(String(cfg.auto_trade.gas_reserve_bnb));
    if (cache.bnb < value + reserve) {
      await refreshCache();
      if (cache.bnb < value + reserve) {
        const tu = await ensureBnbWithGang({
          W, walletName: cfg.wallet, needWei: value, reserveWei: reserve,
          fundedToken: a, fundedSymbol: x.symbol, extra: { strategy: 'watch_gang', venue: 'pancake-fallback' },
          dry: DRY, log, logTrade: (o) => jl(F.trades, o),
          stillValid: async () => {
            if (killed() || tooOld(a)) return false;
            if (x.graduated && x.gradTs && Date.now() / 1000 - x.gradTs > (fbc.max_after_grad_sec ?? 600)) return false;
            return true;
          },
        });
        await refreshCache();
        if (!tu.ok) throw new Error(tu.reason || 'BNB 余额不足（含 0.02 保留）');
      }
    }
    const tk = ethers.getAddress(a);
    const outs = await Promise.all(x.fb.paths.map((p) => read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [value, p]).then((o) => ({ p, out: o.at(-1) })).catch(() => null)));
    const best = outs.filter(Boolean).sort((m, n) => (n.out > m.out ? 1 : -1))[0]; lap('报价');
    if (!best) {   // no pool yet: still on the curve -> arm and fire again the moment it graduates; just graduated -> retry a few times
      Object.assign(rec, { status: 'armed', note: 'Pancake 还没有池子，毕业时自动再买' });
      if (x.graduated && rec.tries < 40) setTimeout(() => firePancake(a, reason), 3000);
      log(`Pancake 还没池子 ${x.symbol}，已挂起，毕业时立即买`); return;
    }
    const spotIn = value / 1000n > 0n ? value / 1000n : value;
    const spot = await read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [spotIn, best.p]).then((o) => o.at(-1)).catch(() => 0n);
    const impact = impactFromSpot(best.out, spot, value, spotIn);
    let thin = best.p.length === 2;
    if (thin) {
      try {
        const fac = L.iface(['function getPair(address,address) view returns (address)']);
        const pairI = L.iface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);
        const pair = await read('0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', fac, 'getPair', [tk, L.WBNB]);
        if (!pair || pair === ethers.ZeroAddress) thin = true;
        else {
          const [[r0, r1], t0] = await Promise.all([read(pair, pairI, 'getReserves'), read(pair, pairI, 'token0')]);
          const wbnb = String(t0).toLowerCase() === String(tk).toLowerCase() ? r1 : r0;
          thin = wbnb < ethers.parseEther('0.05') || value * 3n > wbnb;
        }
      } catch { thin = true; }
    }
    const guard = decideRoute({ side: 'buy', v2Out: best.out, aggOut: 0n, v2Impact: impact, v2Thin: thin });
    if (!guard.ok) throw new Error(guard.reason);
    const data = routerI.encodeFunctionData('swapExactETHForTokensSupportingFeeOnTransferTokens', [L.minOut(best.out, fbc.slippage_pct), best.p, W.address, BigInt(Math.floor(Date.now() / 1000) + 120)]);
    const tok0 = await read(tk, erc20, 'balanceOf', [W.address]).catch(() => 0n);
    const pre = await baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', W.address, '--to', L.PCS_ROUTER, '--value', value.toString(), '--inputData', data], 45_000); lap('预演');
    const sim = pre?.simulationResult?.simulationCode; if (!pre?.requestId || (sim && sim !== '000000000')) throw new Error(`预演失败 ${sim}`);
    { const g = FP.previewGate(pre); if (!g.ok && g.risk) throw new Error(g.reason); }
    if (pre.requireConfirmation) { const codes = (pre?.risks?.riskDetails || []).map((r) => r.code).filter(Boolean).join(',') || '无代码'; jl(F.trades, { type: 'error', side: 'risk-guard', alert: true, venue: 'pancake-fallback', token: a, symbol: x.symbol, error: `Pancake 兜底预演需要币安 App 确认（${codes}），已拦下不执行` }); throw new Error(`风控预警：预演需要 App 确认（${codes}），已拦下不执行`); }
    if (DRY) { Object.assign(rec, { status: 'dry-ok', bnb: ethers.formatEther(value), path: best.p, stages: st }); jl(F.trades, { type: 'dry-pancake-fallback', token: a, symbol: x.symbol, bnb: ethers.formatEther(value), path: best.p, stages: st }); return; }
    const ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 150_000); lap('广播');
    if (!ex?.txHash) throw new Error(`没有 txHash（${ex?.status}）`);
    const rc = await FP.waitFinal(ex.txHash, { W, tier: 'snipe', log: (m) => log(`Pancake 兜底 ${x.symbol}：${m}`) }); lap('上链');   // 卡单加速/取消
    if (rc.status !== 1) throw new Error(`链上失败 ${ex.txHash}`);
    const got = (await read(tk, erc20, 'balanceOf', [W.address])) - tok0;
    Object.assign(rec, { status: 'filled', bnb: Number(ethers.formatEther(value)), tokens: ethers.formatEther(got), tx: ex.txHash, path: best.p, stages: st });
    stats.fallbackBuys++;
    jl(F.trades, { type: 'buy', venue: 'pancake-fallback', ...(isV3(a) && { tag: 'gang-v3' }), takeProfit: false, token: a, symbol: x.symbol, usdt: fbUsdt, bnbSpent: Number(ethers.formatEther(value)), tokens: ethers.formatEther(got), priceBnbPerToken: Number(ethers.formatEther(value)) / Number(ethers.formatEther(got)), hashes: [ex.txHash], reason, stages: st });
    log(`✓ Pancake 20U 兜底成交 ${x.symbol} ${ex.txHash}`);
    refreshCache();
  } catch (e) {
    if (rec.status === 'armed') return;
    Object.assign(rec, { status: 'failed', error: e.message, stages: st });
    jl(F.trades, { type: DRY ? 'dry-pancake-fallback' : 'error', side: 'buy', venue: 'pancake-fallback', token: a, symbol: x.symbol, ok: false, error: e.message, stages: st });
    log(`Pancake 兜底未成交 ${x.symbol}：${e.message}`);
  } finally { saveState(); }
}

// ---------------- take-profit monitor (inner-curve fills only, after graduation) ----------------
// ---------------- GANG buffer: exact approval of the buffer amount to the main V2 pad; refill with BNB after use ----------------
async function ensureGangBuffer(replenishBnb) {
  const gb = cfg.gang_buffer; if (!gb?.enabled || killed()) return;
  if (cache.locked) { setTimeout(() => enqueue('gang-buffer', () => ensureGangBuffer(replenishBnb)), 30_000); return; }
  try {
    if (replenishBnb && gb.replenish_with_bnb) {
      const r = await runFt(['buy', L.GANG, replenishBnb, '--slip', '3', '--reserve', String(cfg.auto_trade.gas_reserve_bnb)]);
      jl(F.trades, r.ok && r.json?.ok ? { type: 'buy', venue: 'gang-buffer-refill', token: L.GANG, symbol: 'GANG', bnbSpent: -Number(r.json.dBnb), tokens: r.json.dToken, hashes: r.json.hashes, ftMs: r.ms } : { type: 'error', venue: 'gang-buffer-refill', error: r.err });
    }
    await refreshCache();
    const target = (ethers.parseEther((gb.usdt / cache.bnbUsd).toFixed(8)) * cache.gangPerBnb) / 10n ** 18n;
    if (cache.gangAllow >= (target * 9n) / 10n) return;   // still >= 90% of target
    if (cache.gang < target) { log('GANG 余额不够做缓冲'); return; }
    const r = await runFt(['approve-exact', L.GANG, ethers.formatEther(target), '--spender', gb.pad]);
    jl(F.trades, r.ok ? { type: 'approve', token: L.GANG, spender: gb.pad, amount: ethers.formatEther(target), note: 'GANG 缓冲精确授权', ftMs: r.ms, out: r.out.trim().split('\n').at(-1) } : { type: 'error', note: 'GANG 缓冲授权失败', error: r.err });
    log(r.ok ? `GANG 缓冲授权 ${ethers.formatEther(target)} → ${gb.pad}` : `GANG 缓冲授权失败 ${r.err}`);
    await refreshCache();
  } catch (e) { log('GANG 缓冲异常', e.message); }
}
// ---------------- 12h time stop: not graduated 12h after our first buy -> sell everything on the curve, quote -> BNB, never rebuy ----------------
async function timeStop(a, pos) {
  if (pos.closed || killed() || cache.locked) return;
  pos.tsAttempts = (pos.tsAttempts || 0) + 1; pos.tsLast = Date.now();
  const q = pos.quote; const isW = !q || q.toLowerCase() === L.WBNB.toLowerCase();
  const [tok0, q0, qd] = await Promise.all([holdBal(a, pos), isW ? 0n : read(q, erc20, 'balanceOf', [W.address]), isW ? 18n : read(q, erc20, 'decimals').catch(() => 18n)]);
  log(`时间止损 ${pos.symbol}：首次买入后 12 小时未毕业，全部卖出${DRY ? ' [DRY]' : ''}`);
  if (tok0 === 0n) { pos.closed = 'timestop'; pos.note = '余额为 0'; saveState(); return; }
  const r = await runFt(['sell', a, 'all', '--slip', String(cfg.time_stop.sell_slippage_pct)]);
  if (DRY) { jl(F.trades, { type: 'dry-timestop', token: a, ok: /通过/.test(r.out), error: r.err, stages: r.stages }); return; }
  const tok1 = await holdBal(a, pos).catch(() => tok0);
  if (!(tok1 < tok0)) {
    stats.errors++;
    if (/App 确认|风控预警/.test(r.err || '')) {
      pos.tsBlocked = 'requireConfirmation';
      log(`时间止损 ${pos.symbol} 被风控拦住，停止自动重试（需 App 确认或手动处理）`);
    }
    jl(F.trades, { type: 'error', side: 'sell', reason: 'timestop', token: a, symbol: pos.symbol, attempt: pos.tsAttempts, error: r.err, stages: r.stages, blocked: pos.tsBlocked || undefined });
    saveState(); return;
  }
  pos.closed = 'timestop'; stats.sells++;
  const rec = { type: 'sell', reason: 'timestop-12h', venue: pos.venue, token: a, symbol: pos.symbol, tokens: ethers.formatEther(tok0 - tok1), costBnb: Number(pos.costBnb), bnbReceived: r.json?.dBnb != null ? Number(r.json.dBnb) : null, hashes: r.json?.hashes || [], ftMs: r.ms, stages: r.stages };
  if (!isW && cfg.time_stop.convert_quote_to_bnb) {
    const got = (await read(q, erc20, 'balanceOf', [W.address])) - q0;
    rec.quoteReceived = ethers.formatUnits(got, qd);
    if (got > 0n) {
      const r2 = await runFt(['sell', q, ethers.formatUnits(got, qd), '--slip', String(cfg.time_stop.sell_slippage_pct)]);
      rec.quoteToBnb = r2.ok && r2.json?.ok ? { bnb: Number(r2.json.dBnb), hashes: r2.json.hashes } : { error: r2.err };
      if (rec.quoteToBnb.bnb != null) rec.bnbReceived = (rec.bnbReceived || 0) + rec.quoteToBnb.bnb;
    }
  }
  jl(F.trades, rec); log(`✓ 时间止损完成 ${pos.symbol}，回收 ${rec.bnbReceived} BNB`); refreshCache(); saveState();
}
// ---------------- curve drawdown stop : curve peaked >= peak_min% (e.g. our 80% tier) then fell to <= exit_at% -> sell all, quote -> BNB ----------------
async function curveStop(a, pos, prog) {
  if (pos.closed || killed() || cache.locked) return;
  const ds = cfg.curve_drawdown_stop; const slipPct = String(ds.sell_slippage_pct ?? 15);
  pos.dsAttempts = (pos.dsAttempts || 0) + 1; pos.dsLast = Date.now();
  const q = pos.quote; const isW = !q || q.toLowerCase() === L.WBNB.toLowerCase();
  const [tok0, q0, qd] = await Promise.all([holdBal(a, pos), isW ? 0n : read(q, erc20, 'balanceOf', [W.address]), isW ? 18n : read(q, erc20, 'decimals').catch(() => 18n)]);
  log(`内盘回撤止损 ${pos.symbol}：进度曾到 ${pos.peakProgress}%，现在 ${prog}%，全部卖出${DRY ? ' [DRY]' : ''}`);
  if (tok0 === 0n) { pos.closed = 'curvestop'; pos.note = '余额为 0'; saveState(); return; }
  const r = await runFt(['sell', a, 'all', '--slip', slipPct]);
  if (DRY) { jl(F.trades, { type: 'dry-curvestop', token: a, ok: /通过/.test(r.out), error: r.err, stages: r.stages }); return; }
  const tok1 = await holdBal(a, pos).catch(() => tok0);
  if (!(tok1 < tok0)) { stats.errors++; jl(F.trades, { type: 'error', side: 'sell', reason: 'curvestop', token: a, symbol: pos.symbol, attempt: pos.dsAttempts, error: r.err, stages: r.stages }); saveState(); return; }
  pos.closed = 'curvestop'; stats.sells++;
  const rec = { type: 'sell', reason: `curvestop peak ${pos.peakProgress}% -> ${prog}%`, venue: pos.venue, token: a, symbol: pos.symbol, tokens: ethers.formatEther(tok0 - tok1), costBnb: Number(pos.costBnb), bnbReceived: r.json?.dBnb != null ? Number(r.json.dBnb) : null, hashes: r.json?.hashes || [], ftMs: r.ms, stages: r.stages };
  if (!isW) {
    const got = (await read(q, erc20, 'balanceOf', [W.address])) - q0;
    rec.quoteReceived = ethers.formatUnits(got, qd);
    if (got > 0n) {
      const r2 = await runFt(['sell', q, ethers.formatUnits(got, qd), '--slip', slipPct]);
      rec.quoteToBnb = r2.ok && r2.json?.ok ? { bnb: Number(r2.json.dBnb), hashes: r2.json.hashes } : { error: r2.err };
      if (rec.quoteToBnb.bnb != null) rec.bnbReceived = (rec.bnbReceived || 0) + rec.quoteToBnb.bnb;
    }
  }
  jl(F.trades, rec); log(`✓ 内盘回撤止损完成 ${pos.symbol}，回收 ${rec.bnbReceived} BNB`); refreshCache(); saveState();
}
// ---------------- tiered take-profit : per entry tier, each step fires once ----------------
// tier 50%: 3x -> sell 50% of that tier's tokens; 5x -> sell 85% of that tier's remainder. tier 80%: 2x -> 50%; 5x -> 85% of remainder.
// Multiple = what the step's tokens would fetch now (real sell quote) / what those tokens cost (that tier's cost per token).
// Bookkeeping per buy entry: b.left (recorded units, starts = b.tokens), b.tpSteps (indices done). On-chain balance is mapped
// onto tiers pro rata (scale = innerBal / Σleft) so fees / Flap share→token claims don't break it. If a quote already clears
// several steps, they are merged into one sell (faster in a pump; same result as firing them back to back).
const TP_SCALE = DRY ? Number(process.argv.find((v) => v.startsWith('--tp-test-scale='))?.slice(16) || 1) : 1;   // dry-only: shrink thresholds to exercise the sell path
const tierSteps = (tp, level) => (tp.tiers?.[String(level)] || tp.tiers?.default || [{ multiple: tp.multiple ?? 5, sell_pct: tp.sell_pct ?? 85 }]);
function tpInit(pos) { for (const b of pos.buys) { b.left ??= b.tokens; b.tpSteps ??= []; } }
async function tpPlan(a, pos, innerBal) {
  const tp = cfg.take_profit; tpInit(pos);
  const sumLeft = pos.buys.reduce((s, b) => s + Number(b.left), 0); if (!(sumLeft > 0)) return { plan: [], info: [] };
  const scale = Number(ethers.formatEther(innerBal)) / sumLeft;
  const plan = [], info = [];
  for (const [i, b] of pos.buys.entries()) {
    const steps = tierSteps(tp, b.level); const left = Number(b.left); if (!(left > 0) || !(Number(b.tokens) > 0)) continue;
    const next = steps.findIndex((_, k) => !b.tpSteps.includes(k)); if (next < 0) continue;
    const costPerTok = Number(b.bnb) / Number(b.tokens);   // BNB per recorded token for this tier
    const s0 = steps[next]; const recAmt = left * s0.sell_pct / 100;
    const amt = ethers.parseEther((recAmt * scale).toFixed(18).replace(/(\.\d{18})\d*/, '$1'));
    if (amt <= 0n) continue;
    const q = await L.bestSellPath(a, amt, pos.quote); if (!q) continue;
    const mult = Number(ethers.formatEther(q.out)) / (recAmt * costPerTok);
    info.push({ level: b.level, step: next, mult: Number(mult.toFixed(3)), need: s0.multiple * TP_SCALE });
    if (mult < s0.multiple * TP_SCALE) continue;
    let keep = 1; const done = [];   // merge every further step this multiple already clears
    for (let k = next; k < steps.length; k++) { if (b.tpSteps.includes(k) || mult < steps[k].multiple * TP_SCALE) break; keep *= 1 - steps[k].sell_pct / 100; done.push(k); }
    plan.push({ i, level: b.level, steps: done, rec: left * (1 - keep), mult });
  }
  return { plan, info, scale };
}
async function tpLoop() {
  const tp = cfg.take_profit;
  if (tp?.enabled && !killed()) for (const [a, pos] of Object.entries(state.positions)) {
    if (pos.closed || !pos.buys?.length) continue;
    const tpSkip = pos.tpDone || Number(pos.costBnb) <= 0 || blocked(a);   // curve stop still runs for these
    try {
      const p = PLATFORMS.find((q) => q.name === (pos.platform || 'gang'));
      const c = await p.readCurve(a, tokens.get(a) || pos);
      if (c && !c.graduated) {
        const ts0 = cfg.time_stop; const first = pos.firstBuyMs || Date.parse(pos.buys[0].ts.replace(' ', 'T') + '+08:00');
        const ds = cfg.curve_drawdown_stop; const prog = Number(c.progress);
        if (Number.isFinite(prog)) { const pk = Math.max(pos.peakProgress || 0, prog, ...pos.buys.map((b) => Number(b.progress) || 0)); if (pk !== pos.peakProgress) pos.peakProgress = pk; pos.lastProgress = prog; }
        if (ds?.enabled && !pos.closed && Number.isFinite(prog) && (pos.peakProgress || 0) >= (ds.peak_min ?? 80) && prog <= (ds.exit_at ?? 40) && Date.now() - (pos.dsLast || 0) > 30_000) { if ((pos.dsAttempts || 0) >= 5 && (pos.dsAttempts % 5 === 0)) log(`⚠ 内盘回撤止损 ${pos.symbol} 已重试 ${pos.dsAttempts} 次仍未成功，继续重试`); enqueue(`curvestop:${a}`, () => curveStop(a, pos, prog)); continue; }
        if (tpSkip) continue;
        const tsBackoff = pos.tsBlocked ? 6 * 3600_000 : ((pos.tsAttempts || 0) < 5 ? 60_000 : 30 * 60_000);
        if (ts0?.enabled && !pos.closed && Date.now() - first > ts0.hours * 3600_000 && Date.now() - (pos.tsLast || 0) > tsBackoff) enqueue(`timestop:${a}`, () => timeStop(a, pos));
        continue;
      }
      if (tpSkip) continue;
      if (c?.venue === 'flap') {   // Flap: graduated → claim curve shares into real tokens first (phase 2 = still launching, wait)
        const sh = await L.flapShares(c.market, W.address).catch(() => 0n);
        if (sh > 0n) { if (c.phase === 3 && !DRY) enqueue(`claim:${a}`, async () => { const r = await runFt(['claim', a]); jl(F.trades, r.ok ? { type: 'claim', token: a, symbol: pos.symbol, hashes: r.json?.hashes, ftMs: r.ms } : { type: 'error', side: 'claim', token: a, symbol: pos.symbol, error: r.err }); log(r.ok ? `✓ Flap 领取代币 ${pos.symbol}` : `Flap 领取失败 ${pos.symbol} ${r.err}`); }); continue; }
      }
      const innerBal = await innerBalOf(a);
      if (innerBal === 0n) { pos.tpDone = true; pos.note = '内盘仓位余额为 0'; saveState(); continue; }
      const best = await L.bestSellPath(a, innerBal, pos.quote); if (!best) continue;
      const value = Number(ethers.formatEther(best.out)); const mult = value / Number(pos.costBnb);
      const { plan, info } = await tpPlan(a, pos, innerBal);
      Object.assign(pos, { lastValueBnb: value, lastMultiple: Number(mult.toFixed(3)), lastTiers: info, lastCheck: ts() });
      if (plan.length) enqueue(`tp:${a}`, () => doTp(a, pos));
      else await maybeGradStopInner(a, pos, innerBal);
    } catch (e) { log('TP 检查失败', a, e.message); }
  }
  setTimeout(tpLoop, (tp?.check_every_sec || 15) * 1000);
}
// only the inner-fill tokens count: if the Pancake fallback also filled, exclude its tokens from this position
async function innerBalOf(a) {
  const bal = await read(a, erc20, 'balanceOf', [W.address]);
  const fbTok = state.fallback[a]?.status === 'filled' ? ethers.parseEther(String(state.fallback[a].left ?? state.fallback[a].tokens)) : 0n;
  return bal > fbTok ? bal - fbTok : 0n;
}
async function doTp(a, pos) {
  if (pos.tpDone || pos.closed || killed() || cache.locked) return;
  const innerBal = await innerBalOf(a); if (innerBal === 0n) return;
  const { plan, scale } = await tpPlan(a, pos, innerBal); if (!plan.length) return;   // re-checked at execution time
  const recTotal = plan.reduce((s, x) => s + x.rec, 0);
  let amt = ethers.parseEther((recTotal * scale).toFixed(18).replace(/(\.\d{18})\d*/, '$1')); if (amt > innerBal) amt = innerBal;
  const desc = plan.map((x) => `${x.level}%档 ${x.mult.toFixed(2)}x 第${x.steps.map((k) => k + 1).join('+')}步`).join('，');
  log(`止盈 ${pos.symbol}：${desc}，卖出 ${ethers.formatEther(amt)} 枚${DRY ? ' [DRY]' : ''}`);
  const tok0 = await read(a, erc20, 'balanceOf', [W.address]);
  const tpc = cfg.take_profit; const gT = pos.gradTs || tokens.get(a)?.gradTs;
  const early = gT && (Date.now() / 1000 - gT) < (tpc.early_grad_window_min ?? 5) * 60;
  const slip = String(early ? (tpc.early_grad_sell_slippage_pct ?? tpc.sell_slippage_pct) : tpc.sell_slippage_pct);
  let r = await runFt(['sell', a, ethers.formatEther(amt), '--slip', slip]);
  if (!DRY && !(r.ok && r.json?.ok) && (tpc.retry_on_fail ?? true)) {   // one fast retry with a fresh quote (ft re-quotes)
    const t1 = await read(a, erc20, 'balanceOf', [W.address]).catch(() => tok0);
    if (t1 >= tok0) { log(`止盈失败，${tpc.retry_delay_sec ?? 2}s 后重试（滑点 ${slip}%）`, r.err); await new Promise((z) => setTimeout(z, (tpc.retry_delay_sec ?? 2) * 1000)); r = await runFt(['sell', a, ethers.formatEther(amt), '--slip', slip]); }
  }
  if (DRY) { jl(F.trades, { type: 'dry-sell', reason: `TP ${desc}`, token: a, symbol: pos.symbol, tokens: ethers.formatEther(amt), plan, ok: /通过/.test(r.out), error: r.err, stages: r.stages }); return; }
  const tok1 = await read(a, erc20, 'balanceOf', [W.address]).catch(() => tok0);
  if ((r.ok && r.json?.ok) || tok1 < tok0) {
    stats.sells++;
    const soldAct = Number(ethers.formatEther(tok0 - tok1)); const f = recTotal > 0 ? Math.min(1, soldAct / (recTotal * scale)) : 1;
    for (const x of plan) { const b = pos.buys[x.i]; b.left = String(Math.max(0, Number(b.left) - x.rec * f)); b.tpSteps.push(...x.steps); }
    pos.tpDone = pos.buys.every((b) => tierSteps(cfg.take_profit, b.level).every((_, k) => b.tpSteps.includes(k)));
    const recv = r.json?.dBnb != null ? Number(r.json.dBnb) : null;
    const tierCost = plan.reduce((s, x) => s + Number(pos.buys[x.i].bnb), 0);
    jl(F.trades, { type: 'sell', reason: `TP ${desc}`, token: a, symbol: pos.symbol, tokens: soldAct, bnbReceived: recv, costBnb: Number(pos.costBnb), tierCostBnb: tierCost, plan: plan.map((x) => ({ level: x.level, steps: x.steps, mult: Number(x.mult.toFixed(3)) })), priceBnbPerToken: recv ? recv / soldAct : null, hashes: r.json?.hashes || [], confirmedBy: r.json?.ok ? 'ft' : 'balance-check', ftMs: r.ms, stages: r.stages });
    log(`✓ 止盈成交 ${pos.symbol}（${desc}）`); refreshCache();
  } else { stats.errors++; jl(F.trades, { type: 'error', side: 'sell', reason: `TP ${desc}`, token: a, symbol: pos.symbol, error: r.err, stages: r.stages }); log('✗ 止盈失败', r.err); }
  saveState();
}

// ---------------- post-graduation time stops ----------------
// Per position, only while NO TP step has fired: grad+30min -> sell 50% of current holding; grad+24h -> sell 90% of what remains
// (keep 10%). Each once; once any TP step fires they never apply. Also for Pancake 20U fallback holdings (no TP -> always eligible).
// Graduation time: live gradTs if the daemon saw it; gang -> on-chain graduation event lookup; else first time seen graduated.
const GRAD_TOPIC = '0x6da2ac486174425e3bbc9aab3a6fd9ee8fb4d1c1e769a02af4a159b37c52eea9';
async function gradTimeOf(a, rec, plat) {
  if (rec.gradTs) return rec.gradTs;
  const x = tokens.get(a);
  if (x?.gradTs) return (rec.gradTs = x.gradTs, rec.gradSrc = 'live', saveStateSoon(), rec.gradTs);
  if (plat === 'gang' && !rec.gradLookup) {
    rec.gradLookup = true;
    try {
      const head = await L.rpc((p) => p.getBlockNumber()); const t1 = ethers.zeroPadValue(a, 32);
      for (let to = head; to > head - 200_000; to -= 2000) {   // ~25h back
        const logs = await L.rpc((p) => p.send('eth_getLogs', [{ address: L.GANG_V2_PADS, topics: [GRAD_TOPIC, t1], fromBlock: ethers.toQuantity(to - 1999), toBlock: ethers.toQuantity(to) }]));
        if (logs.length) { const bk = await L.rpc((p) => p.getBlock(Number(logs[0].blockNumber))); rec.gradTs = bk.timestamp; rec.gradSrc = 'chain-event'; saveState(); return rec.gradTs; }
      }
    } catch (e) { log('毕业时间查询失败', a, e.shortMessage || e.message); rec.gradLookup = false; return null; }
  }
  rec.gradTs = Math.floor(Date.now() / 1000); rec.gradSrc = 'first-seen'; saveState(); return rec.gradTs;
}
const tpStarted = (pos) => pos.buys.some((b) => b.tpSteps?.length) || pos.tpDone;
function dueStop(rec, gradTs) {
  const gs = cfg.grad_stop; if (!gs?.enabled || !gradTs) return null;
  const age = Date.now() / 1000 - gradTs; const done = (rec.gsDone ||= []);
  if ((rec.gsAttempts || 0) >= 8 || Date.now() - (rec.gsLast || 0) < 60_000) return null;
  // 24h step first if both are due (e.g. long-missed): it sells 90% of what remains either way
  for (const s of [...gs.steps].sort((p, q) => q.after_min - p.after_min)) if (age >= s.after_min * 60 && !done.includes(s.id)) return { s, merged: gs.steps.filter((t) => t.after_min <= s.after_min && !done.includes(t.id)).map((t) => t.id) };
  return null;
}
async function doGradStop(a, rec, kind, step, merged, amt) {
  if (killed() || cache.locked || amt <= 0n) return;
  rec.gsAttempts = (rec.gsAttempts || 0) + 1; rec.gsLast = Date.now();
  const sym = rec.symbol || tokens.get(a)?.symbol || a;
  log(`毕业后时间止损 ${sym}（${kind}）：${step.label}，卖出 ${ethers.formatEther(amt)} 枚${DRY ? ' [DRY]' : ''}`);
  const tok0 = await read(a, erc20, 'balanceOf', [W.address]);
  const r = await runFt(['sell', a, ethers.formatEther(amt), '--slip', String(cfg.grad_stop.sell_slippage_pct ?? 15)]);
  if (DRY) { jl(F.trades, { type: 'dry-gradstop', kind, step: step.id, token: a, symbol: sym, tokens: ethers.formatEther(amt), ok: /通过/.test(r.out), error: r.err, stages: r.stages }); return; }
  const tok1 = await read(a, erc20, 'balanceOf', [W.address]).catch(() => tok0);
  if ((r.ok && r.json?.ok) || tok1 < tok0) {
    const sold = tok0 > tok1 ? tok0 - tok1 : amt; stats.sells++;
    rec.gsDone.push(...merged);
    const recv = r.json?.dBnb != null ? Number(r.json.dBnb) : null;
    jl(F.trades, { type: 'sell', reason: `gradstop ${step.id}（${step.label}）`, kind, token: a, symbol: sym, tokens: ethers.formatEther(sold), bnbReceived: recv, gradTs: rec.gradTs, hashes: r.json?.hashes || [], confirmedBy: r.json?.ok ? 'ft' : 'balance-check', ftMs: r.ms, stages: r.stages });
    log(`✓ 毕业后时间止损成交 ${sym} ${step.id}，回收 ${recv} BNB`);
    return sold;
  }
  stats.errors++; jl(F.trades, { type: 'error', side: 'sell', reason: `gradstop ${step.id}`, kind, token: a, symbol: sym, error: r.err, stages: r.stages }); log('✗ 毕业后时间止损失败', sym, r.err);
  return 0n;
}
// inner-curve position: called from tpLoop after graduation when no TP is planned this round
async function maybeGradStopInner(a, pos, innerBal) {
  if (!cfg.grad_stop?.enabled || tpStarted(pos) || pos.closed) return;
  const g = await gradTimeOf(a, pos, pos.platform || 'gang'); const d = dueStop(pos, g); if (!d) return;
  enqueue(`gradstop:${a}`, async () => {
    if (tpStarted(pos) || killed() || cache.locked) return;
    const bal = await innerBalOf(a); if (bal === 0n) return;
    const amt = (bal * BigInt(Math.round(d.s.sell_pct * 100))) / 10000n;
    const sold = await doGradStop(a, pos, 'inner', d.s, d.merged, amt);
    if (sold && sold > 0n) { tpInit(pos); const f = Math.min(1, Number(ethers.formatEther(sold)) / Number(ethers.formatEther(bal))); for (const b of pos.buys) b.left = String(Number(b.left) * (1 - f)); saveState(); refreshCache(); }
  });
}
async function fallbackStopLoop() {
  if (cfg.grad_stop?.enabled && !killed()) for (const [a, f] of Object.entries(state.fallback)) {
    if (f.status !== 'filled' || blocked(a)) continue;
    try {
      const g = await gradTimeOf(a, f, tokens.get(a)?.platform || 'gang'); const d = dueStop(f, g); if (!d) continue;
      enqueue(`gradstop-fb:${a}`, async () => {
        if (killed() || cache.locked) return;
        const left = ethers.parseEther(String(f.left ?? f.tokens)); const bal = await read(a, erc20, 'balanceOf', [W.address]);
        const base = left < bal ? left : bal; if (base === 0n) return;
        const amt = (base * BigInt(Math.round(d.s.sell_pct * 100))) / 10000n;
        const sold = await doGradStop(a, f, 'pancake-fallback', d.s, d.merged, amt);
        if (sold && sold > 0n) { f.left = ethers.formatEther(base > sold ? base - sold : 0n); saveState(); refreshCache(); }
      });
    } catch (e) { log('兜底仓位时间止损检查失败', a, e.message); }
  }
  setTimeout(fallbackStopLoop, 30_000);
}

// ---------------- main ----------------
function writeStatus() {
  const top = [...tokens.entries()].filter(([, x]) => !x.graduated && x.progress != null).sort((p, q) => q[1].progress - p[1].progress).slice(0, 8).map(([a, x]) => ({ token: a, symbol: x.symbol, progress: x.progress, quote: x.quoteSymbol }));
  writeFileSync(F.status, JSON.stringify({ ...stats, updated: ts(), lastBlock: state.lastBlock, tokensTracked: tokens.size, v3: [...tokens].filter(([, t]) => L.isGangV3Pad(t.pad)).map(([a, t]) => ({ token: a, symbol: t.symbol, progress: t.progress, graduated: !!t.graduated, quote: t.quoteSymbol })).sort((m, n) => (n.progress || 0) - (m.progress || 0)).slice(0, 15), queue: queue.length, busy, killSwitch: killed(), walletLocked: cache.locked, autoTrade: !!cfg.auto_trade?.enabled, takeProfit: !!cfg.take_profit?.enabled, bnbUsd: cache.bnbUsd, walletBnb: ethers.formatEther(cache.bnb), innerPositions: Object.values(state.positions).filter((p) => p.buys?.length).length, fallbackPositions: Object.values(state.fallback).filter((f) => f.status === 'filled').length, top }, null, 1));
}
process.on('uncaughtException', (e) => log('uncaught', e.stack || e.message));
process.on('unhandledRejection', (e) => log('unhandled', e?.stack || e));
process.on('SIGTERM', () => { saveState(); process.exit(0); });
log(`watch_gang 启动 pid=${process.pid} 钱包=${cfg.wallet} 平台=${stats.platforms} 自动交易=${cfg.auto_trade?.enabled} ${DRY ? '[DRY]' : ''}`);
await refreshCache();
await refreshLock(); log(`钱包锁状态：${cache.locked ? 'LOCKED（等币安 App 确认）' : '正常'}`);
connectWs();
await pollApis();
await backfill();
for (const p of PLATFORMS) if (p.pollSec) fastPoll(p);
setInterval(() => { for (const [a, x] of tokens) if (x.lastEventMs && Date.now() - x.lastEventMs < 120_000 && !inflight.has(a)) refreshToken(a, PLATFORMS.find((p) => p.name === x.platform)); }, 15_000);
setInterval(refreshCache, 15_000);
refreshLock(); setInterval(async () => { const was = cache.locked; await refreshLock(); if (was && !cache.locked) { log('钱包已解锁'); enqueue('gang-buffer', () => ensureGangBuffer(null)); for (const a of tokens.keys()) maybeBuy(a); } }, 15_000);
setInterval(backfill, cfg.backfill_sec * 1000);
setInterval(pollApis, cfg.api_poll_sec * 1000);
setInterval(writeStatus, 5000); writeStatus();
tpLoop();
fallbackStopLoop();
if (!DRY) enqueue('gang-buffer', () => ensureGangBuffer(null));
// dry-only self test: --test-grad=<token> simulates "seen on the curve, then graduated" -> must fire the 20U Pancake path (preview only)
const TG = process.argv.find((v) => v.startsWith('--test-grad='))?.slice(12).toLowerCase();
if (DRY && TG) setTimeout(async () => { const p = PLATFORMS.find((q) => q.name === 'gang'); const x = { platform: 'gang', venue: 'gang-v2', symbol: 'TEST', graduated: false, progress: 60 }; tokens.set(TG, x); delete state.fallback[TG]; delete state.positions[TG]; const c = await p.readCurve(TG, x); x.openSeenMs = Date.now() - 20_000; Object.assign(x, c); x.graduated = true; log('[TEST] 模拟毕业', TG, JSON.stringify({ quote: c.quote })); noteGrad(TG, x, false); }, 8000);
