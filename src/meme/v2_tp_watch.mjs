#!/usr/bin/env node
// V2 Auto Take-Profit Watcher: when a V2 live position reaches >= 2.0x (2 consecutive checks),
// automatically sells 50% of original BNB principal (targetBnb = 0.5 * bnbSpent, capped at 35% of holdings)
// leaving ~65%-75% tokens to ride bigger upside.
// Share edition: paper positions are simulated (never signed or sent); real exits go through the package wallet layer.
import fs from 'node:fs';
import * as L from '../lib.mjs';
import { MEME_DIR } from '../core/paths.mjs';
import { v2Wallet, v2Send, isPaperV2 } from './v2_wallet.mjs';

const { ethers } = L;
const DIR = MEME_DIR;
const F = {
  bought: DIR + 'v2_live_bought.json',
  trades: DIR + 'v2_live_trades.jsonl',
  alerts: DIR + 'v2_tp_alerts.jsonl',
  status: DIR + 'v2_tp_status.json',
};

const NATIVE_BNB = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const WBNB = L.WBNB;
const PCS_ROUTER = L.PCS_ROUTER;
const KYBER_HEADERS = { 'x-client-id': 'meme-autotrader', 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' };
const POLL_MS = 18_000;
const NEED_CONSECUTIVE = 2;
const TARGET_MULT = 2.0;
const PRINCIPAL_SELL_RATIO = 0.5;
const TAX_SLIP_BUFFER = 1.03;
const MAX_SELL_FRAC = 0.35;
const SLIPPAGE_BPS = 1500;

const ERC20_IFACE = L.iface([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
]);
const PCS_IFACE = L.iface([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);

const nowIso = () => new Date().toISOString();
const bjTime = (ms = Date.now()) => new Date(ms + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' 北京时间';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadBought() {
  if (!fs.existsSync(F.bought)) return {};
  try { return JSON.parse(fs.readFileSync(F.bought, 'utf8')); } catch { return {}; }
}
function saveBought(obj) {
  const tmp = F.bought + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, F.bought);
}
function appendJsonl(path, rec) {
  fs.appendFileSync(path, JSON.stringify(rec) + '\n');
}

async function fetchJson(url, opts = {}, timeoutMs = 15000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ac.signal });
    const txt = await r.text();
    try { return { ok: r.ok, status: r.status, data: JSON.parse(txt) }; }
    catch { return { ok: false, status: r.status, raw: txt.slice(0, 200) }; }
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message || e) };
  } finally {
    clearTimeout(t);
  }
}

async function getDexInfo(tokenAddr) {
  const r = await fetchJson('https://api.dexscreener.com/tokens/v1/bsc/' + tokenAddr);
  if (!r.ok || !Array.isArray(r.data) || !r.data.length) return null;
  let best = null;
  for (const p of r.data) {
    if (!best || Number(p?.liquidity?.usd || 0) > Number(best?.liquidity?.usd || 0)) best = p;
  }
  return best;
}

async function kyberSellRoute(tokenIn, amountInWei) {
  const url = `https://aggregator-api.kyberswap.com/bsc/api/v1/routes?tokenIn=${tokenIn}&tokenOut=${NATIVE_BNB}&amountIn=${amountInWei.toString()}`;
  const r = await fetchJson(url, { headers: KYBER_HEADERS });
  if (!r.ok || !r.data?.data?.routeSummary) {
    return { ok: false, error: 'kyber_route_fail: ' + JSON.stringify(r.data || r.error || r.status).slice(0, 140) };
  }
  const summary = r.data.data.routeSummary;
  const hops = [];
  for (const path of (summary.route || [])) {
    for (const seg of (path || [])) {
      if (seg.exchange) hops.push(seg.exchange);
    }
  }
  return {
    ok: true,
    summary,
    amountOutWei: BigInt(summary.amountOut || '0'),
    route: 'kyberswap:' + ([...new Set(hops)].join('+') || 'multi-hop'),
  };
}

