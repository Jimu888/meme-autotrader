// Your settings (data/settings.json), written by the setup wizard / dashboard. Safe defaults below.
// Replaces the original multi-strategy config loader: getParams('meme_live') returns the buy sizes and caps.
import fs from 'node:fs';
import { SETTINGS_FILE } from './paths.mjs';

export const DEFAULTS = Object.freeze({
  version: 1,
  setupDone: false,
  mode: 'paper',                 // 'paper' = simulation only (default) | 'real' = real trades (explicit opt-in)
  realConfirmedAt: null,         // set when you tick the risk confirmation in the wizard
  timezone: 'Asia/Shanghai',
  wallet: { type: 'none', address: null },         // none | local | binance
  x: { provider: 'twittrapi', pollSec: 3 },        // twittrapi (pull API, no public URL needed) | none
  ai: { provider: 'openai', model: 'gpt-5.5', effort: 'low', vision: true, ruleOnlyOrganicBuy: false },
  strategies: {
    xianshouV2: true,            // 先手 V2：三路雷达 + 五维打分 + GMGN 健康度 + 共振加分 + X 复评 + 止盈止损（默认模拟盘）
    xianshou: true,              // 消息先手：X posts -> matching new tokens -> score -> buy
    fastgrad: true,              // 热门币捕捉：fast-graduating tokens reviewed by AI (+ organic-leader path)
    organicLeader: true,         // 自然龙头通道 (program-verified: >=150 real buyers, top buyer <=10%, same-name leader, mcap >= $200K)
    kolBonus: true,              // 聪明钱参考：KOL / smart-money wallets in data/meme/kol_wallets.json add points
    ewxAdd: true,                // 加仓：E/W/X stage-2 add after the first buy
    gangWatch: false,            // GANG 内盘进度监控（watch_gang）：50%/80% 进度买、分档止盈止损
    gangFair: false,             // GANG 公平发射打新（gang_fair）
    gangNewmode: false,          // GANG 持续打新（gang_newmode，fly 发射台）
    gangNewpad: false,           // GANG 新发射模式提醒（只提醒）
  },
  // GANG watchers: simulation / alert-only unless BOTH mode=real AND gang.autoTrade=true.
  gang: { autoTrade: false, max_usdt_per_buy: 2, max_bnb_per_buy: 0.003, max_loss_usd: 10 },
  // Tiny defaults on purpose. Raise them yourself only after you understand the system.
  risk: {
    tier85_bnb: 0.01, tier70_bnb: 0.006, tier55_bnb: 0.003, tier50_bnb: 0.002,
    base_cap_bnb: 0.03,          // max total spend per day (normal tiers)
    hard_cap_bnb: 0.05,          // absolute daily ceiling (85+ score only)
    add_fast_grad_bnb: 0.005,
    cap_reset_daily: true,
    wait_sec: 15, stop_hours: 12, grad_sl_min_cost: 0.005, grad_sl_frac: 0.4,   // grad stop-loss applies to positions >= grad_sl_min_cost
    slip: 15, reserve: 0.01, max_post_age_h: 24, xheat_min: 70,
  },
});

const clone = (o) => JSON.parse(JSON.stringify(o));
function merge(base, over) { if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over; const out = { ...base }; for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] ? merge(base[k], v) : v; return out; }

let cache = null, cacheM = -1;
export function settings() {
  let m = 0; try { m = fs.statSync(SETTINGS_FILE).mtimeMs; } catch {}
  if (cache && m === cacheM) return cache;
  let raw = {}; try { raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  cache = merge(clone(DEFAULTS), raw); cacheM = m;
  if (cache.mode === 'real' && !cache.realConfirmedAt) cache.mode = 'paper';   // real needs the explicit confirmation
  return cache;
}
export function saveSettings(patch) {
  let raw = {}; try { raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  const next = merge(merge(clone(DEFAULTS), raw), patch);
  const r = next.risk;   // hard sanity limits (cannot be bypassed from the UI)
  for (const k of ['tier85_bnb', 'tier70_bnb', 'tier55_bnb', 'tier50_bnb', 'add_fast_grad_bnb']) r[k] = Math.max(0, Math.min(1, Number(r[k]) || 0));
  r.base_cap_bnb = Math.max(0, Math.min(5, Number(r.base_cap_bnb) || 0)); r.hard_cap_bnb = Math.max(r.base_cap_bnb, Math.min(10, Number(r.hard_cap_bnb) || 0));
  const g = next.gang; g.autoTrade = g.autoTrade === true; g.max_usdt_per_buy = Math.max(0, Math.min(200, Number(g.max_usdt_per_buy) || 0)); g.max_bnb_per_buy = Math.max(0, Math.min(0.3, Number(g.max_bnb_per_buy) || 0)); g.max_loss_usd = Math.max(0, Math.min(2000, Number(g.max_loss_usd) || 0));
  r.slip = Math.max(1, Math.min(50, Number(r.slip) || 15)); r.reserve = Math.max(0.005, Number(r.reserve) || 0.01);
  const tmp = SETTINGS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 }); fs.renameSync(tmp, SETTINGS_FILE);
  cache = null; return settings();
}
export const isPaper = () => settings().mode !== 'real';

// ---- compatibility with the original loader API ----
export function getParams(id) {
  const s = settings();
  if (id === 'meme_live') return { ...s.risk, ewx_add_on: !!s.strategies.ewxAdd };
  return null;
}
export function statusLine(id) {
  const s = settings(); const p = getParams(id) || {};
  return `${id}: mode=${s.mode} wallet=${s.wallet?.type || 'none'} ` + Object.entries(p).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(' ');
}
