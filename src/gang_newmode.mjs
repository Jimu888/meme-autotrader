#!/usr/bin/env node
// gang_newmode — gang.fun「持续打新」(fly track) watcher. GangFlywheelPad 0x631e…B029 (kind 3), launched 2026-10-30.
// Events: Created / Minted / Withdrawn / Filled / Launched / PostMinted on the pad. Alert-only unless config.autoBuy.
// Buy path (premint): pad.mintWithBnb(token, shares, minShares, 0x0) payable — no approval needed. Via baw contract-call
// preview -> (requireConfirmation? stop) -> execute. Launch mode: ft buy (PancakeSwap). Flags: --test=<token> (preview only, never executes)
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import WebSocket from 'ws';
import * as L from './lib.mjs';
import { ensureBnbWithGang } from './gang_bnb_topup.mjs';
import { getLegacy, statusLine, GANG_DIR } from './unified/loader.mjs';
const { ethers } = L;
const CODE = new URL('.', import.meta.url).pathname;   // code folder (ft.mjs)
const DIR = GANG_DIR;                                  // runtime data folder (data/gang/)
const DRY = process.argv.includes('--dry');            // simulation / alert-only: never buys
const F = { cfg: DIR + 'gang_newmode_config.json', alerts: DIR + 'gang_newmode_alerts.jsonl', state: DIR + 'gang_newmode_state.json', trades: DIR + (DRY ? 'trades.dry.jsonl' : 'trades.jsonl'), status: DIR + 'gang_newmode_status.json' };
const ts = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
const log = (...a) => console.log(ts(), ...a);
log('unified', statusLine('gang_newmode'));
const jl = (f, o) => appendFileSync(f, JSON.stringify({ ts: ts(), ...o }) + '\n');
function readCfg() { const c = getLegacy('gang_newmode') || JSON.parse(readFileSync(F.cfg, 'utf8')); if (DRY) c.autoBuy = false; return c; }
let cfg = readCfg();
setInterval(() => { try { const next = readCfg(); if (JSON.stringify(next) !== JSON.stringify(cfg)) log('unified config reloaded', statusLine('gang_newmode')); cfg = next; } catch (e) { log('config 读取失败', e.message); } }, 10_000);
// one wallet: the one you connected in the dashboard (paper wallet in simulation)
const WS = { get main() { const w = L.WALLETS.main; w.baw = L.makeBaw(w); return w; } };
const activeWallets = () => (['main']).map((n) => WS[n]).filter(Boolean);
const GATE_DEFAULT = '0x60b9262456de011f7d15a54cdd8c48baaa8b022f';
const gateI = L.iface(['function balanceOf(address) view returns (uint256)']);
export const PAD = '0x631e66560F4FAE4e486B65349edE48189E48B029';
const CFG = '(uint256 raiseBnb, uint16 baseQuota, uint8 inviteBonus, uint8 maxPerTx, uint16 holdBps, uint16 mintFeeBps, uint16 exitFeeBps, uint16 devCutBps, uint16 buyBps, uint16 sellTaxBps, uint32 launchDelay, uint32 window, uint8 windowCapMul, bool postMint, uint8 tierMode, uint16 stepBps, uint32 stepShares, uint16 maxMulX100, uint16 supplyCapMul)';
const I = L.iface([
  `event Created(address indexed token, address indexed creator, string name, string symbol, string logoURI, address quote, uint256 basePrice, ${CFG} cfg)`,
  'event Minted(address indexed token, address indexed trader, uint256 shares, uint256 cost, uint256 fee, uint256 sold)',
  'event Withdrawn(address indexed token, address indexed trader, uint256 shares, uint256 payout, uint256 fee)',
  'event Filled(address indexed token, uint256 sold, bool early)',
  'event Launched(address indexed token, address pair, uint256 poolTokens, uint256 poolQuote, uint256 devCut)',
  'function previewMint(address token, address user, uint256 shares) view returns (uint256 accepted, uint256 cost, uint256 fee)',
  'function mintWithBnb(address token, uint256 shares, uint256 minShares, address referrer) payable returns (uint256 spent)',
  'function kindOf(address) view returns (uint8)',
  'function withdraw(address token, uint256 shares, uint256 minPayout) returns (uint256 payout)',
  'function previewWithdraw(address token, address user, uint256 shares) view returns (uint256 payout, uint256 fee)',
  'function accounts(address token, address user) view returns (uint32 preShares, uint32 used, uint32 bonus, bool minted, uint64 windowStart, uint128 windowSpent, uint256 baseline)',
  'function sales(address token) view returns ((address creator, address quote, address gate, address pair, uint128 basePrice, uint64 totalShares, uint64 filledAt, uint64 progressAt, uint16 sold, uint16 creatorShares, uint16 markSold, uint16 baseQuota, uint16 holdBps, uint16 mintFeeBps, uint16 exitFeeBps, uint16 devCutBps, uint16 buyBps, uint32 launchDelay, uint32 window, uint8 inviteBonus, uint8 maxPerTx, uint8 windowCapMul, uint8 tierMode, uint16 stepBps, uint32 stepShares, uint16 maxMulX100, bool postMint, bool launched))',
]);
const T = { created: I.getEvent('Created').topicHash, filled: I.getEvent('Filled').topicHash, launched: I.getEvent('Launched').topicHash, minted: I.getEvent('Minted').topicHash, withdrawn: I.getEvent('Withdrawn').topicHash };
const TOPICS = [[T.created, T.filled, T.launched]];
let state = { lastBlock: 0, tokens: {}, buys: {}, day: '', dayBuys: 0, positions: {} };
try { state = { ...state, ...JSON.parse(readFileSync(F.state, 'utf8')) }; } catch {}
state.positions ||= {}; state.daily ||= {};
let SAVE_OFF = false;
const save = () => SAVE_OFF || writeFileSync(F.state, JSON.stringify(state, null, 1));
const stats = { pid: process.pid, started: ts(), ws: null, wsEvents: 0, polled: 0, lastHeadAt: null, alerts: 0 };
setInterval(() => writeFileSync(F.status, JSON.stringify({ ...stats, autoBuy: cfg.autoBuy, mode: cfg.mode, lastBlock: state.lastBlock, tokens: Object.keys(state.tokens).length }, null, 1)), 5000);

