// 大号帖子关键词自动补中英别名。
// 例：何一 "Binance will remain standing" → 屹立不倒 / 依然屹立 / 不倒，让中文同名币在内盘就能被打分。
// 只在 live 建词库时派生，不写进 posts_live（推断词不入帖子库）。
// 来源 1：kw_aliases.json 词典（英→中；中文帖反向得到英文别名），确定性、无 LLM。
// 来源 2：post_aliases.json {postId: {aliases:[...], at, by}}，由推送例程用 ingest_pushed_post.mjs --aliases= 写入（AI 给的中文译名/社区叫法）。
// 别名条目和原词一样打分（同一 E 公式），记录 alias / aliasOf 以便日志区分。
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const DIR = path.dirname(fileURLToPath(import.meta.url));
export const DICT_FILE = path.join(MEME_DIR, 'kw_aliases.json');
export const POST_ALIAS_FILE = path.join(MEME_DIR, 'post_aliases.json');
const CJK = /[\u4e00-\u9fff]/;
let cache = {mt: -1, en: [], zh: []};
function loadDict(file = DICT_FILE) {
  let mt = 0; try { mt = fs.statSync(file).mtimeMs; } catch { return cache; }
  if (mt === cache.mt && file === cache.file) return cache;
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8')).en2zh || {};
    const en = [], zh = new Map();
    for (const [k0, vs] of Object.entries(d)) {
      const k = String(k0).toLowerCase().trim(); if (!k) continue;
      const v = (vs || []).map((x) => String(x).trim()).filter((x) => x.length >= 2);
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
      en.push({k, re: new RegExp(`(^|[^a-z0-9])${esc}(?=$|[^a-z0-9])`, 'i'), v});
      for (const z of v) if (CJK.test(z)) { if (!zh.has(z)) zh.set(z, new Set()); zh.get(z).add(k); }
    }
    cache = {mt, file, en, zh: [...zh.entries()].map(([z, ks]) => ({z, ks: [...ks]}))};
  } catch {}
  return cache;
}
export function loadPostAliases(file = POST_ALIAS_FILE) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; } }
const strip = (t) => String(t || '').replace(/https?:\/\/\S+/g, '').replace(/@\w+/g, '');
// returns Map alias -> source (dict key or 'post')
export function aliasesFor(p, {dictFile = DICT_FILE, postAliases = null} = {}) {
  const out = new Map(); const text = strip(p?.text); const low = text.toLowerCase();
  const D = loadDict(dictFile);
  for (const e of D.en) if (e.re.test(low)) for (const z of e.v) if (!out.has(z)) out.set(z, e.k);
  for (const {z, ks} of D.zh) if (text.includes(z)) for (const k of ks) if (!out.has(k)) out.set(k, z);
  const pa = postAliases?.[p?.id]; const extra = Array.isArray(pa) ? pa : pa?.aliases;
  for (const a of [...(extra || []), ...(Array.isArray(p?.aliases) ? p.aliases : [])]) { const s = String(a || '').trim(); if (s.length >= 2 && s.length <= 24) out.set(s.toLowerCase(), 'post'); }
  return out;
}