async function kyberSellBuild(tokenIn, amountInWei, walletAddr, slippageBps = SLIPPAGE_BPS) {
  const rr = await kyberSellRoute(tokenIn, amountInWei);
  if (!rr.ok) return rr;
  const br = await fetchJson('https://aggregator-api.kyberswap.com/bsc/api/v1/route/build', {
    method: 'POST',
    headers: KYBER_HEADERS,
    body: JSON.stringify({
      routeSummary: rr.summary,
      sender: walletAddr,
      recipient: walletAddr,
      slippageTolerance: Number(slippageBps),
    }),
  });
  if (!br.ok || !br.data?.data?.data || !br.data?.data?.routerAddress) {
    return { ok: false, error: 'kyber_build_fail: ' + JSON.stringify(br.data || br.error || br.status).slice(0, 140) };
  }
  const b = br.data.data;
  return {
    ok: true,
    engine: 'kyberswap',
    route: rr.route,
    routerAddress: b.routerAddress,
    amountOutWei: BigInt(b.amountOut || rr.amountOutWei),
    tx: { to: b.routerAddress, data: b.data, value: 0n },
  };
}

async function pcsV2SellBuild(tokenIn, quoteAddr, amountInWei, walletAddr, slippageBps = SLIPPAGE_BPS) {
  const paths = [];
  const qLow = String(quoteAddr || '').toLowerCase();
  if (qLow && qLow !== WBNB.toLowerCase()) {
    paths.push([ethers.getAddress(tokenIn), ethers.getAddress(quoteAddr), WBNB]);
  }
  paths.push([ethers.getAddress(tokenIn), WBNB]);

  for (const path of paths) {
    try {
      const amounts = await L.read(PCS_ROUTER, PCS_IFACE, 'getAmountsOut', [amountInWei, path]);
      const out = BigInt(amounts[amounts.length - 1]);
      if (out <= 0n) continue;
      const minOut = (out * BigInt(10000 - Number(slippageBps))) / 10000n;
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 180);
      const data = PCS_IFACE.encodeFunctionData('swapExactTokensForETHSupportingFeeOnTransferTokens', [amountInWei, minOut, path, walletAddr, deadline]);
      return {
        ok: true,
        engine: 'pancakeswap-v2',
        route: 'pcs-v2:' + (path.length === 3 ? 'token->quote->WBNB' : 'token->WBNB'),
        routerAddress: PCS_ROUTER,
        amountOutWei: out,
        tx: { to: PCS_ROUTER, data, value: 0n },
      };
    } catch {}
  }
  return { ok: false, error: 'pcs_v2_sell_no_route' };
}

function calcSellPlan(bnbSpent, valBnb, tokBalWei, principalSellRatio = PRINCIPAL_SELL_RATIO, maxSellFrac = MAX_SELL_FRAC) {
  const targetBnb = principalSellRatio * bnbSpent;
  const rawFrac = valBnb > 0 ? (targetBnb / valBnb) * TAX_SLIP_BUFFER : 0;
  const sellFrac = Math.min(maxSellFrac, Math.max(0, rawFrac));
  const bps = BigInt(Math.round(sellFrac * 10000));
  const sellAmountWei = (tokBalWei * bps) / 10000n;
  return {
    targetBnb: +targetBnb.toFixed(6),
    sellFrac: +sellFrac.toFixed(4),
    soldPct: +(sellFrac * 100).toFixed(2),
    remainPct: +((1 - sellFrac) * 100).toFixed(2),
    sellAmountWei,
  };
}

async function getBnbPriceUsd() {
  const r = await fetchJson('https://api.dexscreener.com/tokens/v1/bsc/' + WBNB);
  if (r.ok && Array.isArray(r.data) && r.data.length) {
    const p = r.data.find((x) => Number(x?.priceUsd || 0) > 100);
    if (p) return Number(p.priceUsd);
  }
  return 600;
}

