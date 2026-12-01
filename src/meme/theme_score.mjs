// CJK / short-meme theme rules, layered on top of existing E/W/X.
// Does NOT change eGate 55, tax table, position sizing, caps, or other strategies.
// Musk posts containing CJK are weighted like elonmusk_crypto (1.0) instead of 0.
// Short posts expose the Chinese phrase plus simple aliases (niubi / 牛X / Chinese 𝕏)
// as one theme so same-name tokens cluster together; W still picks the leader
// by inflow / independent buyers / growth, not by who launched first.
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {creatorStandingEntries} from './creator_watch.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const CRYPTO = /binance|bnb|crypto|bitcoin|btc|\bcz\b|heyi|何一|blockchain|doge/i;
export const CJK_RE = /[\u4e00-\u9fff]/;
export const EMO = /我靠|卧槽|牛逼|哈哈|笑死|离谱|绝了|妈的|damn|wtf|lol|lmao|omg|!|！|🤣|😂/i;
export const FOLLOW_AUTHORS = new Set(['cz_binance', 'heyibinance']);
export const LIB_MAX_AGE_MS = 12 * 3600e3; // same 12h library window as live.mjs 
export const SHORT_POST_CHARS = 80;

// Conservative stacked bonuses. Tuned so a Musk-CJK 牛逼 leader (low-tax BNB)
// clears E=55 even with 0 likes, while a plain non-meme Musk post never enters
// the library (weight 0). Bonuses cannot promote E from below 85 into T1.
export const BONUS = {
  herdMin: 10,
  herdWindowMs: 10 * 60e3,
  herd: [[30, 8], [10, 6]],
  follow: 6,
  followWindowMs: 6 * 3600e3,
  grad: [[60, 8], [120, 6], [300, 4]],
  stackCap: 12,
  noT1Promote: 84.9,
};

// Well-known slang romanizations only — do not invent pinyin for arbitrary CJK.
const SLANG_LATIN = {
  牛逼: ['niubi', '牛x', '牛X', '牛𝕏'],
};

export const foldX = (s) => String(s || '').toLowerCase().replace(/[𝕏𝕩ｘ]/g, 'x');
export const norm = (s) => String(s || '').toLowerCase().trim();
export const hasCjk = (s) => CJK_RE.test(String(s || ''));
export const muskEligible = (text) => CRYPTO.test(text || '') || hasCjk(text);
export function authorWeight(author, text, C = {}) {
  if (author === 'elonmusk') return muskEligible(text) ? 1 : 0;
  return (C.authorWeight && C.authorWeight[author]) ?? 0.5;
}

export function slangVariants(phrase) {
  const out = new Set();
  if (!phrase) return out;
  out.add(phrase);
  out.add(foldX(phrase));
  for (const v of SLANG_LATIN[phrase] || []) {
    out.add(v);
    out.add(foldX(v));
  }
  // 牛逼 → 牛x / 牛X / 牛𝕏 (last character replaced). Skip 1-char leftovers.
  if (/^[\u4e00-\u9fff]{2,4}$/.test(phrase)) {
    const stem = phrase.slice(0, -1);
    for (const x of ['x', 'X', '𝕏']) out.add(stem + x);
  }
  return out;
}

