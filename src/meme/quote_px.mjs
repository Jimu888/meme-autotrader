// (2026-11-14): price of launchpad quote tokens in BNB and USD. READ-ONLY.
// Primary: DexScreener priceUsd of the deepest pool where NVDAB is the BASE (PCS v3 NVDAB/USDT, ~$1.1M liquidity)
//          divided by BNB/USD from the on-chain PCS v2 WBNB/USDT reserve price.
// Fallback / cross-check: on-chain PCS v2 router getAmountsOut(1 NVDAB -> WBNB) (thinner pool, ~$16K).
// If the two disagree by >8% the on-chain value is used (it is what a v2 route would actually get) and `diverge` is set.
import * as P from './rpcpool.mjs';
import { ethers } from 'ethers';
import { STOCK_QUOTES, isStockQuote, stockSym } from '../stock_quotes.mjs';   // all Binance tokenized-stock quotes
export const NVDAB = '0x02fca66c1d1afb4e2a7884261eb00f63598a7436';
export const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const USDT = '0x55d398326f99059ff775485246999027b3197955', ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
const RQ = new ethers.Interface(['function getAmountsOut(uint256,address[]) view returns (uint256[])']);
export const SUPPORTED = new Set([NVDAB, ...STOCK_QUOTES.keys()]);   // quote tokens the live pipeline scores / trades 
export const isNvdab = (a) => String(a || '').toLowerCase() === NVDAB;
export const isStock = (a) => isStockQuote(a);   // NVDAB, ANTB, QQQB, ... (NOT USDT)
export { stockSym };
// quote token of a new_tokens row (flap rows carry `quote`; four tm2 rows carry it inside `mode`)
export function quoteOf(t) {
  if (!t) return null;
  const q = String(t.quote || '').toLowerCase(); if (/^0x[0-9a-f]{40}$/.test(q)) return q;
  const m = String(t.mode || '').match(/0x[0-9a-fA-F]{40}/); return m ? m[0].toLowerCase() : null;
}
const cache = {}; const TTL = 60e3;
async function onchainBnb(addr) {   // thinner stock quotes may only have a v2 pool vs USDT -> best of direct and via USDT
  const rs = await Promise.all([[addr, WBNB], [addr, USDT, WBNB]].map((p) => P.read(ROUTER, RQ, 'getAmountsOut', [10n ** 18n, p]).then((o) => Number(ethers.formatEther(o.at(-1)))).catch(() => null)));
  const v = Math.max(...rs.filter((x) => x > 0), 0); if (!(v > 0)) throw new Error('no v2 route'); return v; }
export async function bnbUsdOnchain() { const o = await P.read(ROUTER, RQ, 'getAmountsOut', [10n ** 18n, [WBNB, USDT]]); return Number(ethers.formatEther(o[1])); }
async function dexUsd(addr, fetchImpl = fetch) {
  const j = await (await fetchImpl('https://api.dexscreener.com/tokens/v1/bsc/' + addr, { signal: AbortSignal.timeout(5000) })).json();
  const p = (Array.isArray(j) ? j : []).filter((x) => String(x.baseToken?.address).toLowerCase() === addr && +x.priceUsd > 0).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
  return p ? { usd: +p.priceUsd, liq: p.liquidity?.usd || 0, pool: p.pairAddress, dex: p.dexId + (p.labels?.length ? '-' + p.labels.join('/') : '') } : null;
}
// pure combine step (unit-tested)
export function combine({ chainBnb, dex, bnbUsd }) {
  const dexBnb = dex && bnbUsd > 0 && dex.liq >= 50e3 ? dex.usd / bnbUsd : null;
  if (dexBnb == null && !(chainBnb > 0)) return null;
  if (dexBnb == null) return { bnb: chainBnb, usd: bnbUsd > 0 ? chainBnb * bnbUsd : null, src: 'pcs-v2', diverge: null };
  if (!(chainBnb > 0)) return { bnb: dexBnb, usd: dex.usd, src: 'dexscreener:' + dex.dex, diverge: null };
  const d = Math.abs(dexBnb / chainBnb - 1);
  // a >50% gap against a deep (≥$50K) DexScreener pool means the v2 pool is dust / stale (seen: oANTHROPIC v2 $0.47 vs v3 ~$700,
  // xOPAI $0.03 vs $10) -> use the deep pool. 8–50% keeps the old rule (on-chain v2 value).
  if (d > 0.5) return { bnb: dexBnb, usd: dex.usd, src: 'dexscreener:' + dex.dex + '(v2-dust)', diverge: +d.toFixed(3), chainBnb };
  return d > 0.08 ? { bnb: chainBnb, usd: chainBnb * bnbUsd, src: 'pcs-v2(diverge)', diverge: +d.toFixed(3), dexBnb } : { bnb: dexBnb, usd: dex.usd, src: 'dexscreener:' + dex.dex, diverge: +d.toFixed(3), chainBnb };
}
export async function quotePx(addr = NVDAB) {
  addr = String(addr).toLowerCase(); const c = cache[addr]; if (c && Date.now() - c.at < TTL) return c;
  const [chainBnb, dex, bnbUsd] = await Promise.all([onchainBnb(addr).catch(() => null), dexUsd(addr).catch(() => null), bnbUsdOnchain().catch(() => null)]);
  const r = combine({ chainBnb, dex, bnbUsd }); if (!r) { if (c) return c; throw new Error('no price for quote ' + addr); }
  return (cache[addr] = { ...r, at: Date.now(), bnbUsd });
}
// sync accessor for hot paths (last known value, may be null before the first refresh)
export const lastBnb = (addr = NVDAB) => cache[String(addr).toLowerCase()]?.bnb ?? null;