function filterOf(c) {
  const why = [];
  const raise = Number(ethers.formatEther(c.raiseBnb));
  if (raise > cfg.maxRaiseBNB) why.push(`raise ${raise}>${cfg.maxRaiseBNB}`);
  if (raise < cfg.minRaiseBNB) why.push(`raise ${raise}<${cfg.minRaiseBNB}`);
  if (Number(c.sellTaxBps) > cfg.maxSellTaxBps) why.push(`sellTax ${c.sellTaxBps}bps`);
  if (Number(c.devCutBps) > cfg.maxDevCutBps) why.push(`devCut ${c.devCutBps}bps`);
  if (Number(c.mintFeeBps) > cfg.maxMintFeeBps) why.push(`mintFee ${c.mintFeeBps}bps`);
  if (Number(c.exitFeeBps) > cfg.maxExitFeeBps) why.push(`exitFee ${c.exitFeeBps}bps`);
  return why;
}
const seen = new Set();
async function onLog(l, src) {
  const k = l.transactionHash + ':' + l.topics[0] + ':' + l.topics[1]; if (seen.has(k)) return; seen.add(k);
  let ev; try { ev = I.parseLog(l); } catch { return; }
  const token = ev.args.token.toLowerCase(); const t0 = Date.now();
  if (ev.name === 'Created') {
    const c = ev.args.cfg; const quoteIsWbnb = ev.args.quote.toLowerCase() === L.WBNB.toLowerCase();
    const info = { token, symbol: ev.args.symbol, name: ev.args.name, creator: ev.args.creator, quote: ev.args.quote, sharePriceBnb: ethers.formatEther(ev.args.basePrice), raiseBnb: ethers.formatEther(c.raiseBnb), baseQuota: Number(c.baseQuota), maxPerTx: Number(c.maxPerTx), holdBps: Number(c.holdBps), mintFeeBps: Number(c.mintFeeBps), exitFeeBps: Number(c.exitFeeBps), devCutBps: Number(c.devCutBps), buyBps: Number(c.buyBps), buyTaxBps: 100, sellTaxBps: Number(c.sellTaxBps), launchDelay: Number(c.launchDelay), window: Number(c.window), postMint: c.postMint, block: Number(l.blockNumber), tx: l.transactionHash };
    const why = filterOf(c); if (!quoteIsWbnb) why.push('quote 不是 WBNB');
    state.tokens[token] = { ...info, status: 'minting' }; save();
    stats.alerts++; jl(F.alerts, { event: 'created', src, ...info, pass: why.length === 0, why });
    log(`新币(持续打新) ${info.symbol} ${token} raise=${info.raiseBnb}BNB 份价=${info.sharePriceBnb} 额度=${info.baseQuota}份 税 买1%/卖${info.sellTaxBps / 100}% devCut=${info.devCutBps / 100}% ${why.length ? '不符合:' + why.join(',') : '符合条件'} (${src})`);
    if (cfg.mode === 'premint') await Promise.allSettled(activeWallets().map((WX) => tryMint(token, info, why, false, WX).catch((e) => { log(`[${WX.name}] 打新失败`, info.symbol, (e.shortMessage || e.message).slice(0, 200)); jl(F.trades, { venue: 'gang-fly', platform: 'gang-fly', strategy: 'gang_newmode', wallet: WX.name, type: 'error', side: 'buy', token, symbol: info.symbol, error: (e.shortMessage || e.message).slice(0, 200) }); })));
  } else if (ev.name === 'Filled') {
    if (state.tokens[token]) state.tokens[token].status = 'filled'; save();
    jl(F.alerts, { event: 'filled', src, token, symbol: state.tokens[token]?.symbol, early: ev.args.early, tx: l.transactionHash }); log('满额', state.tokens[token]?.symbol || token);
  } else if (ev.name === 'Launched') {
    const x = state.tokens[token] || {}; x.status = 'launched'; x.pair = ev.args.pair; state.tokens[token] = x; save();
    const price = Number(ev.args.poolQuote) / Number(ev.args.poolTokens);
    jl(F.alerts, { event: 'launched', src, token, symbol: x.symbol, pair: ev.args.pair, poolBnb: ethers.formatEther(ev.args.poolQuote), launchPriceBnb: price, tx: l.transactionHash });
    log(`开盘 ${x.symbol || token} pair=${ev.args.pair} 池子 ${ethers.formatEther(ev.args.poolQuote)} BNB 价格 ${price}`);
    for (const P of Object.values(state.positions).filter((q) => q.token === token)) if (!P.launchedAt) { P.launchPrice = price; P.launchedAt = Date.now(); P.pair = ev.args.pair; save(); log(`持仓 ${P.symbol} 开盘，基准价 ${price}`); }
    if (cfg.mode === 'launch') await tryLaunchBuy(token, x);
  }
  stats.lastEvMs = Date.now() - t0;
}

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
function budgetOk(w) { const d = state.daily[w] ||= { day: '', n: 0 }; if (d.day !== today()) { d.day = today(); d.n = 0; } return d.n < (cfg.maxPerDay ?? cfg.maxBuysPerDay); }
// premint buy. test=true -> eth_call + baw preview only, never executes.
export async function tryMint(token, info, why = [], test = false, WX = WS.main) {
  const W = WX, baw = WX.baw, K = WX.name + ':' + token, tag = `[${WX.name}]`;
  if (!test) { if (!cfg.autoBuy) return; if (why.length) return log('跳过（不符合条件）', info.symbol); if (state.buys[K]) return; if (!budgetOk(WX.name)) return log(tag, '今日买入次数已满'); }
  if (info.gate !== false) { const g = await L.read(GATE_DEFAULT, gateI, 'balanceOf', [W.address]).catch(() => 1n); if (g === 0n) { jl(F.alerts, { event: 'skip', wallet: WX.name, token, reason: 'no Agent ID' }); return log(tag, '没有 Agent ID，跳过'); } }
  if (L.BLOCKED.has(token)) return;
  const t0 = Date.now();
  const sharePrice = ethers.parseEther(String(info.sharePriceBnb));
  let want = BigInt(Math.min(cfg.maxShares, info.baseQuota, Math.floor(cfg.buyBNB / Number(info.sharePriceBnb))));
  const [acc, cost, fee] = await L.read(PAD, I, 'previewMint', [token, W.address, want]);
  if (acc === 0n) return log(tag, 'previewMint 0 份', info.symbol);
  const need = cost + fee;
  const reserve = ethers.parseEther(String(cfg.reserveBNB));
  let bal = await L.bnbBal(W.address);
  if (bal < need + reserve) {
    const tu = await ensureBnbWithGang({
      W, walletName: WX.name, needWei: need, reserveWei: reserve,
      fundedToken: token, fundedSymbol: info.symbol, extra: { strategy: 'gang_newmode', venue: 'gang-fly' },
      dry: test, log: (...a) => log(tag, ...a), logTrade: (o) => jl(F.trades, o),
      stillValid: async () => {
        const [acc2] = await L.read(PAD, I, 'previewMint', [token, W.address, want]);
        return acc2 > 0n;
      },
    });
    if (!tu.ok) { jl(F.alerts, { event: 'skip', wallet: WX.name, token, reason: tu.reason || 'BNB 不足', bnb: ethers.formatEther(bal) }); return log(tag, '余额不足，跳过', ethers.formatEther(bal), tu.reason || ''); }
    bal = await L.bnbBal(W.address);
  }
  // pad caps one tx at maxPerTx shares -> split
  const per = BigInt(info.maxPerTx || 10); const chunks = []; for (let left = acc; left > 0n; left -= (left > per ? per : left)) chunks.push(left > per ? per : left);
  const out = [];
  for (const sh of chunks) {
    const v = sharePrice * sh + (sharePrice * sh * BigInt(info.mintFeeBps)) / 10000n;
    const data = I.encodeFunctionData('mintWithBnb', [token, sh, sh, ethers.ZeroAddress]);
    await L.ethCall({ from: W.address, to: PAD, data, value: ethers.toBeHex(v) });   // throws on revert
    const pre = await baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', W.address, '--to', PAD, '--value', String(v), '--inputData', data], 45_000);
    log(`${tag} 预演 ${info.symbol} ${sh}份 ${ethers.formatEther(v)}BNB requestId=${pre?.requestId} requireConfirmation=${pre?.requireConfirmation} ${Date.now() - t0}ms`);
    if (pre?.requireConfirmation) { jl(F.alerts, { event: 'requireConfirmation', wallet: WX.name, token, symbol: info.symbol, risks: pre?.risks }); return { stopped: 'requireConfirmation', pre }; }
    if (test) { out.push({ shares: Number(sh), valueBnb: ethers.formatEther(v), requestId: pre?.requestId, ms: Date.now() - t0 }); continue; }
    const bal0 = await L.read(token, L.erc20, 'balanceOf', [W.address]).catch(() => 0n);
    const ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 150_000);
    if (ex?.status === 'PENDING_CONFIRMATION') { jl(F.alerts, { event: 'requireConfirmation', wallet: WX.name, token, symbol: info.symbol, status: ex.status }); return log('需要 App 确认，停止'); }
    const hash = ex?.txHash; if (!hash) throw new Error('execute 没有返回 txHash');
    const rc = await L.waitReceipt(hash); if (rc.status !== 1) { jl(F.trades, { venue: 'gang-fly', platform: 'gang-fly', strategy: 'gang_newmode', wallet: WX.name, type: 'error', side: 'buy', token, symbol: info.symbol, error: 'mint reverted', hashes: [hash] }); throw new Error('mint 链上失败 ' + hash); }
    const bal1 = await L.read(token, L.erc20, 'balanceOf', [W.address]).catch(() => bal0 + sh * 10n ** 23n);
    const got = bal1 - bal0;
    const first = !state.buys[K]; state.buys[K] = { ...(state.buys[K] || {}), at: ts(), shares: Number(sh) + (state.buys[K]?.shares || 0) }; if (first) state.daily[WX.name].n++;
    const P = state.positions[K] ||= { wallet: WX.name, token, symbol: info.symbol, shares: 0, minted: '0', costBnb: 0, mintAt: Date.now(), sold: '0', steps: {}, hashes: [] };
    P.shares += Number(sh); P.minted = String(BigInt(P.minted) + got); P.costBnb += Number(ethers.formatEther(v)); P.hashes.push(hash); P.sharePrice = String(sharePrice); save();
    jl(F.trades, { venue: 'gang-fly', platform: 'gang-fly', strategy: 'gang_newmode', wallet: WX.name, type: 'buy', reason: '持续打新 开盘前打新', token, symbol: info.symbol, bnbSpent: Number(ethers.formatEther(v)), tokens: ethers.formatEther(got), shares: Number(sh), hashes: [hash], ftMs: Date.now() - t0 });
    log(`${tag} 已打新 ${info.symbol} ${sh}份 得 ${ethers.formatEther(got)} 枚 tx=${hash} ${Date.now() - t0}ms`);
  }
  return out;
}
async function tryLaunchBuy(token, x) {
  if (!cfg.autoBuy || state.buys['main:' + token] || !budgetOk('main')) return;
  if (x.sellTaxBps > cfg.maxSellTaxBps) return;
  {
    const need = ethers.parseEther(String(cfg.launchBuyBNB));
    const reserve = ethers.parseEther(String(cfg.reserveBNB));
    const balL = await L.bnbBal(WS.main.address);
    if (balL < need + reserve) {
      const tu = await ensureBnbWithGang({
        W: WS.main, walletName: 'main', needWei: need, reserveWei: reserve,
        fundedToken: token, fundedSymbol: x.symbol, extra: { strategy: 'gang_newmode', side: 'launchBuy' },
        log, logTrade: (o) => jl(F.trades, o),
      });
      if (!tu.ok) return log('开盘买入跳过', tu.reason || 'BNB 不足');
    }
  }
  execFile('node', [CODE + 'ft.mjs', 'buy', token, String(cfg.launchBuyBNB), '--wallet', 'main', '--v2', ...(DRY ? ['--dry'] : [])], { timeout: 180_000, env: process.env }, (e, so, se) => {
    state.buys['main:' + token] = { at: ts(), launchBuy: cfg.launchBuyBNB, ok: !e }; state.daily.main.n++; save();
    jl(F.trades, { bot: 'gang_newmode', side: 'launchBuy', token, symbol: x.symbol, bnb: cfg.launchBuyBNB, out: String(so).slice(-400), err: e ? String(se || e.message).slice(0, 300) : null }); log('开盘买入结果', String(so).slice(-200));
  });
}