// （2026-11-16）：纯数字关键词漏洞修复。CZ 帖子 "$62,006" 被抽出 "62"，又子串命中垃圾盘名
// "QQ群704111331会议6627046999"，strong 正则 `\$\b` 因中文 symbol 被清空而误判 → E 100 买入（坐以待币）。
// 关键词规则：含中文 → 至少 2 个汉字（或 1 汉字+字母的俚语如 牛x，不含数字）；否则必须含拉丁字母、长度 ≥3、数字不多于字母，且不是 价格/日期/数量 形态。
// 短于 3 的拉丁词只有 SHORT_KW_OK 白名单可用（目前为空：词库原本就不收 <2 字符，拉丁 <4 字符本来就是 coinc 0 相关度）。
export const SHORT_KW_OK = new Set([]);
const NUMISH = /^[$€£¥#+\-]?[\d.,:/%kmbx\-]+$/i;   // 62 / 62006 / $62,006 / 2026 / 11 / 11/16 / 3.5k / 100x
export function kwOk(k0) {
  const k = foldX(String(k0 || '').toLowerCase().trim());
  if (!k) return false;
  const cjk = (k.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjk) return cjk >= 2 || (cjk === 1 && /[a-z]/.test(k) && !/\d/.test(k));   // 牛x 这类俚语可以，单字/单字+数字不行
  if (NUMISH.test(k)) return false;
  const letters = (k.match(/[a-z]/g) || []).length, digits = (k.match(/\d/g) || []).length;
  if (!letters || digits > letters) return false;
  if (/\d{3,}/.test(k)) return false;            // 价格/年份/编号嵌在词里（btc62006、q2026）
  if (k.replace(/[^a-z0-9]/g, '').length < 3 && !SHORT_KW_OK.has(k)) return false;
  return true;
}
// QQ/电话/微信 引流类垃圾名：不参与任何关键词匹配
export function spamName(hay) {
  const h = String(hay || '');
  if (/(qq|vx|wx|微信|群|电报|telegram|tg|whatsapp|联系|客服|加v|会议)/i.test(h) && /\d{5,}/.test(h)) return true;
  const runs = h.match(/\d{7,}/g) || [];
  return runs.some((r) => !/^\d?0+$/.test(r));   // 7+ 位非整数（如 1000000 例外）
}
// 拉丁/数字关键词命中位置前后不得紧挨数字（防 "62" 命中 "6627046999"）
function latinHit(hay, k) {
  let i = hay.indexOf(k);
  while (i >= 0) {
    const b = hay[i - 1] || '', a = hay[i + k.length] || '';
    if (!/\d/.test(b) && !/\d/.test(a)) return true;
    i = hay.indexOf(k, i + 1);
  }
  return false;
}

export function stripPost(text) {
  return String(text || '').replace(/https?:\/\/\S+/g, '').replace(/@\w+/g, '');
}

export function isShortMeme(text) {
  return stripPost(text).replace(/\s+/g, ' ').trim().length <= SHORT_POST_CHARS && hasCjk(text);
}

function uniquePhrases(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/[A-Za-z][A-Za-z]+[ \t]*[Xx𝕏]/g)) out.push(m[0]);
  return out;
}

export function extractFromPost(p, {generic = new Set(), stop = new Set()} = {}) {
  const t = stripPost(p.text);
  const short = isShortMeme(p.text);
  const kws = new Set();
  for (const m of t.matchAll(/\$([A-Za-z0-9]{2,12})(?![.,]?\d)/g)) if (kwOk(m[1])) kws.add(foldX(m[1]));   // $62,006 之类价格不算
  for (const m of t.toLowerCase().matchAll(/[a-z][a-z0-9]{3,}/g)) if (!stop.has(m[0])) kws.add(m[0]);
  const cjkRuns = [];
  for (const m of t.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    cjkRuns.push(m[0]);
    for (let n = 2; n <= Math.min(4, m[0].length); n++)
      for (let i = 0; i + n <= m[0].length; i++) kws.add(m[0].slice(i, i + n));
  }
  const phrases = uniquePhrases(t);
  for (const ph of phrases) kws.add(foldX(ph.replace(/\s+/g, ' ').trim()));

  let theme = null;
  if (short && cjkRuns.length) {
    const cands = cjkRuns.filter((r) => !generic.has(r) && !generic.has(r.slice(0, 2)));
    theme = [...cands].sort((a, b) => b.length - a.length)[0] || null;
  }
  const aliases = new Set();
  if (theme) {
    for (const v of slangVariants(theme)) aliases.add(foldX(v));
    for (const ph of phrases) aliases.add(foldX(ph.replace(/\s+/g, ' ').trim()));
    for (const a of aliases) kws.add(a);
  }
  return {kws, theme, aliases, short};
}

