#!/usr/bin/env node
// gang 打新 (fair mint): uses the wallet connected in the dashboard
//  Plan A (venue gang-fair): BNB-priced sale, 1% mint fee, ≤5 min since creation, ≥30% sold & ≥30 wallets -> mint 10U of
//    shares once via GangRouter.fairMintBNB (no approve). Launch -> sell 100% on Pancake asap (ft sell all, slip 15, gas 800k).
//    Not launched 30 min after our mint -> withdraw all shares (pad.withdraw, mint price − exit fee, paid in WBNB -> unwrap).
//  Plan B (venue gang-fairB): launched sale filled by ≥100 wallets with pool price ≤0.35× mint price -> buy 10U on Pancake once.
//    price ≥2× entry -> sell 50% once; price ≤ entry×0.6 or 24h -> sell all.
// no time cutoff; loss kill switch: V3 total net loss > 350U -> V3_KILL file stops new entries here + in watch_gang; open positions keep their exit rules. Keep 0.02 BNB. requireConfirmation -> no execute, alert.
import { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { execFile } from 'node:child_process';
import * as L from './lib.mjs';
import * as FP from './fastpath.mjs';
import { ensureBnbWithGang } from './gang_bnb_topup.mjs';
import { getLegacy, statusLine, GANG_DIR, KILL_FILE } from './unified/loader.mjs';
const { ethers, read } = L;
const CODE = new URL('.', import.meta.url).pathname;   // code folder (ft.mjs)
const DIR = GANG_DIR;                                  // runtime data folder (data/gang/)
const DRY = process.argv.includes('--dry');
const F = { cfg: DIR + 'gang_fair_config.json', state: DIR + (DRY ? 'gang_fair_state.dry.json' : 'gang_fair_state.json'), status: DIR + 'gang_fair_status.json', trades: DIR + (DRY ? 'trades.dry.jsonl' : 'trades.jsonl'), kill: KILL_FILE };
function readCfg() { return getLegacy('gang_fair') || JSON.parse(readFileSync(F.cfg, 'utf8')); }
let cfg = readCfg();
const W = L.WALLETS.main; const baw = L.makeBaw(W);
const PAD = L.GANG_V3_PAD; const ROUTER = '0xE040445690Aa56C8b68B7f7038C7b2562B5079C4';
const padI = L.iface([
  'function withdraw(address token, uint256 shares, uint256 minPayout) returns (uint256)',
  'function sales(address token) view returns (address creator, uint64 progressAt, uint16 capShares, uint16 holdBps, address quote, uint16 sold, bool launched, uint16 mintFeeBps, uint16 exitFeeBps, address gate, uint128 sharePrice, address pair, address refPool, uint16 markSold)',
  'function positions(address token, address user) view returns (uint16 shares)',
  'function previewWithdraw(address token, address user, uint256 shares) view returns (uint256 payout, uint256 fee)',
  'function previewMint(address token, address user, uint256 shares) view returns (uint256 accepted, uint256 cost, uint256 fee)',
]);
const routerI = L.iface(['function fairMintBNB(address token, uint256 shares, uint256 minShares, uint256 deadline) payable returns (uint256)']);
const pairI = L.iface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);
const wbnbI = L.iface(['function withdraw(uint256)', 'function balanceOf(address) view returns (uint256)']);
const TPS = 50_000n * 10n ** 18n;
const ts = () => new Date(Date.now() + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);
const log = (...a) => console.log(ts(), ...a);
log('unified', statusLine('gang_fair'));
const jl = (o) => appendFileSync(F.trades, JSON.stringify({ ts: ts(), wallet: cfg.wallet, ...(DRY && { dry: true }), ...o }) + '\n');
const state = existsSync(F.state) ? JSON.parse(readFileSync(F.state, 'utf8')) : { startedAt: ts(), A: {}, B: {}, seenB: {} };
for (const p of Object.values(state.B || {})) delete p.recovering;
const save = () => { const t = F.state + '.tmp'; writeFileSync(t, JSON.stringify(state, null, 1)); renameSync(t, F.state); };
const stats = { started: ts(), pid: process.pid, dry: DRY, polls: 0, errors: 0, lastPoll: null, candidatesA: [], candidatesB: [] };
const cache = { bnbUsd: 0, bnbUsdAt: 0 };
const KILLF = DIR + 'V3_KILL';
const open = () => !existsSync(KILLF) && (!cfg.until || Date.now() < new Date(cfg.until.replace(' ', 'T') + '+08:00').getTime());