// ---- HTTP poll (backfill + backup to ws), every 2s ----
async function poll() {
  try {
    const head = await L.rpc((p) => p.getBlockNumber());
    if (!state.lastBlock) state.lastBlock = head - 50;
    let from = state.lastBlock + 1; if (head - from > 4000) from = head - 4000;
    if (from <= head) {
      const logs = await getLogsAny({ address: PAD, topics: TOPICS, fromBlock: from, toBlock: head });
      for (const l of logs) await onLog(l, 'poll').catch((e) => log('处理失败', e.shortMessage || e.message));
      state.lastBlock = head; stats.polled++; save();
    }
  } catch (e) { stats.pollErr = (e.shortMessage || e.message).slice(0, 120); }
}
async function getLogsAny(q) { const raw = await L.getLogsChunked({ address: q.address, topics: q.topics }, Number(q.fromBlock), Number(q.toBlock), 500); return raw.map((l) => ({ ...l, blockNumber: Number(l.blockNumber), index: Number(l.logIndex) })); }
let wsIdx = 0;
function connectWs() {
  const url = L.WSS[wsIdx++ % L.WSS.length]; stats.ws = url; let lastHead = Date.now();
  const s = new WebSocket(url, { handshakeTimeout: 8000 });
  const hb = setInterval(() => { if (Date.now() - lastHead > 15_000) { log('ws 15s 无新区块，重连'); s.terminate(); } }, 5000);
  s.on('open', () => { log('ws 已连接', url); s.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['logs', { address: PAD, topics: TOPICS }] })); s.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_subscribe', params: ['newHeads'] })); });
  s.on('message', (b) => { let m; try { m = JSON.parse(b); } catch { return; } const r = m.params?.result; if (r?.topics) { stats.wsEvents++; r.blockNumber = Number(r.blockNumber); onLog(r, 'ws').catch((e) => log('处理失败', e.message)); } else if (r?.parentHash) { lastHead = Date.now(); stats.lastHeadAt = ts(); } });
  s.on('error', (e) => log('ws error', e.message));
  s.on('close', () => { clearInterval(hb); setTimeout(connectWs, 2000); });
}