export function buildLib(posts, {generic = new Set(), stop = new Set(), now = Date.now(), C = {}, maxAgeMs = LIB_MAX_AGE_MS, aliases = null} = {}) {
  const out = [];
  for (const p of posts || []) {
    if (!p || !p.text) continue;
    if (now - Date.parse(p.created_at) > maxAgeMs) continue;
    const w = authorWeight(p.author, p.text, C);
    if (!w) continue;
    const {kws, theme} = extractFromPost(p, {generic, stop});
    for (const k of kws) {
      if (!k || k.length < 2 || generic.has(k) || !kwOk(k)) continue;
      out.push({kw: k, post: p, w, theme: null});
    }
    // optional zh/en aliases (aliases(p) -> Map alias->source). Same weight, scored by the same formula.
    if (typeof aliases === 'function') {
      let am = null; try { am = aliases(p); } catch {}
      for (const [a0, src] of am || []) {
        const a = foldX(String(a0).toLowerCase().trim());
        if (!a || a.length < 2 || generic.has(a) || stop.has(a) || kws.has(a) || !kwOk(a)) continue;
        if (!CJK_RE.test(a) && a.length < 4) continue;
        out.push({kw: a, post: p, w, theme: null, alias: true, aliasOf: src});
      }
    }
    // Attach theme to aliases only (not to unrelated latin words like a lone "is").
    if (theme) {
      const aliases = new Set([...slangVariants(theme)].map(foldX));
      for (const ph of uniquePhrases(stripPost(p.text))) aliases.add(foldX(ph.replace(/\s+/g, ' ').trim()));
      for (const e of out) {
        if (e.post === p && aliases.has(foldX(e.kw))) e.theme = theme;
      }
    }
  }
  out.push(...creatorStandingEntries({ now, foldX, kwOk, authorWeight, C }));
  return out;
}

export function hayOf(t) {
  return foldX(norm(t.name) + ' ' + norm(t.symbol));
}

export function matchEntries(lib, t) {
  const hay = hayOf(t);
  if (spamName(hay)) return [];   // 
  const words = new Set(hay.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean));
  return (lib || []).filter((e) => {
    const k = foldX(e.kw);
    if (k.length < 2 || !kwOk(k)) return false;
    return CJK_RE.test(k) ? hay.includes(k) : words.has(k) || latinHit(hay, k);
  });
}

export function refIds(p) {
  const ids = [];
  if (p?.reply_to) ids.push(String(p.reply_to));
  if (p?.replyTo?.tweetId) ids.push(String(p.replyTo.tweetId));
  if (p?.quoted_id) ids.push(String(p.quoted_id));
  if (p?.quoted?.id) ids.push(String(p.quoted.id));
  if (p?.in_reply_to_status_id) ids.push(String(p.in_reply_to_status_id));
  for (const r of p?.referenced_tweets || []) {
    if (r && (r.type === 'replied_to' || r.type === 'quoted') && r.id) ids.push(String(r.id));
  }
  return ids;
}

export function followUpFor(source, posts, now = Date.now()) {
  if (!source?.id) return null;
  const t0 = Date.parse(source.created_at || source.postAt);
  if (!Number.isFinite(t0)) return null;
  for (const p of posts || []) {
    if (!FOLLOW_AUTHORS.has(p.author)) continue;
    const at = Date.parse(p.created_at);
    if (!Number.isFinite(at)) continue;
    const dt = at - t0;
    if (!(dt > 0 && dt <= BONUS.followWindowMs)) continue;
    if (at > now + 1000) continue;
    if (refIds(p).includes(String(source.id))) return {by: p.author, id: p.id, at: p.created_at};
  }
  return null;
}

export function herdBonus(n) {
  const v = Number(n) || 0;
  for (const [min, pts] of BONUS.herd) if (v >= min) return pts;
  return 0;
}
export function followBonus(ok) { return ok ? BONUS.follow : 0; }
export function gradBonus(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return 0;
  const s = Number(sec);
  if (s < 0) return 0;
  for (const [lim, pts] of BONUS.grad) if (s <= lim) return pts;
  return 0;
}
export function stackBonuses({herdN = 0, followUp = false, themeFastestGradSec = null} = {}) {
  const parts = {herd: herdBonus(herdN), follow: followBonus(!!followUp), grad: gradBonus(themeFastestGradSec)};
  const raw = parts.herd + parts.follow + parts.grad;
  return {...parts, raw, applied: Math.min(BONUS.stackCap, raw)};
}
export function applyEBonuses(baseE, extras = {}) {
  const b = stackBonuses(extras);
  let E = Number(baseE) + b.applied;
  // New bonuses must not by themselves promote a name into T1 (85+ / 0.15 BNB).
  if (baseE < 85) E = Math.min(BONUS.noT1Promote, E);
  E = Math.max(0, Math.min(100, E));
  return {E: +E.toFixed(1), bonuses: b};
}

