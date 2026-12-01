// Config loader for the GANG watchers and the routing guards (replaces the original multi-strategy loader).
//  * Each GANG watcher reads data/gang/<id>.json (copied from src/gang_seed/ the first time; edit it to tune rules).
//  * The dashboard settings (data/settings.json → gang) always win: one wallet ("main"), per-buy size caps, loss kill switch.
//  * Simulation / alert-only: when the dashboard is in paper mode or "GANG 自动交易" is off, the supervisor starts the
//    watchers with --dry and WALLET_FORCE_PAPER=1, so nothing can be signed or sent.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, SRC_DIR } from '../core/paths.mjs';
import { settings } from '../core/settings.mjs';

export const GANG_DIR = path.join(DATA_DIR, 'gang') + path.sep;
export const KILL_FILE = path.join(DATA_DIR, 'KILL');
const SEED = path.join(SRC_DIR, 'gang_seed');
export function ensureGang() {
  fs.mkdirSync(GANG_DIR, { recursive: true });
  if (fs.existsSync(SEED)) for (const f of fs.readdirSync(SEED)) { const dst = path.join(GANG_DIR, f); if (!fs.existsSync(dst)) fs.copyFileSync(path.join(SEED, f), dst); }
  const tr = path.join(GANG_DIR, 'trades.jsonl'); if (!fs.existsSync(tr)) fs.writeFileSync(tr, '');
  const trd = path.join(GANG_DIR, 'trades.dry.jsonl'); if (!fs.existsSync(trd)) fs.writeFileSync(trd, '');
}
ensureGang();

export const gangSim = () => process.env.WALLET_FORCE_PAPER === '1' || process.argv.includes('--dry') || settings().mode !== 'real' || !settings().gang?.autoTrade;
const rd = (id) => { try { return JSON.parse(fs.readFileSync(path.join(GANG_DIR, id + '.json'), 'utf8')); } catch { try { return JSON.parse(fs.readFileSync(path.join(SEED, id + '.json'), 'utf8')); } catch { return null; } } };
const cap = (v, m) => Math.max(0, Math.min(Number(v) || 0, m));

export function getLegacy(id) {
  const c = rd(id); if (!c) return null;
  const g = settings().gang || {}; const U = Number(g.max_usdt_per_buy ?? 2), B = Number(g.max_bnb_per_buy ?? 0.003);
  c.wallet = 'main'; c.wallets = ['main'];
  if (id === 'watch_gang') {
    c.kill_file = KILL_FILE;
    for (const b of c.auto_trade?.buy_levels || []) b.usdt = cap(b.usdt, U);
    if (c.fallback) c.fallback.pancake_usdt = cap(c.fallback.pancake_usdt, U);
    if (c.v3_trial) { c.v3_trial.buy_usdt = cap(c.v3_trial.buy_usdt, U); c.v3_trial.fallback_usdt = cap(c.v3_trial.fallback_usdt, U); for (const k of Object.keys(c.v3_trial.buy_usdt_by_level || {})) c.v3_trial.buy_usdt_by_level[k] = cap(c.v3_trial.buy_usdt_by_level[k], U); }
    if (c.gang_buffer) c.gang_buffer.usdt = cap(c.gang_buffer.usdt, U * 5);
  }
  if (id === 'gang_fair') {
    for (const k of ['planA', 'planB']) if (c[k]) c[k].usdt = cap(c[k].usdt, U);
    c.killswitch = { ...(c.killswitch || {}), max_loss_usd: Math.min(Number(c.killswitch?.max_loss_usd ?? 10), Number(g.max_loss_usd ?? 10)), since: c.killswitch?.since || '' };
  }
  if (id === 'gang_newmode') {
    c.buyBNB = cap(c.buyBNB, B); c.launchBuyBNB = cap(c.launchBuyBNB, B);
    if (gangSim()) c.autoBuy = false;
  }
  return c;
}
// Optional advanced tuning: data/settings.json → params.<id> (e.g. params.route_guard.max_impact_bps). Defaults live in the code.
export function getParams(id) { const p = settings().params?.[id]; return p && typeof p === 'object' ? p : null; }
export function statusLine(id) { const s = settings(); return `${id}: mode=${s.mode} ${gangSim() ? '模拟/只提醒' : '真实自动交易'} 单笔≤${s.gang?.max_usdt_per_buy ?? 2}U`; }
