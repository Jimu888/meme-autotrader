#!/usr/bin/env node
// V2 Live Auto-Buy Executor (called ONLY after X narrative + same-name leader verification passes with final score >= 70)
// Usage:
//   node src/meme/v2_autobuy.mjs --token <CA> --score <70-100> --symbol <SYM> --channel <fastLaunch|secondWave|gmgnTrending> --reason <brief> [--dry-run]
// Share edition: paper mode by default (records a simulated buy, never signs). Real buys only when the dashboard is in real mode,
// a wallet is unlocked, V2_AUTO_BUY=true in data/meme/v2_config.json, and the token has a recorded X-review PASS (v2_review.mjs).
// Security: NEVER prints private keys; enforces V2_AUTO_BUY switch, dedup lock, daily cap, gas reserve, China politics veto, and eth_call pre-simulation.
import fs from 'node:fs';
import * as L from '../lib.mjs';
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import { v2Wallet, v2BnbBalanceWei, v2Send, isPaperV2, findJsonlLine } from './v2_wallet.mjs';
import { latestReview } from './v2_review.mjs';

const { ethers } = L;
const DIR = MEME_DIR;
const cfgFile = () => (fs.existsSync(DIR + 'v2_config.json') ? DIR + 'v2_config.json' : CODE_MEME_DIR + 'seed/v2_config.json');
const F = {
  cfg: DIR + 'v2_config.json',
  bought: DIR + 'v2_live_bought.json',
  trades: DIR + 'v2_live_trades.jsonl',
};

const NATIVE_BNB = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const WBNB = L.WBNB;
const PCS_ROUTER = L.PCS_ROUTER;
const KYBER_HEADERS = { 'x-client-id': 'meme-autotrader', 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' };
const PCS_IFACE = L.iface([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
]);
const ERC20_IFACE = L.iface([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
]);

function parseArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a.startsWith('--') && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

const bjDate = (ms = Date.now()) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
const bjTime = (ms = Date.now()) => new Date(ms + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' 北京时间';

function loadBought() {
  if (!fs.existsSync(F.bought)) return {};
  try { return JSON.parse(fs.readFileSync(F.bought, 'utf8')); } catch { return {}; }
}
function saveBought(obj) {
  const tmp = F.bought + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, F.bought);
}
function appendTrade(rec) {
  fs.appendFileSync(F.trades, JSON.stringify(rec) + '\n');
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
    const liq = Number(p?.liquidity?.usd || 0);
    if (!best || liq > Number(best?.liquidity?.usd || 0)) best = p;
  }
  return best;
}

async function buildKyberRoute(tokenOut, amountWei, walletAddr, slippageBps) {
  const qUrl = `https://aggregator-api.kyberswap.com/bsc/api/v1/routes?tokenIn=${NATIVE_BNB}&tokenOut=${tokenOut}&amountIn=${amountWei.toString()}`;
  const rr = await fetchJson(qUrl, { headers: KYBER_HEADERS });
  if (!rr.ok || !rr.data?.data?.routeSummary) {
    return { ok: false, error: 'kyber_route_failed: ' + JSON.stringify(rr.data || rr.error || rr.status).slice(0, 160) };
  }
  const summary = rr.data.data.routeSummary;
  const br = await fetchJson('https://aggregator-api.kyberswap.com/bsc/api/v1/route/build', {
    method: 'POST',
    headers: KYBER_HEADERS,
    body: JSON.stringify({
      routeSummary: summary,
      sender: walletAddr,
      recipient: walletAddr,
      slippageTolerance: Number(slippageBps || 1500),
    }),
  });
  if (!br.ok || !br.data?.data?.data || !br.data?.data?.routerAddress) {
    return { ok: false, error: 'kyber_build_failed: ' + JSON.stringify(br.data || br.error || br.status).slice(0, 160) };
  }
  const b = br.data.data;
  const hops = [];
  for (const path of (summary.route || [])) {
    for (const seg of (path || [])) {
      if (seg.exchange) hops.push(seg.exchange);
    }
  }
  return {
    ok: true,
    engine: 'kyberswap',
    route: 'kyberswap:' + ([...new Set(hops)].join('+') || 'multi-hop'),
    amountOut: BigInt(b.amountOut || summary.amountOut || '0'),
    tx: { to: b.routerAddress, data: b.data, value: amountWei },
  };
}

