// shared helpers (BSC reads, platform ABIs, PancakeSwap). Signing goes through ./core/wallet.mjs (paper / local keystore / Binance baw).
import { mainWallet, makeBaw as walletMakeBaw } from './core/wallet.mjs';
import { ethers } from 'ethers';

export { ethers };
// Your wallet comes from data/settings.json (setup wizard). 'main' is the only trading wallet.
export const WALLETS = { get main() { return mainWallet(); } };
export const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
export const BNB_NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
export const PCS_ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
export const GANG_OLD = '0x315Ba2e8952D06094CC636b2B84229FA32fb23A7';
export const GANG_V2_PADS = ['0x1B8F3f69DFa0a7F63d308C7EB0Fd38D8b099966E', '0xF81C4E51c48466c6025B0165b1Ea0F6978c712cb', '0x60aee38576035E757deD30fF8db8A8DA476430C1', '0x15CFD2dc8278Fb87a1783ef42111618E20874365', '0x770331a9accdb53acb4a45b6c5b7d151fadce557', '0xe90851a90c6278e3d6e4c24320101f8b13d90a11', '0x2bEbED4be8c8F46C17776C71D7a6A45dbC5CAB29'];   // last four = GangLaunchpad (V3 tax tokens; 0x2bEbED… added 2026-11-10 for Signals-era pad, same curves/buy/sell/Buy/Graduated ABI)
export const GANG_V3_PAD = '0x15CFD2dc8278Fb87a1783ef42111618E20874365';
export const GANG_V3_PADS = [GANG_V3_PAD, '0x770331a9accdb53acb4a45b6c5b7d151fadce557', '0xe90851a90c6278e3d6e4c24320101f8b13d90a11', '0x2bEbED4be8c8F46C17776C71D7a6A45dbC5CAB29'];   // 2026-11-02/11-10: gang.fun v3 pads (same curves/buy/sell/walletRoom ABI, verified by eth_call)
export const isGangV3Pad = (p) => !!p && GANG_V3_PADS.some((q) => q.toLowerCase() === String(p).toLowerCase());
export const FOUR_TM2 = '0x5c952063c7fc8610FFDB798152D69F0B9550762b';
export const FOUR_HELPER3 = '0xF251F83e40a78868FcfA3FA4599Dad6494E46034';
export const OPENFOUR_CORE = '0xebe7b6c1089d9f72ad07f34e36d898e44e5e27f3';
export const OPENFOUR_TOOLS = '0x97da82f56fef1a0b974587a48135fa9da2a4e905';
// the ONLY contracts ft will ever approve (exact amounts only)
export const SPENDERS = new Set([PCS_ROUTER, GANG_OLD, ...GANG_V2_PADS, FOUR_TM2, OPENFOUR_CORE].map((a) => a.toLowerCase()));
export const BLOCKED = new Set((process.env.BLOCKED_TOKENS || '').toLowerCase().split(',').filter(Boolean));   // tokens you never want to trade
export const GAS_RESERVE = ethers.parseEther('0.01');

