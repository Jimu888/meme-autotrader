// bak16：K 分（聪明钱/KOL 加分）实盘版。数据来自 s_score_shadow.jsonl 的 K_det（首 400 块 ≈3 分钟），按实盘权重重算。
// 实盘权重：聪明钱 1.0，KOL 0.3（观察版 0.6 的一半）。K 只在 E≥55 且总分≥50 时生效，K 自己不触发买入。
// 时间：K 要等发币后约 3.5 分钟才有；首买（T1，15–30 秒）通常拿不到 K → 按正常档位买，K 只影响之后的加仓和复评。
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
const D = MEME_DIR;
export const KW = { smart: 1.0, kol: 0.3, maxK: 15, minK: -10, pen: 5 };
export function kCalc(det, smart, kol) { let w = 0, pen = 0; const sellers = [];
  for (const [a0, pct, sf] of det || []) { const a = String(a0).toLowerCase(); const wt = smart.has(a) ? KW.smart : kol.has(a) ? KW.kol : 0; if (!wt) continue;
    w += wt * (0.5 + 0.5 * Math.min(1, pct / 0.5)); if (sf >= 0.5) { pen += KW.pen * wt; sellers.push({ address: a, type: smart.has(a) ? 'smart' : 'kol', soldFrac: sf }); } }
  const K = Math.max(KW.minK, Math.min(KW.maxK, 15 * (1 - Math.exp(-w / 2)) - pen)); return { K: +K.toFixed(2), w: +w.toFixed(2), pen, sellers }; }
export const kApplies = (E, score) => E >= 55 && (score == null || score >= 50);
function sets() { const s = new Set(), k = new Set();
  try { for (const o of JSON.parse(fs.readFileSync(D + 'smart_wallets.json')).smart) s.add(o.address.toLowerCase()); } catch {}
  try { for (const o of JSON.parse(fs.readFileSync(D + 'kol_wallets.json')).kols) k.add(o.address.toLowerCase()); } catch {} return { s, k }; }
let cache = { at: 0, m: new Map() };
export function readK(tok) { const now = Date.now(); if (now - cache.at > 5000) { const m = new Map(); const { s, k } = sets();
    try { const txt = fs.readFileSync(D + 's_score_shadow.jsonl', 'utf8'); for (const l of txt.split('\n').slice(-5000)) { if (!l) continue; try { const j = JSON.parse(l); if (!j.token || j.err || !j.K_det) continue;
      m.set(j.token.toLowerCase(), { ...kCalc(j.K_det, s, k), score: j.score ?? null, at: j.t }); } catch {} } } catch {}
    cache = { at: now, m }; }
  return cache.m.get(String(tok).toLowerCase()) || null; }
// 买入时用于定档的 E：K 已就绪且门槛通过才加；否则原样（档位最高只按现有 tier 表）
export function eForTier(E, k) { return k && kApplies(E, k.score) ? E + k.K : E; }
// 复评加仓：K<0 一票禁止；K>0 用 E+K 重新定档（仍受 0.1 / 2 倍本金 / 次数等原有上限）
export function kAdd(d, E, k, hv, X) { if (d.act !== 'add' || !k) return d;
  if (k.K < 0) return { act: 'hold', why: `K ${k.K}<0（聪明钱/KOL 卖出），禁止加仓` };
  if (k.K > 0 && kApplies(E, k.score)) { const room = +(2 * (hv.cost0 || 0) - (hv.cost || 0)).toFixed(4);
    const sz = +Math.min(0.1, X.tierE(E + k.K) * 0.5 * X.xMult(hv.X), room).toFixed(4); if (sz > d.size) return { ...d, size: sz, why: `${d.why}，K +${k.K}` }; }
  return d; }