// ================= exits =================
const pairI = L.iface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);
let DRY_SELL = false;
const busy = new Set();
async function poolPrice(P) {
  if (!P.pair) { const sl = await L.read(PAD, I, 'sales', [P.token]); P.pair = sl.pair; }
  if (!P.t0) P.t0 = (await L.read(P.pair, pairI, 'token0')).toLowerCase();
  const [r0, r1] = await L.read(P.pair, pairI, 'getReserves');
  return P.t0 === P.token ? Number(r1) / Number(r0) : Number(r0) / Number(r1);
}
const qty = (wei) => { const s = ethers.formatEther(wei); const [a, b = ''] = s.split('.'); return b ? `${a}.${b.slice(0, 6)}` : a; };
async function sellTok(P, amt, reason) { const W = WS[P.wallet || 'main'], baw = W.baw;
  const t0 = Date.now(); const q = qty(amt);
  if (DRY_SELL) { const r = await baw(['market-order', 'quote', '--binanceChainId', '56', '--fromTokenQty', q, '--fromToken', P.token, '--toToken', L.BNB_NATIVE]); log(`[测试] 会卖出 ${P.symbol} ${q} 枚（${reason}）报价 ${r?.toCoinAmount} BNB`); return { dry: true, quote: r?.toCoinAmount }; }
  log(`[${P.wallet}] 卖出 ${P.symbol} ${q} 枚：${reason}`);
  const sw = await baw(['market-order', 'swap', '--binanceChainId', '56', '--fromTokenQty', q, '--fromToken', P.token, '--toToken', L.BNB_NATIVE, '--slippage', String(cfg.sellSlippage ?? 5), '--gasLevel', 'HIGH'], 120_000);
  if (sw?.requireConfirmation) { jl(F.alerts, { event: 'requireConfirmation', wallet: P.wallet, token: P.token, symbol: P.symbol, side: 'sell' }); throw new Error('requireConfirmation'); }
  let o = null;
  for (const end = Date.now() + 120_000; Date.now() < end; await L.sleep(1500)) { o = (await baw(['market-order', 'list', '--orderId', String(sw.orderId)], 20_000).catch(() => null))?.list?.[0]; if (o?.status === 'FINISHED' || o?.status === 'FAILED') break; }
  if (o?.status !== 'FINISHED') { jl(F.trades, { venue: 'gang-fly', platform: 'gang-fly', strategy: 'gang_newmode', wallet: P.wallet, type: 'error', side: 'sell', token: P.token, symbol: P.symbol, reason, error: `market-order ${o?.status || '超时'}`, orderId: sw?.orderId }); throw new Error(`卖出 ${o?.status || '超时'}`); }
  P.sold = String(BigInt(P.sold || '0') + amt); P.bnbBack = (P.bnbBack || 0) + Number(o.toTokenActualQty); save();
  jl(F.trades, { venue: 'gang-fly', platform: 'gang-fly', strategy: 'gang_newmode', wallet: P.wallet, type: 'sell', reason, token: P.token, symbol: P.symbol, tokens: q, bnbReceived: Number(o.toTokenActualQty), hashes: [o.txHash], orderId: sw.orderId, ftMs: Date.now() - t0 });
  log(`[${P.wallet}] 已卖出 ${P.symbol} ${q} 枚 → ${o.toTokenActualQty} BNB tx=${o.txHash}`);
  return o;
}
async function withdrawAll(P, sold) { const W = WS[P.wallet || 'main'], baw = W.baw;
  const a = await L.read(PAD, I, 'accounts', [P.token, W.address]); const sh = BigInt(a.preShares);
  if (sh === 0n) { P.closed = 'no shares'; save(); return; }
  const [payout] = await L.read(PAD, I, 'previewWithdraw', [P.token, W.address, sh]);
  const data = I.encodeFunctionData('withdraw', [P.token, sh, (payout * 99n) / 100n]);
  await L.ethCall({ from: W.address, to: PAD, data });
  const reason = `24 小时卖出进度 ${sold / 100}% < 30%，按原价退回`;
  if (DRY_SELL) { log(`[测试] 会退回 ${P.symbol} ${sh} 份，约 ${ethers.formatEther(payout)} BNB`); return; }
  const pre = await baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', W.address, '--to', PAD, '--value', '0', '--inputData', data], 45_000);
  if (pre?.requireConfirmation) { jl(F.alerts, { event: 'requireConfirmation', wallet: P.wallet, token: P.token, symbol: P.symbol, side: 'withdraw' }); P.steps.withdrawBlocked = true; save(); return; }
  const ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 150_000); const hash = ex?.txHash; if (!hash) throw new Error('withdraw 没有 txHash');
  const rc = await L.waitReceipt(hash); if (rc.status !== 1) throw new Error('withdraw 链上失败 ' + hash);
  P.closed = 'withdrawn'; P.bnbBack = Number(ethers.formatEther(payout)); save();
  jl(F.trades, { venue: 'gang-fly', platform: 'gang-fly', strategy: 'gang_newmode', wallet: P.wallet, type: 'sell', reason, token: P.token, symbol: P.symbol, tokens: ethers.formatEther(sh * 10n ** 23n), shares: Number(sh), bnbReceived: Number(ethers.formatEther(payout)), hashes: [hash] });
  log(`[${P.wallet}] 已退回 ${P.symbol} ${sh} 份 → ${ethers.formatEther(payout)} BNB tx=${hash}`);
}
async function checkPos(P) { const W = WS[P.wallet || 'main'], baw = W.baw;
  if (P.closed || busy.has(P.token)) return; busy.add(P.token);
  try {
    if (!P.launchedAt) {
      const sl = await L.read(PAD, I, 'sales', [P.token]);
      if (sl.launched) { P.launchPrice = Number(sl.basePrice) / 1e23; P.launchedAt = Date.now(); P.pair = sl.pair; save(); log(`持仓 ${P.symbol} 已开盘（轮询发现），基准价 ${P.launchPrice}`); }
      else if (!Number(sl.filledAt) && Date.now() - P.mintAt > 24 * 3600e3 && Number(sl.sold) < 3000 && !P.steps.withdrawBlocked) await withdrawAll(P, Number(sl.sold));
      return;
    }
    const price = await poolPrice(P); const mult = price / P.launchPrice; P.mult = mult; P.priceAt = ts();
    const minted = BigInt(P.minted); const bal = await L.read(P.token, L.erc20, 'balanceOf', [W.address]);
    if (bal === 0n) { P.closed = 'zero balance'; save(); return; }
    const floor = (minted * 60n) / 100n; const half = minted / 2n;
    const capped = (want) => { const room = bal > floor ? bal - floor : 0n; return want < room ? want : room; };
    if (P.manual) { if (!P.lastLog || Date.now() - P.lastLog > 600e3 || (mult < 0.8 && !P.below08)) { P.lastLog = Date.now(); if (mult < 0.8) P.below08 = true; log(`[只记录] ${P.symbol} 现价 ${price.toExponential(3)}，开盘价的 ${mult.toFixed(2)}x，持有 ${qty(bal)}`); save(); } return; }
    if (mult < 0.8) { await sellTok(P, bal, `跌破开盘价 0.8x（${mult.toFixed(2)}x），全部卖出`); P.closed = 'stop'; save(); return; }
    if (mult >= 2 && !P.steps.tp2x) { P.steps.tp2x = true; save(); const a = capped(half); if (a > 0n) await sellTok(P, a, `到开盘价 2x（${mult.toFixed(2)}x），卖一半回本（保留 ≥60%）`); return; }
    if (!P.steps.t30 && Date.now() - P.launchedAt >= 30 * 60e3) { P.steps.t30 = true; save(); if (mult < 1.5) { const a = capped(half); if (a > 0n) await sellTok(P, a, `开盘 30 分钟只有 ${mult.toFixed(2)}x（<1.5x），卖一半（保留 ≥60%）`); } }
  } catch (e) { log('持仓检查失败', P.symbol, (e.shortMessage || e.message).slice(0, 160)); }
  finally { busy.delete(P.token); }
}
const posLoop = async () => { await Promise.allSettled(Object.values(state.positions).map((P) => checkPos(P))); };
const EXIT_TEST = process.argv.find((a) => a.startsWith('--exit-test='))?.slice(12);
if (EXIT_TEST) { // dry: fake a non-manual copy of a position with a forced launch price multiple, quote-only sells
  DRY_SELL = true; SAVE_OFF = true; const [tk, m, age] = EXIT_TEST.split(','); const src = state.positions['main:' + tk.toLowerCase()];
  const P = { ...JSON.parse(JSON.stringify(src)), manual: false, noStop: false, steps: {} };
  const price = await poolPrice(P); P.launchPrice = price / Number(m); P.launchedAt = Date.now() - Number(age || 0) * 60e3;
  P.minted = (await L.read(P.token, L.erc20, 'balanceOf', [WS.main.address])).toString();
  await checkPos(P); process.exit(0);
}