export const RPCS = ['https://bsc-rpc.publicnode.com', 'https://1rpc.io/bnb', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io'];  // drpc removed (rate limits)
export const WSS = ['wss://bsc-rpc.publicnode.com', 'wss://bsc.publicnode.com'];
// eth_getLogs: only publicnode serves it reliably (dataseed/1rpc/blockrazor/meowrpc -> 'could not coalesce error')
export const LOGS_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc.publicnode.com'];
const logsProvs = LOGS_RPCS.map((u) => { const fr = new ethers.FetchRequest(u); fr.timeout = 8000; return new ethers.JsonRpcProvider(fr, 56, { staticNetwork: true }); });
// chunked getLogs with retry; halves chunk on error. q: {address, topics}; returns raw logs
export async function getLogsChunked(q, from, to, chunk = 500, onChunk) {
  const out = []; let a = from, size = chunk, fails = 0, k = 0;
  while (a <= to) {
    const b = Math.min(a + size - 1, to);
    try { const logs = await logsProvs[k++ % logsProvs.length].send('eth_getLogs', [{ ...q, fromBlock: ethers.toQuantity(a), toBlock: ethers.toQuantity(b) }]); out.push(...logs); if (onChunk) onChunk(b, logs); a = b + 1; fails = 0; if (size < chunk) size = Math.min(chunk, size * 2); }
    catch (e) { if (++fails > 6) throw e; size = Math.max(25, Math.floor(size / 2)); await new Promise((r) => setTimeout(r, 300 * fails)); }
  }
  return out;
}
export const provs = RPCS.map((u) => { const r = new ethers.FetchRequest(u); r.timeout = 5000; r.setThrottleParams({ maxAttempts: 1 }); return new ethers.JsonRpcProvider(r, 56, { staticNetwork: true, batchMaxCount: 1 }); });
export async function rpc(fn) {
  try { return await Promise.any(provs.slice(0, 2).map((p) => fn(p))); }
  catch { let last; for (const p of provs.slice(2)) { try { return await fn(p); } catch (e) { last = e; } } throw last; }
}
// first provider that answers; reverts are returned as errors immediately (no failover needed)
export async function ethCall(tx, block = 'latest', overrides) {
  const params = overrides ? [tx, block, overrides] : [tx, block];
  let last, retried = false;
  for (const p of provs) {
    try { return await p.send('eth_call', params); }
    catch (e) {
      last = e;
      // "missing revert data" (CALL_EXCEPTION, data=null) = the node failed the call without a revert payload (public-node
      // hiccup / limit), not a proven contract revert -> confirm on ONE more node before giving up (Flap/four 18:52 errors).
      const noData = e.code === 'CALL_EXCEPTION' && (e.data == null || e.data === '0x') && !/execution reverted/i.test(String(e.info?.error?.message || e.error?.message || ''));
      if (noData && !retried) { retried = true; continue; }
      if (/revert|execution reverted|CALL_EXCEPTION/i.test(String(e.shortMessage || e.message) + (e.code || ''))) throw e;
    }
  }
  throw last;
}
export const iface = (abi) => new ethers.Interface(abi);
export const erc20 = iface(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function deposit() payable', 'function withdraw(uint256)']);
export async function read(to, i, fn, args = [], from) {
  const tx = { to, data: i.encodeFunctionData(fn, args) }; if (from) tx.from = from;
  const r = i.decodeFunctionResult(fn, await ethCall(tx));
  return r.length === 1 ? r[0] : r;
}
// Simulation: the placeholder paper address gets a pretend balance (PAPER_BALANCE_BNB) so simulated buys can run.
export const bnbBal = (a) => (process.env.PAPER_BALANCE_BNB && String(a).toLowerCase() === '0x000000000000000000000000000000000000dead') ? Promise.resolve(ethers.parseEther(String(process.env.PAPER_BALANCE_BNB))) : rpc((p) => p.getBalance(a));
// After a tx confirms on one RPC, Promise.any(getBalance) can still return a pre-tx
// snapshot from a lagging node (2026-11-10 GANG sell logged dBnb ≈ 0 while ~0.2504 arrived).
export async function bnbBalAt(a, blockTag) {
  if (blockTag == null || blockTag === 'latest') return bnbBal(a);
  let last;
  for (const p of provs) {
    try { return await p.getBalance(a, blockTag); }
    catch (e) { last = e; }
  }
  if (last) return bnbBal(a);
  throw last;
}
export async function balsAfterTx(address, tokenRead, prevBnb, prevTok, { receiptBlock, tries = 8 } = {}) {
  prevBnb = BigInt(prevBnb ?? 0);
  prevTok = BigInt(prevTok ?? 0);
  let last = [prevBnb, prevTok];
  for (let i = 0; i < tries; i++) {
    const [bnb1, t1] = await Promise.all([
      receiptBlock != null ? bnbBalAt(address, receiptBlock) : bnbBal(address),
      tokenRead(),
    ]);
    last = [bnb1, t1];
    if (bnb1 !== prevBnb || t1 !== prevTok) return last;
    await sleep(250 * (i + 1));
  }
  return last;
}
export const minOut = (v, slip) => (v * BigInt(Math.round((100 - slip) * 100))) / 10000n;
export const fmt = (v, d = 18, n = 6) => Number(ethers.formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: n });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const makeBaw = walletMakeBaw;
export async function waitReceipt(hash, maxMs = 120_000) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    const rc = await Promise.any(provs.slice(0, 3).map((p) => p.getTransactionReceipt(hash).then((r) => r || Promise.reject(0)))).catch(() => null);
    if (rc) return rc;
    await sleep(150);
  }
  throw new Error(`已广播但 ${maxMs / 1000}s 内没确认：${hash}`);
}