async function quoteHoldingsBnb(token, tokBalWei, decimals, ds) {
  const kr = await kyberSellRoute(token, tokBalWei);
  if (kr.ok && kr.amountOutWei > 0n) {
    return { valBnb: Number(ethers.formatEther(kr.amountOutWei)), source: 'kyberswap', route: kr.route };
  }
  const human = Number(ethers.formatUnits(tokBalWei, decimals));
  const qSym = String(ds?.quoteToken?.symbol || '').toUpperCase();
  if (qSym === 'WBNB' || qSym === 'BNB') {
    const priceNative = Number(ds?.priceNative || 0);
    if (priceNative > 0) return { valBnb: human * priceNative, source: 'dexscreener_wbnb', route: 'dexscreener' };
  }
  const priceUsd = Number(ds?.priceUsd || 0);
  if (priceUsd > 0) {
    const bnbUsd = await getBnbPriceUsd();
    return { valBnb: (human * priceUsd) / bnbUsd, source: 'dexscreener_usd', route: 'dexscreener' };
  }
  return { valBnb: 0, source: 'none', route: 'none' };
}


// Send through the package wallet layer. Paper positions are simulated: nothing is signed or sent.
async function sendTx(tx, pos) {
  if (Boolean(pos?.paper) || isPaperV2()) return { status: 1, blockNumber: 0, gasUsed: 0n, gasPrice: 0n, paper: true };
  return v2Send(tx);
}
const isPaperPos = (pos) => Boolean(pos?.paper) || isPaperV2();
// Remaining simulated token balance (wei) of a paper position.
async function paperTokBalWei(token, pos) {
  if (pos.paperTokensWei != null) return BigInt(pos.paperTokensWei);
  const dec = await L.read(token, ERC20_IFACE, 'decimals', []).then(Number).catch(() => 18);
  return ethers.parseUnits(Number(pos.tokensReceived || 0).toFixed(Math.min(dec, 8)), dec);
}

async function runDryRun(tokenRaw, costBnb, simMult = 2.0, walletName = 'main') {
  const token = tokenRaw.toLowerCase();
  const W = v2Wallet();

  const [ds, decimals, realBalWei] = await Promise.all([
    getDexInfo(token),
    L.read(token, ERC20_IFACE, 'decimals', []).then(Number).catch(() => 18),
    L.read(token, ERC20_IFACE, 'balanceOf', [W.address]).then(BigInt).catch(() => 0n),
  ]);
  const symbol = ds?.baseToken?.symbol || 'UNKNOWN';
  const quoteSym = ds?.quoteToken?.symbol || 'UNKNOWN';
  const quoteAddr = ds?.quoteToken?.address || null;
  const priceNative = Number(ds?.priceNative || 0);

  // Simulate a 2.0x position in tokens worth (costBnb * simMult) BNB using USD/BNB price (works for both WBNB & stock-quoted pools!)
  let simBalWei = realBalWei;
  let simulatedPosition = false;
  const priceUsd = Number(ds?.priceUsd || 0);
  if (priceUsd > 0) {
    const bnbUsd = await getBnbPriceUsd();
    const targetValUsd = costBnb * simMult * bnbUsd;
    const simTokens = targetValUsd / priceUsd;
    simBalWei = ethers.parseUnits(simTokens.toFixed(Math.min(decimals, 6)), decimals);
    simulatedPosition = true;
  }
  if (simBalWei <= 0n) {
    console.log(JSON.stringify({ ok: false, dryRun: true, error: 'cannot_determine_token_amount', token }, null, 2));
    process.exit(1);
  }

  const qFull = await quoteHoldingsBnb(token, simBalWei, decimals, ds);
  const valBnb = qFull.valBnb;
  const mult = valBnb / costBnb;
  const plan = calcSellPlan(costBnb, valBnb, simBalWei);

  // Build sell route for sellAmountWei
  let sellPlan = await kyberSellBuild(token, plan.sellAmountWei, W.address, SLIPPAGE_BPS);
  if (!sellPlan.ok) {
    sellPlan = await pcsV2SellBuild(token, quoteAddr, plan.sellAmountWei, W.address, SLIPPAGE_BPS);
  }
  if (!sellPlan.ok) {
    console.log(JSON.stringify({ ok: false, dryRun: true, token, symbol, error: sellPlan.error }, null, 2));
    process.exit(1);
  }

  const curAllow = await L.read(token, ERC20_IFACE, 'allowance', [W.address, sellPlan.routerAddress]).then(BigInt).catch(() => 0n);
  const needsApprove = curAllow < plan.sellAmountWei;

  // Simulate approve eth_call (always read-only, never broadcasts!)
  let approveSimOk = false;
  try {
    const appData = ERC20_IFACE.encodeFunctionData('approve', [sellPlan.routerAddress, ethers.MaxUint256]);
    await L.ethCall({ from: W.address, to: token, data: appData, value: '0x0' });
    approveSimOk = true;
  } catch {}

  // Simulate swap eth_call if wallet actually holds enough balance AND allowance
  let swapSimStatus = 'skipped_simulated_balance_or_allowance';
  if (realBalWei >= plan.sellAmountWei && !needsApprove) {
    try {
      await L.ethCall({ from: W.address, to: sellPlan.tx.to, data: sellPlan.tx.data, value: '0x0' });
      swapSimStatus = 'eth_call_ok';
    } catch (e) {
      swapSimStatus = 'eth_call_err: ' + String(e?.shortMessage || e?.message || e).slice(0, 100);
    }
  }

  console.log(JSON.stringify({
    ok: true,
    dryRun: true,
    txBroadcast: false,
    wallet: walletName,
    walletAddress: W.address,
    token,
    symbol,
    quote: quoteSym,
    simulatedPosition,
    bnbSpent: costBnb,
    holdingTokens: +Number(ethers.formatUnits(simBalWei, decimals)).toFixed(4),
    holdingValBnb: +valBnb.toFixed(6),
    mult: +mult.toFixed(3),
    triggerThresholdMult: TARGET_MULT,
    wouldTriggerAfter2Checks: mult >= TARGET_MULT,
    targetRecoverBnb: plan.targetBnb,
    sellFrac: plan.sellFrac,
    soldPct: plan.soldPct,
    remainPct: plan.remainPct,
    sellTokens: +Number(ethers.formatUnits(plan.sellAmountWei, decimals)).toFixed(4),
    quotedBnbOut: +Number(ethers.formatEther(sellPlan.amountOutWei)).toFixed(6),
    route: sellPlan.route,
    routerAddress: sellPlan.routerAddress,
    needsApprove,
    approveSimOk,
    swapSimStatus,
  }, null, 2));
  process.exit(0);
}

