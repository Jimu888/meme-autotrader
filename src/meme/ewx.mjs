// 先手 E/W/X 打分（SHADOW 用，纯函数，不交易）。E=事件潜力 W=同名竞争/龙头 X=入场价值
import { applyEBonuses } from './theme_score.mjs';
import { settings as userSettings } from '../core/settings.mjs';
const R = () => userSettings().risk || {};   // buy sizes come from your settings (data/settings.json)
// meme 强度封顶（mi<0.3→49，mi<0.5→69）在 E 路径同样生效，放在 strong 和 herd/跟进/毕业加分之后，任何加分都不能越过。
// 84 那一档（mi≥0.7 且 rel≥0.8 才能进 T1）E 路径原来就没有，这里不加，避免改动 T1 档位。
export const eMiCap = (mi) => { const m = Number(mi) || 0; return m < 0.3 ? 49 : m < 0.5 ? 69 : 100; };
export const CFG = {
  eGate: 55, eProbe: 70, get tiers() { const r = R(); return [[85, +r.tier85_bnb || 0], [70, +r.tier70_bnb || 0], [55, +r.tier55_bnb || 0]]; }, get probe() { return +R().tier50_bnb || 0; },
  get baseCap() { return +R().base_cap_bnb || 0; }, get hardCap() { return +R().hard_cap_bnb || 0; }, maxPerPlat: 2, keep: 2, cullMs: 30 * 60e3, maxPostAgeH: 24,
  shrinkK: 5, histMin: 20, ageBuckets: [10, 30, 60, 180, 600, 1800, 7200],
  wW: { cap: 0.35, buyers: 0.2, growth: 0.25, histPct: 0.2 }, wHeat: 0.15,
  ch: { growthX: 1.5, needOf3: 2, momX: 1.0, minLevel: 0.25, minBuyers: 10 }, wPen: { conc: 15, bots: 10, creator: 10, fresh: 5 },
};
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
export const postMult = (h) => h <= 0.5 ? 1 : h >= 24 ? 0 : Math.pow(0.5, (h - 0.5) / 2);
const BN = /币安|binance/i;
export function brev(n, s) { let b = 0; for (const t0 of [n || '', s || '']) { const t = t0.trim(); const cn = (t.match(/[\u4e00-\u9fff]/g) || []).length; const w = t.split(/\s+/).filter(Boolean).length; b = Math.max(b, (cn >= 2 && cn <= 4 && cn === t.length) || (cn === 0 && w === 1 && t.length <= 10) ? 5 : cn <= 6 && w <= 2 ? 3 : 1); } return b; }
// E: from a live.mjs "scored" row (mi, relv, parts.heat, postAt, taxPen, coinc). now=ms
export function scoreE(r, now = Date.now()) {
  const h = r.postAt ? (now - Date.parse(r.postAt)) / 3600e3 : Infinity;
  if (!(h < CFG.maxPostAgeH)) return { E: 0, block: '帖子≥24h', postAgeH: +h.toFixed(2) };
  const pm = postMult(h), heat = (r.parts?.heat || 0) / 10, relv = r.coinc ? 0 : (r.relv || 0);
  let E = 100 * (0.5 * (r.mi || 0) + 0.3 * relv + 0.2 * heat) * pm - (r.taxPen || 0);
  if (r.strong) E = 100;
  const base = +clamp(E, 0, 100).toFixed(1);
  // herd / CZ-何一跟进 / 发射速度 bonuses are optional fields on the row.
  // Absent fields add 0, so existing callers and tests are unchanged.
  const extra = applyEBonuses(base, r);
  const cap = r.mi == null ? 100 : eMiCap(r.mi);   // mi 缺失（老调用方）不封
  if (extra.E > cap) { extra.miCapped = extra.E; extra.E = cap; }
  const bn = BN.test(`${r.name || ''} ${r.sym || ''}`);
  return { E: extra.E, ...(extra.miCapped != null ? { miCap: cap, Eprecap: extra.miCapped } : {}), Ebase: base, pm: +pm.toFixed(3), postAgeH: +h.toFixed(2), bn, bonuses: extra.bonuses, namePen: r.namePen || 0 };
}
// 币安 cap applied once buyers known (same rule as live): ≥5 real buyers & post ≤1h -> ≤79.9 else ≤54
export function bnCap(E, e, buyers) { const c = !e.bn ? E : buyers >= 5 && e.postAgeH <= 1 ? Math.min(E, 79.9) : Math.min(E, 54); return e.namePen ? Math.max(0, +(c - e.namePen).toFixed(1)) : c; }   // namePen：live 对含币安名字 −15（2026-11-15）
export function stageT0(r, now) {
  const e = scoreE(r, now), N = brev(r.name, r.sym) * 20; const E = bnCap(e.E, e, 0);
  const prior = +(0.8 * E + 0.2 * N).toFixed(1);
  const act = e.block ? 'skip' : E >= CFG.eProbe && prior >= 70 ? 'probe' : E >= CFG.eGate ? 'wait' : 'skip';
  return { stage: 'T0', E, Eraw: e.E, Ebase: e.Ebase, N, prior, act, size: act === 'probe' ? CFG.probe : 0, why: e.block || (e.bn ? '币安封顶54' : ''), postAgeH: e.postAgeH, bonuses: e.bonuses };
}
// ---- W helpers ----
export const shrink = (b, k = CFG.shrinkK) => b * b / (b + k);          // 1->0.17, 3->1.1, 30->25.7
export const bucket = (ageS) => CFG.ageBuckets.find((x) => ageS <= x) || 'big';
// hist: {[plat|bucket]: {inflow:[...], buyers:[...]}} ; returns pct in [0,1], shrunk to 0.5 when few samples
export function pct(hist, plat, ageS, field, v) {
  const a = hist?.[`${plat}|${bucket(ageS)}`]?.[field] || []; const n = a.length;
  const raw = n ? a.filter((x) => x < v).length / n + 0.5 * a.filter((x) => x === v).length / n : 0.5;
  const w = n / (n + CFG.histMin); return +(w * raw + (1 - w) * 0.5).toFixed(3);
}
// snap: {token,platform,ageS,buyers,inflow(BNB net),sellers, prev:{ageS,buyers,inflow}, enrich:{top1Share,botShare,creatorBuy,freshShare}}
export function scoreW(group, hist = {}) {
  const eb = group.map((s) => shrink(s.buyers || 0)), ein = group.map((s) => Math.max(0, s.inflow || 0));
  const sB = eb.reduce((a, b) => a + b, 0) || 1, sI = ein.reduce((a, b) => a + b, 0) || 1;
  const rate = group.map((s) => { const p = s.prev; if (!p || s.ageS <= p.ageS) return (s.inflow || 0) / Math.max(5, s.ageS); return ((s.inflow || 0) - (p.inflow || 0)) / (s.ageS - p.ageS); });
  const mR = Math.max(1e-9, ...rate.map((x) => Math.abs(x)));
  const out = group.map((s, i) => {
    const capShare = ein[i] / sI, bShare = eb[i] / sB, growth = clamp(0.5 + 0.5 * rate[i] / mR);
    const hp = 0.6 * pct(hist, s.platform, s.ageS, 'inflow', s.inflow || 0) + 0.4 * pct(hist, s.platform, s.ageS, 'buyers', s.buyers || 0);
    const en = s.enrich || {}; const big = (s.buyers || 0) >= 3; const pen = (big && en.top1Share > 0.5 ? CFG.wPen.conc : 0) + (big && en.botShare > 0.4 ? CFG.wPen.bots : 0) + (en.creatorBuy ? CFG.wPen.creator : 0) + (en.freshShare > 0.6 ? CFG.wPen.fresh : 0);
    const base = CFG.wW.cap * capShare + CFG.wW.buyers * bShare + CFG.wW.growth * growth + CFG.wW.histPct * hp;
    const hs = s.heat == null ? null : s.heat / 100;   // X 热度子分（有数据才参与，否则沿用原权重）
    const W = 100 * (hs == null ? base : (1 - CFG.wHeat) * base + CFG.wHeat * hs) - pen;
    return { token: s.token, platform: s.platform, W: +clamp(W, 0, 100).toFixed(1), capShare: +capShare.toFixed(3), bShare: +bShare.toFixed(3), rate: +rate[i].toFixed(5), histPct: +hp.toFixed(3), heat: s.heat ?? null, pen, _s: s };
  });
  const byCap = [...out].sort((a, b) => b.capShare - a.capShare || b.W - a.W); const leader = byCap[0];
  const ch = out.filter((o) => o !== leader && isChallenger(o, leader).ok).sort((a, b) => b.rate - a.rate)[0] || null;
  for (const o of out) { if (o !== leader) o.ch = isChallenger(o, leader); delete o._s; }
  const rank = [...out].sort((a, b) => b.W - a.W); rank.forEach((o, i) => { o.rank = i + 1; o.role = o === leader ? 'leader' : o === ch ? 'challenger' : 'other'; });
  return { rows: out, leader: leader?.token, challenger: ch?.token || null };
}
// 挑战者规则：
//  1) 必要：增速（净流入/秒）> 1.5× 龙头增速，且 >0；
//  2) 动量：成交量(gross 增量)、持仓地址(buyers 增量)、市值(价格或净流入 增量比例) 三项中至少 2 项 ≥ 龙头同期（momX=1.0×）；
//  3) 底线：持仓地址 ≥ 10，且 成交量/地址/市值 三项绝对水平都 ≥ 龙头的 25%（防止小盘从极低基数“翻倍”）。
const dlt = (s, k) => s.prev && s.prev[k] != null && s[k] != null ? s[k] - s.prev[k] : null;
const mcapOf = (s) => s.mcap ?? s.inflow ?? 0;
const mcapG = (s) => { const p = s.prev; if (!p) return null; const a = p.mcap ?? p.inflow, b = mcapOf(s); return a > 0 ? b / a - 1 : null; };
export function isChallenger(o, L) { const c = CFG.ch, s = o._s || o, l = L._s || L;
  if (!(o.rate > 0 && o.rate > c.growthX * Math.max(0, L.rate))) return { ok: false, why: '增速不足1.5×' };
  const mom = { vol: [dlt(s, 'gross'), dlt(l, 'gross')], holders: [dlt(s, 'buyers'), dlt(l, 'buyers')], mcap: [mcapG(s), mcapG(l)] };
  const pass = Object.entries(mom).filter(([, [a, b]]) => a != null && a > 0 && a >= c.momX * Math.max(0, b ?? 0)).map(([k]) => k);
  if (pass.length < c.needOf3) return { ok: false, why: `动量仅 ${pass.join('/') || '无'} 跟上`, pass };
  const lv = [['vol', s.gross, l.gross], ['holders', s.buyers, l.buyers], ['mcap', mcapOf(s), mcapOf(l)]].filter(([, a, b]) => (b || 0) > 0 && (a || 0) < c.minLevel * b).map(([k]) => k);
  if ((s.buyers || 0) < c.minBuyers || lv.length) return { ok: false, why: `体量太小 ${lv.join('/')}`, pass };
  return { ok: true, pass };
}
// 平台已满时挑战者替换：替换该平台 W 最低的持仓
export function replaceWeakest(heldRows, cand) { const same = heldRows.filter((r) => r.platform === cand.platform); if (same.length < CFG.maxPerPlat) return null;
  const w = [...same].sort((a, b) => a.W - b.W)[0]; return w && w.W < cand.W ? w : null; }
