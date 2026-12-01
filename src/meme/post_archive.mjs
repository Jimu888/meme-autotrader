// 帖子档案（只读）：push_inbox/*.json（TwittrAPI 原始推送，含图片 URL、引用帖）+ x_discovery_events.jsonl + posts_live.json
// 给 OpenAI 复评用：按时间窗取监控账号的帖子。增量扫描（按文件名/大小缓存）。
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
const D = MEME_DIR;
const AUTH = { '44196397': 'elonmusk', '1003840309166366721': 'heyibinance', '877807935493033984': 'binance', '902926941413453824': 'cz_binance', '1052454006537314306': 'BNBCHAIN', '2113163997445038080': 'gangdotfun', '119609847': 'aoi_sola', '1451036242431262720': 'binancezh' };
const P = new Map(); const seenF = new Map(); let evOff = 0;
function norm(o, parentQuoted = false) {
  const id = String(o.id || ''); const ca = o.createdAt || o.created_at || o.tweetCreatedAt; if (!id || !o.text || !ca) return null;
  const author = o.author?.username || AUTH[o.author_id] || o.author || '?';
  const media = (o.media || []).map((m) => m.url || m.previewUrl).filter((u) => /^https:\/\/pbs\.twimg\.com\//.test(u || ''));
  const q = o.quoted && typeof o.quoted === 'object' ? { author: o.quoted.author?.username || '?', text: String(o.quoted.text || '').slice(0, 300), media: (o.quoted.media || []).map((m) => m.url).filter(Boolean) } : null;
  return { id, author: String(author), t: Date.parse(ca), text: String(o.text), media, quoted: q, reply: o.replyTo?.username || (o.in_reply_to_user_id ? 'reply' : null), views: o.counts?.views ?? o.public_metrics?.impression_count ?? null };
}
function put(r) { if (!r || !isFinite(r.t)) return; const old = P.get(r.id); if (!old || (!old.media.length && r.media.length) || (!old.quoted && r.quoted)) P.set(r.id, { ...old, ...r, media: r.media.length ? r.media : old?.media || [] }); }
function walk(o, depth = 0) { if (!o || typeof o !== 'object' || depth > 6) return; if (o.text && o.id && (o.createdAt || o.created_at)) put(norm(o)); for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, depth + 1); }
export function refresh() {
  try { for (const f of fs.readdirSync(D + 'push_inbox')) { const st = fs.statSync(D + 'push_inbox/' + f); if (seenF.get(f) === st.size) continue; seenF.set(f, st.size); try { walk(JSON.parse(fs.readFileSync(D + 'push_inbox/' + f, 'utf8'))); } catch {} } } catch {}
  try { const f = D + 'x_discovery_runtime/x_discovery_events.jsonl'; const sz = fs.statSync(f).size; if (sz > evOff) { const b = Buffer.alloc(sz - evOff); const fd = fs.openSync(f, 'r'); fs.readSync(fd, b, 0, b.length, evOff); fs.closeSync(fd); const txt = b.toString(); const cut = txt.lastIndexOf('\n') + 1; evOff += Buffer.byteLength(txt.slice(0, cut)); for (const l of txt.slice(0, cut).split('\n')) { try { walk(JSON.parse(l)); } catch {} } } } catch {}
  try { for (const p of JSON.parse(fs.readFileSync(D + 'posts_live.json', 'utf8'))) put(norm(p)); } catch {}
  return P;
}
// 监控账号在 [t-backMs, t+aheadMs] 的帖子，新→旧
export function window(tMs, backMs = 3 * 3600e3, aheadMs = 60e3, authors = null) {
  refresh(); const A = authors || new Set(Object.values(AUTH));
  return [...P.values()].filter((p) => p.t >= tMs - backMs && p.t <= tMs + aheadMs && A.has(p.author)).sort((a, b) => b.t - a.t);
}