async function buildPcsV2Fallback(tokenOut, quoteAddr, amountWei, walletAddr, slippageBps) {
  const paths = [];
  const qLow = String(quoteAddr || '').toLowerCase();
  if (qLow && qLow !== WBNB.toLowerCase()) {
    paths.push([WBNB, ethers.getAddress(quoteAddr), ethers.getAddress(tokenOut)]);
  }
  paths.push([WBNB, ethers.getAddress(tokenOut)]);

  for (const path of paths) {
    try {
      const amounts = await L.read(PCS_ROUTER, PCS_IFACE, 'getAmountsOut', [amountWei, path]);
      const out = BigInt(amounts[amounts.length - 1]);
      if (out <= 0n) continue;
      const minOut = (out * BigInt(10000 - Number(slippageBps || 1500))) / 10000n;
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 180);
      const data = PCS_IFACE.encodeFunctionData('swapExactETHForTokensSupportingFeeOnTransferTokens', [minOut, path, walletAddr, deadline]);
      return {
        ok: true,
        engine: 'pancakeswap-v2',
        route: 'pcs-v2:' + (path.length === 3 ? 'WBNB->quote->token' : 'WBNB->token'),
        amountOut: out,
        tx: { to: PCS_ROUTER, data, value: amountWei },
      };
    } catch {}
  }
  return { ok: false, error: 'pcs_v2_no_route' };
}

function exitJson(obj, code = 0) {
  console.log(JSON.stringify(obj, null, 2));
  process.exit(code);
}