// ---- local simulation with storage overrides (dry-run only): find an ERC20's allowance / balance mapping slot ----
const pad32 = (x) => ethers.zeroPadValue(ethers.toBeHex(x), 32);
const OZ5 = BigInt('0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00');
function allowanceKey(owner, spender, slot) { const inner = ethers.keccak256(ethers.concat([pad32(owner), pad32(slot)])); return ethers.keccak256(ethers.concat([pad32(spender), inner])); }
function balanceKey(owner, slot) { return ethers.keccak256(ethers.concat([pad32(owner), pad32(slot)])); }
export async function overrideFor(token, owner, { spender, allowance, balance }) {
  const slots = [...Array(12).keys()].map(BigInt).concat([OZ5, OZ5 + 1n]);
  const st = {}; const big = pad32(ethers.MaxUint256 / 4n);
  if (spender && allowance != null) {
    let ok = false;
    for (const s of slots) {
      const k = allowanceKey(owner, spender, s);
      const r = await ethCall({ to: token, data: erc20.encodeFunctionData('allowance', [owner, spender]) }, 'latest', { [token]: { stateDiff: { [k]: big } } }).catch(() => null);
      if (r && BigInt(r) === ethers.MaxUint256 / 4n) { st[k] = big; ok = true; break; }
    }
    if (!ok) throw new Error('找不到这个代币的 allowance 存储位置，无法本地模拟');
  }
  if (balance != null) {
    let ok = false;
    for (const s of slots) {
      const k = balanceKey(owner, s);
      const r = await ethCall({ to: token, data: erc20.encodeFunctionData('balanceOf', [owner]) }, 'latest', { [token]: { stateDiff: { [k]: big } } }).catch(() => null);
      if (r && BigInt(r) === ethers.MaxUint256 / 4n) { st[k] = big; ok = true; break; }
    }
    if (!ok) throw new Error('找不到这个代币的 balance 存储位置，无法本地模拟');
  }
  return { [token]: { stateDiff: st } };
}

