#!/usr/bin/env node
// ft — fast BSC trades through baw contract-call (signing stays inside Binance; no keys here).
// Auto-routes: gang.fun V2 pads / gang.fun old pad / four.meme OpenFour (Agent-ID template) / four.meme TokenManager2 (BNB curve) / PancakeSwap V2.
// Usage:
//   ft buy  <token> <bnb>               [--wallet main] [--slip 5] [--dry] [--in-quote] [--force] [--max-impact 15]
//   ft sell <token> <30%|amount|all>    [--wallet ...] [--slip 5] [--dry] [--keep-wbnb] [--force] [--max-impact 15]
//   ft route <token>                    show which venue a token trades on + curve progress
//   ft approve <token> <amount|all>     exact approval to PancakeSwap V2 router
//   ft quote <token> <bnb>              buy quote (compares V2 vs aggregator; does not send)
//   ft quote <token> <amt> --sell       sell quote without needing a wallet balance
//   ft stats
// Safety: exact-amount approvals only, only to whitelisted venue contracts; buys keep >= 0.01 BNB; BLOCKED_TOKENS never traded.
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { MEME_DIR } from './core/paths.mjs';
import * as L from './lib.mjs';
import { isStockQuote, stockSym } from './stock_quotes.mjs';   // every tokenized-stock quote = same path as NVDAB
import * as FP from './fastpath.mjs';
import { applyReceivedQuoteSize, underspendMessage } from './quote_size.mjs';
import { decideRoute, impactFromSpot } from './route_guard.mjs';
const { ethers, erc20, read, fmt, minOut } = L;

const DIR = MEME_DIR;
const LAT = DIR + 'latency.jsonl';
const argv = process.argv.slice(2); const flags = {}; const pos = [];
for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) { const k = a.slice(2); if (['dry', 'agg', 'v2', 'nomev', 'in-quote', 'keep-wbnb', 'json', 'all-path', 'allow-confirm', 'force', 'sell', 'low-reserve'].includes(k)) flags[k] = true; else flags[k] = argv[++i]; } else pos.push(a); }
const [cmd, tokenArg, amtArg] = pos;
const TIER = () => flags.tier || (cmd === 'buy' ? 'snipe' : 'tp');   // gas 分级
const WNAME = flags.wallet || 'main'; const W = L.WALLETS[WNAME]; if (!W) die(`未知钱包 ${flags.wallet}（只有 main）`);
const baw = L.makeBaw(W);
const slip = Number(flags.slip ?? 5); if (!(slip > 0 && slip <= 50)) die('滑点需在 0–50 之间');
const RES = flags.reserve ? ethers.parseEther(String(flags.reserve)) : L.GAS_RESERVE; if (RES < L.GAS_RESERVE && !(flags['low-reserve'] && RES >= ethers.parseEther('0.002'))) die('gas 保留不能低于 0.01 BNB（用户手动单可加 --low-reserve，最低 0.002）');
const T0 = Date.now(); const stages = []; let lastT = T0; let ROUTE = null;
function stage(name) { const now = Date.now(); stages.push({ name, ms: now - lastT, at: now - T0 }); lastT = now; console.error(`  [${String(now - T0).padStart(5)}ms] ${name} (+${stages.at(-1).ms}ms)`); }
function die(m) { console.error('✗ ' + m); process.exit(1); }
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 120);

// ---------- baw contract-call ----------
async function preview(to, valueWei, data) {
  const pre = await baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', W.address, '--to', to, '--value', String(valueWei), '--inputData', data, ...(flags.gas ? ['--gasLimit', String(flags.gas)] : [])], 45_000);
  const sim = pre?.simulationResult?.simulationCode;
  if (!pre?.requestId) throw new Error('预演没有返回 requestId（可能被风控拦截）');
  if (sim && sim !== '000000000') throw new Error(`预演失败 simulationCode=${sim}（交易会回滚，可调大 --slip）`);
  return pre;
}
async function execute(pre) {
  // risk guard also on direct execute() paths (e.g. the parallel approve in gangV2Buy): never execute a preview that needs App confirmation
  if (pre?.requireConfirmation && !flags['allow-confirm']) { const codes = (pre?.risks?.riskDetails || []).map((r) => r.code).filter(Boolean).join(',') || '无代码'; throw new Error(`风控预警：预演显示需要币安 App 确认（${codes}），已拦下不执行，钱包不会被锁`); }
  { const g = FP.previewGate(pre); if (!g.ok && g.risk) throw new Error(`风控预警：${g.reason}，已拦下不执行`); }   // RISK 级风险也拦
  const ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 150_000);
  if (ex?.status === 'PENDING_CONFIRMATION') throw new Error('需要在币安 App 里确认（风控），确认前钱包被锁');
  if (!ex?.txHash) throw new Error(`没有返回 txHash（状态 ${ex?.status}）`);
  return ex.txHash;
}
const hashes = [];
async function send(label, to, valueWei, data) {
  const pre = await preview(to, valueWei, data); stage(`${label} 预演`);
  if (pre.requireConfirmation) {
    // risk guard : executing would lock the wallet until the user confirms in the Binance App -> refuse unless --allow-confirm
    const codes = (pre?.risks?.riskDetails || []).map((r) => r.code).filter(Boolean).join(',') || '无代码';
    if (!flags['allow-confirm'] && !flags.dry) throw new Error(`风控预警：${label} 预演显示需要币安 App 确认（${codes}），已拦下不执行，钱包不会被锁（手动交易要执行请加 --allow-confirm）`);
    console.error(`  ! 预演提示这笔需要 App 确认（${codes}）`);
  }
  if (flags.dry) return null;
  const hash = await execute(pre); stage(`${label} 已广播 ${hash}`);
  const rc = await FP.waitFinal(hash, { W, tier: TIER(), log: (m) => stage(m) }); stage(`${label} 已上链 block ${rc.blockNumber}`);
  if (rc.status !== 1) throw new Error(`${label} 链上执行失败 ${hash}`);
  hashes.push(rc.hash || hash); return rc.hash || hash;
}
// exact approval, whitelisted spender only
async function approveExact(token, spender, amount, sym, d, flapFor) {
  // whitelist = fixed venue contracts + a Flap market contract that the Flap factory confirms belongs to `flapFor` (the token being bought)
  if (!L.SPENDERS.has(spender.toLowerCase()) && !(flapFor && await L.isFlapMarketFor(flapFor, spender))) throw new Error(`拒绝授权给非白名单合约 ${spender}`);
  if (L.BLOCKED.has(token.toLowerCase())) throw new Error('黑名单代币不授权');
  return send(`授权 ${fmt(amount, d, 4)} ${sym}（精确额度）`, token, 0n, erc20.encodeFunctionData('approve', [spender, amount]));
}
// dry-run of a step that depends on an earlier (not executed) step: eth_call with storage overrides
async function localSim(label, to, value, data, overrides) {
  try { const r = await L.ethCall({ from: W.address, to, data, value: ethers.toBeHex(value) }, 'latest', overrides); stage(`${label} 本地模拟通过（依赖前一步，--dry 不走 baw 预演）`); return r; }
  catch (e) { throw new Error(`${label} 本地模拟失败：${e.shortMessage || e.message}`); }
}
function logLatency(row) { try { appendFileSync(LAT, JSON.stringify({ ts: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }), wallet: WNAME, route: ROUTE, total: Date.now() - T0, stages, ...row }) + '\n'); } catch {} }

