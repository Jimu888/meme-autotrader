// X 热度：龙一/龙二确定后，用合约地址在 X 上搜相关讨论。SHADOW 用。
// 本进程没有 X 权限：shadow 只把待查 CA 写进队列（按 30 次/分钟、1000 次/天限流 + 缓存），
// 由有 X 工具的 agent/routine 执行搜索后用 xheat_fill.mjs 写回缓存；shadow 读缓存算热度分。
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
const D = MEME_DIR;
export const F = { cache: D + 'xheat_cache.json', q: D + 'xheat_queue.json', rl: D + 'xheat_rl.json' };
export const CFG = { perMin: 30, perDay: 1000, ttlMs: 10 * 60e3, minGapPerCaMs: 5 * 60e3 };
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch { return d; } };
const wr = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };
export const getCache = () => rd(F.cache, {});
// 纯函数：限流判断。rl = {min:[ts...], day:'YYYY-MM-DD', dayN}
export function rlAllow(rl, now = Date.now()) { const day = new Date(now).toISOString().slice(0, 10); if (rl.day !== day) { rl.day = day; rl.dayN = 0; }
  rl.min = (rl.min || []).filter((t) => now - t < 60e3); if (rl.min.length >= CFG.perMin || rl.dayN >= CFG.perDay) return false; rl.min.push(now); rl.dayN++; return true; }
// shadow 调用：需要某 CA 的热度。返回缓存（可能为 null），必要时入队。
export function want(ca, meta = {}, now = Date.now()) { ca = ca.toLowerCase(); const c = getCache()[ca];
  if (c && now - c.at < CFG.ttlMs) return c;
  const q = rd(F.q, {}); if (q[ca] && now - q[ca].at < CFG.minGapPerCaMs) return c || null;
  const rl = rd(F.rl, {}); if (!rlAllow(rl, now)) return c || null; wr(F.rl, rl);
  q[ca] = { at: now, ...meta }; wr(F.q, q); return c || null; }
// 汇总搜索结果：posts=[{author_id, public_metrics:{like_count,retweet_count,reply_count,quote_count}}]
export function summarize(posts) { const authors = new Set(); let eng = 0;
  for (const p of posts || []) { if (p.author_id) authors.add(p.author_id); const m = p.public_metrics || {}; eng += (m.like_count || 0) + 2 * (m.retweet_count || 0) + (m.reply_count || 0) + 2 * (m.quote_count || 0); }
  return { posts: (posts || []).length, authors: authors.size, eng }; }
// 热度子分 0..100（对数刻度：~100 个作者、~300 帖、~1 万互动 封顶）
export function heatScore(h) { if (!h) return null; const c = (x, m) => Math.min(1, Math.log10(1 + x) / Math.log10(1 + m));
  return +(100 * (0.5 * c(h.authors, 100) + 0.3 * c(h.posts, 300) + 0.2 * c(h.eng, 10000))).toFixed(1); }
export function fill(ca, posts, now = Date.now()) { ca = ca.toLowerCase(); const c = getCache(); c[ca] = { at: now, ...summarize(posts) }; c[ca].heat = heatScore(c[ca]); wr(F.cache, c);
  const q = rd(F.q, {}); delete q[ca]; wr(F.q, q); return c[ca]; }
export const pending = () => rd(F.q, {});
