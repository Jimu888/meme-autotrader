// Flap Agent Curve plugin (flap.sh Agent 专区 — the Flap venue TMTN trades). No per-market fixed event address, so discovery +
// progress come from the on-chain Reader (marketPage + marketCards, ~6 eth_calls) polled every `pollSec` seconds.
// Key = the token address (predictedToken == real token after graduation); market = Flap market contract (holds our curve shares).
// phase 1 = curve, 2 = launching, 3 = graduated (PancakeSwap V2 pair). After graduation shares are claimed (Portal.claim) for real tokens.
import * as L from '../lib.mjs';
const { ethers, read } = L;
const PAGE = 16n;
const launched = new Map();   // market -> launchedAt (sec)
const cards = new Map();      // token -> last card
const qsym = new Map([[L.WBNB.toLowerCase(), 'BNB']]);
async function quoteSym(q) { const k = q.toLowerCase(); if (!qsym.has(k)) qsym.set(k, await read(q, L.erc20, 'symbol').catch(() => '?')); return qsym.get(k); }
const toItem = (c) => {
  const q = c.quoteToken === ethers.ZeroAddress ? L.WBNB : c.quoteToken; const ph = Number(c.phase);
  return { venue: 'flap', pad: c.market.toLowerCase(), market: c.market, symbol: c.symbol, quote: q, quoteSymbol: qsym.get(q.toLowerCase()), phase: ph, progress: Number(c.progressBps) / 100, graduated: ph !== 1, pair: c.pair };
};
export default {
  name: 'flap',
  logAddresses: [],
  pollSec: 4,
  parseLog() { return null; },
  async balanceOf(token, x, wallet) {   // position before graduation = market shares; after claim = ERC20 balance
    const m = x?.market || cards.get(token)?.market || await L.flapMarketOf(token); if (!m) return 0n;
    const [sh, b] = await Promise.all([L.flapShares(m, wallet).catch(() => 0n), read(token, L.erc20, 'balanceOf', [wallet]).catch(() => 0n)]);
    return sh + b;
  },
  async readCurve(token, info = {}) {
    const m = info.market || cards.get(token)?.market || await L.flapMarketOf(token); if (!m) return null;
    const c = await L.flapCard(m); cards.set(token, c); await quoteSym(c.quoteToken === ethers.ZeroAddress ? L.WBNB : c.quoteToken);
    return { ...toItem(c), createdAt: launched.get(m.toLowerCase()) ?? undefined };
  },
  async poll(upsert) {
    const p0 = await read(L.FLAP_READER, L.flapReaderI, 'marketPage', [0n, PAGE]); const total = BigInt(p0.total);
    const pages = [p0]; for (let s = PAGE; s < total; s += PAGE) pages.push(await read(L.FLAP_READER, L.flapReaderI, 'marketPage', [s, PAGE]));
    const all = (await Promise.all(pages.map((pg) => pg.marketAddresses.length ? read(L.FLAP_READER, L.flapReaderI, 'marketCards', [[...pg.marketAddresses]]) : []))).flat();
    for (const c of all) {
      const token = c.predictedToken.toLowerCase(); cards.set(token, c);
      await quoteSym(c.quoteToken === ethers.ZeroAddress ? L.WBNB : c.quoteToken);
      const mk = c.market.toLowerCase(); const it = toItem(c);
      if (it.phase === 1 && !launched.has(mk) && it.progress >= 30) {   // age only matters for markets that could trigger a buy
        const d = await read(L.FLAP_READER, L.flapReaderI, 'marketDetail', [c.market]).catch(() => null); if (d) launched.set(mk, Number(d.launchedAt));
      }
      const { progress, ...rest } = it;
      upsert(token, { ...rest, createdAt: launched.get(mk), progressSrc: 'flap-reader', apiProgress: progress });
    }
  },
};