// ---------- routing ----------
async function detect(token) {
  const [v2, old, four, open, pair, flapM] = await Promise.all([
    L.gangV2Curve(token, flags.pad || null),
    L.gangOldCurve(token),
    read(L.FOUR_HELPER3, L.fourHelperI, 'getTokenInfo', [token]).catch(() => null),
    read(L.OPENFOUR_TOOLS, L.openFourI, 'estimateBuyByBudget', [token, W.address, ethers.parseEther('0.001'), 0n, '0x']).catch(() => null),
    read('0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', L.iface(['function getPair(address,address) view returns (address)']), 'getPair', [token, L.WBNB]).catch(() => ethers.ZeroAddress),
    L.flapMarketOf(token),
  ]);
  const pairNv = await read('0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', L.iface(['function getPair(address,address) view returns (address)']), 'getPair', [token, L.NVDAB]).catch(() => ethers.ZeroAddress);   // 
  if (flapM) {
    const card = await L.flapCard(flapM); const ph = Number(card.phase);
    const quote = card.quoteToken === ethers.ZeroAddress ? null : card.quoteToken;
    if (ph === 1) return { venue: 'flap', market: flapM, card, quote, progress: Number(card.progressBps) / 100 };
    if (ph === 2) throw new Error('Flap 市场正在发射中（launching），稍后再试');
    return { venue: 'pancake-v2', quote, flapMarket: flapM };   // graduated: real token trades on PancakeSwap V2
  }
  if (v2 && !v2.c.graduated) return { venue: 'gang-v2', ...v2, progress: Number(v2.c.realQuote * 10000n / (v2.c.gradAmt || 1n)) / 100 };
  if (old && old.flag === 0n) { const q = await read(L.GANG_OLD, L.oldI, 'quoteBuy', [token, W.address, ethers.parseEther('0.001')]).catch(() => null); const qs = q && q.tokensOut > 0n ? null : await read(L.GANG_OLD, L.oldI, 'quoteSell', [token, ethers.parseEther('1')]).catch(() => null); if ((q && q.tokensOut > 0n) || (qs && qs.bnbToUser > 0n)) return { venue: 'gang-v1', old, progress: Number(old.raised * 10000n / ethers.parseEther('20')) / 100 }; }
  if (open && open.tokenAmount > 0n) return { venue: 'openfour' };
  if (open && !(await L.openFourCurve(token).then((c) => c?.graduated ?? true))) return { venue: 'openfour' };   // in curve but wallet cap reached: still the OpenFour venue
  if (four && four.version > 0n && four.tokenManager.toLowerCase() === L.FOUR_TM2.toLowerCase() && !four.liquidityAdded) {
    // NVDAB-quoted four curve -> Helper3.buyWithEth (BNB in, routed to NVDAB inside one tx); other quote tokens still unsupported
    if (four.quote !== ethers.ZeroAddress && (four.quote.toLowerCase() === L.NVDAB.toLowerCase() || isStockQuote(four.quote))) return { venue: 'four-tm2-quote', four, quote: four.quote, progress: Number(four.funds * 10000n / (four.maxFunds || 1n)) / 100 };   // + ANTB / QQQB / … stock quotes
    if (four.quote !== ethers.ZeroAddress) throw new Error(`four.meme 内盘但计价币不是 BNB（${four.quote}），暂不支持`);
    return { venue: 'four-tm2', four, progress: Number(four.funds * 10000n / (four.maxFunds || 1n)) / 100 };
  }
  if (v2 && v2.c.graduated) return { venue: 'pancake-v2', quote: v2.c.quote };
  if (pair !== ethers.ZeroAddress) return { venue: 'pancake-v2', ...(pairNv !== ethers.ZeroAddress ? { quote: L.NVDAB } : {}) };
  if (pairNv !== ethers.ZeroAddress) return { venue: 'pancake-v2', quote: L.NVDAB };   // token/NVDAB V2 pool (e.g. graduated Flap NVDAB tokens)
  // graduated four token quoted in another tokenized stock (ANTB / QQQB …) -> its token/<stock> V2 pool
  if (four && four.quote && four.quote !== ethers.ZeroAddress && isStockQuote(four.quote)) { const ps = await read('0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', L.iface(['function getPair(address,address) view returns (address)']), 'getPair', [token, four.quote]).catch(() => ethers.ZeroAddress); if (ps !== ethers.ZeroAddress) return { venue: 'pancake-v2', quote: four.quote }; }
  // graduated Flap (portal) token quoted in a tokenized stock (ANTB / QQQB …; NVDAB is already found above) -> its token/<stock> V2 pool
  { const fs8 = await read('0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0', L.iface(['function getTokenV8Safe(address) view returns (tuple(uint8 status,uint256 reserve,uint256 circulatingSupply,uint256 price,uint8 tokenVersion,uint256 r,uint256 h,uint256 k,uint256 dexSupplyThresh,address quoteTokenAddress,bool nativeToQuoteSwapEnabled,bytes32 extensionID,uint256 buyTaxRate,uint256 sellTaxRate,address pool,uint256 progress,uint8 lpFeeProfile,uint8 dexId) s)']), 'getTokenV8Safe', [token]).catch(() => null);
    const fq = fs8?.quoteTokenAddress; if (fq && fq !== ethers.ZeroAddress && isStockQuote(fq) && Number(fs8.status) !== 1) { const ps = await read('0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', L.iface(['function getPair(address,address) view returns (address)']), 'getPair', [token, fq]).catch(() => ethers.ZeroAddress); if (ps !== ethers.ZeroAddress) return { venue: 'pancake-v2', quote: fq }; } }
  { const pu = await read('0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', L.iface(['function getPair(address,address) view returns (address)']), 'getPair', [token, L.USDT]).catch(() => ethers.ZeroAddress); if (pu !== ethers.ZeroAddress) return { venue: 'pancake-v2', quote: L.USDT }; }   // direct USDT launches
  if (await L.bestSellPath(token, 10n ** 15n, null)) return { venue: 'pancake-v2' };
  return { venue: 'none' };
}

async function main() {
  if (cmd === 'stats') return stats();
  if (cmd === 'approve-exact') {   // ft approve-exact <token> <amount> --spender <whitelisted venue>  (sets allowance to exactly <amount>)
    const token = ethers.getAddress(tokenArg); const sp = ethers.getAddress(flags.spender || '');
    const [d, sym, cur] = await Promise.all([read(token, erc20, 'decimals'), read(token, erc20, 'symbol').catch(() => '?'), read(token, erc20, 'allowance', [W.address, sp])]);
    const amt = ethers.parseUnits(String(amtArg), Number(d));
    if (cur === amt) { console.log('额度已是目标值'); return; }
    await approveExact(token, sp, amt, sym, Number(d));
    console.log(flags.dry ? '（--dry：只预演）' : `✓ 授权完成：${fmt(amt, Number(d), 4)} ${sym} → ${sp}（原额度 ${fmt(cur, Number(d), 4)}）`); return;
  }
  if (!['buy', 'sell', 'approve', 'quote', 'route', 'claim'].includes(cmd) || !tokenArg || (!amtArg && !['route', 'claim'].includes(cmd))) die('用法：ft buy <token> <bnb> | ft sell <token> <50%|数量|all> | ft route <token> | ft approve <token> <数量|all> | ft quote <token> <bnb>  [--wallet main] [--slip 5] [--dry]');
  if (!ethers.isAddress(tokenArg)) die('代币地址无效');
  const token = ethers.getAddress(tokenArg);
  if (L.BLOCKED.has(token.toLowerCase())) die('这个代币在黑名单（BLOCKED_TOKENS），不交易不授权');

  const [r, bnb, tBal, dec, sym] = await Promise.all([detect(token), L.bnbBal(W.address), read(token, erc20, 'balanceOf', [W.address]).catch(() => 0n), read(token, erc20, 'decimals').catch(() => 18n), read(token, erc20, 'symbol').catch(() => '?')]);
  let d = Number(dec); ROUTE = r.venue;
  let tBal_ = tBal, sym_ = sym;
  if (r.venue === 'flap') { tBal_ = await L.flapShares(r.market, W.address); sym_ = r.card.symbol || sym; d = 18; BALFN = () => L.flapShares(r.market, W.address); } stage(`识别路线 ${r.venue}${r.progress != null ? ` · 内盘进度 ${r.progress}%` : ''}`);
  if (cmd === 'route') { console.log(JSON.stringify({ token, symbol: sym_, venue: r.venue, progress: r.progress ?? null, pad: r.pad || r.market || null, quote: r.c?.quote || r.quote || null, balance: ethers.formatUnits(tBal_, d) })); return; }
  if (r.venue === 'none') die('找不到可交易的池子（gang / four 内盘或 PancakeSwap V2 WBNB 池）');
  if (cmd === 'claim') return flapClaim({ token, sym: sym_, d, bnb, tBal, r });
  if (cmd === 'approve' || cmd === 'quote' || r.venue === 'pancake-v2') return pancake({ token, sym, d, bnb, tBal, quote: r.quote });
  const ctx = { token, sym: sym_, d, bnb, tBal: tBal_, r };
  if (cmd === 'buy') {
    const value = flags['in-quote'] ? 0n : ethers.parseEther(String(amtArg));
    if (bnb < value + RES) die(`BNB 不够：有 ${fmt(bnb)}，需要 ${flags['in-quote'] ? 0 : amtArg} + ${ethers.formatEther(RES)} gas 保留`);
    if (r.venue === 'gang-v2') await gangV2Buy(ctx, value);
    else if (r.venue === 'flap') await flapBuy(ctx, value);
    else { if (flags['in-quote']) die('--in-quote 只用于 gang V2 / Flap 报价币盘'); await ({ 'gang-v1': gangV1Buy, 'openfour': openFourBuy, 'four-tm2': fourTmBuy, 'four-tm2-quote': fourQuoteBuy })[r.venue](ctx, value); }
  } else {
    const amt = parseAmt(amtArg, tBal_, d, sym_);
    if (bnb < ethers.parseEther('0.0005')) die(`BNB 太少付不起 gas：${fmt(bnb)}`);
    await ({ 'gang-v2': gangV2Sell, 'gang-v1': gangV1Sell, 'openfour': openFourSell, 'four-tm2': fourTmSell, 'four-tm2-quote': fourQuoteSell, 'flap': flapSell })[r.venue](ctx, amt);
  }
  return finish({ side: cmd, ...ctx });
}
function parseAmt(a, bal, d, sym) {
  let amt;
  if (a === 'all') amt = bal;
  else if (/%$/.test(a)) { const p = Number(a.slice(0, -1)); if (!(p > 0 && p <= 100)) die('百分比无效'); amt = (bal * BigInt(Math.round(p * 100))) / 10000n; }
  else amt = ethers.parseUnits(String(a), d);
  if (!(amt > 0n)) die('数量为 0');
  if (amt > bal) die(`余额不足：${fmt(bal, d, 2)} ${sym}`);
  return amt;
}