// X: runUp=price/price0, buyTax/sellTax fraction, slip fraction for our size, delayS since first same-name coin, progress %
export function scoreX({ runUp = 1, buyTax = 0, sellTax = 0, slip = 0, delayS = 0, progress = 0 }) {
  const ru = clamp((runUp - 1) / 2), cost = clamp((buyTax + sellTax + 2 * slip) / 0.3), dl = clamp(delayS / 600), pg = clamp((progress - 40) / 40);
  return { X: +(100 * (1 - clamp(0.35 * ru + 0.3 * cost + 0.2 * dl + 0.15 * pg))).toFixed(1), parts: { ru: +ru.toFixed(2), cost: +cost.toFixed(2), dl: +dl.toFixed(2), pg: +pg.toFixed(2) } };
}
export const tierE = (E) => (CFG.tiers.find(([m]) => E >= m) || [0, 0])[1];
export const xMult = (X) => X >= 70 ? 1 : X >= 50 ? 0.6 : X >= 35 ? 0.3 : 0;
export const wMult = (role, rank) => role === 'leader' ? 1 : role === 'challenger' ? 0.6 : rank <= 2 ? 0.5 : 0;
export function capOk(spent, amt, E) { return spent + amt <= CFG.baseCap + 1e-9 || (E >= 85 && spent + amt <= CFG.hardCap + 1e-9); }
// T1 (15-30s): buy/add on leader
export function sizeT1(E, w, X, held = 0) { if (E < CFG.eGate) return { act: 'skip', size: 0, why: `E ${E}<${CFG.eGate}` };
  const sz = +(tierE(E) * wMult(w.role, w.rank) * xMult(X) - held).toFixed(4);
  return sz >= 0.01 ? { act: held ? 'add' : 'buy', size: sz } : { act: held ? 'hold' : 'skip', size: 0, why: `W ${w.role}#${w.rank} X ${X}` }; }