// ---------------- loss kill switch : all V3 strategies, realized + mark-to-market, > max_loss_usd -> V3_KILL ----------------
const V3V = new Set(['gang-v3', 'gang-fair', 'gang-fairB']);
async function markBnb(a) {   // current BNB value of what the wallet holds of token a (shares if fair sale not launched)
  const sale = await read(PAD, padI, 'sales', [a]).catch(() => null);
  if (sale && sale.creator !== ethers.ZeroAddress && !sale.launched) return BigInt(await read(PAD, padI, 'positions', [a, W.address])) * BigInt(sale.sharePrice);
  const bal = await read(a, L.erc20, 'balanceOf', [W.address]);
  if (bal === 0n) return 0n;
  const cv = await L.gangV2Curve(a);
  if (cv && !cv.c.graduated) {
    const q = L.gangSellQuote(cv.c, bal).out;
    if (cv.c.quote.toLowerCase() === L.WBNB.toLowerCase()) return q;
    return (await L.bestSellPath(cv.c.quote, q))?.out ?? 0n;
  }
  return (await L.bestSellPath(a, bal))?.out ?? 0n;
}
async function pnl() {
  const ks = cfg.killswitch; const rows = [];
  for (const l of readFileSync(F.trades, 'utf8').split('\n')) { if (!l.includes('"type":"buy"') && !l.includes('"type":"sell"')) continue; try { const r = JSON.parse(l); if (!r.dry && r.ts >= ks.since) rows.push(r); } catch {} }
  const toks = new Map();
  for (const r of rows) if (r.type === 'buy' && (V3V.has(r.venue) || r.tag === 'gang-v3')) { const a = r.token.toLowerCase(); const t = toks.get(a) || { symbol: r.symbol, spent: 0, got: 0 }; t.spent += Number(r.bnbSpent ?? r.costBnb ?? 0); toks.set(a, t); }
  for (const r of rows) if (r.type === 'sell' && toks.has(String(r.token).toLowerCase())) { const t = toks.get(r.token.toLowerCase()); t.got += Number(r.bnbReceived ?? r.bnbIn ?? 0); }
  let spent = 0, got = 0, mark = 0;
  for (const [a, t] of toks) { t.mark = Number(ethers.formatEther(await markBnb(a).catch(() => 0n))); spent += t.spent; got += t.got; mark += t.mark; t.netUsd = +((t.got + t.mark - t.spent) * cache.bnbUsd).toFixed(2); }
  const netBnb = got + mark - spent;
  return { at: ts(), positions: toks.size, spentBnb: +spent.toFixed(6), realizedBnb: +got.toFixed(6), markBnb: +mark.toFixed(6), netBnb: +netBnb.toFixed(6), netUsd: +(netBnb * cache.bnbUsd).toFixed(2), bnbUsd: cache.bnbUsd, perToken: Object.fromEntries(toks) };
}
async function checkKill() {
  if (!cfg.killswitch || !cache.bnbUsd) return;
  const p = await pnl(); stats.pnl = p;
  if (p.netUsd < -cfg.killswitch.max_loss_usd && !existsSync(KILLF)) {
    writeFileSync(KILLF, JSON.stringify({ at: ts(), netUsd: p.netUsd }));
    jl({ type: 'killswitch', alert: true, venue: 'gang-v3-all', reason: `V3 策略总亏损 ${p.netUsd}U 超过 ${cfg.killswitch.max_loss_usd}U：停止所有 V3 新开仓（gang-v3 / gang-fair / gang-fairB），已有仓位继续按规则退出`, pnl: { ...p, perToken: undefined } });
    log('!!! 亏损熔断', p.netUsd);
  }
}
const killed = () => existsSync(F.kill);
const usdToBnb = (u) => ethers.parseEther((u / cache.bnbUsd).toFixed(8));