async function executeHalfPrincipalSell(token, pos, tokBalWei, decimals, valBnb, mult, ds) {
  const walletName = pos.wallet || 'main';
  const W = v2Wallet();

  const tpRatio = Number(pos.tpPrincipalSellRatio ?? PRINCIPAL_SELL_RATIO);
  const tpMaxFrac = Number(pos.tpMaxSellFrac ?? MAX_SELL_FRAC);
  const tpMult = Number(pos.tpMult ?? TARGET_MULT);
  const plan = calcSellPlan(Number(pos.bnbSpent), valBnb, tokBalWei, tpRatio, tpMaxFrac);
  if (plan.sellAmountWei <= 0n) throw new Error('sell_amount_zero');

  // Lock pending BEFORE any on-chain tx
  const boughtMap = loadBought();
  if (!boughtMap[token] || boughtMap[token].tp2xHalfPrincipalDone || boughtMap[token].tp2xHalfPrincipalPending) {
    return;
  }
  boughtMap[token].tp2xHalfPrincipalPending = true;
  saveBought(boughtMap);

  try {

    const quoteAddr = ds?.quoteToken?.address || null;
    let sellPlan = await kyberSellBuild(token, plan.sellAmountWei, W.address, SLIPPAGE_BPS);
    if (!sellPlan.ok) {
      sellPlan = await pcsV2SellBuild(token, quoteAddr, plan.sellAmountWei, W.address, SLIPPAGE_BPS);
    }
    if (!sellPlan.ok) throw new Error(sellPlan.error);

    // Approve router if needed
    const curAllow = await L.read(token, ERC20_IFACE, 'allowance', [W.address, sellPlan.routerAddress]).then(BigInt).catch(() => 0n);
    if (curAllow < plan.sellAmountWei) {
      const appData = ERC20_IFACE.encodeFunctionData('approve', [sellPlan.routerAddress, ethers.MaxUint256]);
      const appRc = await sendTx({ to: token, data: appData, value: 0n, gasLimit: 120000n }, pos);
            if (!appRc || appRc.status !== 1) throw new Error('approve_reverted');
    }

    // Mandatory eth_call pre-simulation before broadcasting swap
    try {
      await L.ethCall({ from: W.address, to: sellPlan.tx.to, data: sellPlan.tx.data, value: '0x0' });
    } catch (e) {
      // If KyberSwap sim fails, try PancakeSwap V2 fallback once
      if (sellPlan.engine === 'kyberswap') {
        const fb = await pcsV2SellBuild(token, quoteAddr, plan.sellAmountWei, W.address, SLIPPAGE_BPS);
        if (!fb.ok) throw new Error('kyber_sim_failed_and_no_pcs_fb: ' + String(e?.shortMessage || e?.message || e).slice(0, 100));
        const fbAllow = await L.read(token, ERC20_IFACE, 'allowance', [W.address, fb.routerAddress]).then(BigInt).catch(() => 0n);
        if (fbAllow < plan.sellAmountWei) {
          const appData = ERC20_IFACE.encodeFunctionData('approve', [fb.routerAddress, ethers.MaxUint256]);
          const appRc = await sendTx({ to: token, data: appData, value: 0n, gasLimit: 120000n }, pos);
                    if (!appRc || appRc.status !== 1) throw new Error('pcs_approve_reverted');
        }
        await L.ethCall({ from: W.address, to: fb.tx.to, data: fb.tx.data, value: '0x0' });
        sellPlan = fb;
      } else {
        throw e;
      }
    }

    const paperX = isPaperPos(pos);
    const bnbBefore = paperX ? 0n : await L.bnbBal(W.address);
    const rc = await sendTx({ to: sellPlan.tx.to, data: sellPlan.tx.data, value: 0n, gasLimit: 2500000n }, pos);
        if (!rc || rc.status !== 1) throw new Error('sell_tx_reverted');

    const [bnbAfter] = paperX ? [0n] : await L.balsAfterTx(
      W.address,
      () => L.read(token, ERC20_IFACE, 'balanceOf', [W.address]).then(BigInt),
      bnbBefore,
      tokBalWei,
      { receiptBlock: rc.blockNumber }
    );
    const gasWei = rc.gasUsed && rc.gasPrice ? rc.gasUsed * rc.gasPrice : 0n;
    let bnbReceived = Number(ethers.formatEther(bnbAfter - bnbBefore + gasWei));
    let bnbNetDelta = Number(ethers.formatEther(bnbAfter - bnbBefore));

    if (paperX) { bnbReceived = +(plan.sellFrac * valBnb * 0.99).toFixed(6); bnbNetDelta = bnbReceived; }   // paper: estimate proceeds from the quote, minus ~1% fees
    const updated = loadBought();
    if (updated[token]) {
      if (paperX) updated[token].paperTokensWei = (tokBalWei - plan.sellAmountWei).toString();
      updated[token].tp2xHalfPrincipalPending = false;
      updated[token].tp2xHalfPrincipalDone = true;
      updated[token].tp2xDone = true;
      updated[token].tp2xBnbReceived = +bnbReceived.toFixed(6);
      updated[token].tp2xSoldFrac = plan.sellFrac;
      updated[token].tp2xAt = bjTime();
      updated[token].tp2xRoute = sellPlan.route;
      saveBought(updated);
    }

    const alertRec = {
      action: 'take_profit',
      tpMult,
      tpPrincipalSellRatio: tpRatio,
      ts: nowIso(),
      bj: bjTime(),
      symbol: pos.symbol || ds?.baseToken?.symbol || '',
      token,
      wallet: walletName,
      mult: +mult.toFixed(2),
      bnbSpent: Number(pos.bnbSpent),
      bnbReceived: +bnbReceived.toFixed(6),
      bnbNetDelta: +bnbNetDelta.toFixed(6),
      soldPct: plan.soldPct,
      remainPct: plan.remainPct,
      route: sellPlan.route,
      ok: true,
      error: null,
    };
    appendJsonl(F.trades, { type: 'tp_2x_half_principal', ...alertRec });
    appendJsonl(F.alerts, alertRec);
    console.log(`[${bjTime()}] TP2X_SOLD ${alertRec.symbol} mult=${alertRec.mult}x sold=${alertRec.soldPct}% recv=${alertRec.bnbReceived} BNB remain=${alertRec.remainPct}%`);
  } catch (e) {
    const errMsg = String(e?.shortMessage || e?.message || e).slice(0, 200);
    const updated = loadBought();
    if (updated[token]) {
      updated[token].tp2xHalfPrincipalPending = false;
      saveBought(updated);
    }
    const failRec = {
      ts: nowIso(),
      bj: bjTime(),
      symbol: pos.symbol || '',
      token,
      wallet: walletName,
      mult: +mult.toFixed(2),
      bnbSpent: Number(pos.bnbSpent),
      bnbReceived: 0,
      soldPct: plan.soldPct,
      remainPct: plan.remainPct,
      ok: false,
      error: errMsg,
    };
    appendJsonl(F.trades, { type: 'tp_2x_error', ...failRec });
    appendJsonl(F.alerts, failRec);
    console.error(`[${bjTime()}] TP2X_ERROR ${pos.symbol}: ${errMsg}`);
  }
}