// meme 强度封顶（原规则：mi<0.3→49；mi<0.5→69；mi<0.7 或 relv<0.8→84）。strong 只免除 84 这一档。
export function miCap(mi, relv, strong = false) {
  const m = Number(mi) || 0, r = Number(relv) || 0;
  if (m < 0.3) return 49;
  if (m < 0.5) return 69;
  if (!(m >= 0.7 && r >= 0.8) && !strong) return 84;
  return 100;
}

export function brev(n, s) {
  let b = 0;
  for (const t0 of [n || '', s || '']) {
    const t = t0.trim();
    const cn = (t.match(/[\u4e00-\u9fff]/g) || []).length;
    const w = t.split(/\s+/).filter(Boolean).length;
    b = Math.max(b, (cn >= 2 && cn <= 4 && cn === t.length) || (cn === 0 && w === 1 && t.length <= 10) ? 5 : cn <= 6 && w <= 2 ? 3 : 1);
  }
  return b;
}

const DEFAULT_COINC = new Set('security usdt wolf help money nothing good november check 发现 covered first not fiat binance bnb'.split(' '));

export function scoreRaw(t, {lib, J = {}, buyers = 0, now = Date.now(), allPosts = null, C = {}, coinc = DEFAULT_COINC} = {}) {
  const hits = matchEntries(lib, t);
  if (!hits.length) return null;
  const best = hits.sort((a, b) => b.w * b.kw.length - a.w * a.kw.length || new Date(b.post.created_at) - new Date(a.post.created_at))[0];
  const kw = best.kw, p = best.post, cn = CJK_RE.test(kw);
  const coincHit = coinc.has(kw) || (cn ? kw.length < 2 : kw.length < 4);
  const relv = Math.min(1, kw.length / (cn ? 2 : Math.max(4, norm(t.symbol).length))) * best.w;
  const direct = ['cz_binance', 'heyibinance'].includes(p.author) && !p.reply ? 5 : ['cz_binance', 'heyibinance'].includes(p.author) ? 4 : 3;
  let [re, em, sr] = J[kw] || [null, null, direct]; const bv = brev(t.name, t.symbol); let src = 'judged';
  if (re == null) {
    src = 'heuristic';
    const whole = [norm(t.name), norm(t.symbol), foldX(norm(t.name)), foldX(norm(t.symbol))].includes(foldX(kw));
    re = whole && bv === 5 ? 2.5 : whole ? 1.5 : 0.5;
    em = EMO.test(kw) || EMO.test(t.name || '') ? 3 : 0;
  }
  if (coincHit) { re = 0; em = 0; }
  const mi = (0.45 * re + 0.3 * em + 0.1 * bv + 0.15 * sr) / 5;
  const ageMin = (now - new Date(p.created_at)) / 60000;
  const rec = ageMin < 0 ? 0 : Math.max(0, 1 - ageMin / 720);
  const heat = Math.min(1, Math.log10(1 + (p.likes || 0)) / 4);
  const mcapPts = t._mcap == null ? 0.5 : t._mcap < 200e3 ? 1 : t._mcap < 600e3 ? 0.7 : t._mcap < 1e6 ? 0.4 : 0;
  const early = Math.min(1, buyers / 30);
  const d = {meme: 40 * mi, rel: 25 * (coincHit ? 0 : relv), mcap: 10 * mcapPts, rec: 10 * rec, heat: 10 * heat, early: 5 * early};
  const tx = /tax(\d+)\/(\d+)/.exec(t.mode || ''); const taxBps = tx ? Math.max(+tx[1], +tx[2]) : 0;
  const taxPen = taxBps > 500 ? Math.min(15, (taxBps - 500) / 100 * 2) : 0;
  const hay = hayOf(t);
  const cnPol = (C.politics?.cnWords || []).some((w) => hay.includes(w));
  const pol = (C.politics?.words || []).some((w) => hay.includes(w));
  let s = Object.values(d).reduce((a, b) => a + b, 0) - taxPen - (cnPol ? 40 : pol ? 15 : 0);
  // strong 只认 CZ/何一 帖子里明确写出 $SYMBOL，且 symbol（去符号后）≥2、含字母、就是本次命中的词。
  // 旧版 symbol 为中文时被清成空串，正则变成 `\$\b`，任何 "$62" 都算 strong。
  const symA = norm(t.symbol).replace(/[^a-z0-9]/g, '');
  const strong = ['cz_binance', 'heyibinance'].includes(p.author) && symA.length >= 2 && /[a-z]/.test(symA) && foldX(kw) === foldX(symA)
    && new RegExp('\\$' + symA + '(?![a-z0-9])', 'i').test(p.text);
  if (strong) s = 100;
  s = Math.min(s, miCap(mi, relv, strong));   // 封顶在 strong 之后，任何路径都不能绕过
  if (cnPol) s = 0;
  s = Math.round(Math.max(0, Math.min(100, s)) * 10) / 10;
  const posts = allPosts || [...new Set(hits.map((h) => h.post))];
  const follow = followUpFor(p, posts, now);
  return {
    score: s, kw: best.theme || kw, matchKw: kw, theme: best.theme || null, ...(best.alias ? {alias: true, aliasOf: best.aliasOf} : {}),
    by: p.author, postId: p.id, postAt: p.created_at, post: (p.text || '').slice(0, 80),
    mi: +mi.toFixed(2), relv: +relv.toFixed(2), judge: src, coinc: coincHit,
    parts: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, +v.toFixed(1)])),
    taxPen, strong, muskCjk: p.author === 'elonmusk' && hasCjk(p.text),
    followUp: !!follow, follow,
  };
}