// ---------- gang.fun V2 pads (quote token = WBNB / GANG / tokenized stocks) ----------
async function gangV2Buy({ token, sym, r }, value) {
  const { pad, c } = r; const q = c.quote; const isW = q.toLowerCase() === L.WBNB.toLowerCase();
  const [qSym, qDec, qBal, qAllow, room] = await Promise.all([isW ? 'WBNB' : read(q, erc20, 'symbol').catch(() => '报价币'), isW ? 18n : read(q, erc20, 'decimals').catch(() => 18n), read(q, erc20, 'balanceOf', [W.address]), read(q, erc20, 'allowance', [W.address, pad]), read(pad, L.padI, 'walletRoom', [token, W.address])]);
  const qd = Number(qDec);
  if (room <= 0n) die('已到单个钱包 1% 持仓上限');
  let qIn; let receivedQuote = null; const pre = [];   // steps that must happen before buy
  if (flags['in-quote']) { qIn = ethers.parseUnits(String(amtArg), qd); if (qIn > qBal) die(`${qSym} 余额不足：${fmt(qBal, qd, 4)}`); }
  else if (isW) { qIn = value; if (qBal < qIn) pre.push('wrap'); }
  else {
    // BNB → quote token first (baw market-order aggregator).
    // Pre-estimate MUST come from the aggregator quote (or a best-of PCS path as fallback).
    // Never size off the possibly-thin PCS V2 direct pair alone (2026-11-10 oANTHROPIC bug).
    // Final inner-buy size is always the actual amount received after the swap.
    let est = 0n;
    try {
      const qr = await baw(['market-order', 'quote', '--binanceChainId', '56', '--fromTokenQty', ethers.formatEther(value), '--fromToken', L.BNB_NATIVE, '--toToken', q]);
      if (qr?.toCoinAmount) est = ethers.parseUnits(String(qr.toCoinAmount), qd);
    } catch (e) { stage(`聚合器预估失败：${String(e.message || e).slice(0, 80)}`); }
    if (!(est > 0n)) {
      const ps = [[L.WBNB, q], [L.WBNB, L.USDT, q]];
      const outs = (await Promise.all(ps.map((p) => read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [value, p]).then((o) => o.at(-1)).catch(() => 0n)))).filter((x) => x > 0n).sort((a, b) => (a > b ? -1 : 1));
      if (outs.length) { est = outs[0]; stage('聚合器无预估，暂用 Pancake 多路径中较好的一条（仍以到账为准）'); }
    }
    qIn = est;   // preview / log only; overwritten by the swap's balance delta
    pre.push('swap');
  }
  if (qIn > 0n) {
    const bq = L.gangBuyQuote(c, qIn, room);
    if (bq.tokens <= 0n && !pre.includes('swap')) die('报价为 0（到上限或已毕业）');
    if (bq.tokens > 0n) stage(`Gang V2 预估：${fmt(qIn, qd, 4)} ${qSym} → ≈${fmt(bq.tokens, 18, 0)} ${sym}${bq.refund > 0n ? `（触及上限/毕业门槛，退回 ${fmt(bq.refund, qd, 4)}）` : ''}`);
  } else if (!pre.includes('swap')) die('报价为 0（到上限或已毕业）');
  const buyData = L.padI.encodeFunctionData('buy', [token, qIn, minOut(bq.tokens, slip)]);
  const ov = {}; const merge = (o) => { for (const [k, v] of Object.entries(o)) { ov[k] ||= { stateDiff: {} }; Object.assign(ov[k].stateDiff, v.stateDiff); } };
  let first = true;   // in --dry only the first on-chain step can be baw-previewed; later steps are simulated locally with overrides
  const approveData = (amt) => erc20.encodeFunctionData('approve', [pad, amt]);
  if (flags.dry) {
    if (pre.includes('wrap')) { await send(`BNB→WBNB 包装 ${fmt(qIn - qBal)}`, L.WBNB, qIn - qBal, erc20.encodeFunctionData('deposit', [])); first = false; merge(await L.overrideFor(q, W.address, { balance: 1 })); }
    if (pre.includes('swap')) { stage(`（--dry：跳过 BNB→${qSym} 市价兑换，按聚合器/多路径预估 ${fmt(qIn, qd, 4)} ${qSym} 模拟内盘；实盘会改用到账数量）`); first = false; merge(await L.overrideFor(q, W.address, { balance: 1 })); }
    if (qAllow < qIn) {
      if (!first) stage('（--dry：授权步骤只本地模拟）'); else { await approveExact(q, pad, qIn, qSym, qd); first = false; }
      merge(await L.overrideFor(q, W.address, { spender: pad, allowance: 1 }));
    }
    const fq = L.gangBuyQuote(c, qIn, room); const data = L.padI.encodeFunctionData('buy', [token, qIn, minOut(fq.tokens, slip)]);
    if (!first) return localSim('Gang V2 buy', pad, 0n, data, ov);
    return send('Gang V2 buy', pad, 0n, data);
  }
  // ---- live: swap first; approve and inner buy are sized from the actual quote-token amount received
  if (pre.includes('wrap')) await send(`BNB→WBNB 包装 ${fmt(qIn - qBal)}`, L.WBNB, qIn - qBal, erc20.encodeFunctionData('deposit', []));
  if (pre.includes('swap')) {
    let sw = null;
    const UQ = DIR + 'v2_only_quotes.json'; let uq = []; try { uq = JSON.parse(readFileSync(UQ, 'utf8')); } catch {}
    try { if (uq.includes(q.toLowerCase())) throw new Error('已知市价单不支持，直接走 V2'); sw = await baw(['market-order', 'swap', '--binanceChainId', '56', '--fromTokenQty', ethers.formatEther(value), '--fromToken', L.BNB_NATIVE, '--toToken', q, '--slippage', String(slip), '--mev', 'true', '--gasLevel', 'HIGH']); stage(`BNB→${qSym} 已提交 ${sw?.orderId}`); }
    catch (e) {
      // aggregator refuses some quotes (e.g. Ondo tokenized stocks) -> swap BNB->quote directly on PancakeSwap V2 (no approval needed)
      stage(`市价单不支持 ${qSym}（${e.message.slice(0, 60)}），改走 PancakeSwap V2`);
      if (/Unsupported token pair/.test(e.message) && !uq.includes(q.toLowerCase())) { try { writeFileSync(UQ, JSON.stringify([...uq, q.toLowerCase()])); } catch {} }
      const ps = [[L.WBNB, q], [L.WBNB, L.USDT, q]];
      const outs = (await Promise.all(ps.map((p) => read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [value, p]).then((o) => ({ p, out: o.at(-1) })).catch(() => null)))).filter(Boolean).sort((m, n) => (n.out > m.out ? 1 : -1));
      if (!outs.length) throw new Error(`买不到报价币 ${qSym}`);
      await send(`BNB→${qSym}（V2）`, L.PCS_ROUTER, value, routerI.encodeFunctionData('swapExactETHForTokensSupportingFeeOnTransferTokens', [minOut(outs[0].out, slip), outs[0].p, W.address, deadline()]));
    }
    // watch the quote balance on-chain every 150ms (faster than polling baw); check order status every ~2s for failure
    let got = 0n, failed = null, lastList = 0;
    for (const end = Date.now() + 90_000; Date.now() < end && got <= 0n && !failed; await L.sleep(150)) {
      got = (await read(q, erc20, 'balanceOf', [W.address]).catch(() => qBal)) - qBal;
      if (sw && got <= 0n && Date.now() - lastList > 2000) { lastList = Date.now(); baw(['market-order', 'list', '--orderId', String(sw.orderId)], 20_000).then((r) => { const o = r?.list?.[0]; if (o?.status === 'FAILED') failed = o; if (o?.txHash) hashes.push(o.txHash); }).catch(() => {}); }
    }
    if (got <= 0n) throw new Error(`BNB→${qSym} 兑换没完成${failed ? '（FAILED）' : '（超时）'}`);
    stage(`BNB→${qSym} 到账 ${fmt(got, qd, 4)}`);
    const sized = applyReceivedQuoteSize(qIn, got);
    if (sized.underspend) stage(underspendMessage(sized, fmt(sized.planned, qd, 4), fmt(got, qd, 4), qSym));
    else if (sized.qIn !== qIn) stage(`内盘数量按到账调整：${fmt(qIn, qd, 4)} → ${fmt(sized.qIn, qd, 4)} ${qSym}`);
    qIn = sized.qIn;
    receivedQuote = got;
  }
  // Re-check allowance against the FINAL qIn (actual received, or in-quote / WBNB size)
  const allowNow = await read(q, erc20, 'allowance', [W.address, pad]);
  if (allowNow < qIn) await approveExact(q, pad, qIn, qSym, qd);
  else stage('报价币额度够用，跳过授权');
  // fresh curve right before the buy (price may have moved during the swap)
  const c2 = (await read(pad, L.padI, 'curves', [token]).catch(() => c));
  if (c2.graduated) throw new Error('已毕业（来不及），内盘买入取消');
  const room2 = await read(pad, L.padI, 'walletRoom', [token, W.address]).catch(() => room);
  if (receivedQuote != null) {
    const guard = applyReceivedQuoteSize(qIn, receivedQuote);
    if (guard.underspend) {
      stage(underspendMessage(guard, fmt(qIn, qd, 4), fmt(receivedQuote, qd, 4), qSym));
      qIn = guard.qIn;
    }
  }
  const fq = L.gangBuyQuote(c2, qIn, room2);
  if (fq.tokens <= 0n) die('报价为 0（到上限或已毕业）');
  await send('Gang V2 buy', pad, 0n, L.padI.encodeFunctionData('buy', [token, qIn, minOut(fq.tokens, slip)]));
}
async function gangV2Sell({ token, sym, d, r }, amt) {
  const { pad, c } = r; const q = c.quote; const isW = q.toLowerCase() === L.WBNB.toLowerCase();
  const [allow, qBal0] = await Promise.all([read(token, erc20, 'allowance', [W.address, pad]), read(q, erc20, 'balanceOf', [W.address])]);
  const sq = L.gangSellQuote(c, amt);
  if (!(sq.out > 0n)) die('Gang V2 卖出报价为 0，已拦下');
  stage(`Gang V2 卖出报价：${fmt(amt, d, 0)} ${sym} → ≈${fmt(sq.out, 18, 6)} ${isW ? 'WBNB' : '报价币'}`);
  const data = L.padI.encodeFunctionData('sell', [token, amt, minOut(sq.out, slip)]);
  if (allow < amt) {
    await approveExact(token, pad, amt, sym, d);
    if (flags.dry) return localSim('Gang V2 sell', pad, 0n, data, await L.overrideFor(token, W.address, { spender: pad, allowance: 1 }));
  } else stage('额度够用，跳过授权');
  await send('Gang V2 sell', pad, 0n, data);
  if (isW && !flags['keep-wbnb'] && !flags.dry) {
    const got = (await read(q, erc20, 'balanceOf', [W.address])) - qBal0;
    if (got > 0n) await send(`WBNB→BNB 解包 ${fmt(got)}`, L.WBNB, 0n, erc20.encodeFunctionData('withdraw', [got]));
  }
}
// ---------- gang.fun old pad (BNB) ----------
async function gangV1Buy({ token, sym }, value) {
  const q = await read(L.GANG_OLD, L.oldI, 'quoteBuy', [token, W.address, value]);
  if (q.tokensOut <= 0n) die('报价为 0（到 1% 上限或已毕业）');
  stage(`Gang 老盘报价 ${fmt(q.tokensOut, 18, 0)} ${sym}${q.refund > 0n ? `（退回 ${fmt(q.refund)} BNB）` : ''}`);
  await send('Gang 老盘 buy', L.GANG_OLD, value, L.oldI.encodeFunctionData('buy', [token, minOut(q.tokensOut, slip)]));
}
async function gangV1Sell({ token, sym, d }, amt) {
  const [allow, q] = await Promise.all([read(token, erc20, 'allowance', [W.address, L.GANG_OLD]), read(L.GANG_OLD, L.oldI, 'quoteSell', [token, amt])]);
  if (!(q.bnbToUser > 0n)) die('Gang 老盘卖出报价为 0，已拦下');
  const data = L.oldI.encodeFunctionData('sell', [token, amt, minOut(q.bnbToUser, slip)]);
  stage(`Gang 老盘卖出报价 → ≈${fmt(q.bnbToUser)} BNB`);
  if (allow < amt) { await approveExact(token, L.GANG_OLD, amt, sym, d); if (flags.dry) return localSim('Gang 老盘 sell', L.GANG_OLD, 0n, data, await L.overrideFor(token, W.address, { spender: L.GANG_OLD, allowance: 1 })); }
  await send('Gang 老盘 sell', L.GANG_OLD, 0n, data);
}
// ---------- four.meme TokenManager2 (BNB-quoted curve) ----------
async function fourTmBuy({ token, sym }, value) {
  const t = await read(L.FOUR_HELPER3, L.fourHelperI, 'tryBuy', [token, 0n, value]);
  stage(`four 内盘报价 ${fmt(t.estimatedAmount, 18, 0)} ${sym}`);
  await send('four buyTokenAMAP', L.FOUR_TM2, t.amountMsgValue > 0n ? t.amountMsgValue : value, L.fourTmI.encodeFunctionData('buyTokenAMAP', [token, t.amountFunds > 0n ? t.amountFunds : value, minOut(t.estimatedAmount, slip)]));
}
async function fourTmSell({ token, sym, d }, amt) {
  const [allow, q] = await Promise.all([read(token, erc20, 'allowance', [W.address, L.FOUR_TM2]), read(L.FOUR_HELPER3, L.fourHelperI, 'trySell', [token, amt])]);
  if (!(q.funds > 0n)) die('four 内盘卖出报价为 0，已拦下');
  stage(`four 内盘卖出报价 ≈${fmt(q.funds)} BNB（注意：sellToken 没有最小成交保护）`);
  const data = L.fourTmI.encodeFunctionData('sellToken', [token, amt]);
  if (allow < amt) { await approveExact(token, L.FOUR_TM2, amt, sym, d); if (flags.dry) return localSim('four sellToken', L.FOUR_TM2, 0n, data, await L.overrideFor(token, W.address, { spender: L.FOUR_TM2, allowance: 1 })); }
  await send('four sellToken', L.FOUR_TM2, 0n, data);
}
// ---------- four.meme TokenManager2, NVDAB-quoted curve ----------
// Buy: Helper3.buyWithEth(origin 0, token, to=self, funds=BNB, minAmount) — BNB in, Helper converts to NVDAB and buys in ONE tx
//      (baw preview 2026-11-14: tokens credited to the wallet, NVDAB dust only, no confirmation risk).
// Sell: TM2.sellToken (exact approve to TM2, whitelisted) -> NVDAB arrives -> NVDAB→BNB through planPancakeRoute (route_guard, no --force).
async function fourQuoteBuy({ token, sym, r }, value) {
  const QA = r?.four?.quote || r?.quote || L.NVDAB; const QS = stockSym(QA) || 'NVDAB';   // the curve's own stock quote (NVDAB / ANTB …)
  const nv = (await Promise.all([[L.WBNB, QA], [L.WBNB, L.USDT, QA]].map((p) => read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [value, p]).then((o) => o.at(-1)).catch(() => 0n)))).reduce((a, b) => (b > a ? b : a), 0n);
  if (!(nv > 0n)) die(`four ${QS} 内盘：BNB→${QS} 没有 V2 报价`);
  const t = await read(L.FOUR_HELPER3, L.fourHelperI, 'tryBuy', [token, 0n, nv]);
  if (!(t.estimatedAmount > 0n)) die(`four ${QS} 内盘报价为 0`);
  stage(`four ${QS} 内盘报价 ${fmt(value)} BNB ≈ ${fmt(nv, 18, 4)} ${QS} → ≈${fmt(t.estimatedAmount, 18, 0)} ${sym}`);
  await send('four Helper3.buyWithEth', L.FOUR_HELPER3, value, L.fourHelperBuyEthI.encodeFunctionData('buyWithEth', [0n, token, W.address, value, minOut(t.estimatedAmount, slip)]));
}
async function fourQuoteSell({ token, sym, d, r }, amt) {
  const QA = r?.four?.quote || r?.quote || L.NVDAB; const QS = stockSym(QA) || 'NVDAB';   // the curve's own stock quote
  const [allow, q] = await Promise.all([read(token, erc20, 'allowance', [W.address, L.FOUR_TM2]), read(L.FOUR_HELPER3, L.fourHelperI, 'trySell', [token, amt])]);
  if (!(q.funds > 0n)) die(`four ${QS} 内盘卖出报价为 0，已拦下`);
  const nvOut = q.funds - q.fee; stage(`four ${QS} 内盘卖出报价 ≈${fmt(nvOut, 18, 6)} ${QS}`);
  // second leg must clear route_guard BEFORE the first leg is sent (never strand NVDAB because the BNB leg is blocked)
  const pre = await planPancakeRoute({ side: 'sell', token: QA, sym: QS, d: 18, amountIn: nvOut, amountInFmt: ethers.formatUnits(nvOut, 18), quote: null });
  printPlan(pre); if (!pre.ok) die(`${QS}→BNB 路线被拦：` + pre.reason);
  const data = L.fourTmI.encodeFunctionData('sellToken', [token, amt]);
  if (allow < amt) { await approveExact(token, L.FOUR_TM2, amt, sym, d); if (flags.dry) return localSim(`four sellToken(${QS})`, L.FOUR_TM2, 0n, data, await L.overrideFor(token, W.address, { spender: L.FOUR_TM2, allowance: 1 })); }
  if (flags.dry) return localSim(`four sellToken(${QS})`, L.FOUR_TM2, 0n, data);
  const nv0 = await read(QA, erc20, 'balanceOf', [W.address]);
  await send(`four sellToken(${QS})`, L.FOUR_TM2, 0n, data);
  const got = (await read(QA, erc20, 'balanceOf', [W.address])) - nv0; stage(`${QS} 到账 ${fmt(got, 18, 6)}`);
  if (!(got > 0n)) throw new Error(`four 卖出后没有收到 ${QS}`);
  const plan = await planPancakeRoute({ side: 'sell', token: QA, sym: QS, d: 18, amountIn: got, amountInFmt: ethers.formatUnits(got, 18), quote: null });
  printPlan(plan); if (!plan.ok) throw new Error(`${QS}→BNB 路线被拦（${QS} 留在钱包）：` + plan.reason);
  if (plan.chosen.kind === 'agg') { const o = await aggSwap(QA, L.BNB_NATIVE, ethers.formatUnits(got, 18)); if (o.status !== 'FINISHED') throw new Error(`${QS}→BNB market-order 失败`); hashes.push(o.txHash); return; }
  const nvAllow = await read(QA, erc20, 'allowance', [W.address, L.PCS_ROUTER]).catch(() => 0n);
  if (nvAllow < got) await approveExact(QA, L.PCS_ROUTER, got, QS, 18);
  await send(`${QS}→BNB（V2）`, L.PCS_ROUTER, 0n, routerI.encodeFunctionData('swapExactTokensForETHSupportingFeeOnTransferTokens', [got, minOut(plan.v2.out, slip), plan.v2.path, W.address, deadline()]));
}
// ---------- four.meme OpenFour (Binance Agent-ID exclusive template)  ----------
async function openFourBuy({ token, sym }, value) {
  const e = await read(L.OPENFOUR_TOOLS, L.openFourI, 'estimateBuyByBudget', [token, W.address, value, 0n, '0x']);
  if (e.tokenAmount <= 0n) die('已到单个钱包 1% 持仓上限（或已毕业）');
  const maxPay = (e.userPays * BigInt(Math.round((100 + slip) * 100))) / 10000n;
  stage(`OpenFour 报价 ${fmt(e.tokenAmount, 18, 0)} ${sym}，预计付 ${fmt(e.userPays)} BNB（最多 ${fmt(maxPay)}）`);
  if (maxPay + RES > (await L.bnbBal(W.address))) die('BNB 不够（含滑点和 0.01 保留）');
  await send('OpenFour buy', L.OPENFOUR_CORE, maxPay, L.openFourI.encodeFunctionData('buy', [token, e.tokenAmount, maxPay, 0n, '0x']));
}
async function openFourSell({ token, sym, d }, amt) {
  // experimental: spender assumed = Core; baw preview simulates first, so a wrong guess fails before any tx is sent
  const [allow, e] = await Promise.all([read(token, erc20, 'allowance', [W.address, L.OPENFOUR_CORE]), read(L.OPENFOUR_TOOLS, L.openFourI, 'estimateSell', [token, W.address, amt, 0n, '0x'])]);
  stage(`OpenFour 卖出报价 ≈${fmt(e.userReceives)} BNB`);
  const data = L.openFourI.encodeFunctionData('sell', [token, amt, minOut(e.userReceives, slip), 0n, '0x']);
  if (allow < amt) { await approveExact(token, L.OPENFOUR_CORE, amt, sym, d); if (flags.dry) return localSim('OpenFour sell', L.OPENFOUR_CORE, 0n, data, await L.overrideFor(token, W.address, { spender: L.OPENFOUR_CORE, allowance: 1 })); }
  await send('OpenFour sell', L.OPENFOUR_CORE, 0n, data);
}

