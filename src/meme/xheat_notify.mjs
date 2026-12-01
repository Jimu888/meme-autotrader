// bak11：X 热度按需触发。高分币 / 同名龙一龙二出现时 POST 到 routine 的 webhook，唤醒 agent 去 X 搜合约地址。
// URL 来源：环境变量 XHEAT_WEBHOOK_URL，或文件 meme/xheat_webhook.json {"url":"...","key":"..."}；都没有就什么都不做。
// 限流：同一 CA 30 分钟最多 1 次；全局每小时最多 20 次。状态存 xheat_webhook_rl.json，发送记录 xheat_webhook.jsonl（不记 URL）。
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
const D = MEME_DIR, RL = D + 'xheat_webhook_rl.json', LOG = D + 'xheat_webhook.jsonl', CF = D + 'xheat_webhook.json';
export const LIM = { perCaMs: 30 * 60e3, perHour: 20 };
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch { return d; } };
function conf() { const f = rd(CF, {}); return { url: process.env.XHEAT_WEBHOOK_URL || f.url || '', key: process.env.XHEAT_WEBHOOK_KEY || f.key || '' }; }
export function allow(rl, ca, now = Date.now()) { rl.ca ||= {}; rl.hour = (rl.hour || []).filter((t) => now - t < 3600e3);
  if (rl.ca[ca] && now - rl.ca[ca] < LIM.perCaMs) return 'ca'; if (rl.hour.length >= LIM.perHour) return 'hour';
  rl.ca[ca] = now; rl.hour.push(now); for (const [k, v] of Object.entries(rl.ca)) if (now - v > LIM.perCaMs) delete rl.ca[k]; return null; }
export function payload(o) { return { kind: 'xheat', ca: String(o.ca).toLowerCase(), name: o.name || '', symbol: o.symbol || '', platform: o.platform || '', score: o.score ?? null, kw: o.kw || '', reason: o.reason || '', at: new Date().toISOString() }; }
export async function notify(o) { try {
  const { url, key } = conf(); if (!url) return 'off'; const body = payload(o);
  const rl = rd(RL, {}); const blk = allow(rl, body.ca); if (blk) return 'rl-' + blk; fs.writeFileSync(RL, JSON.stringify(rl));
  const h = { 'content-type': 'application/json' }; if (key) h.authorization = `Bearer ${key}`;
  const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  fs.appendFileSync(LOG, JSON.stringify({ ...body, status: r.status }) + '\n'); return r.status;
} catch (e) { try { fs.appendFileSync(LOG, JSON.stringify({ ca: o.ca, err: String(e.message).slice(0, 100) }) + '\n'); } catch {} return 'err'; } }
// bak14：先手复评交给 AI——同一个 webhook，kind:"ewx_review"。不走 xheat 限流（live 侧有按币节流）。fetchImpl 便于测试 mock
export async function postReview(body, fetchImpl = fetch) { try {
  const { url, key } = conf(); if (!url) return 'off';
  const h = { 'content-type': 'application/json' }; if (key) h.authorization = `Bearer ${key}`;
  const r = await fetchImpl(url, { method: 'POST', headers: h, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  fs.appendFileSync(D + 'ewx_review_webhook.jsonl', JSON.stringify({ at: body.at, ca: body.ca, symbol: body.symbol, proposedAct: body.proposedAct, test: !!body.test, status: r.status }) + '\n'); return r.status;
} catch (e) { try { fs.appendFileSync(D + 'ewx_review_webhook.jsonl', JSON.stringify({ ca: body.ca, err: String(e.message).slice(0, 100) }) + '\n'); } catch {} return 'err'; } }