export function toPostsLiveRecord(simple, {byId = {}} = {}) {
  const authorId = simple.author?.id || simple.author_id;
  const username = simple.author?.username || byId[authorId] || simple.author || null;
  const refs = [];
  if (simple.replyTo?.tweetId) refs.push({type: 'replied_to', id: String(simple.replyTo.tweetId)});
  if (simple.quoted?.id && !simple.quoted.unavailable) refs.push({type: 'quoted', id: String(simple.quoted.id)});
  for (const r of simple.referenced_tweets || []) {
    if (r?.id && (r.type === 'replied_to' || r.type === 'quoted') && !refs.some((x) => x.id === String(r.id) && x.type === r.type))
      refs.push({type: r.type, id: String(r.id)});
  }
  return {
    id: String(simple.id),
    author: username,
    author_id: authorId ? String(authorId) : null,
    created_at: new Date(simple.createdAt || simple.created_at).toISOString(),
    text: typeof simple.text === 'string' ? simple.text : '',
    likes: Number.isFinite(simple.counts?.likes) ? simple.counts.likes : (simple.likes || 0),
    reply_to: simple.replyTo?.tweetId ? String(simple.replyTo.tweetId) : (simple.reply_to || null),
    quoted_id: simple.quoted?.id && !simple.quoted.unavailable ? String(simple.quoted.id) : (simple.quoted_id || null),
    referenced_tweets: refs.length ? refs : undefined,
  };
}

export function mergePostsLive(existing, rec, {now = Date.now(), keepMs = 14 * 3600e3} = {}) {
  const map = new Map((existing || []).filter((p) => p?.id).map((p) => [String(p.id), p]));
  const prev = map.get(String(rec.id)) || {};
  map.set(String(rec.id), {
    ...prev,
    ...rec,
    referenced_tweets: rec.referenced_tweets || prev.referenced_tweets,
    reply_to: rec.reply_to || prev.reply_to || null,
    quoted_id: rec.quoted_id || prev.quoted_id || null,
  });
  return [...map.values()]
    .filter((p) => Number.isFinite(Date.parse(p.created_at)) && now - Date.parse(p.created_at) <= keepMs)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

export function noteFollowUpRescore(row, file = path.join(MEME_DIR, 'old_event_experiment', 'followup_queue.jsonl')) {
  // Flag only: old-event experiment has no buy executor (trade_policy_approved=false).
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.appendFileSync(file, JSON.stringify({
      schema_version: 1,
      kind: 'cz_heyi_followup_old_token_rescore',
      trade_policy_approved: false,
      ...row,
      note: 'Allow the theme leader to be re-scored under existing old-event (老币升温) rules. This queue does not buy.',
    }) + '\n');
  } catch {}
}
