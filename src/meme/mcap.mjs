// market cap (USD) = spot price (from quote step, tiny 0.01 buy preview) × totalSupply × quoteAsset USD. READ-ONLY.
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import { execFileSync } from 'child_process';
import fs from 'fs';
const D = CODE_MEME_DIR, CACHE = MEME_DIR + 'mcap_cache.json';
const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE)) : {};
const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const usd = {};
async function usdOf(addr) {
  addr = (!addr || addr === 'bnb' || /^0x0+$/.test(addr)) ? WBNB : addr.toLowerCase();
  if (usd[addr] != null) return usd[addr];
  const j = await (await fetch('https://api.dexscreener.com/tokens/v1/bsc/' + addr)).json();
  const p = j.filter((x) => x.baseToken.address.toLowerCase() === addr && x.priceUsd).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
  return (usd[addr] = p ? +p.priceUsd : null);
}
async function supply(token) {
  const r = await (await fetch('https://bsc-dataseed.bnbchain.org', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: token, data: '0x18160ddd' }, 'latest'] }) })).json();
  return Number(BigInt(r.result)) / 1e18;
}
export async function mcapUsd(t, maxAgeMs = 120000) {
  const c = cache[t.token]; if (c && Date.now() - c.at < maxAgeMs) return c;
  let res = { at: Date.now(), mcapUsd: null, src: null };
  try {
    // 1) DexScreener if indexed
    const j = await (await fetch('https://api.dexscreener.com/tokens/v1/bsc/' + t.token)).json();
    const p = j.find((x) => x.marketCap || x.fdv);
    if (p) res = { at: Date.now(), mcapUsd: p.marketCap || p.fdv, src: 'dexscreener:' + p.dexId };
    else {
      // 2) quote step: price = 0.01 quote-asset / tokens out
      const plat = t.platform === 'four' && String(t.mode).startsWith('openfour') ? 'openfour' : t.platform;
      if (!['four', 'openfour', 'flap', 'genius'].includes(plat)) throw new Error('no quote for ' + plat);
      const q = JSON.parse(execFileSync('node', [D + 'detect.mjs', 'quote', plat, t.token, '0.01'], { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }).toString());
      const out = +q.buyTokens; if (!(out > 0)) throw new Error('zero out');
      const qa = t.platform === 'genius' ? q.pairToken : t.platform === 'flap' ? (q.quoteToken || t.quote) : (String(t.mode).match(/0x[0-9a-fA-F]{40}/)?.[0] || t.quote);
      const [qu, sup] = await Promise.all([usdOf(qa), supply(t.token)]);
      if (qu != null) res = { at: Date.now(), mcapUsd: Math.round(0.01 / out * sup * qu), src: 'quote', quoteUsd: qu, supply: sup };
    }
  } catch (e) { res.err = String(e.message).slice(0, 120); }
  cache[t.token] = res; fs.writeFileSync(CACHE, JSON.stringify(cache)); return res;
}