// ---- gang.fun V2 curve math (ported from TMTN engine/live/gangV2Pads.js, which follows the official gang CLI) ----
export const padI = iface([
  'function buy(address token, uint256 quoteIn, uint256 minTokensOut) returns (uint256)',
  'function sell(address token, uint256 tokensIn, uint256 minQuoteOut) returns (uint256)',
  'function curves(address) view returns (address creator, address quote, uint128 realQuote, uint128 sold, uint128 gradAmt, uint128 virtualQuote, bool graduated, bool taxed, address pair, address refPair)',
  'function walletRoom(address token, address buyer) view returns (uint256)',
]);
export const oldI = iface([
  'function buy(address token, uint256 minTokensOut) payable returns (uint256)',
  'function sell(address token, uint256 tokensIn, uint256 minBnbOut) returns (uint256)',
  'function quoteBuy(address token, address buyer, uint256 bnbGross) view returns (uint256 tokensOut, uint256 bnbIn, uint256 fee, uint256 refund)',
  'function quoteSell(address token, uint256 tokensIn) view returns (uint256 bnbToUser, uint256 fee)',
  'function walletRoom(address token, address buyer) view returns (uint256)',
]);
const VT = 1066666666666666666666666667n, BPS = 10000n, FEE = 100n;
const ceil = (a, b) => (b === 0n ? 0n : (a + b - 1n) / b);
export function gangBuyQuote(c, quoteIn, room) {
  const vq = BigInt(c.virtualQuote), sold = BigInt(c.sold), raised = BigInt(c.realQuote), grad = BigInt(c.gradAmt);
  const k = vq * VT, qR = vq + raised, tR = VT - sold;
  const out = (net) => tR - ceil(k, qR + net), inFor = (tok) => ceil(k, tR - tok) - qR;
  const refee = (gross, net) => { let sg = ceil(net * BPS, BPS - FEE); if (sg > gross) sg = gross; const fee = (sg * FEE) / BPS; return { fee, net: sg - fee, refund: gross - sg }; };
  let fee = (quoteIn * FEE) / BPS, net = quoteIn - fee, refund = 0n;
  const left = grad > raised ? grad - raised : 0n;
  if (net > left) ({ fee, net, refund } = refee(quoteIn, left));
  let tokens = out(net);
  if (room != null && tokens > room) { tokens = room; ({ fee, net, refund } = refee(quoteIn, inFor(room))); }
  return { tokens, fee, refund, spent: quoteIn - refund };
}
export function gangSellQuote(c, tokensIn) {
  const vq = BigInt(c.virtualQuote), sold = BigInt(c.sold), raised = BigInt(c.realQuote);
  const k = vq * VT, o = vq + raised - ceil(k, VT - sold + tokensIn), fee = (o * FEE) / BPS;
  return { out: o - fee, fee };
}
export async function gangV2Curve(token, hintPad = null) {
  const pads = hintPad ? [hintPad, ...GANG_V2_PADS.filter((p) => p.toLowerCase() !== String(hintPad).toLowerCase())] : GANG_V2_PADS;
  for (const pad of pads) {
    const c = await read(pad, padI, 'curves', [token]).catch((e) => { if (e.code !== 'BAD_DATA') console.error(`[gangV2Curve] curves() 读取失败 pad=${pad} token=${token}: ${e.shortMessage || e.message}`); return null; });
    if (c && c.creator !== ethers.ZeroAddress) return { pad, c };
  }
  return null;
}
export async function gangOldCurve(token) {
  // old pad curves(token) layout (verified vs gang.fun API): [creator, raisedBnb, soldTokens, ?, graduated?]; graduation at 20 BNB
  const r = await ethCall({ to: GANG_OLD, data: ethers.id('curves(address)').slice(0, 10) + pad32(token).slice(2) }).catch(() => null);
  if (!r || r.length < 2 + 64 * 5) return null;
  const w = r.slice(2).match(/.{64}/g);
  if (BigInt('0x' + w[0]) === 0n) return null;
  return { raised: BigInt('0x' + w[1]), sold: BigInt('0x' + w[2]), flag: BigInt('0x' + w[4]) };
}

export const fourHelperI = iface([
  'function getTokenInfo(address) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)',
  'function tryBuy(address token, uint256 amount, uint256 funds) view returns (address tokenManager, address quote, uint256 estimatedAmount, uint256 estimatedCost, uint256 estimatedFee, uint256 amountMsgValue, uint256 amountApproval, uint256 amountFunds)',
  'function trySell(address token, uint256 amount) view returns (address tokenManager, address quote, uint256 funds, uint256 fee)',
]);
export const fourTmI = iface(['function buyTokenAMAP(address token, uint256 funds, uint256 minAmount) payable', 'function sellToken(address token, uint256 amount)']);
export const openFourI = iface([
  'function buy(address token, uint256 tokenAmount, uint256 maxPay, uint256 x, bytes data) payable',
  'function sell(address token, uint256 tokenAmount, uint256 minReceive, uint256 x, bytes data)',
  'function estimateBuyByBudget(address token, address trader, uint256 budget, uint256 x, bytes data) view returns (uint256 curveQuote, uint256 totalFee, uint256 userPays, uint256 userReceives, uint256 tokenAmount, uint256 executionPrice)',
  'function estimateSell(address token, address trader, uint256 amount, uint256 x, bytes data) view returns (uint256 curveQuote, uint256 totalFee, uint256 userPays, uint256 userReceives, uint256 tokenAmount, uint256 executionPrice)',
]);