async function executeStopLossSell(token, pos, tokBalWei, decimals, valBnb, mult, ds) {
  const walletName = pos.wallet || 'main';
  const W = v2Wallet();
  if (tokBalWei <= 0n) throw new Error('sell_amount_zero');

  const boughtMap = loadBought();
  if (!boughtMap[token] || boughtMap[token].slDone || boughtMap[token].slPending || boughtMap[token].tp2xHalfPrincipalDone) {
    return;
  }
  boughtMap[token].slPending = true;
  saveBought(boughtMap);

  const slMult = Number(pos.slMult ?? 0.3);
  try {

    const quoteAddr = ds?.quoteToken?.address || null;
    let sellPlan = await kyberSellBuild(token, tokBalWei, W.address, SLIPPAGE_BPS);
    if (!sellPlan.ok) {
      sellPlan = await pcsV2SellBuild(token, quoteAddr, tokBalWei, W.address, SLIPPAGE_BPS);
    }
    if (!sellPlan.ok) throw new Error(sellPlan.error);

    const curAllow = await L.read(token, ERC20_IFACE, 'allowance', [W.address, sellPlan.routerAddress]).then(BigInt).catch(() => 0n);
    if (curAllow < tokBalWei) {
      const appData = ERC20_IFACE.encodeFunctionData('approve', [sellPlan.routerAddress, ethers.MaxUint256]);
      const appRc = await sendTx({ to: token, data: appData, value: 0n, gasLimit: 120000n }, pos);
            if (!appRc || appRc.status !== 1) throw new Error('approve_reverted');
    }

    try {
      await L.ethCall({ from: W.address, to: sellPlan.tx.to, data: sellPlan.tx.data, value: '0x0' });
    } catch (e) {
      if (sellPlan.engine === 'kyberswap') {
        const fb = await pcsV2SellBuild(token, quoteAddr, tokBalWei, W.address, SLIPPAGE_BPS);
        if (!fb.ok) throw new Error('kyber_sim_failed_and_no_pcs_fb: ' + String(e?.shortMessage || e?.message || e).slice(0, 100));
        const fbAllow = await L.read(token, ERC20_IFACE, 'allowance', [W.address, fb.routerAddress]).then(BigInt).catch(() => 0n);
        if (fbAllow < tokBalWei) {
          const appData = ERC20_IFACE.encodeFunctionData('approve', [fb.routerAddress, ethers.MaxUint256]);
          const appRc = await sendTx({ to: token, data: appData, value: 0n, gasLimit: 120000n }, pos);
                    if (!appRc || appRc.status !== 1) throw new Error('pcs_approve_reverted');
        }
        await L.ethCall({ from: W.address, to: fb.tx.to, data: fb.tx.data, value: '0x0' });
        sellPlan = fb;
      } else {
        throw e;
      }
    }

    const paperX = isPaperPos(pos);
    const bnbBefore = paperX ? 0n : await L.bnbBal(W.address);
    const rc = await sendTx({ to: sellPlan.tx.to, data: sellPlan.tx.data, value: 0n, gasLimit: 2500000n }, pos);
        if (!rc || rc.status !== 1) throw new Error('sl_sell_tx_reverted');

    const [bnbAfter] = paperX ? [0n] : await L.balsAfterTx(
      W.address,
      () => L.read(token, ERC20_IFACE, 'balanceOf', [W.address]).then(BigInt),
      bnbBefore,
      tokBalWei,
      { receiptBlock: rc.blockNumber }
    );
    const gasWei = rc.gasUsed && rc.gasPrice ? rc.gasUsed * rc.gasPrice : 0n;
    let bnbReceived = Number(ethers.formatEther(bnbAfter - bnbBefore + gasWei));
    let bnbNetDelta = Number(ethers.formatEther(bnbAfter - bnbBefore));

    if (paperX) { bnbReceived = +(valBnb * 0.99).toFixed(6); bnbNetDelta = bnbReceived; }   // paper: estimate proceeds from the quote, minus ~1% fees
    const updated = loadBought();
    if (updated[token]) {
      if (paperX) updated[token].paperTokensWei = '0';
      updated[token].slPending = false;
      updated[token].slDone = true;
      updated[token].slBnbReceived = +bnbReceived.toFixed(6);
      updated[token].slAt = bjTime();
      updated[token].slRoute = sellPlan.route;
      saveBought(updated);
    }

    const alertRec = {
      action: 'stop_loss',
      slMult,
      ts: nowIso(),
      bj: bjTime(),
      symbol: pos.symbol || ds?.baseToken?.symbol || '',
      token,
      wallet: walletName,
      mult: +mult.toFixed(3),
      bnbSpent: Number(pos.bnbSpent),
      bnbReceived: +bnbReceived.toFixed(6),
      bnbNetDelta: +bnbNetDelta.toFixed(6),
      soldPct: 100,
      remainPct: 0,
      route: sellPlan.route,
      ok: true,
      error: null,
    };
    appendJsonl(F.trades, { type: 'sl_exit', ...alertRec });
    appendJsonl(F.alerts, alertRec);
    console.log(`[${bjTime()}] SL_SOLD ${alertRec.symbol} mult=${alertRec.mult}x sold=100% recv=${alertRec.bnbReceived} BNB`);
  } catch (e) {
    const errMsg = String(e?.shortMessage || e?.message || e).slice(0, 200);
    const updated = loadBought();
    if (updated[token]) {
      updated[token].slPending = false;
      saveBought(updated);
    }
    const failRec = {
      action: 'stop_loss',
      slMult,
      ts: nowIso(),
      bj: bjTime(),
      symbol: pos.symbol || '',
      token,
      wallet: walletName,
      mult: +mult.toFixed(3),
      bnbSpent: Number(pos.bnbSpent),
      bnbReceived: 0,
      soldPct: 100,
      remainPct: 0,
      ok: false,
      error: errMsg,
    };
    appendJsonl(F.trades, { type: 'sl_error', ...failRec });
    appendJsonl(F.alerts, failRec);
    console.error(`[${bjTime()}] SL_ERROR ${pos.symbol}: ${errMsg}`);
  }
}