// hold review: hv = {w (scoreW row), X, inflowDelta, sellersDelta, buyersDelta, earlyExit (frac of first-10 buyers sold), leaderSwitched, peak, last (progress), ageH, graduated, adds}
// bak13 加仓标准（默认关）：龙头 + 持续流入 + W/X/买家质量 + 冷却 + 单仓上限
export const ADD = { minW: 65, minX: 50, minE: 55, inflowStreak: 2, minBuyers: 20, maxTop1: 0.3, maxBot: 0.3, maxAdds: 2, coolMs: 10 * 60e3, get perAddMax() { return Math.min(0.1, +R().tier70_bnb || 0); }, posMaxX: 2, minAgeS: 120, maxAgeH: 2 };
export function addCheck(E, hv) {
  const w = hv.w, en = hv.enrich || {}, no = (why) => ({ ok: false, why });
  if (hv.graduated) return no('已毕业');
  if (!(w.rank === 1 && w.role === 'leader')) return no('不是龙头');
  if ((hv.inflowStreak || 0) < ADD.inflowStreak) return no(`持续流入 ${hv.inflowStreak || 0}/${ADD.inflowStreak} 次`);
  if (w.W < ADD.minW) return no(`W ${w.W}<${ADD.minW}`); if (hv.X < ADD.minX) return no(`X ${hv.X}<${ADD.minX}`); if (E < ADD.minE) return no(`E ${E}<${ADD.minE}`);
  if ((hv.buyers || 0) < ADD.minBuyers) return no(`买家 ${hv.buyers || 0}<${ADD.minBuyers}`);
  if (en.top1Share > ADD.maxTop1) return no('大户集中'); if (en.botShare > ADD.maxBot) return no('机器人占比高'); if (en.creatorBuy) return no('创建者在买');
  if ((hv.adds || 0) >= ADD.maxAdds) return no('加仓次数已满'); if (hv.lastAddAt && hv.now - hv.lastAddAt < ADD.coolMs) return no('冷却中');
  if ((hv.ageS || 0) < ADD.minAgeS || (hv.ageH || 0) > ADD.maxAgeH) return no('不在加仓时间窗');
  const room = +(ADD.posMaxX * (hv.cost0 || 0) - (hv.cost || 0)).toFixed(4);
  const size = +Math.min(ADD.perAddMax, tierE(E) * 0.5 * xMult(hv.X), room).toFixed(4);
  if (!(size >= Math.min(0.01, +R().tier50_bnb || 0.002))) return no('单仓已到上限');
  return { ok: true, size, why: `龙头持续流入 ${hv.inflowStreak} 次，W ${w.W} X ${hv.X} 买家 ${hv.buyers}` };
}
export function review(E, hv) {
  if (!hv.graduated && hv.ageH >= 12) return { act: 'sell', why: '12h 未毕业止损' };
  const pk = hv.peakProg ?? hv.peak ?? 0;
  if (pk >= 80 && hv.last <= 40) return { act: 'sell', why: '峰80→≤40' };
  if (pk > 50 && hv.last <= 25) return { act: 'sell', why: '峰>50→≤25' };
  if (hv.earlyExit >= 0.4 && hv.inflowDelta < 0) return { act: 'sell', why: `早期钱包撤出 ${Math.round(hv.earlyExit * 100)}% 且净流出` };
  if (hv.w.rank > CFG.keep) return { act: 'sell', why: `同名排第${hv.w.rank}（W ${hv.w.W}）` };   // bak13：排到第 3 名及以后 → 实卖
  const a = addCheck(E, hv); if (a.ok) return { act: 'add', size: a.size, why: a.why };
  return { act: 'hold', why: hv.inflowDelta < 0 ? '净流出，观察' : '' };
}
// 30-min cull across platforms by W: keep top 2
export const cull = (rows) => { const s = [...rows].sort((a, b) => b.W - a.W); return { keep: s.slice(0, CFG.keep), sell: s.slice(CFG.keep) }; };