// ---- PancakeSwap V2 multi-hop: best of token→WBNB, token→quote→WBNB, token→quote→USDT→WBNB ----
export const USDT = '0x55d398326f99059fF775485246999027B3197955';
export const GANG = '0x0c6302401aa5325C2E36F170f52C00B1d220B405';
// 2026-11-14 : NVIDIA tokenized stock used as a launchpad quote token (flap v6/v7 + four tm2). Deep pool = PCS v3 NVDAB/USDT;
// PCS v2 NVDAB/WBNB is thinner. Only used where a caller passes it as `quote` (no change to existing default paths).
export const NVDAB = '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436';
export const fourHelperBuyEthI = iface(['function buyWithEth(uint256 origin, address token, address to, uint256 funds, uint256 minAmount) payable']);
export const routerQ = iface(['function getAmountsOut(uint256,address[]) view returns (uint256[])']);
export async function bestSellPath(token, amount, quote) {
  const qs = [...new Set([quote, GANG].filter(Boolean).map((a) => ethers.getAddress(a)))].filter((q) => q !== ethers.getAddress(WBNB) && q !== ethers.getAddress(token));
  const cands = [[token, WBNB], ...qs.flatMap((q) => [[token, q, WBNB], [token, q, USDT, WBNB]])];
  const res = await Promise.all(cands.map((p) => read(PCS_ROUTER, routerQ, 'getAmountsOut', [amount, p]).then((o) => ({ path: p, out: o.at(-1) })).catch(() => null)));
  return res.filter(Boolean).sort((a, b) => (b.out > a.out ? 1 : -1))[0] || null;
}
export async function bnbUsd() {
  const o = await read(PCS_ROUTER, routerQ, 'getAmountsOut', [ethers.parseEther('1'), [WBNB, USDT]]);
  return Number(ethers.formatEther(o[1]));
}

// ---- four.meme OpenFour (Binance Agent-ID exclusive template; same as TMTN engine/live/fourMeme.js) ----
export const OPENFOUR_TEMPLATE = 1778027615735n;
export const openFourCoreI = iface([
  'function tokens(address) view returns (uint32 version,address creator,uint256 presetId,address token,string name,string symbol,uint256 maxSupply,uint256 saleAmount,uint256 raiseAmount,address quoteAsset,address vault,address curveModule,address tradeModule,address migrateModule,address tokenModule,address customData,uint256 createBlock,bool exists,bool paused,bool antiSniperEnabled)',
]);
export const openFourSnapI = iface(['function getCurveLiquiditySnapshot(address) view returns ((bool available,uint256 initialQuoteLiquidity,uint256 initialTokenLiquidity,uint256 currentQuoteLiquidity,uint256 currentTokenLiquidity,uint256 remainingForSale,uint256 totalRaised,uint256 lastPrice))']);
export async function openFourCurve(token) {
  const [t, s] = await Promise.all([read(OPENFOUR_CORE, openFourCoreI, 'tokens', [token]).catch(() => null), read(OPENFOUR_TOOLS, openFourSnapI, 'getCurveLiquiditySnapshot', [token]).catch(() => null)]);
  if (!t || !t.exists) return null;
  const raise = BigInt(t.raiseAmount) || 1n;
  return { t, s, preset: BigInt(t.presetId), quote: t.quoteAsset, progress: s ? Number((BigInt(s.totalRaised) * 10000n) / raise) / 100 : null, graduated: !s || !s.available || BigInt(s.remainingForSale) === 0n };
}