let chain = Promise.resolve();
const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
async function sendTx(label, to, value, data, gas) {
  const t0 = Date.now();
  let pre;
  for (let i = 0; ; i++) {
    try { pre = await baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', W.address, '--to', to, '--value', String(value), '--inputData', data, ...(gas ? ['--gasLimit', String(gas)] : [])], 45_000); break; }
    catch (e) { if (i < 3 && /already in progress|too many|timeout/i.test(e.message)) { await L.sleep(2500); continue; } throw e; }
  }
  const sim = pre?.simulationResult?.simulationCode;
  if (!pre?.requestId) throw new Error('预演没有返回 requestId（可能被风控拦截）');
  if (sim && sim !== '000000000') throw new Error(`预演失败 simulationCode=${sim}`);
  { const g = FP.previewGate(pre); if (!g.ok && g.risk) throw new Error(g.reason); }
  if (pre.requireConfirmation === true) { jl({ type: 'error', side: 'risk-guard', alert: true, venue: 'gang-fair', label, error: '预演要求币安 App 确认（requireConfirmation），没有执行' }); throw new Error('requireConfirmation=true，未执行'); }
  if (DRY) return { hash: null, ms: Date.now() - t0 };
  let ex;
  for (let i = 0; ; i++) {
    try { ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 150_000); break; }
    catch (e) { if (i < 2 && /already in progress/i.test(e.message)) { await L.sleep(2500); continue; } throw e; }
  }
  if (ex?.status === 'PENDING_CONFIRMATION') { jl({ type: 'error', side: 'risk-guard', alert: true, venue: 'gang-fair', label, error: '执行后要求 App 确认，钱包被锁' }); throw new Error('需要 App 确认'); }
  if (!ex?.txHash) throw new Error(`没有返回 txHash（状态 ${ex?.status}）`);
  const rc = await FP.waitFinal(ex.txHash, { W, tier: /buy|买|mint/i.test(label) ? 'snipe' : 'tp', log: (m) => log(`${label}：${m}`) });   // 卡单加速/取消
  if (!rc || rc.status !== 1) throw new Error(`交易失败 ${ex.txHash}`);
  return { hash: ex.txHash, ms: Date.now() - t0, rc };
}
function runFt(args, timeout = 300_000) {
  return new Promise((res) => {
    execFile(process.execPath, [CODE + 'ft.mjs', ...args, '--wallet', cfg.wallet, '--json', ...(DRY ? ['--dry'] : [])], { timeout, maxBuffer: 4 << 20, env: { ...process.env, HOME: W.home || process.env.HOME } }, (err, out, se) => {
      let j = null; try { j = JSON.parse(String(out).trim().split('\n').at(-1)); } catch {}
      res({ ok: !err, json: j, err: String(se).split('\n').filter((l) => l.startsWith('✗')).join(' ') || err?.message });
    });
  });
}
const sellArgs = (a, amt) => ['sell', a, amt, '--slip', String(cfg.sell_slippage_pct), '--gas', String(cfg.sell_gas)];
async function api(path) { const r = await fetch('https://gang.fun' + path, { signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error(`api ${r.status}`); return r.json(); }
async function poolPrice(pair, token) {   // BNB per token (18/18 decimals)
  const [t0, rs] = await Promise.all([read(pair, pairI, 'token0'), read(pair, pairI, 'getReserves')]);
  const tokIs0 = t0.toLowerCase() === token.toLowerCase();
  const rT = tokIs0 ? rs[0] : rs[1], rQ = tokIs0 ? rs[1] : rs[0];
  return Number(rQ) / Number(rT);
}

// ---------------- Plan A ----------------
async function tryMint(s) {
  const a = s.address.toLowerCase();
  if (state.A[a]) return;
  const now = Date.now() / 1000;
  const c = cfg.planA;
  if (s.quoteSymbol !== c.only_quote || Number(s.mintFeeBps) !== c.mint_fee_bps) return;
  if (now - s.createdAt > c.window_sec) return;
  if (s.sold < c.min_sold_pct * 100 || s.participants < c.min_wallets) return;
  stats.candidatesA.push(`${s.symbol} ${a}`);
  if (!open() || killed() || L.BLOCKED.has(a)) return;
  state.A[a] = { symbol: s.symbol, phase: 'minting', at: ts(), atMs: Date.now() }; save();
  try {
    const sale = await read(PAD, padI, 'sales', [a]);
    if (sale.launched) throw new Error('已发射');
    if (sale.quote.toLowerCase() !== L.WBNB.toLowerCase()) throw new Error('计价币不是 WBNB');
    const price = BigInt(sale.sharePrice);
    const per = price + (price * BigInt(sale.mintFeeBps)) / 10000n;
    const want = usdToBnb(c.usdt) / per;
    if (want < 1n) throw new Error('10U 不够 1 份');
    const [accepted, cost, fee] = await read(PAD, padI, 'previewMint', [a, W.address, want]);
    if (accepted === 0n) throw new Error('额度已满或售罄');
    const value = cost + fee;
    const reserve = ethers.parseEther(String(cfg.gas_reserve_bnb)) + ethers.parseEther('0.002');
    let bal = await L.bnbBal(W.address);
    if (bal < value + reserve) {
      const tu = await serial(() => ensureBnbWithGang({
        W, walletName: cfg.wallet, needWei: value, reserveWei: reserve,
        fundedToken: a, fundedSymbol: s.symbol, extra: { strategy: 'gang_fair', venue: 'gang-fair' },
        dry: DRY, log, logTrade: (o) => jl(o),
        stillValid: async () => {
          if (!open() || killed()) return false;
          if (Date.now() / 1000 - s.createdAt > c.window_sec) return false;
          const sale2 = await read(PAD, padI, 'sales', [a]);
          return !sale2.launched;
        },
      }));
      if (!tu.ok) throw new Error(tu.reason || `BNB 不够（有 ${ethers.formatEther(bal)}）`);
      bal = await L.bnbBal(W.address);
    }
    const data = routerI.encodeFunctionData('fairMintBNB', [a, accepted, 1n, BigInt(Math.floor(Date.now() / 1000) + 120)]);
    log(`[A] 打新 ${s.symbol} ${a} 已售 ${s.sold / 100}% ${s.participants} 人 -> ${accepted} 份 ${ethers.formatEther(value)} BNB${DRY ? ' [DRY]' : ''}`);
    const r = await serial(() => sendTx(`fairMint ${s.symbol}`, ROUTER, value, data));
    const held = DRY ? Number(accepted) : Number(await read(PAD, padI, 'positions', [a, W.address]));
    Object.assign(state.A[a], { phase: 'held', shares: held, bnbSpent: ethers.formatEther(value), mintedMs: Date.now(), hash: r.hash });
    jl({ type: 'buy', venue: 'gang-fair', side: 'mint', token: a, symbol: s.symbol, shares: held, bnbSpent: ethers.formatEther(value), usdt: c.usdt, bnbUsd: cache.bnbUsd, soldAtTrigger: s.sold, wallets: s.participants, hash: r.hash, ms: r.ms });
  } catch (e) {
    Object.assign(state.A[a], { phase: 'failed', error: e.message });
    jl({ type: 'error', venue: 'gang-fair', side: 'mint', token: a, symbol: s.symbol, error: e.message }); stats.errors++; log('[A] 打新失败', s.symbol, e.message);
  }
  save();
}
async function manageA(a, p) {
  if (p.phase !== 'held' || p.busy) return;
  p.busy = true;
  try {
    const sale = await read(PAD, padI, 'sales', [a]);
    if (sale.launched) {
      log(`[A] ${p.symbol} 已发射，全部卖出`);
      const r = await serial(() => runFt(sellArgs(a, 'all')));
      if (r.ok) { p.phase = 'sold'; jl({ type: 'sell', venue: 'gang-fair', reason: '发射后全卖', token: a, symbol: p.symbol, bnbIn: r.json?.dBnb, bnbSpent: p.bnbSpent, hash: r.json?.hash ?? r.json?.hashes, ...(DRY && { dryResult: r.json }) }); }
      else { p.sellTries = (p.sellTries || 0) + 1; jl({ type: 'error', venue: 'gang-fair', side: 'sell', token: a, symbol: p.symbol, error: r.err, try: p.sellTries }); stats.errors++; if (p.sellTries >= 5) p.phase = 'sell-failed'; }
    } else if (Date.now() - p.mintedMs > cfg.planA.fill_timeout_min * 60e3) {
      const held = BigInt(await read(PAD, padI, 'positions', [a, W.address]));
      if (held === 0n) { p.phase = 'gone'; return; }
      const [payout, fee] = await read(PAD, padI, 'previewWithdraw', [a, W.address, held]);
      const minPayout = (payout * 9990n) / 10000n;
      log(`[A] ${p.symbol} ${cfg.planA.fill_timeout_min} 分钟没满，退回 ${held} 份 -> ${ethers.formatEther(payout)} WBNB`);
      const r = await serial(() => sendTx(`fairWithdraw ${p.symbol}`, PAD, 0n, padI.encodeFunctionData('withdraw', [a, held, minPayout])));
      let unwrap = null;
      const wb = DRY ? 0n : await read(L.WBNB, wbnbI, 'balanceOf', [W.address]);
      if (wb > 0n) unwrap = await serial(() => sendTx('unwrap WBNB', L.WBNB, 0n, wbnbI.encodeFunctionData('withdraw', [wb]))).catch((e) => ({ error: e.message }));
      p.phase = 'withdrawn';
      jl({ type: 'sell', venue: 'gang-fair', side: 'withdraw', reason: `${cfg.planA.fill_timeout_min} 分钟未满，退回份额`, token: a, symbol: p.symbol, shares: Number(held), bnbIn: ethers.formatEther(payout), exitFee: ethers.formatEther(fee), bnbSpent: p.bnbSpent, hash: r.hash, unwrap: unwrap?.hash ?? unwrap?.error });
    }
  } catch (e) { jl({ type: 'error', venue: 'gang-fair', side: 'manage', token: a, symbol: p.symbol, error: e.message }); stats.errors++; log('[A] 管理出错', p.symbol, e.message); }
  finally { p.busy = false; save(); }
}

// ---------------- Plan B ----------------
async function tryB(s) {
  const a = s.address.toLowerCase(); const c = cfg.planB;
  if (state.B[a] || !s.pair || s.quoteSymbol !== 'WBNB' || s.participants < c.min_wallets) return;
  const launchT = Number(s.launchedAt || s.progressAt || s.createdAt || 0);
  const maxAgeH = c.max_age_hours ?? 24;
  if (!launchT) { if (!state.ageSkip?.[a]) { (state.ageSkip ||= {})[a] = 'unknown'; log(`[B] 跳过 ${s.symbol} ${a}：无法确定上线时间`); } return; }
  const ageH = (Date.now() / 1000 - launchT) / 3600;
  if (ageH > maxAgeH) return;
  // 只抄内盘很热(很快卖满)的币
  const fillMin = s.launchedAt && s.createdAt ? (Number(s.launchedAt) - Number(s.createdAt)) / 60 : null;
  if (fillMin == null || fillMin > (c.max_fill_min ?? 10)) { if (!state.hotSkip?.[a]) { (state.hotSkip ||= {})[a] = fillMin; log(`[B] 跳过 ${s.symbol} ${a}：内盘 ${fillMin?.toFixed(1)} 分钟才满，不够热`); } return; }
  const mintPx = Number(BigInt(s.sharePrice)) / Number(TPS);
  const px = await poolPrice(s.pair, a);
  const ratio = px / mintPx;
  state.seenB[a] = { symbol: s.symbol, ratio: +ratio.toFixed(3), at: ts() };
  if (ratio > c.max_ratio) return;
  stats.candidatesB.push(`${s.symbol} ${a} ${ratio.toFixed(2)}x`);
  if (!open() || killed() || L.BLOCKED.has(a)) return;
  state.B[a] = { symbol: s.symbol, phase: 'buying', at: ts(), mintPx, ratioAtEntry: ratio }; save();
  const valueB = usdToBnb(c.usdt);
  const reserveB = ethers.parseEther(String(cfg.gas_reserve_bnb));
  const balB = await L.bnbBal(W.address);
  if (balB < valueB + reserveB) {
    const tu = await serial(() => ensureBnbWithGang({
      W, walletName: cfg.wallet, needWei: valueB, reserveWei: reserveB,
      fundedToken: a, fundedSymbol: s.symbol, extra: { strategy: 'gang_fair', venue: 'gang-fairB' },
      dry: DRY, log, logTrade: (o) => jl(o),
      stillValid: async () => {
        if (!open() || killed()) return false;
        const ageH = (Date.now() / 1000 - launchT) / 3600;
        return ageH <= (c.max_age_hours ?? 24);
      },
    }));
    if (!tu.ok) {
      Object.assign(state.B[a], { phase: 'failed', error: tu.reason || 'BNB 不够' });
      jl({ type: 'error', venue: 'gang-fairB', side: 'buy', token: a, symbol: s.symbol, error: tu.reason || 'BNB 不够' });
      stats.errors++; save(); return;
    }
  }
  const bnb = ethers.formatEther(valueB);
  log(`[B] 买入 ${s.symbol} ${a} 池价 ${ratio.toFixed(2)}× 打新价，${s.participants} 人 -> ${bnb} BNB${DRY ? ' [DRY]' : ''}`);
  const t0B = Date.now();
  const r = await serial(() => runFt(['buy', a, bnb, '--slip', String(c.buy_slippage_pct), '--reserve', String(cfg.gas_reserve_bnb)]));
  if (!r.ok) {
    if (/risky|Binance app|confirm|LOCKED|PENDING/i.test(String(r.err))) { Object.assign(state.B[a], { phase: 'awaiting-confirm', error: r.err, pair: s.pair, bnbSpent: bnb, sentMs: t0B }); save(); log(`[B] ${s.symbol} 需要 App 确认，转入后台跟踪 market-order`); recoverB(a); return; }
    Object.assign(state.B[a], { phase: 'failed', error: r.err }); jl({ type: 'error', venue: 'gang-fairB', side: 'buy', token: a, symbol: s.symbol, error: r.err }); stats.errors++; save(); return; }
  const entry = await poolPrice(s.pair, a);
  Object.assign(state.B[a], { phase: 'held', pair: s.pair, entryPx: entry, boughtMs: Date.now(), bnbSpent: bnb, tpDone: false });
  jl({ type: 'buy', venue: 'gang-fairB', token: a, symbol: s.symbol, bnbSpent: bnb, usdt: c.usdt, bnbUsd: cache.bnbUsd, ratioToMint: +ratio.toFixed(3), wallets: s.participants, tokens: r.json?.dToken, hash: r.json?.hash ?? r.json?.hashes, ...(DRY && { dryResult: r.json }) });
  save();
}
// a buy that waited for Binance App confirmation: poll market-order list (up to 30 min) and record the fill if it lands
async function recoverB(a) {
  const p = state.B[a]; if (!p || p.phase !== 'awaiting-confirm' || p.recovering) return; p.recovering = true;
  try {
    for (const end = (p.sentMs || Date.now()) + 30 * 60e3; Date.now() < end; await L.sleep(5000)) {
      const l = await baw(['market-order', 'list'], 20_000).catch(() => null);
      const o = (l?.list || []).find((x) => x.toToken?.toLowerCase() === a && Date.parse(x.bookTime) >= (p.sentMs || 0) - 120e3);
      if (!o) continue;
      if (o.status === 'FINISHED') {
        const tokens = Number(o.toTokenActualQty), spent = Number(o.fromTokenQty);
        Object.assign(p, { phase: 'held', entryPx: spent / tokens, boughtMs: Date.parse(o.updatedTime || o.bookTime), bnbSpent: String(spent), tpDone: false, orderId: o.orderId, error: undefined });
        jl({ type: 'buy', venue: 'gang-fairB', token: a, symbol: p.symbol, bnbSpent: spent, tokens: String(tokens), hashes: [o.txHash], orderId: o.orderId, note: 'App 确认后成交（market-order list 补记）' });
        log(`[B] ${p.symbol} App 确认后已成交 ${tokens} 枚 / ${spent} BNB，纳入管理`); save(); return;
      }
      if (o.status === 'FAILED' || o.status === 'CANCELED' || o.status === 'CANCELLED') break;
    }
    if (p.phase === 'awaiting-confirm') { p.phase = 'failed'; jl({ type: 'error', venue: 'gang-fairB', side: 'buy', token: a, symbol: p.symbol, error: p.error }); stats.errors++; save(); }
  } finally { p.recovering = false; }
}
async function manageB(a, p) {
  if (p.phase !== 'held' || p.busy) return;
  p.busy = true;
  try {
    const c = cfg.planB; const px = await poolPrice(p.pair, a); const m = px / p.entryPx; p.lastMult = +m.toFixed(3);
    let reason = null, amt = null;
    if (Date.now() - p.boughtMs > c.max_hold_h * 3600e3) { reason = `持有满 ${c.max_hold_h} 小时`; amt = 'all'; }
    else if (m <= 1 - c.stop_drop_pct / 100) { reason = `较买入价再跌 ${c.stop_drop_pct}%（${m.toFixed(2)}×）`; amt = 'all'; }
    else if (!p.tpDone && m >= c.tp_multiple) { reason = `涨到 ${m.toFixed(2)}×，卖 ${c.tp_sell_pct}%`; amt = `${c.tp_sell_pct}%`; }
    if (!reason) return;
    log(`[B] ${p.symbol} ${reason}`);
    const r = await serial(() => runFt(sellArgs(a, amt)));
    if (r.ok) { if (amt === 'all') p.phase = 'sold'; else p.tpDone = true; jl({ type: 'sell', venue: 'gang-fairB', reason, token: a, symbol: p.symbol, amount: amt, bnbIn: r.json?.dBnb, bnbSpent: p.bnbSpent, mult: p.lastMult, hash: r.json?.hash ?? r.json?.hashes }); }
    else { p.sellTries = (p.sellTries || 0) + 1; jl({ type: 'error', venue: 'gang-fairB', side: 'sell', token: a, symbol: p.symbol, error: r.err, try: p.sellTries }); stats.errors++; if (p.sellTries >= 5) p.phase = 'sell-failed'; }
  } catch (e) { jl({ type: 'error', venue: 'gang-fairB', side: 'manage', token: a, symbol: p.symbol, error: e.message }); stats.errors++; }
  finally { p.busy = false; save(); }
}

// ---------------- loop ----------------
async function tick() {
  try { const next = readCfg(); if (JSON.stringify(next) !== JSON.stringify(cfg)) log('unified config reloaded', statusLine('gang_fair')); cfg = next; } catch {}
  if (Date.now() - cache.bnbUsdAt > 60e3) { try { cache.bnbUsd = await L.bnbUsd(); cache.bnbUsdAt = Date.now(); } catch {} }
  if (!cache.bnbUsd) return;
  stats.candidatesA = []; stats.candidatesB = [];
  if (cfg.planA.enabled) {
    const j = await api('/api/fair/sales?status=minting&limit=100');
    for (const s of j.items || []) await tryMint(s);
  }
  if (cfg.planB.enabled && (stats.polls % 3 === 0)) {
    const j = await api('/api/fair/sales?status=launched&limit=100');
    for (const s of j.items || []) await tryB(s).catch((e) => log('[B] 读池子失败', s.symbol, e.message));
  }
  for (const [a, p] of Object.entries(state.B)) if (p.phase === 'awaiting-confirm') recoverB(a);
  await Promise.all([...Object.entries(state.A).map(([a, p]) => manageA(a, p)), ...Object.entries(state.B).map(([a, p]) => manageB(a, p))]);
  stats.polls++; stats.lastPoll = ts();
  writeFileSync(F.status, JSON.stringify({ ...stats, entriesOpen: open(), until: cfg.until, killed: existsSync(KILLF), pnl: stats.pnl, bnbUsd: cache.bnbUsd, A: state.A, B: state.B, seenB: state.seenB }, null, 1));
}
log(`gang_fair 启动 wallet=${cfg.wallet} ${W.address} 新仓截止 ${cfg.until || '无'} 熔断 -${cfg.killswitch?.max_loss_usd}U${DRY ? ' [DRY]' : ''}`);
let lastKill = 0;
setInterval(() => { if (Date.now() - lastKill < (cfg.killswitch?.check_sec ?? 60) * 1000 - 500) return; lastKill = Date.now(); checkKill().catch((e) => log('熔断检查出错', e.message)); }, 5000);
for (;;) { await tick().catch((e) => { stats.errors++; log('tick 出错', e.message); }); await L.sleep(cfg.poll_sec * 1000); }