// ---------- Flap Agent Curve (Portal; same calls as TMTN engine/live/portal.js) ----------
// BNB market: Portal.buy(market, minShares) payable (atomic). Quote-token market (BNCB / NVDAB / …): use held quote if enough,
// else BNB→quote on PancakeSwap V2, then EXACT approve quote → market (factory-verified), then Portal.buyWithQuote.
async function flapRoom(market) {
  const [det, sh] = await Promise.all([read(L.FLAP_READER, L.flapReaderI, 'marketDetail', [market]).catch(() => null), L.flapShares(market, W.address)]);
  const cap = det ? BigInt(det.maxWalletShares) : 0n; return cap > 0n ? (cap > sh ? cap - sh : 0n) : null;
}
async function flapSized(market, gross) {
  // keep under the per-wallet share cap: shrink gross proportionally (3% margin) instead of reverting with "wallet cap"
  const [q, room] = await Promise.all([read(L.FLAP_PORTAL, L.flapPortalI, 'quoteBuy', [market, W.address, gross]), flapRoom(market)]);
  if (room != null && q.shares > room) {
    if (room * 100n < q.shares) die('已到单钱包持仓上限（Flap wallet cap）');
    const g2 = (gross * room * 97n) / (q.shares * 100n);
    const q2 = await read(L.FLAP_PORTAL, L.flapPortalI, 'quoteBuy', [market, W.address, g2]);
    stage(`Flap 单钱包上限：投入从 ${fmt(gross)} 缩到 ${fmt(g2)}`); return { gross: g2, shares: q2.shares };
  }
  return { gross, shares: q.shares };
}
async function flapBuy({ token, sym, r }, value0) {
  let value = value0;
  const { market, quote } = r;
  if (!quote) {
    const { gross, shares } = await flapSized(market, value);
    if (shares <= 0n) die('Flap 报价为 0');
    stage(`Flap 报价 ${fmt(gross)} BNB → ≈${fmt(shares, 18, 0)} 份 ${sym}`);
    return send('Flap Portal.buy', L.FLAP_PORTAL, gross, L.flapPortalI.encodeFunctionData('buy', [market, minOut(shares, slip)]));
  }
  const q = ethers.getAddress(quote);
  const [qSym, qDec, qBal, qAllow] = await Promise.all([read(q, erc20, 'symbol').catch(() => '报价币'), read(q, erc20, 'decimals').catch(() => 18n), read(q, erc20, 'balanceOf', [W.address]), read(q, erc20, 'allowance', [W.address, market])]);
  const qd = Number(qDec);
  const ps = [[L.WBNB, q], [L.WBNB, L.USDT, q]];
  let qIn; let swap = null;
  if (flags['in-quote']) { qIn = ethers.parseUnits(String(amtArg), qd); if (qIn > qBal) die(`${qSym} 余额不足：${fmt(qBal, qd, 4)}`); }
  else {
    const outs = (await Promise.all(ps.map((p) => read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [value, p]).then((o) => ({ p, out: o.at(-1) })).catch(() => null)))).filter(Boolean).sort((m, n) => (n.out > m.out ? 1 : -1));
    if (!outs.length) die(`买不到报价币 ${qSym}`);
    if (qBal >= outs[0].out) { qIn = outs[0].out; stage(`钱包已有 ${fmt(qBal, qd, 4)} ${qSym}，直接用 ${fmt(qIn, qd, 4)}（不再兑换）`); }
    else { swap = outs[0]; qIn = minOut(outs[0].out, 1); }
  }
  let { gross, shares } = await flapSized(market, qIn);
  if (swap && gross < qIn) {   // wallet cap: swap only the BNB we can actually use (no leftover quote token)
    value = (value * gross * 101n) / (qIn * 100n);
    const o = await read(L.PCS_ROUTER, L.routerQ, 'getAmountsOut', [value, swap.p]); swap = { p: swap.p, out: o.at(-1) };
    stage(`按上限只兑换 ${fmt(value)} BNB`);
  }
  qIn = gross;
  stage(`Flap 报价 ${fmt(qIn, qd, 4)} ${qSym} → ≈${fmt(shares, 18, 0)} 份 ${sym}`);
  const approveData = (amt) => erc20.encodeFunctionData('approve', [market, amt]);
  if (flags.dry) {
    const ov = {}; const merge = (o) => { for (const [k, v] of Object.entries(o)) { ov[k] ||= { stateDiff: {} }; Object.assign(ov[k].stateDiff, v.stateDiff); } };
    let first = true;
    if (swap) { await send(`BNB→${qSym}（V2）`, L.PCS_ROUTER, value, routerI.encodeFunctionData('swapExactETHForTokensSupportingFeeOnTransferTokens', [minOut(swap.out, slip), swap.p, W.address, deadline()])); first = false; merge(await L.overrideFor(q, W.address, { balance: 1 })); }
    if (qAllow < qIn) { if (first) { await approveExact(q, market, qIn, qSym, qd, token); first = false; } else stage('（--dry：授权步骤只本地模拟）'); merge(await L.overrideFor(q, W.address, { spender: market, allowance: 1 })); }
    const data = L.flapPortalI.encodeFunctionData('buyWithQuote', [market, qIn, minOut(shares, slip)]);
    if (!first) return localSim('Flap Portal.buyWithQuote', L.FLAP_PORTAL, 0n, data, ov);
    return send('Flap Portal.buyWithQuote', L.FLAP_PORTAL, 0n, data);
  }
  if (swap) {
    await send(`BNB→${qSym}（V2）`, L.PCS_ROUTER, value, routerI.encodeFunctionData('swapExactETHForTokensSupportingFeeOnTransferTokens', [minOut(swap.out, slip), swap.p, W.address, deadline()]));
    const got = (await read(q, erc20, 'balanceOf', [W.address])) - qBal; stage(`BNB→${qSym} 到账 ${fmt(got, qd, 4)}`);
    if (got <= 0n) throw new Error(`BNB→${qSym} 没有到账`);
    { const sized = applyReceivedQuoteSize(qIn, got); if (sized.underspend) stage(underspendMessage(sized, fmt(sized.planned, qd, 4), fmt(got, qd, 4), qSym)); qIn = sized.qIn; }
    ({ gross: qIn, shares } = await flapSized(market, qIn));
  }
  const allow = await read(q, erc20, 'allowance', [W.address, market]);
  if (allow < qIn) await approveExact(q, market, qIn, qSym, qd, token); else stage('报价币额度够用，跳过授权');
  const q2 = await read(L.FLAP_PORTAL, L.flapPortalI, 'quoteBuy', [market, W.address, qIn]);
  await send('Flap Portal.buyWithQuote', L.FLAP_PORTAL, 0n, L.flapPortalI.encodeFunctionData('buyWithQuote', [market, qIn, minOut(q2.shares, slip)]));
}
async function flapSell({ sym, r, tBal }, amt) {
  // shares live inside the market contract: no approval needed. all -> sellAll; partial -> sell(grossQuoteOut ∝ shares)
  const { market } = r;
  const allOut = L.flapPortalI.decodeFunctionResult('sellAll', await L.ethCall({ from: W.address, to: L.FLAP_PORTAL, data: L.flapPortalI.encodeFunctionData('sellAll', [market, 0n]) }))[0];
  if (amt >= tBal) { stage(`Flap 全部卖出报价 ≈${fmt(allOut)} ${r.quote ? '报价币' : 'BNB'}`); return send('Flap Portal.sellAll', L.FLAP_PORTAL, 0n, L.flapPortalI.encodeFunctionData('sellAll', [market, minOut(allOut, slip)])); }
  const gross = (allOut * amt) / tBal;
  const sim = L.flapPortalI.decodeFunctionResult('sell', await L.ethCall({ from: W.address, to: L.FLAP_PORTAL, data: L.flapPortalI.encodeFunctionData('sell', [market, gross, amt, 0n]) }));
  stage(`Flap 卖出 ${fmt(amt, 18, 0)} 份 ${sym} → ≈${fmt(sim[1])}`);
  return send('Flap Portal.sell', L.FLAP_PORTAL, 0n, L.flapPortalI.encodeFunctionData('sell', [market, gross, amt, minOut(sim[1], slip)]));
}
async function flapClaim({ token, sym, d, bnb, tBal, r }) {
  // after graduation: Portal.claim(market) turns curve shares into the real token (then TP sells on PancakeSwap V2)
  const market = r.flapMarket || r.market || await L.flapMarketOf(token); if (!market) die('不是 Flap 代币');
  const sh = await L.flapShares(market, W.address); if (sh <= 0n) { console.log('没有可领取的份额'); return; }
  const exp = L.flapPortalI.decodeFunctionResult('claim', await L.ethCall({ from: W.address, to: L.FLAP_PORTAL, data: L.flapPortalI.encodeFunctionData('claim', [market]) }))[0];
  stage(`Flap 可领取 ${fmt(exp, 18, 0)} ${sym}`);
  await send('Flap Portal.claim', L.FLAP_PORTAL, 0n, L.flapPortalI.encodeFunctionData('claim', [market]));
  return finish({ side: 'claim', token, sym, d, bnb, tBal });
}