const TEST = process.argv.find((a) => a.startsWith('--test='))?.slice(7);
if (TEST) {
  const tk = TEST.toLowerCase(); let info = state.tokens[tk];
  if (!info) { await poll(); info = state.tokens[tk]; }
  if (!info) { console.log('state 里没有这个币；用 --scan 先扫创建事件'); process.exit(1); }
  const wn = process.argv.find((a) => a.startsWith('--wallet='))?.slice(9) || 'main'; SAVE_OFF = true;
  console.log(JSON.stringify(await tryMint(tk, info, [], true, WS[wn]), null, 1)); process.exit(0);
}
if (process.argv.includes('--scan')) { // one-off: load Created events since pad startBlock (no alerts/buys)
  const head = await L.rpc((p) => p.getBlockNumber()); const save0 = cfg.autoBuy; cfg.autoBuy = false;
  for (let b = Number(cfg.padStartBlock || 130634782); b <= head; b += 5000) { const logs = await getLogsAny({ address: PAD, topics: TOPICS, fromBlock: b, toBlock: Math.min(b + 4999, head) }); for (const l of logs) { seen.add('x'); const ev = I.parseLog(l); const tk = ev.args.token.toLowerCase(); if (ev.name === 'Created') { const c = ev.args.cfg; state.tokens[tk] = { token: tk, symbol: ev.args.symbol, sharePriceBnb: ethers.formatEther(ev.args.basePrice), raiseBnb: ethers.formatEther(c.raiseBnb), baseQuota: Number(c.baseQuota), maxPerTx: Number(c.maxPerTx), mintFeeBps: Number(c.mintFeeBps), sellTaxBps: Number(c.sellTaxBps), devCutBps: Number(c.devCutBps), status: 'minting', block: l.blockNumber }; } else if (ev.name === 'Filled' && state.tokens[tk]) state.tokens[tk].status = 'filled'; else if (ev.name === 'Launched' && state.tokens[tk]) state.tokens[tk].status = 'launched'; } }
  state.lastBlock = head; save(); cfg.autoBuy = save0; console.log(Object.values(state.tokens).map((t) => `${t.symbol} ${t.token} ${t.status}`).join('\n')); process.exit(0);
}
log(`gang_newmode 启动 pid=${process.pid} autoBuy=${cfg.autoBuy} mode=${cfg.mode}`);
connectWs(); setInterval(poll, 2000); poll(); setInterval(posLoop, 3000); posLoop();
