// 先手 E/W/X 实盘决策（纯函数，可测）。bak12：替代旧打分的买入/仓位决定。
import * as X from './ewx.mjs';
// 规模：E 档位 × 角色系数 × 入场系数，减去已持有
export function size(E, role, rank, Xs, held = 0) { return X.sizeT1(E, { role, rank }, Xs, held); }
// T1 组决定：rows {token,platform,E,W,role,rank,X,held(cost)}；platHeld {plat:n}；返回要买的（每平台≤2，按 W 排序）
export function pickT1(rows, platHeld = {}) { const per = { ...platHeld }, out = [];
  for (const r of [...rows].sort((a, b) => b.W - a.W)) { const d = size(r.Ek ?? r.E, r.role, r.rank, r.X, r.held || 0); r.d = d;
    if (!(d.size > 0)) continue; if (!r.held && (per[r.platform] || 0) >= X.CFG.maxPerPlat) { r.d = { act: 'skip', size: 0, why: `${r.platform} 同名已持 2 个` }; continue; }
    if (!r.held) per[r.platform] = (per[r.platform] || 0) + 1; out.push({ ...r, size: d.size, act: d.act }); }
  return out; }
// 平台已满时：候选是挑战者 → 替换该平台 W 最低的持仓（同时买卖）
export function replaceTarget(heldRows, cand) { if (cand.role !== 'challenger') return null; return X.replaceWeakest(heldRows, cand); }
// 复评结果映射：已批准的动作才执行，其余只记 shadow
export const APPROVED_SELL = /12h 未毕业止损|峰80→≤40|峰>50→≤25/;
export const RANK_SELL = /^同名排第\d+/;   // bak13：排第 3 及以后 → 实卖
export function gateReview(d, opt = {}) { if (d.act === 'sell') return APPROVED_SELL.test(d.why) ? { exec: false, note: '已由原止损监控执行' } : RANK_SELL.test(d.why) ? { exec: true } : { exec: false, shadow: true };
  if (d.act === 'add') return opt.addOn ? { exec: true } : { exec: false, shadow: true, note: '加仓开关关闭' }; return { exec: false }; }
// bak14：第一次加仓由程序执行，之后这个币的复评交给 AI；跌离峰值 >50% 禁止任何加仓
import { settings as userSettings } from '../core/settings.mjs';
export const AI = { pendingMs: 3 * 60e3, get maxSize() { return Math.min(0.1, +userSettings().risk?.tier70_bnb || 0); }, maxAdds: 2, coolMs: 10 * 60e3, posMaxX: 2, maxDD: 0.5, staleMs: 30 * 60e3 };
export const aiMode = (p) => (p?.adds || 0) >= 1;
export function drawdown(peakPx, px) { if (!(px > 0)) return null; const pk = peakPx > 0 ? Math.max(peakPx, px) : px; return +(1 - px / pk).toFixed(4); }
export const ddBlocks = (dd) => dd == null || !(dd <= AI.maxDD);
// 复评：返回 {sell, add, post, note}
export function reviewPlan(d, gt, o = {}) { const now = o.now ?? Date.now();
  const sell = !!(gt.exec && d.act === 'sell');
  if (o.ai) { if (sell) return { sell, add: false, post: false, note: '硬规则卖出' };
    if (o.pendingAt && now - o.pendingAt < AI.pendingMs) return { sell, add: false, post: false, note: 'AI 决定待定中' };
    const n = o.aiCount || 0;   // bak15：每个持仓最多 2 次 AI 复评
    if (n === 0) return { sell, add: false, post: true, n: 1, note: 'AI 复评第 1 次' };
    if (n >= 2) return { sell, add: false, post: false, note: 'AI 复评已满 2 次，程序只跑硬规则' };
    if (!['hold', 'add'].includes(o.ai1Dec)) return { sell, add: false, post: false, note: o.ai1Dec ? `AI 第 1 次决定 ${o.ai1Dec}，不再复评` : '等 AI 第 1 次决定' };
    if (now - (o.firstBuyAt || now) < 30 * 60e3 || now - (o.ai1At || now) < 10 * 60e3) return { sell, add: false, post: false, note: '等第 2 次 AI 复评时间（首买满 30 分钟且距第 1 次满 10 分钟）' };
    return { sell, add: false, post: true, n: 2, note: 'AI 复评第 2 次（最后一次）' }; }
  const add = !!(gt.exec && d.act === 'add' && d.size > 0);
  if (add && ddBlocks(o.dd)) return { sell, add: false, post: false, note: o.dd == null ? '价格峰值未知，禁止加仓' : `跌离峰值 ${Math.round(o.dd * 100)}%，禁止加仓` };
  return { sell, add, post: false, note: '' }; }
// AI 决定校验
export function checkAiDecision(dec, p, o = {}) { const now = o.now ?? Date.now();
  if (!p || p.closed) return { ok: false, why: '没有持仓' };
  if (dec.at && now - Date.parse(dec.at) > AI.staleMs) return { ok: false, why: '决定已超过 30 分钟' };
  if (dec.act === 'hold' || dec.act === 'sell') return { ok: true };
  if (dec.act !== 'add') return { ok: false, why: '未知动作' };
  const s = +dec.size; if (!(s > 0 && s <= AI.maxSize + 1e-9)) return { ok: false, why: `加仓大小 ${dec.size} 不在 (0, ${AI.maxSize}]` };
  if ((p.adds || 0) >= AI.maxAdds) return { ok: false, why: '加仓次数已满' };
  if (p.lastAddAt && now - p.lastAddAt < AI.coolMs) return { ok: false, why: '冷却中（10 分钟）' };
  if ((p.cost || 0) + s > AI.posMaxX * (p.cost0 || p.cost || 0) + 1e-9) return { ok: false, why: '超过首次本金 2 倍' };
  if (ddBlocks(o.dd)) return { ok: false, why: o.dd == null ? '价格峰值未知，禁止加仓' : `跌离峰值 ${Math.round(o.dd * 100)}%，禁止加仓` };
  if (o.k && o.k.K < 0) return { ok: false, why: `K ${o.k.K}<0（聪明钱/KOL 卖出），禁止加仓` };
  if (o.capOk && !o.capOk(s)) return { ok: false, why: '超出总额度' };
  return { ok: true, size: s }; }
export function reviewPayload(r, p, d, x = {}) { return { kind: 'ewx_review', token: r.token, ca: String(r.token).toLowerCase(), symbol: p.symbol, key: x.key, E: r.E, W: r.W, X: r.X, rank: r.rank, role: r.role,
  inflowDelta: x.inflowDelta, inflowStreak: p.inflowStreak, buyers: x.buyers, top1Share: x.top1Share, botShare: x.botShare, creatorBuy: x.creatorBuy, value: p.val ?? null, pnl: p.val != null ? +(p.val - p.cost).toFixed(5) : null,
  cost: p.cost, cost0: p.cost0, adds: p.adds, lastAddAt: p.lastAddAt || null, progress: p.lastProg ?? p.last ?? null, graduated: !!p.graduated, drawdownFromPeak: x.dd ?? null, aiReviewN: x.aiReviewN ?? null, final: x.aiReviewN === 2, proposedAct: d.act, proposedSize: d.size ?? 0, why: d.why, K: x.k?.K ?? null, kSellers: x.k?.sellers || [], kWarning: x.k?.sellers?.length ? `聪明钱/KOL 卖出 ${x.k.sellers.length} 个（只提醒，不自动卖）` : null, test: !!x.test, at: new Date().toISOString() }; }