// ---------- PancakeSwap V2 + aggregator comparison (2026-11-10 thin-pool guard) ----------
const routerI = L.iface([
  'function getAmountsOut(uint256,address[]) view returns (uint256[])',
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);
const factoryI = L.iface(['function getPair(address,address) view returns (address)']);
const pairI = L.iface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);
const PCS_FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';

function parseDecAmount(x, decimals) {
  const raw = String(x ?? '').trim();
  if (!raw) return 0n;
  try { return ethers.parseUnits(raw, decimals); } catch {}
  const n = Number(raw);
  if (!Number.isFinite(n) || !(n > 0)) return 0n;
  return ethers.parseUnits(n.toFixed(Math.min(Number(decimals), 8)), decimals);
}
function parseImpact(q) {
  if (!q || typeof q !== 'object') return null;
  const raw = q.priceImpactPct ?? q.priceImpact ?? q.price_impact ?? q.impact;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  // API mixes units: 15 or "15%" = 15%; 0.15 could be 0.15% or 15%. Values > 1 are percent.
  if (typeof raw === 'string' && raw.includes('%')) return n / 100;
  if (Math.abs(n) > 1) return n / 100;
  return n; // already a fraction (0.066 = 6.6%)
}
function shortPath(path) {
  if (!path?.length) return '?';
  const tag = (a) => {
    const x = String(a).toLowerCase();
    if (x === L.WBNB.toLowerCase()) return 'WBNB';
    if (x === L.USDT.toLowerCase()) return 'USDT';
    if (x === L.GANG.toLowerCase()) return 'GANG';
    return String(a).slice(0, 6) + '…' + String(a).slice(-4);
  };
  return path.map(tag).join('→');
}