async function watchLoop() {
  const hitsMap = new Map();
  const slHitsMap = new Map();
  const status = {
    pid: process.pid,
    startedAt: bjTime(),
    rule: 'default: 2.0x->sell 50% principal; per-position tpMult/tpPrincipalSellRatio/slMult supported (2 consecutive checks)',
    pollMs: POLL_MS,
    watchedCount: 0,
    positions: {},
    lastHeartbeat: null,
    lastError: null,
  };
  console.log(`[${bjTime()}] V2 TP Watcher started (pid=${process.pid}, poll=${POLL_MS/1000}s, rule=2x->sell 50% principal)`);

  while (true) {
    try {
      const boughtMap = loadBought();
      const entries = Object.entries(boughtMap).filter(
        ([, v]) => v && v.status === 'filled' && !v.tp2xHalfPrincipalDone && !v.tp2xHalfPrincipalPending && !v.slDone && !v.slPending && Number(v.bnbSpent) > 0
      );
      status.watchedCount = entries.length;
      const snap = {};

      for (const [token, pos] of entries) {
        try {
          const W = v2Wallet();
          const paperPos = Boolean(pos.paper) || W.kind === 'paper';
          const decimals = await L.read(token, ERC20_IFACE, 'decimals', []).then(Number).catch(() => 18);
          const tokBalWei = paperPos ? await paperTokBalWei(token, pos) : await L.read(token, ERC20_IFACE, 'balanceOf', [W.address]).then(BigInt).catch(() => 0n);
          if (tokBalWei <= 0n) {
            hitsMap.delete(token);
            snap[token] = { symbol: pos.symbol, bal: 0, note: 'zero_balance' };
            continue;
          }
          const ds = await getDexInfo(token);
          const q = await quoteHoldingsBnb(token, tokBalWei, decimals, ds);
          const tpMult = Number(pos.tpMult ?? TARGET_MULT);
          const slMult = pos.slMult != null ? Number(pos.slMult) : null;
          const mult = q.valBnb / Number(pos.bnbSpent);
          const validQuote = q.valBnb > 0 && q.source !== 'none';

          const prevHits = hitsMap.get(token) || 0;
          const curHits = validQuote && mult >= tpMult ? prevHits + 1 : 0;
          hitsMap.set(token, curHits);

          const prevSlHits = slHitsMap.get(token) || 0;
          const curSlHits = validQuote && slMult != null && mult <= slMult ? prevSlHits + 1 : 0;
          slHitsMap.set(token, curSlHits);

          snap[token] = {
            symbol: pos.symbol,
            bnbSpent: Number(pos.bnbSpent),
            valBnb: +q.valBnb.toFixed(6),
            mult: +mult.toFixed(3),
            tpMult,
            tpPrincipalRatio: Number(pos.tpPrincipalSellRatio ?? PRINCIPAL_SELL_RATIO),
            slMult,
            hits: curHits,
            slHits: curSlHits,
            source: q.source,
          };

          if (curHits >= NEED_CONSECUTIVE) {
            hitsMap.set(token, 0);
            slHitsMap.set(token, 0);
            await executeHalfPrincipalSell(token, pos, tokBalWei, decimals, q.valBnb, mult, ds);
          } else if (curSlHits >= NEED_CONSECUTIVE) {
            hitsMap.set(token, 0);
            slHitsMap.set(token, 0);
            await executeStopLossSell(token, pos, tokBalWei, decimals, q.valBnb, mult, ds);
          }
        } catch (innerErr) {
          snap[token] = { symbol: pos.symbol, error: String(innerErr?.message || innerErr).slice(0, 120) };
        }
        await sleep(300);
      }

      status.positions = snap;
      status.lastHeartbeat = bjTime();
      status.lastError = null;
      fs.writeFileSync(F.status, JSON.stringify(status, null, 2));
    } catch (e) {
      status.lastError = String(e?.message || e).slice(0, 200);
      status.lastHeartbeat = bjTime();
      fs.writeFileSync(F.status, JSON.stringify(status, null, 2));
      console.error(`[${bjTime()}] Loop error:`, status.lastError);
    }
    await sleep(POLL_MS);
  }
}

// Parse CLI args
const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--') && i + 1 < argv.length) {
    args[argv[i].slice(2)] = argv[++i];
  }
}

if (args['dry-run-token']) {
  const cost = Number(args['cost-bnb'] || 0.05);
  const simMult = Number(args['mult'] || 2.0);
  const wallet = String(args['wallet'] || 'main');
  runDryRun(args['dry-run-token'], cost, simMult, wallet).catch((e) => {
    console.log(JSON.stringify({ ok: false, dryRun: true, error: String(e?.message || e).slice(0, 200) }, null, 2));
    process.exit(1);
  });
} else {
  watchLoop();
}