// ---- Flap Agent Curve (flap.sh Agent 专区; same contracts as TMTN engine/live/config.js + portal.js) ----
export const FLAP_READER = '0x18Aa6C93f1887a243fdc348C9A77F5136555174a';
export const FLAP_PORTAL = '0x49387D2E6cbF8FefE856e3FBc3E98a01aC3af062';
export const FLAP_FACTORY = '0xC55820f24015bE7c4f18949D9e1363A3609B300e';
export const flapReaderI = iface([
  'function marketPage(uint256 cursor,uint256 limit) view returns (address[] marketAddresses,uint256 nextCursor,uint256 total)',
  'function marketCards(address[] markets) view returns (tuple(address market,address quoteToken,string name,string symbol,string meta,address predictedToken,address token,address pair,uint8 phase,uint256 poolRaw,uint256 capRaw,uint256 progressBps,uint256 buyCount,uint256 sellCount,uint256 curveH,uint256 curveK)[] cards)',
  'function marketDetail(address market) view returns ((address market,address creator,address quoteToken,uint8 quoteDecimals,uint256 capRaw,uint256 poolRaw,uint256 remainingRaw,uint256 progressBps,uint8 phase,address predictedToken,address token,address pair,uint256 curveReserveRaw,uint256 totalShares,uint256 claimedShares,uint256 maxWalletShares,uint256 predictedInitialBuyNetRaw,bytes32 configHash,uint256 flapBuyFeeBps,uint256 flapSellFeeBps,uint256 agentFeeBps,uint256 buyCount,uint256 sellCount,uint256 cumulativeBuyGrossRaw,uint256 cumulativeBuySubmittedRaw,uint256 cumulativeBuyNetRaw,uint256 cumulativeBuyFeesRaw,uint256 cumulativeBuyRefundRaw,uint256 cumulativeBuyShares,uint256 cumulativeBuyCurveRaw,uint256 cumulativeSellDebitRaw,uint256 cumulativeSellPayoutRaw,uint256 cumulativeSellFeesRaw,uint256 cumulativeSellShares,uint256 cumulativeSellCurveRaw,uint256 cumulativeSellReserveRefundRaw,uint256 claimCount,uint256 uniqueBuyerCount,uint256 holderCount,uint256 virtualCurveVolumeRaw,uint256 cumulativeAgentFeesRaw,uint256 launchedAt,uint256 statsStartBlock,bool statsComplete,bool quoteBalanceKnown,uint256 quoteBalanceRaw,bool quoteBackingEnough,bool inventoryKnown,uint256 inventoryRaw,bool inventoryEnough) info)',
]);
export const flapPortalI = iface([
  'function buy(address market, uint256 minShares) payable',
  'function buyWithQuote(address market, uint256 quoteAmount, uint256 minShares)',
  'function quoteBuy(address market, address wallet, uint256 grossWei) view returns (uint256 gross, uint256 fee, uint256 extra, uint256 shares)',
  'function sell(address market, uint256 grossQuoteOut, uint256 maxShares, uint256 minNetOut) returns (uint256, uint256)',
  'function sellAll(address market, uint256 minNetOut) returns (uint256)',
  'function claim(address market) returns (uint256)',
]);
export const flapMarketI = iface(['function sharesOf(address) view returns (uint256)']);
export const flapFactoryI = iface(['function marketOfToken(address token) view returns (address)']);
export async function flapMarketOf(token) { const m = await read(FLAP_FACTORY, flapFactoryI, 'marketOfToken', [token]).catch(() => ethers.ZeroAddress); return m && m !== ethers.ZeroAddress ? m : null; }
export async function flapCard(market) { const c = await read(FLAP_READER, flapReaderI, 'marketCards', [[market]]); return c[0]; }
export const flapShares = (market, wallet) => read(market, flapMarketI, 'sharesOf', [wallet]);
// one place that defines "this market is a real Flap market for this token" (used before approving a quote token to it)
export async function isFlapMarketFor(token, market) { const m = await flapMarketOf(token); return !!m && m.toLowerCase() === market.toLowerCase(); }