async function directWbnbPool(token) {
  const pair = await read(PCS_FACTORY, factoryI, 'getPair', [token, L.WBNB]).catch(() => ethers.ZeroAddress);
  if (!pair || pair === ethers.ZeroAddress) return { pair: null, wbnb: 0n, tok: 0n };
  const [[r0, r1], t0] = await Promise.all([read(pair, pairI, 'getReserves'), read(pair, pairI, 'token0')]);
  const tokenIs0 = String(t0).toLowerCase() === String(token).toLowerCase();
  return { pair, wbnb: tokenIs0 ? r1 : r0, tok: tokenIs0 ? r0 : r1 };
}
function poolIsThin(pool, wbnbSideAmt) {
  if (!pool?.pair) return true;
  if (pool.wbnb < ethers.parseEther('0.05')) return true;
  if (wbnbSideAmt > 0n && wbnbSideAmt * 3n > pool.wbnb) return true; // pool depth < 3x trade size
  return false;
}

async function v2BuyQuote(token, value, quote) {
  const extras = [...new Set([quote, L.GANG, L.USDT].filter(Boolean).map((a) => ethers.getAddress(a)))]
    .filter((a) => a !== ethers.getAddress(L.WBNB) && a !== ethers.getAddress(token));
  const paths = [[L.WBNB, token], ...extras.flatMap((q) => [[L.WBNB, q, token], [L.WBNB, q, L.USDT, token]])];
  const uniq = []; const seen = new Set();
  for (const p of paths) { const k = p.map((a) => a.toLowerCase()).join(','); if (!seen.has(k) && new Set(p).size === p.length) { seen.add(k); uniq.push(p); } }
  const res = (await Promise.all(uniq.map((p) => read(L.PCS_ROUTER, routerI, 'getAmountsOut', [value, p]).then((o) => ({ path: p, out: o.at(-1) })).catch(() => null)))).filter(Boolean);
  const best = res.sort((a, b) => (b.out > a.out ? 1 : -1))[0] || null;
  if (!best) return null;
  const spotIn = value / 1000n > 0n ? value / 1000n : value;
  const spot = await read(L.PCS_ROUTER, routerI, 'getAmountsOut', [spotIn, best.path]).then((o) => o.at(-1)).catch(() => 0n);
  const impact = impactFromSpot(best.out, spot, value, spotIn);
  const direct = best.path.length === 2;
  const pool = direct ? await directWbnbPool(token) : null;
  const thin = direct && poolIsThin(pool, value);
  return { ...best, impact, thin, pool };
}

