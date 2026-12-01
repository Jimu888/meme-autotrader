// Shared GANG→BNB top-up for inner-market auto-buys .
// When a buy already qualifies but that wallet is short of BNB, sell just enough
// main GANG (0x0c6302401aa5325C2E36F170f52C00B1d220B405, 18 decimals) on the
// precomputed Pancake V2 route GANG→WBNB to cover that one order + the caller's
// existing gas reserve + a 5% buffer and a 0.001 BNB gas cushion.
// Does not change buy criteria, tiers, sizing, TP/SL, or kill switches.
// Quote first; abort if price impact >5% or GANG is insufficient (caller then
// skips as before). Nonce must be clear; approve (if needed) and swap are
// sequential; receipt and the BNB balance increase are verified before the
// caller proceeds with the buy. Rest of GANG stays untouched.
import * as L from './lib.mjs';
import * as FP from './fastpath.mjs';
import { getParams } from './unified/loader.mjs';

const { ethers } = L;
export const GANG = L.GANG;
export const PATH = [L.GANG, L.WBNB];
export const IMPACT_MAX = 0.05;
export const BUFFER_BPS = 500;
export const GAS_CUSHION = ethers.parseEther('0.001');
export const SLIP_PCT = 5;
function tu() {
  const p = getParams('gang_bnb_topup');
  return {
    impactMax: p?.impact_max ?? IMPACT_MAX,
    bufferBps: p?.buffer_bps ?? BUFFER_BPS,
    gasCushion: p?.gas_cushion_bnb != null ? ethers.parseEther(String(p.gas_cushion_bnb)) : GAS_CUSHION,
    slipPct: p?.slip_pct ?? SLIP_PCT,
  };
}

const routerI = L.iface([
  'function getAmountsOut(uint256,address[]) view returns (uint256[])',
  'function getAmountsIn(uint256,address[]) view returns (uint256[])',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);

export async function quoteTopup({ address, needWei, reserveWei, bufferBps, gasCushionWei } = {}) {
  const live = tu();
  bufferBps = bufferBps ?? live.bufferBps;
  gasCushionWei = gasCushionWei ?? live.gasCushion;
  needWei = BigInt(needWei);
  reserveWei = BigInt(reserveWei);
  const [bnb, gang] = await Promise.all([
    L.bnbBal(address),
    L.read(L.GANG, L.erc20, 'balanceOf', [address]),
  ]);
  const target = needWei + reserveWei;
  if (bnb >= target) return { needed: false, ok: true, address, bnb, gang, target, needWei, reserveWei };

  const shortfall = target - bnb;
  if (!(gang > 0n)) {
    return { needed: true, ok: false, reason: 'GANG 余额为 0，无法补 BNB', bnb, gang, target, shortfall, wantOut: 0n };
  }
  const wantOut = shortfall * (10000n + BigInt(bufferBps)) / 10000n + BigInt(gasCushionWei);
  let ins, spotOut;
  try {
    [ins, spotOut] = await Promise.all([
      L.read(L.PCS_ROUTER, routerI, 'getAmountsIn', [wantOut, PATH]),
      L.read(L.PCS_ROUTER, routerI, 'getAmountsOut', [ethers.parseEther('1'), PATH]).then((o) => o[1]),
    ]);
  } catch (e) {
    return { needed: true, ok: false, reason: 'GANG/BNB 池子报价失败：' + String(e.shortMessage || e.message).slice(0, 140), bnb, gang, target, shortfall, wantOut };
  }
  const gangIn = ins[0];
  let execOut;
  try { execOut = (await L.read(L.PCS_ROUTER, routerI, 'getAmountsOut', [gangIn, PATH]))[1]; }
  catch (e) { return { needed: true, ok: false, reason: 'GANG 卖出报价失败：' + String(e.shortMessage || e.message).slice(0, 140), bnb, gang, target, shortfall, wantOut, gangIn }; }

  const spotForSize = gangIn * spotOut / ethers.parseEther('1');
  const impact = spotForSize <= 0n ? 1 : execOut >= spotForSize ? 0 : Number((spotForSize - execOut) * 1000000n / spotForSize) / 1000000;
  if (gang < gangIn) {
    return { needed: true, ok: false, reason: `GANG 余额不足（有 ${ethers.formatEther(gang)}，需要 ${ethers.formatEther(gangIn)}）`, bnb, gang, target, shortfall, wantOut, gangIn, execOut, impact };
  }
  if (!(impact <= tu().impactMax)) {
    return { needed: true, ok: false, reason: `GANG 换 BNB 价格冲击 ${(impact * 100).toFixed(2)}% 超过 5%`, bnb, gang, target, shortfall, wantOut, gangIn, execOut, impact };
  }
  return { needed: true, ok: true, address, bnb, gang, target, needWei, reserveWei, shortfall, wantOut, gangIn, execOut, spotOut, impact, minOut: L.minOut(execOut, tu().slipPct) };
}

let chain = Promise.resolve();
const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

export async function nonceStatus(address) {
  const [latest, pending] = await Promise.all([
    L.rpc((p) => p.getTransactionCount(address, 'latest')),
    L.rpc((p) => p.getTransactionCount(address, 'pending')),
  ]);
  return { latest, pending, clear: Number(pending) <= Number(latest) };
}

async function sendTx(W, baw, label, to, value, data, log) {
  const ns = await nonceStatus(W.address);
  if (!ns.clear) throw new Error(`${label}：钱包有未确认交易 (latest=${ns.latest} pending=${ns.pending})，跳过`);
  const pre = await baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', W.address, '--to', to, '--value', String(value), '--inputData', data], 45_000);
  const g = FP.previewGate(pre);
  if (!g.ok) throw new Error(`${label}：${g.reason}`);
  const ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 150_000);
  if (ex?.status === 'PENDING_CONFIRMATION') throw new Error(`${label}：执行后要求 App 确认`);
  if (!ex?.txHash) throw new Error(`${label}：没有 txHash（${ex?.status}）`);
  const rc = await FP.waitFinal(ex.txHash, { W, tier: 'snipe', log: (m) => log?.(label + '：' + m) });
  if (!rc || rc.status !== 1) throw new Error(`${label}：链上失败 ${ex.txHash}`);
  return ex.txHash;
}

