// 先手 same-name rules : per-platform max 2, no total cap (each platform always keeps its own slots);
// late add-on keeps old ones; 30 min after first buy, rank all held same-name across platforms, keep top 2, sell rest.
export const PRUNE_MS = 30 * 60e3, KEEP = 2, MAX_PER_PLAT = 2;
export function pickInitial(rows, held = []) { // rows: {token,platform,buyers,score,at}
  const per = {}; for (const h of held) per[h.platform] = (per[h.platform] || 0) + 1;
  const pick = []; for (const r of [...rows].sort((a, b) => b.buyers - a.buyers || a.at - b.at)) {
    if (r.score < 50 || (per[r.platform] || 0) >= MAX_PER_PLAT) continue; per[r.platform] = (per[r.platform] || 0) + 1; pick.push(r); }
  return pick;
}
// openHeld: currently open same-name holdings with FRESH buyers; cand: {platform,buyers,score}
export function lateDecision(openHeld, cand) {
  if (cand.score < 50) return { buy: false, why: '分数 <50' };
  const n = openHeld.filter((h) => h.platform === cand.platform).length;
  if (n >= MAX_PER_PLAT) return { buy: false, why: `${cand.platform} 已持有 ${n} 个同名` };
  const mx = Math.max(0, ...openHeld.map((h) => h.buyers));
  if (cand.buyers >= 2 * Math.max(1, mx)) return { buy: true, why: `后来者 ${cand.buyers} 买家 ≥ 2× 当前已持有最高 ${mx}` };
  return { buy: false, why: `买家 ${cand.buyers} < 2× ${mx}` };
}
// rows: {token,buyers,transfers,progress}; combined = 0.5 holders + 0.3 volume(transfers) + 0.2 progress
export function rankPrune(rows, keep = KEEP) {
  const mB = Math.max(1, ...rows.map((r) => r.buyers || 0)), mT = Math.max(1, ...rows.map((r) => r.transfers || 0));
  const sc = rows.map((r) => ({ ...r, combined: +(0.5 * (r.buyers || 0) / mB + 0.3 * (r.transfers || 0) / mT + 0.2 * Math.min(100, r.progress || 0) / 100).toFixed(4) }))
    .sort((a, b) => b.combined - a.combined);
  return { keep: sc.slice(0, keep), sell: sc.slice(keep) };
}
// 挑战者替换。
// rows: {token,platform,buyers,transfers,progress,ageS}；速度 = 量/上线秒数。
// 挑战者 = 买家增速 > 1.5× 龙头 且 (成交笔数/买家/进度 三项速度至少 2 项 ≥ 龙头) 且 买家≥10、三项绝对量≥龙头 25%。
export const CH = { growthX: 1.5, needOf3: 2, minLevel: 0.25, minBuyers: 10 };
const per = (r, k) => (r[k] || 0) / Math.max(10, r.ageS || 0);
export function liveChallenger(held, cand) {
  if (!held.length) return { ok: false, why: '无持仓' };
  const L = [...held].sort((a, b) => (b.buyers || 0) - (a.buyers || 0))[0];
  if (!(per(cand, 'buyers') > CH.growthX * per(L, 'buyers'))) return { ok: false, why: '增速不足1.5×龙头' };
  const pass = ['transfers', 'buyers', 'progress'].filter((k) => per(cand, k) >= per(L, k));
  if (pass.length < CH.needOf3) return { ok: false, why: `动量只 ${pass.join('/') || '无'}` };
  if ((cand.buyers || 0) < CH.minBuyers || ['transfers', 'buyers', 'progress'].some((k) => (L[k] || 0) > 0 && (cand[k] || 0) < CH.minLevel * L[k])) return { ok: false, why: '体量太小' };
  return { ok: true, pass, leader: L.token };
}
// 平台满时要替换的：该平台综合分最低的
export function weakestOn(held, platform) { const same = held.filter((h) => h.platform === platform); if (same.length < MAX_PER_PLAT) return null; return rankPrune(same, same.length).keep.at(-1); }