async function v2SellQuote(token, amt, quote) {
  const [a, b] = await Promise.all([
    L.bestSellPath(token, amt, quote),
    L.bestSellPath(token, amt, L.USDT),
  ]);
  const best = [a, b].filter(Boolean).sort((x, y) => (y.out > x.out ? 1 : -1))[0] || null;
  if (!best) return null;
  const spotIn = amt / 1000n > 0n ? amt / 1000n : amt;
  const spot = await read(L.PCS_ROUTER, routerI, 'getAmountsOut', [spotIn, best.path]).then((o) => o.at(-1)).catch(() => 0n);
  const impact = impactFromSpot(best.out, spot, amt, spotIn);
  const direct = best.path.length === 2 && best.path[best.path.length - 1].toLowerCase() === L.WBNB.toLowerCase();
  const pool = direct ? await directWbnbPool(token) : null;
  const thin = direct && poolIsThin(pool, best.out);
  return { ...best, impact, thin, pool };
}

async function aggQuote(from, to, qtyStr, toDec) {
  try {
    const qr = await baw(['market-order', 'quote', '--binanceChainId', '56', '--fromTokenQty', qtyStr, '--fromToken', from, '--toToken', to]);
    const out = parseDecAmount(qr?.toCoinAmount, toDec);
    if (!(out > 0n)) { stage(`聚合器报价为空`); return null; }
    return { out, impact: parseImpact(qr), raw: qr };
  } catch (e) {
    stage(`聚合器报价失败：${String(e.message || e).slice(0, 80)}`);
    return null;
  }
}

async function dexRefOut(token, tokenAmt, d) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 4000);
    const [r, bnbUsd] = await Promise.all([
      fetch(`https://api.dexscreener.com/latest/dex/tokens/${token}`, { signal: ac.signal }),
      L.bnbUsd().catch(() => 0),
    ]);
    clearTimeout(t);
    if (!r.ok || !(bnbUsd > 0)) return null;
    const j = await r.json();
    const want = String(token).toLowerCase();
    // Only pairs where THIS token is the base (otherwise price*amount prices the other asset,
    // e.g. top "USDT" hit is ARK/USDT). Prefer priceUsd / BNB-USD: priceNative is not reliably
    // BNB for non-WBNB quotes (牛逼/SPCXB reported 0.00002709 "native" vs ~$0.00384).
    const pairs = (j.pairs || []).filter((p) => {
      const chain = String(p.chainId || '').toLowerCase();
      if (chain !== 'bsc' && String(p.chainId) !== '56') return false;
      return String(p.baseToken?.address || '').toLowerCase() === want;
    });
    pairs.sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0));
    const p0 = pairs[0];
    const priceUsd = Number(p0?.priceUsd);
    const liq = Number(p0?.liquidity?.usd) || 0;
    if (!(priceUsd > 0) || liq < 500) return null;
    const tokens = Number(ethers.formatUnits(tokenAmt, d));
    if (!(tokens > 0)) return null;
    return parseDecAmount(((priceUsd * tokens) / bnbUsd).toFixed(18), 18);
  } catch { return null; }
}

function costBasisOut(token, tokenAmt, d) {
  try {
    if (!existsSync(LAT)) return null;
    const rows = readFileSync(LAT, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).reverse();
    const buy = rows.find((r) => r.side === 'buy' && r.wallet === WNAME && String(r.token || '').toLowerCase() === String(token).toLowerCase() && r.dToken && r.dBnb);
    if (!buy) return null;
    const got = parseDecAmount(String(buy.dToken).replace(/^-/, ''), d);
    const spentRaw = String(buy.dBnb);
    const spent = parseDecAmount(spentRaw.replace(/^-/, ''), 18);
    if (!(got > 0n) || !(spent > 0n)) return null;
    return (tokenAmt * spent) / got;
  } catch { return null; }
}

function guardThresholds() {
  const maxImpactPct = Number(flags['max-impact'] ?? 15);
  const minVsBestPct = Number(flags['min-vs-best'] ?? 90);
  if (!(maxImpactPct > 0 && maxImpactPct <= 90)) die('--max-impact 需在 0–90 之间');
  if (!(minVsBestPct > 0 && minVsBestPct <= 100)) die('--min-vs-best 需在 0–100 之间');
  return { maxImpactBps: Math.round(maxImpactPct * 100), minVsBestBps: Math.round(minVsBestPct * 100), sellRefMinBps: 5000 };
}

async function planPancakeRoute({ side, token, sym, d, amountIn, amountInFmt, quote }) {
  const th = guardThresholds();
  const prefer = flags.v2 ? 'v2' : flags.agg ? 'agg' : 'best';
  let v2 = null, agg = null, refOut = 0n, costOut = 0n;
  if (side === 'buy') {
    [v2, agg] = await Promise.all([
      v2BuyQuote(token, amountIn, quote),
      aggQuote(L.BNB_NATIVE, token, amountInFmt, d),
    ]);
    stage('V2 / 聚合器 买入报价');
  } else {
    [v2, agg, refOut, costOut] = await Promise.all([
      v2SellQuote(token, amountIn, quote),
      aggQuote(token, L.BNB_NATIVE, amountInFmt, 18),
      dexRefOut(token, amountIn, d),
      Promise.resolve(costBasisOut(token, amountIn, d)),
    ]);
    stage('V2 / 聚合器 卖出报价');
  }
  const decision = decideRoute({
    side,
    v2Out: v2?.out ?? 0n,
    aggOut: agg?.out ?? 0n,
    v2Impact: v2?.impact ?? null,
    aggImpact: agg?.impact ?? null,
    v2Thin: !!v2?.thin,
    refOut: refOut || 0n,
    costOut: costOut || 0n,
    prefer,
    force: !!flags.force,
    ...th,
  });
  return { ...decision, v2, agg, refOut: refOut || 0n, costOut: costOut || 0n, prefer, side, amountIn, amountInFmt, sym, d };
}

function printPlan(plan) {
  const { side, v2, agg, chosen, refOut, costOut, amountInFmt, sym, d } = plan;
  const kindName = (k) => (k === 'agg' ? '聚合器' : k === 'v2' ? 'Pancake V2' : '?');
  const impactTxt = (im) => (im == null ? '' : `，冲击 ${(Number(im) * 100).toFixed(2)}%`);
  const thinTxt = (row) => (row?.thin ? '，薄池' : '');
  if (side === 'buy') {
    if (chosen?.out > 0n) console.log(`报价：${amountInFmt} BNB → ≈${fmt(chosen.out, d, 2)} ${sym}（最少 ${fmt(minOut(chosen.out, slip), d, 2)}，滑点 ${slip}%）路线 ${kindName(chosen.kind)}`);
    else console.log(`报价：${amountInFmt} BNB → 无可用产出 ${sym}`);
    if (v2) console.error(`  V2：≈${fmt(v2.out, d, 2)} ${sym}${impactTxt(v2.impact)}${thinTxt(v2)} 路径 ${shortPath(v2.path)}`);
    else console.error('  V2：无报价');
    if (agg) console.error(`  聚合器：≈${fmt(agg.out, d, 2)} ${sym}${impactTxt(agg.impact)}`);
    else console.error('  聚合器：无报价');
  } else {
    if (chosen?.out > 0n) console.log(`报价：${fmt(plan.amountIn, d, 2)} ${sym} → ≈${fmt(chosen.out)} BNB（最少 ${fmt(minOut(chosen.out, slip))}，滑点 ${slip}%）路线 ${kindName(chosen.kind)}`);
    else console.log(`报价：${fmt(plan.amountIn, d, 2)} ${sym} → 无可用 BNB 产出`);
    if (v2) console.error(`  V2：≈${fmt(v2.out)} BNB${impactTxt(v2.impact)}${thinTxt(v2)} 路径 ${shortPath(v2.path)}${v2.pool?.pair ? ` 池 ${v2.pool.pair}` : ''}`);
    else console.error('  V2：无报价');
    if (agg) console.error(`  聚合器：≈${fmt(agg.out)} BNB${impactTxt(agg.impact)}`);
    else console.error('  聚合器：无报价');
    if (refOut > 0n) console.error(`  市场参考：≈${fmt(refOut)} BNB（dexscreener）`);
    if (costOut > 0n) console.error(`  成本参考：≈${fmt(costOut)} BNB（最近一笔买入）`);
  }
}

