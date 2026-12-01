// four.meme OpenFour plugin (Binance Agent-ID exclusive template 1778027615735 on OpenFourCore — the four.meme venue TMTN trades).
// Events: OpenFourCore TokenCreated (topic1 = presetId) / TradeExecuted (topic3 = presetId, data[13] = totalRaised) → instant progress.
// Curve read: Core.tokens(token) (static: raiseAmount, quote, createBlock) + Tools.getCurveLiquiditySnapshot(token).
// Graduated = remainingForSale == 0 (migrated to PancakeSwap V2). Only BNB(WBNB)-quoted template tokens are traded.
import * as L from '../lib.mjs';
const { ethers } = L;
const CORE = L.OPENFOUR_CORE.toLowerCase();
const T_CREATED = '0x7dae4dcd1b20eb0445e7cc1d02b3e2e7f32fa63081a0e764732c269f2b8f228f';
const T_TRADE = ethers.id('TradeExecuted(address,address,uint256,bool,address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)');
const TPL = ethers.zeroPadValue(ethers.toBeHex(L.OPENFOUR_TEMPLATE), 32).toLowerCase();
const meta = new Map();   // token -> { raise, quote, createdAt }
async function metaOf(token) {
  const k = token.toLowerCase(); if (meta.has(k)) return meta.get(k);
  const t = await L.read(L.OPENFOUR_CORE, L.openFourCoreI, 'tokens', [token]).catch(() => null);
  if (!t || !t.exists) return null;
  const m = { raise: BigInt(t.raiseAmount) || 1n, quote: t.quoteAsset, preset: BigInt(t.presetId), symbol: t.symbol, createdAt: null };
  const bk = await L.rpc((p) => p.getBlock(Number(t.createBlock))).catch(() => null); if (bk) m.createdAt = bk.timestamp;
  meta.set(k, m); return m;
}
let seeded = false;
export default {
  name: 'four',
  logAddresses: [CORE],
  parseLog(lg) {
    const t0 = lg.topics?.[0];
    if (t0 === T_CREATED) { if ((lg.topics[1] || '').toLowerCase() !== TPL) return null; return { token: ('0x' + lg.topics[3].slice(26)).toLowerCase(), pad: CORE, venue: 'openfour', isCreate: true }; }
    if (t0 !== T_TRADE || (lg.topics[3] || '').toLowerCase() !== TPL) return null;
    const token = ('0x' + lg.topics[1].slice(26)).toLowerCase(); let progress;
    const m = meta.get(token);
    if (m && lg.data.length >= 2 + 64 * 15) { const raised = BigInt('0x' + lg.data.slice(2 + 64 * 13, 2 + 64 * 14)); progress = Number(raised * 10000n / m.raise) / 100; }
    return { token, pad: CORE, progress, venue: 'openfour' };
  },
  async readCurve(token) {
    const m = await metaOf(ethers.getAddress(token)); if (!m || m.preset !== L.OPENFOUR_TEMPLATE) return null;
    const s = await L.read(L.OPENFOUR_TOOLS, L.openFourSnapI, 'getCurveLiquiditySnapshot', [token]);
    const isW = m.quote.toLowerCase() === L.WBNB.toLowerCase();
    return { venue: 'openfour', pad: CORE, quote: m.quote, quoteSymbol: isW ? 'BNB' : undefined, symbol: m.symbol, createdAt: m.createdAt, progress: Number(BigInt(s.totalRaised) * 10000n / m.raise) / 100, graduated: !s.available || BigInt(s.remainingForSale) === 0n, unsupported: isW ? undefined : '计价币不是 BNB' };
  },
  // no website API needed: discovery is on-chain. First poll seeds tokens that traded in the last ~6000 blocks (publicnode limit).
  async poll(upsert, ctx) {
    if (seeded) return; seeded = true;
    const head = await L.rpc((p) => p.getBlockNumber()); const seen = new Set();
    for (let a = head - 6000; a <= head; a += 2000) {
      const logs = await L.rpc((p) => p.send('eth_getLogs', [{ address: CORE, topics: [[T_CREATED, T_TRADE]], fromBlock: ethers.toQuantity(a), toBlock: ethers.toQuantity(Math.min(a + 1999, head)) }])).catch(() => []);
      for (const lg of logs) { const e = this.parseLog(lg); if (e) seen.add(e.token); }
    }
    for (const t of seen) { const c = await this.readCurve(t).catch(() => null); if (c && !c.graduated) upsert(t, { ...c, apiProgress: c.progress }); await L.sleep(50); }
  },
};