export async function ensureBnbWithGang({
  W, walletName, needWei, reserveWei,
  fundedToken, fundedSymbol, extra,
  dry = false, log = () => {}, logTrade,
  stillValid,
} = {}) {
  if (!W?.address) throw new Error('ensureBnbWithGang: missing wallet');
  return serial(async () => {
    const q = await quoteTopup({ address: W.address, needWei, reserveWei });
    if (!q.needed) return q;
    const impactTxt = q.impact != null ? `${(q.impact * 100).toFixed(2)}%` : '?';
    log(`GANG 补 BNB：还差 ${ethers.formatEther(q.shortfall || 0n)} BNB，计划卖 ${q.gangIn ? ethers.formatEther(q.gangIn) : '?'} GANG（冲击 ${impactTxt}）${dry ? ' [DRY]' : ''}`);
    if (!q.ok) {
      logTrade?.({ type: 'skip', reason: q.reason, token: fundedToken, symbol: fundedSymbol, wallet: walletName, bnb: ethers.formatEther(q.bnb), gang: ethers.formatEther(q.gang), ...extra });
      return q;
    }
    if (dry) {
      logTrade?.({ type: 'gang_topup', dry: true, wallet: walletName, token: fundedToken, symbol: fundedSymbol, gangSold: ethers.formatEther(q.gangIn), bnbReceived: ethers.formatEther(q.execOut), bnbWant: ethers.formatEther(q.wantOut), impact: +q.impact.toFixed(4), tx: null, ...extra });
      return { ...q, dry: true };
    }

    const baw = L.makeBaw(W);
    const hashes = [];
    try {
      const allow = await L.read(L.GANG, L.erc20, 'allowance', [W.address, L.PCS_ROUTER]);
      if (allow < q.gangIn) {
        const h = await sendTx(W, baw, '授权 GANG', L.GANG, 0n, L.erc20.encodeFunctionData('approve', [L.PCS_ROUTER, q.gangIn]), log);
        hashes.push(h);
      }
      // Refresh minOut for the same GANG amount (allowance already set to q.gangIn). Do not resize up.
      const execOut = (await L.read(L.PCS_ROUTER, routerI, 'getAmountsOut', [q.gangIn, PATH]))[1];
      const spotForSize = q.gangIn * q.spotOut / ethers.parseEther('1');
      const impact = spotForSize <= 0n ? 1 : execOut >= spotForSize ? 0 : Number((spotForSize - execOut) * 1000000n / spotForSize) / 1000000;
      if (!(impact <= tu().impactMax)) {
        const reason = `GANG 换 BNB 价格冲击 ${(impact * 100).toFixed(2)}% 超过 5%（发送前复查）`;
        logTrade?.({ type: 'skip', reason, token: fundedToken, symbol: fundedSymbol, wallet: walletName, ...extra });
        return { needed: true, ok: false, reason, gangIn: q.gangIn, execOut, impact, hashes };
      }
      const minOut = L.minOut(execOut, tu().slipPct);
      const bnb0 = await L.bnbBal(W.address);
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 120);
      const data = routerI.encodeFunctionData('swapExactTokensForETHSupportingFeeOnTransferTokens', [q.gangIn, minOut, PATH, W.address, deadline]);
      const h = await sendTx(W, baw, 'GANG 换 BNB', L.PCS_ROUTER, 0n, data, log);
      hashes.push(h);
      const rcBlock = (await L.waitReceipt(h).catch(() => null))?.blockNumber;
      const [bnb1] = await L.balsAfterTx(W.address, async () => 0n, bnb0, 0n, { receiptBlock: rcBlock });
      const received = bnb1 > bnb0 ? bnb1 - bnb0 : 0n;
      const rec = {
        type: 'gang_topup', wallet: walletName, token: fundedToken, symbol: fundedSymbol,
        gangSold: ethers.formatEther(q.gangIn), bnbReceived: ethers.formatEther(received),
        tx: h, hashes, impact: +impact.toFixed(4), ...extra,
      };
      if (bnb1 < BigInt(needWei) + BigInt(reserveWei)) {
        rec.note = '到账后 BNB 仍不够订单+保留';
        rec.bnbAfter = ethers.formatEther(bnb1);
        logTrade?.(rec);
        return { needed: true, ok: false, reason: `到账后 BNB 仍不足（有 ${ethers.formatEther(bnb1)}，需要 ${ethers.formatEther(BigInt(needWei) + BigInt(reserveWei))}）`, topped: true, hashes, received, tx: h };
      }
      logTrade?.(rec);
      log(`✓ GANG 补 BNB 成交 卖 ${ethers.formatEther(q.gangIn)} GANG → +${ethers.formatEther(received)} BNB tx=${h}`);
      if (typeof stillValid === 'function') {
        let fresh = false;
        try { fresh = await stillValid(); } catch { fresh = false; }
        if (!fresh) return { needed: true, ok: false, reason: 'top-up 后信号已过期，跳过买入', topped: true, hashes, received, tx: h };
      }
      return { ...q, ok: true, topped: true, hashes, received, tx: h, execOut, impact };
    } catch (e) {
      const reason = String(e.shortMessage || e.message || e).slice(0, 220);
      log('GANG 补 BNB 失败', reason);
      logTrade?.({ type: 'error', side: 'gang_topup', wallet: walletName, token: fundedToken, symbol: fundedSymbol, error: reason, hashes, ...extra });
      return { needed: true, ok: false, reason, hashes };
    }
  });
}

function fmtQ(q) {
  const num = (v) => (typeof v === 'bigint' ? ethers.formatEther(v) : v);
  const out = {};
  for (const [k, v] of Object.entries(q)) out[k] = num(v);
  if (q.impact != null) out.impactPct = +(q.impact * 100).toFixed(4);
  return out;
}

// Quote-only CLI: node gang_bnb_topup.mjs --quote [--usdt 50]  [--reserve 0.02]
if (process.argv.includes('--quote')) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
  const walletName = 'main';
  const usdt = Number(arg('--usdt', '50'));
  const reserve = ethers.parseEther(String(arg('--reserve', '0.02')));
  const W = L.WALLETS[walletName];
  if (!W) { console.error('unknown wallet'); process.exit(1); }
  const bnbUsd = await L.bnbUsd();
  const needWei = ethers.parseEther((usdt / bnbUsd).toFixed(8));
  const q = await quoteTopup({ address: W.address, needWei, reserveWei: reserve });
  console.log(JSON.stringify({ wallet: walletName, address: W.address, usdt, bnbUsd, orderBnb: ethers.formatEther(needWei), reserveBnb: ethers.formatEther(reserve), ...fmtQ(q) }, null, 2));
}