async function pancake({ token, sym, d, bnb, tBal, quote }) {
  const isBuySide = cmd === 'buy' || (cmd === 'quote' && !flags.sell);
  if (isBuySide) {
    const value = ethers.parseEther(String(amtArg));
    const plan = await planPancakeRoute({ side: 'buy', token, sym, d, amountIn: value, amountInFmt: String(amtArg), quote });
    printPlan(plan);
    if (cmd === 'quote') { if (!plan.ok) console.error('✗ 若下单将被拦住：' + plan.reason); return; }
    if (!plan.ok) die(plan.reason);
    if (bnb < value + RES) die(`BNB 不够：有 ${fmt(bnb)}，需要 ${amtArg} + ${ethers.formatEther(RES)} gas 保留`);
    if (plan.chosen.kind === 'agg') {
      ROUTE = 'baw-market-order';
      if (flags.dry) { console.log('（--dry：将走聚合器市价单，不发送）'); return finish({ side: 'buy', token, sym, d, bnb, tBal }); }
      const o = await aggSwap(L.BNB_NATIVE, token, String(amtArg)); if (o.status !== 'FINISHED') throw new Error('market-order 失败'); hashes.push(o.txHash);
    } else {
      ROUTE = 'pancake-v2';
      const { path, out } = plan.v2;
      await send('买入', L.PCS_ROUTER, value, routerI.encodeFunctionData('swapExactETHForTokensSupportingFeeOnTransferTokens', [minOut(out, slip), path, W.address, deadline()]));
    }
    return finish({ side: 'buy', token, sym, d, bnb, tBal });
  }

  const amt = (cmd === 'quote' && flags.sell) ? ethers.parseUnits(String(amtArg), d) : parseAmt(amtArg, tBal, d, sym);
  const allowance = await read(token, erc20, 'allowance', [W.address, L.PCS_ROUTER]).catch(() => 0n);
  if (cmd === 'approve') { if (allowance >= amt) { console.log(`已有额度 ${fmt(allowance, d, 2)}，够用`); return; } await approveExact(token, L.PCS_ROUTER, amt, sym, d); console.log(flags.dry ? '（--dry：只预演）' : '✓ 授权完成'); return; }

  const plan = await planPancakeRoute({ side: 'sell', token, sym, d, amountIn: amt, amountInFmt: ethers.formatUnits(amt, d), quote });
  printPlan(plan);
  if (cmd === 'quote') { if (!plan.ok) console.error('✗ 若下单将被拦住：' + plan.reason); return; }
  if (!plan.ok) die(plan.reason);

  if (plan.chosen.kind === 'agg') {
    ROUTE = 'baw-market-order';
    if (flags.dry) { console.log('（--dry：将走聚合器市价单，不发送）'); return finish({ side: 'sell', token, sym, d, bnb, tBal }); }
    const o = await aggSwap(token, L.BNB_NATIVE, ethers.formatUnits(amt, d)); if (o.status !== 'FINISHED') throw new Error('market-order 失败'); hashes.push(o.txHash);
    return finish({ side: 'sell', token, sym, d, bnb, tBal });
  }

  ROUTE = 'pancake-v2';
  const { path, out } = plan.v2;
  const data = routerI.encodeFunctionData('swapExactTokensForETHSupportingFeeOnTransferTokens', [amt, minOut(out, slip), path, W.address, deadline()]);
  if (allowance < amt) { await approveExact(token, L.PCS_ROUTER, amt, sym, d); if (flags.dry) { await localSim('卖出', L.PCS_ROUTER, 0n, data, await L.overrideFor(token, W.address, { spender: L.PCS_ROUTER, allowance: 1 })); return finish({ side: 'sell', token, sym, d, bnb, tBal }); } }
  else stage('额度够用，跳过授权');
  if (flags.dry) { await localSim('卖出', L.PCS_ROUTER, 0n, data, await L.overrideFor(token, W.address, { spender: L.PCS_ROUTER, allowance: 1 })); return finish({ side: 'sell', token, sym, d, bnb, tBal }); }
  await send('卖出', L.PCS_ROUTER, 0n, data);
  return finish({ side: 'sell', token, sym, d, bnb, tBal });
}
async function aggSwap(from, to, qty) {
  if (flags.dry) die('聚合器路线不支持在此处发送（--dry 已在上层拦截）');
  const sw = await baw(['market-order', 'swap', '--binanceChainId', '56', '--fromTokenQty', qty, '--fromToken', from, '--toToken', to, '--slippage', String(slip), '--mev', flags.nomev ? 'false' : 'true', '--gasLevel', 'HIGH']);
  stage(`market-order 已提交 ${sw?.orderId}`);
  for (const end = Date.now() + 90_000; Date.now() < end; await L.sleep(250)) {
    const o = (await baw(['market-order', 'list', '--orderId', String(sw.orderId)], 20_000).catch(() => null))?.list?.[0];
    if (o?.status === 'FINISHED' || o?.status === 'FAILED') { stage(`market-order ${o.status}`); return o; }
  }
  throw new Error('market-order 90 秒内没出结果');
}

let finished = false; let BALFN = null;   // Flap curve: position = market shares, not an ERC20 balance
async function finish({ side, token, sym, d, bnb, tBal }) {
  if (finished) return; finished = true;
  if (flags.dry) { console.log(`✓ 预演/模拟通过（--dry，没有上链）。路线 ${ROUTE}，总耗时 ${Date.now() - T0}ms`); return logLatency({ side, token, dry: true }); }
  const rcBlock = hashes.length ? (await L.waitReceipt(hashes.at(-1)).catch(() => null))?.blockNumber : null;
  const [bnb1, t1] = await L.balsAfterTx(
    W.address,
    () => (BALFN ? BALFN() : read(token, erc20, 'balanceOf', [W.address])),
    bnb,
    tBal,
    { receiptBlock: rcBlock },
  );
  const dB = bnb1 - bnb, dT = t1 - tBal;
  console.log(`✓ ${side === 'buy' ? '买入' : '卖出'}成交（${ROUTE}）  ${side === 'buy' ? `BNB 变化 ${fmt(dB)}（含 gas）→ 得 ${fmt(dT, d, 2)} ${sym}` : `卖 ${fmt(-dT, d, 2)} ${sym} → BNB 变化 +${fmt(dB)}（扣 gas 后）`}`);
  for (const h of hashes) console.log(`  tx https://bscscan.com/tx/${h}`);
  console.log(`  余额：${fmt(bnb1, 18, 5)} BNB · ${fmt(t1, d, 2)} ${sym}   总耗时 ${Date.now() - T0}ms`);
  if (flags.json) console.log(JSON.stringify({ ok: true, side, token, route: ROUTE, hashes, dBnb: ethers.formatEther(dB), dToken: ethers.formatUnits(dT, d), totalMs: Date.now() - T0 }));
  logLatency({ side, token, hashes, dBnb: ethers.formatEther(dB), dToken: ethers.formatUnits(dT, d) });
}
function stats() {
  if (!existsSync(LAT)) return console.log('还没有记录');
  const rows = readFileSync(LAT, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const r of rows.slice(-15)) console.log(`${r.ts} ${r.side || ''}${r.dry ? '(dry)' : ''} ${r.route || ''} total=${r.total}ms  ${r.stages.map((s) => `${s.name.split(' ')[0]}+${s.ms}`).join(' → ')}${r.error ? ' ✗ ' + r.error : ''}`);
}
main().catch((e) => { stage('失败'); logLatency({ error: e.message }); die(e.message); }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 50));