async function tokenCreatedMsForBuy(token) {
  const cands = [];
  try {
    const line = findJsonlLine(DIR + 'new_tokens.jsonl', token) || undefined;
    if (line) {
      const n = JSON.parse(line);
      if (Number(n.blockTime) > 0) cands.push(Number(n.blockTime) * 1000);
      else if (n.time) { const t = Date.parse(n.time); if (t) cands.push(t); }
    }
  } catch {}
  try {
    const r = await fetchJson('https://api.dexscreener.com/tokens/v1/bsc/' + token);
    if (r.ok && Array.isArray(r.data)) {
      for (const p of r.data) {
        if (String(p?.baseToken?.address || '').toLowerCase() !== token) continue;
        const pc = Number(p?.pairCreatedAt || 0);
        if (pc > 0) cands.push(pc);
      }
    }
  } catch {}
  return cands.length ? Math.min(...cands) : 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
  const ab = cfg.autoBuy || {};
  const dryRun = Boolean(args.dryRun);

  const tokenRaw = String(args.token || '').trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(tokenRaw)) {
    return exitJson({ ok: false, dryRun, bought: false, error: 'invalid_token_address' }, 1);
  }
  const token = tokenRaw.toLowerCase();
  const score = Number(args.score || 0);
  const symbol = String(args.symbol || '').trim();
  const channel = String(args.channel || 'unknown').trim();
  const reason = String(args.reason || '').trim();
  const paper = isPaperV2();
  const W0 = v2Wallet();
  const walletName = W0.name;

  // 1. Config & Redline checks
  if (!dryRun && !paper && !cfg.V2_AUTO_BUY) {
    return exitJson({ ok: false, dryRun, bought: false, error: 'V2_AUTO_BUY_disabled' }, 0);
  }
  if (!dryRun && fs.existsSync(DATA_DIR + 'KILL')) {
    return exitJson({ ok: false, dryRun, bought: false, error: 'kill_switch_on' }, 0);
  }
  // X review gate: a recorded PASS is required (review is done by you or your AI agent with v2_review.mjs).
  if (ab.requireReviewPass !== false) {
    const rv = latestReview(token);
    if (!rv || rv.verdict !== 'pass') {
      return exitJson({ ok: true, dryRun, bought: false, skipped: rv ? 'x_review_' + rv.verdict : 'x_review_missing', token, symbol }, 0);
    }
  }
  if (L.BLOCKED.has(token)) {
    return exitJson({ ok: false, dryRun, bought: false, error: 'token_blocked' }, 0);
  }
  const polRe = new RegExp(cfg.chinaPoliticsVetoRegex, 'i');
  if (polRe.test(symbol + ' ' + reason)) {
    return exitJson({ ok: false, dryRun, bought: false, error: 'veto_china_politics' }, 0);
  }
  if (!(score >= 70)) {
    return exitJson({ ok: false, dryRun, bought: false, score, error: 'score_below_70' }, 0);
  }

  // 1b. Age rule: tokens discovered via GMGN trending (channel gmgnTrending) are auto-bought only
  // if issued within gmgn.trendingMaxAgeHoursForBuy (24h). Older, or age unknown, => refuse.
  {
    const gc = cfg.gmgn || {};
    const maxAgeH = Number(gc.trendingMaxAgeHoursForBuy ?? 24);
    const qChannels = new Set();
    try {
      for (const line of fs.readFileSync(DIR + 'v2_review_queue.jsonl', 'utf8').split('\n')) {
        if (!line || !line.toLowerCase().includes(token)) continue;
        try { const q = JSON.parse(line); if (String(q.address || '').toLowerCase() === token) qChannels.add(String(q.channel || '')); } catch {}
      }
    } catch {}
    const fromGmgn = channel === 'gmgnTrending' || qChannels.has('gmgnTrending');
    const fromOther = [...qChannels].some((c) => c === 'fastLaunch' || c === 'secondWave') || channel === 'fastLaunch' || channel === 'secondWave' && !qChannels.has('gmgnTrending');
    if (fromGmgn && !fromOther) {
      const createdMs = await tokenCreatedMsForBuy(token);
      const ageH = createdMs > 0 ? (Date.now() - createdMs) / 3600000 : null;
      if (ageH == null || ageH > maxAgeH) {
        return exitJson({ ok: true, dryRun, bought: false, skipped: 'gmgn_trending_older_than_24h', token, symbol, ageHours: ageH == null ? null : +ageH.toFixed(1), maxAgeHours: maxAgeH }, 0);
      }
    }
  }

  // 2. Position sizing
  const bnbAmount = score >= 85 ? Number(ab.score85PlusBnb ?? 0.10) : Number(ab.score70to84Bnb ?? 0.05);
  const minGasReserve = Number(ab.minGasReserveBnb ?? 0.015);
  const maxDailyBuys = Number(ab.maxDailyBuys ?? 6);
  const slippageBps = Number(ab.slippageBps ?? 1500);

  // 3. Dedup & Daily Cap checks
  const boughtMap = loadBought();
  const existing = boughtMap[token];
  const alreadyBought = Boolean(existing && (existing.status === 'filled' || existing.status === 'pending'));
  const today = bjDate();
  const dailyBuysToday = Object.values(boughtMap).filter((x) => x.status === 'filled' && x.bjDate === today).length;

  if (!dryRun && alreadyBought && Boolean(existing.paper) === paper) {
    return exitJson({ ok: true, dryRun, bought: false, skipped: 'already_bought', token, symbol, existing }, 0);
  }
  if (!dryRun && dailyBuysToday >= maxDailyBuys) {
    return exitJson({ ok: true, dryRun, bought: false, skipped: 'daily_limit_reached', dailyBuysToday, maxDailyBuys }, 0);
  }

  // 4. Resolve local wallet & check BNB balance (NEVER log private key!)
  const W = W0;
  const balWei = await v2BnbBalanceWei(W);
  const balanceBnb = Number(ethers.formatEther(balWei));
  const requiredBnb = +(bnbAmount + minGasReserve).toFixed(6);
  const balanceOk = balanceBnb >= requiredBnb;

  if (!balanceOk) {
    return exitJson({
      ok: false, dryRun, bought: false, wallet: walletName, walletAddress: W.address,
      error: 'insufficient_balance', balanceBnb: +balanceBnb.toFixed(6), requiredBnb, bnbAmount, minGasReserve,
    }, 0);
  }

  // 5. Fetch DexScreener metadata + token decimals + current balance
  const [ds, decimals, tokBalBefore] = await Promise.all([
    getDexInfo(token),
    L.read(token, ERC20_IFACE, 'decimals', []).then(Number).catch(() => 18),
    L.read(token, ERC20_IFACE, 'balanceOf', [W.address]).then(BigInt).catch(() => 0n),
  ]);
  const quoteSym = ds?.quoteToken?.symbol || 'UNKNOWN';
  const quoteAddr = ds?.quoteToken?.address || null;
  const entryPriceUsd = Number(ds?.priceUsd || 0);
  const entryMcapUsd = Math.round(Number(ds?.fdv || ds?.marketCap || 0));
  const entryLiqUsd = Math.round(Number(ds?.liquidity?.usd || 0));
  const amtWei = ethers.parseEther(String(bnbAmount));

  // 6. Build route (KyberSwap primary -> PancakeSwap V2 fallback) + eth_call simulation
  let plan = await buildKyberRoute(token, amtWei, W.address, slippageBps);
  let simOk = false;
  let simErr = null;
  if (plan.ok) {
    try {
      await L.ethCall({ from: W.address, to: plan.tx.to, data: plan.tx.data, value: ethers.toBeHex(plan.tx.value) });
      simOk = true;
    } catch (e) {
      simErr = String(e?.shortMessage || e?.message || e).slice(0, 140);
    }
  }
  if (!plan.ok || !simOk) {
    const fb = await buildPcsV2Fallback(token, quoteAddr, amtWei, W.address, slippageBps);
    if (fb.ok) {
      try {
        await L.ethCall({ from: W.address, to: fb.tx.to, data: fb.tx.data, value: ethers.toBeHex(fb.tx.value) });
        plan = fb;
        simOk = true;
        simErr = null;
      } catch (e) {
        simErr = (simErr ? simErr + ' | ' : '') + 'pcs_sim: ' + String(e?.shortMessage || e?.message || e).slice(0, 100);
      }
    }
  }

  if (!plan.ok || !simOk) {
    return exitJson({
      ok: false, dryRun, bought: false, wallet: walletName, token, symbol: symbol || ds?.baseToken?.symbol || '',
      quote: quoteSym, bnbAmount, error: plan.ok ? 'simulation_failed' : plan.error, simErr,
    }, 0);
  }

  const quotedTokensOut = Number(ethers.formatUnits(plan.amountOut, decimals));

  // 7. Dry-run exits here without writing lock or broadcasting tx!
  if (dryRun) {
    return exitJson({
      ok: true,
      dryRun: true,
      bought: false,
      wallet: walletName,
      walletAddress: W.address,
      balanceBnb: +balanceBnb.toFixed(6),
      bnbToSpend: bnbAmount,
      minGasReserveBnb: minGasReserve,
      token,
      symbol: symbol || ds?.baseToken?.symbol || '',
      quote: quoteSym,
      score,
      channel,
      route: plan.route,
      simOk: true,
      quotedTokensOut: +quotedTokensOut.toFixed(4),
      entryPriceUsd,
      entryMcapUsd,
      entryLiqUsd,
      alreadyBought,
      dailyBuysToday,
      maxDailyBuys,
    }, 0);
  }

  // 8. Live execution: set pending lock BEFORE broadcasting
  boughtMap[token] = {
    status: 'pending',
    ts: new Date().toISOString(),
    bj: bjTime(),
    bjDate: today,
    wallet: walletName,
    symbol: symbol || ds?.baseToken?.symbol || '',
    quote: quoteSym,
    score,
    channel,
    bnbSpent: bnbAmount,
  };
  saveBought(boughtMap);

  try {
    let rc;
    if (paper) {
      rc = { status: 1, blockNumber: 0, paper: true };   // paper mode: simulated fill at the quoted price, nothing signed or sent
    } else {
      rc = await v2Send({ ...plan.tx, gasLimit: 2500000n });
    }
    if (!rc || rc.status !== 1) throw new Error('tx_reverted');

    const [balAfterWei, tokBalAfter] = paper
      ? [balWei - ethers.parseEther(String(bnbAmount)), tokBalBefore + BigInt(plan.amountOut)]
      : await L.balsAfterTx(
      W.address,
      () => L.read(token, ERC20_IFACE, 'balanceOf', [W.address]).then(BigInt),
      balWei,
      tokBalBefore,
      { receiptBlock: rc.blockNumber }
    );
    const tokensReceived = Number(ethers.formatUnits(tokBalAfter - tokBalBefore, decimals));
    const bnbAfter = Number(ethers.formatEther(balAfterWei));
    const gasBnb = rc.gasUsed && rc.gasPrice ? Number(ethers.formatEther(rc.gasUsed * rc.gasPrice)) : 0;

    const filledRec = {
      status: 'filled',
      ts: new Date().toISOString(),
      bj: bjTime(),
      bjDate: today,
      wallet: walletName,
      walletAddress: W.address,
      token,
      symbol: symbol || ds?.baseToken?.symbol || '',
      quote: quoteSym,
      pairAddress: ds?.pairAddress || null,
      score,
      channel,
      reason,
      route: plan.route,
      bnbSpent: bnbAmount,
      gasBnb: +gasBnb.toFixed(6),
      tokensReceived: +tokensReceived.toFixed(4),
      paperTokensWei: paper ? (tokBalAfter - tokBalBefore).toString() : undefined,
      entryPriceUsd,
      entryMcapUsd,
      entryLiqUsd,
      tp2xTargetBnb: +(bnbAmount * 2).toFixed(6),
      tp2xDone: false,
      paper,
      slMult: Number(cfg.exit?.stopLossMult ?? 0.3),          // stop-loss when position value <= 0.3x cost (2 consecutive checks)
      tpMult: Number(cfg.exit?.takeProfitMult ?? 2.0),        // take-profit at >= 2.0x
      tpPrincipalSellRatio: Number(cfg.exit?.takeProfitPrincipalSellRatio ?? 0.5),
    };
    boughtMap[token] = filledRec;
    saveBought(boughtMap);
    appendTrade({ type: 'buy', ...filledRec });

    return exitJson({
      ok: true,
      dryRun: false,
      bought: true,
      wallet: walletName,
      bnbSpent: bnbAmount,
      bnbAfter: +bnbAfter.toFixed(6),
      tokensReceived: +tokensReceived.toFixed(4),
      entryPriceUsd,
      entryMcapUsd,
      quote: quoteSym,
      route: plan.route,
      token,
      symbol: filledRec.symbol,
    }, 0);
  } catch (e) {
    delete boughtMap[token];
    saveBought(boughtMap);
    const errMsg = String(e?.shortMessage || e?.message || e).slice(0, 200);
    appendTrade({ type: 'error', ts: new Date().toISOString(), bj: bjTime(), token, symbol, wallet: walletName, score, error: errMsg });
    return exitJson({ ok: false, dryRun: false, bought: false, wallet: walletName, token, symbol, error: errMsg }, 1);
  }
}

main().catch((e) => exitJson({ ok: false, bought: false, error: String(e?.message || e).slice(0, 200) }, 1));
