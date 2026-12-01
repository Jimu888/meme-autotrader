// (2026-11-14): pure rules for NVDAB-quoted curves and direct-DEX launches (imported by live.mjs; unit-tested by test_nvdab.mjs)
// direct-DEX / NVDAB fast-rise thresholds (queue into fastgrad_queue.jsonl like graduated ones)
export const DIRECT = { maxAgeS: 300, buyers: 60, buyersMaxAgeS: 180, early: 40, earlyMaxAgeS: 120, mcapMult: 3, mcapMin: 100e3, mcapBuyers: 25, nvGradBuyers: 30, nvGradMcap: 100e3 };
export function directWhy({ ageS, buyers, mcap, mc0 }, C = DIRECT) {
  if (!(ageS >= 0) || ageS > C.maxAgeS) return null;
  if (ageS <= C.earlyMaxAgeS && buyers >= C.early) return `${Math.round(ageS)} 秒内 ${buyers} 个独立买家（DEX 直开）`;
  if (ageS <= C.buyersMaxAgeS && buyers >= C.buyers) return `${Math.round(ageS)} 秒内 ${buyers} 个独立买家（DEX 直开）`;
  if (mcap && mc0 && buyers >= C.mcapBuyers && mcap >= C.mcapMin && mcap >= C.mcapMult * mc0) return `${Math.round(ageS)} 秒内市值 ${Math.round(mc0 / 1e3)}K→${Math.round(mcap / 1e3)}K，${buyers} 个买家（DEX 直开）`;
  return null;
}
// NVDAB curves graduate after only ~23 NVDAB (flap) / ~62 NVDAB (four) raised, so "graduated fast" alone is weak: also need buyers or mcap
export function nvGradOk({ buyers, mcap }, C = DIRECT) { return (buyers ?? 0) >= C.nvGradBuyers || (mcap ?? 0) >= C.nvGradMcap; }
// which pools the live pipeline may auto-buy (mirrors live.mjs OKMODE for quote pools)
export function nvTradeable(t, isNv) {
  const m = t.modeClass || '';
  return !!isNv && ((t.platform === 'flap' && /^flap-v\d+-open-quote/.test(m)) || (t.platform === 'four' && m === 'four-classic-quote'));
}
// Slow heat (SWJ case 2026-11-14: flap NVDAB curve graduated only at +85 min, then 36K→199K→813K mcap within 2.5 h).
// Watched for 6 h after launch (NVDAB-quoted + direct-DEX). Queue once when the DEX pool is clearly running.
export const HEAT = { maxAgeMin: 360, mcapMin: 100e3, buys1h: 150, liqMin: 15e3, everyMs: 120e3 };
export function heatWhy({ ageMin, mcap, buys1h, liq }, C = HEAT) {
  if (!(ageMin >= 0) || ageMin > C.maxAgeMin) return null;
  if (!(mcap >= C.mcapMin) || !(buys1h >= C.buys1h) || !(liq >= C.liqMin)) return null;
  return `升温：上线 ${Math.round(ageMin)} 分钟，市值 ${Math.round(mcap / 1e3)}K，1 小时买单 ${buys1h}，池子 ${Math.round(liq / 1e3)}K`;
}
// late detect emit must still enter heat/fg watches; the 120s cap only skips T0 probe-buy
export const T0_MAX_AGE_S = 120;
export const FG_MAX_AGE_S = 330;
export function intakeWatchPlan({ ageS, isNv, isDex, fgEligible, replay = false }, C = HEAT) {
  const age = Number(ageS);
  const skipT0 = !replay && !(age <= T0_MAX_AGE_S);
  const heat = !!(isNv || isDex) && Number.isFinite(age) && age <= C.maxAgeMin * 60;
  const fg = !!fgEligible && Number.isFinite(age) && age <= FG_MAX_AGE_S;
  return { skipT0, heat, fg };
}
