// gang.fun platform plugin for watch_gang. Interface (every platform implements the same):
//   name, logAddresses[], parseLog(lg) -> {token, pad, progress?} | null,
//   readCurve(token, info) -> {venue, pad, quote, quoteSymbol?, progress, graduated} | null   (fast single on-chain read)
//   poll(upsert) -> discovery + metadata (holders/volume/age) from the platform API
import * as L from '../lib.mjs';
const { ethers, erc20, read } = L;
const T = { v2buy: '0x6e59ac1e0b7a4b5c385ffff3601e05644c2ed9d875089895ed1b88e9cf8c632a', v2create: '0xd23a447045c377a966a79f59983bae21db7b92fead61df8ace4aea5628043791', oldcreate: '0xe57a519fe6a031fac5d360f4b8ce246c86dd280b40dc37b68c0a7cc7394ef9c0', v2grad: '0x6da2ac486174425e3bbc9aab3a6fd9ee8fb4d1c1e769a02af4a159b37c52eea9', v3create: '0x416fe98c8f1ea2977674a1a4ee6252eb72597a8392fc2d7d0599a2bf5d8fdb63' };   // V3 (GangLaunchpad) shares Buy/Graduated topics with V2
const OLD = L.GANG_OLD.toLowerCase();
const grad = new Map();   // token -> gradAmt (bigint) for instant progress from Buy events

async function getJson(url) { const r = await fetch(url, { headers: { 'user-agent': 'watch_gang/1' }, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); }

export default {
  name: 'gang',
  logAddresses: [...L.GANG_V2_PADS, L.GANG_OLD].map((a) => a.toLowerCase()),
  parseLog(lg) {
    if (!lg.topics?.[1]) return null;
    const token = ('0x' + lg.topics[1].slice(26)).toLowerCase(); const pad = lg.address.toLowerCase();
    let progress;
    if (lg.topics[0] === T.v2buy && grad.has(token) && lg.data.length >= 2 + 64 * 5) {
      const raised = BigInt('0x' + lg.data.slice(2 + 64 * 4, 2 + 64 * 5));
      progress = Number(raised * 10000n / grad.get(token)) / 100;
    }
    return { token, pad, progress, venue: pad === OLD ? 'gang-v1' : L.isGangV3Pad(pad) ? 'gang-v3' : 'gang-v2', isCreate: lg.topics[0] === T.v2create || lg.topics[0] === T.oldcreate || lg.topics[0] === T.v3create, isGrad: lg.topics[0] === T.v2grad };
  },
  async readCurve(token, info = {}) {
    if ((info.venue || (info.pad === OLD ? 'gang-v1' : 'gang-v2')) === 'gang-v1') {
      const c = await L.gangOldCurve(token);
      if (!c) return null;
      return { venue: 'gang-v1', pad: L.GANG_OLD, quote: L.WBNB, quoteSymbol: 'BNB', progress: Number(c.raised * 10000n / ethers.parseEther('20')) / 100, graduated: c.flag !== 0n || c.raised >= ethers.parseEther('20') };
    }
    const pads = info.pad ? [info.pad, ...L.GANG_V2_PADS.filter((p) => p.toLowerCase() !== info.pad)] : L.GANG_V2_PADS;
    for (const pad of pads) {
      const c = await read(pad, L.padI, 'curves', [token]).catch((e) => { if (e.code !== 'BAD_DATA') console.error(`[gang readCurve] curves() 读取失败 pad=${pad} token=${token}: ${e.shortMessage || e.message}`); return null; });
      if (!c || c.creator === ethers.ZeroAddress) continue;
      grad.set(token, c.gradAmt || 1n);
      return { venue: L.isGangV3Pad(pad) ? 'gang-v3' : 'gang-v2', pad: pad.toLowerCase(), quote: c.quote, progress: Number(c.realQuote * 10000n / (c.gradAmt || 1n)) / 100, graduated: c.graduated };
    }
    return null;
  },
  async poll(upsert) {
    let off = 0;
    for (let i = 0; i < 10; i++) {
      const j = await getJson(`https://gang.fun/api/stocks/tokens?limit=100&offset=${off}`);
      for (const t of j.items) {
        if (t.gradAmtQuote) grad.set(t.address.toLowerCase(), ethers.parseEther(String(t.gradAmtQuote)));
        upsert(t.address, { venue: 'gang-v2', symbol: t.symbol, graduated: !!t.graduated, holders: t.holders ?? null, volume24h: t.volume24hQuote ?? null, volume24hUsd: t.volume24hUsd ?? null, createdAt: t.createdAt, quote: t.quoteAddress, quoteSymbol: t.quoteSymbol, pad: t.v2Launchpad?.toLowerCase(), apiProgress: t.progressPct });
      }
      if (!j.hasMore) break; off = j.nextOffset; await L.sleep(1500);
    }
    // V3 tax tokens on GangLaunchpad (2026-10-27): own API list; curve trades are untaxed, same buy/sell as V2
    await L.sleep(1500);
    try {
      let o3 = 0;
      for (let i = 0; i < 5; i++) {
        const j3 = await getJson(`https://gang.fun/api/v3/tokens?status=all&limit=100&offset=${o3}`);
        for (const t of j3.items) {
          if (t.gradAmt) grad.set(t.address.toLowerCase(), BigInt(t.gradAmt));
          const qs = t.quoteSymbol === 'WBNB' ? 'BNB' : t.quoteSymbol;
          upsert(t.address, { venue: 'gang-v3', track: 'v3', symbol: t.symbol, graduated: !!t.graduated, holders: t.holders ?? null, volume24h: t.volume24hQuote ?? null, createdAt: t.createdAt, quote: t.quoteAddress, quoteSymbol: qs, pad: (t.pad || L.GANG_V3_PAD).toLowerCase(), padVersion: t.padVersion ?? null, apiProgress: t.progressPct, buyTaxBps: t.buyTaxBps, sellTaxBps: t.sellTaxBps });
        }
        if (!j3.hasMore) break; o3 = j3.nextOffset; await L.sleep(1000);
      }
    } catch (e) { console.error('gang v3 API', e.message); }
    await L.sleep(1500);
    const o = await getJson('https://gang.fun/api/tokens?sort=new&limit=200&offset=0');
    for (const t of o.items) upsert(t.address, { venue: 'gang-v1', symbol: t.symbol, graduated: !!t.graduated, holders: t.holders ?? null, volume24h: t.volume24hBnb ?? null, createdAt: t.createdAt, quote: L.WBNB, quoteSymbol: 'BNB', pad: OLD, apiProgress: t.progressPct });
  },
};
