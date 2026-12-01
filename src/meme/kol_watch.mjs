#!/usr/bin/env node
// 聪明钱 / KOL 参考（Node port of the original s_score_shadow.py). Tails new_tokens.jsonl; ~3.5 min after each launch it
// reads the token's Transfer logs for the first 400 blocks and records which wallets from smart_wallets.json /
// kol_wallets.json bought early (K_det). live.mjs (kscore.mjs) turns that into a bonus/penalty for adds and re-reviews.
// No trading. Free public RPC only. Your wallet lists live in data/meme/smart_wallets.json and data/meme/kol_wallets.json.
import fs from 'node:fs';
import { MEME_DIR } from '../core/paths.mjs';
import { settings } from '../core/settings.mjs';
import * as P from './rpcpool.mjs';
const D = MEME_DIR, NT = D + 'new_tokens.jsonl', OUT = D + 's_score_shadow.jsonl';
const TT = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lists = () => { const s = new Set(), k = new Set();
  try { for (const o of JSON.parse(fs.readFileSync(D + 'smart_wallets.json', 'utf8')).smart || []) s.add(String(o.address).toLowerCase()); } catch {}
  try { for (const o of JSON.parse(fs.readFileSync(D + 'kol_wallets.json', 'utf8')).kols || []) k.add(String(o.address).toLowerCase()); } catch {}
  return { s, k }; };
function kdet(logs, pad, s, k) { const bal = new Map();
  for (const x of logs) { const fr = '0x' + x.topics[1].slice(-40), to = '0x' + x.topics[2].slice(-40); const v = x.data && x.data !== '0x' ? Number(BigInt(x.data)) / 1e18 : 0;
    if (fr === pad) { const b = bal.get(to) || [0, 0]; b[0] += v; bal.set(to, b); } else if (to === pad) { const b = bal.get(fr) || [0, 0]; b[1] += v; bal.set(fr, b); } }
  const det = []; for (const [a, [bu, se]] of bal) { if (!(s.has(a) || k.has(a)) || bu <= 0) continue; det.push([a, +(bu / 1e9 * 100).toFixed(3), +(se / bu).toFixed(2)]); }
  return det; }
let off = 0; try { off = fs.statSync(NT).size; } catch {}
let buf = ''; const pend = [];
console.log(new Date().toISOString(), 'kol_watch 启动');
for (;;) {
  try { const sz = fs.statSync(NT).size; if (sz < off) off = 0; if (sz > off) { const fd = fs.openSync(NT, 'r'); const b = Buffer.alloc(sz - off); fs.readSync(fd, b, 0, b.length, off); fs.closeSync(fd); off = sz; buf += b.toString(); const ls = buf.split('\n'); buf = ls.pop(); for (const l of ls) { try { pend.push(JSON.parse(l)); } catch {} } } } catch {}
  const on = settings().strategies?.kolBonus !== false; const { s, k } = lists(); const now = Date.now() / 1000;
  for (let i = pend.length - 1; i >= 0; i--) { const j = pend[i]; if (now - (j.blockTime || now) < 210) continue; pend.splice(i, 1);
    if (!on || (!s.size && !k.size) || !j.block) continue;
    try { const b = typeof j.block === 'string' ? parseInt(j.block, 16) : Number(j.block);
      const L = await P.getLogs({ address: j.token, topics: [TT] }, b - 5, b + 400, 2000, Date.now() + 15000);
      const m = L.find((x) => x.topics[1].endsWith('0'.repeat(40))); const pad = m ? '0x' + m.topics[2].slice(-40) : null;
      const det = pad ? kdet(L, pad, s, k) : [];
      fs.appendFileSync(OUT, JSON.stringify({ t: new Date().toISOString(), token: j.token, symbol: j.symbol, platform: j.platform, K_det: det, hits: det.length }) + '\n');
    } catch (e) { fs.appendFileSync(OUT, JSON.stringify({ t: new Date().toISOString(), token: j.token, err: String(e.message).slice(0, 100) }) + '\n'); } }
  await sleep(10000);
}
