#!/usr/bin/env node
// Shared source of truth for X accounts the push pipeline accepts.
// ingest_pushed_post.mjs and the dashboard both read/write this file.
// Never logs secrets. The five-account poll QUERY in x_discovery.mjs stays hardcoded and paused.
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import { readFileSync, writeFileSync, existsSync, renameSync, copyFileSync, openSync, fsyncSync, closeSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PATH = join(MEME_DIR, 'x_monitor_accounts.json');

export const MODES = Object.freeze({
  score: {
    id: 'score',
    label: '推文会评分买币',
    hint: '帖子进入先手词库，分数够了可能自动买。',
  },
  alert: {
    id: 'alert',
    label: '只观察，不自动买',
    hint: '会接收推送，但不会拿来自动买币。',
  },
  aoi_ca: {
    id: 'aoi_ca',
    label: '本人合约可自动买',
    hint: '仅适用于 @aoi_sola：她本人帖里的 BSC 合约会按先手买入线自动买一次，其他链只提醒。',
    locked: true,
  },
});

export const DEFAULT_FILTERS = Object.freeze({ replies: true, retweets: false, quotes: true });

const RESERVED = new Set('home search i settings explore intent share hashtag messages notifications compose login signup tos privacy about jobs download'.split(' '));

export const BUILTIN_ACCOUNTS = Object.freeze([
  { handle: 'cz_binance', userId: '902926941413453824', displayName: 'CZ', role: '币安创始人', mode: 'score', core: true, syncPostsLive: true, note: '推文会进入先手评分，分数够了可能自动买。' },
  { handle: 'heyibinance', userId: '1003840309166366721', displayName: '何一', role: '币安何一', mode: 'score', core: true, syncPostsLive: true, note: '推文会进入先手评分，分数够了可能自动买。' },
  { handle: 'elonmusk', userId: '44196397', displayName: '马斯克', role: '马斯克', mode: 'score', core: true, syncPostsLive: true, note: '含汉字的帖会按加密相关权重计分；分数够了可能自动买。' },
  { handle: 'binance', userId: '877807935493033984', displayName: 'Binance', role: '币安英文', mode: 'score', core: true, syncPostsLive: true, note: '推文会进入先手评分，分数够了可能自动买。' },
  { handle: 'binancezh', userId: '1451036242431262720', displayName: '币安中文', role: '币安中文', mode: 'score', core: true, syncPostsLive: true, note: '推文会进入先手评分，分数够了可能自动买。' },
  { handle: 'gangdotfun', userId: '2113163997445038080', displayName: 'GANG', role: 'GANG 官方', mode: 'alert', core: true, special: 'gang_feature_alert', syncPostsLive: true, note: '重大新功能只提醒、不自动买；普通帖不打扰。删除前请确认。' },
]);

export function accountsPath() {
  return process.env.X_MONITOR_ACCOUNTS_PATH || DEFAULT_PATH;
}

export function nowShanghai() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) + ' Asia/Shanghai';
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp.' + process.pid + '.' + Date.now();
  writeFileSync(tmp, text);
  const fd = openSync(tmp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export function normalizeHandle(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return { error: '请填写 X 账号，例如 cz_binance' };
  s = s.replace(/^@/, '');
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      if (host !== 'x.com' && host !== 'twitter.com' && host !== 'mobile.twitter.com') {
        return { error: '请填写 X 用户名，或 x.com / twitter.com 的主页链接' };
      }
      const parts = u.pathname.split('/').filter(Boolean);
      if (!parts.length) return { error: '链接里没有找到用户名' };
      s = parts[0].replace(/^@/, '');
    }
  } catch {
    return { error: '链接格式不对，请检查后再试' };
  }
  if (RESERVED.has(s.toLowerCase())) return { error: '这不是一个有效的 X 用户名' };
  if (!HANDLE_RE.test(s)) return { error: '用户名只能是 1–15 个字母、数字或下划线' };
  return { handle: s };
}

function builtinDoc() {
  return {
    version: 1,
    updatedAt: nowShanghai(),
    accounts: BUILTIN_ACCOUNTS.map((a) => sanitizeAccount(a, { allowBuiltin: true })),
  };
}

function sanitizeAccount(raw, { allowBuiltin = false } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const norm = normalizeHandle(raw.handle || raw.username || '');
  if (norm.error) return null;
  const handle = norm.handle;
  const builtin = BUILTIN_ACCOUNTS.find((a) => a.handle.toLowerCase() === handle.toLowerCase());
  let mode = String(raw.mode || '').trim();
  if (mode === 'aoi_ca' && handle.toLowerCase() !== 'aoi_sola') mode = 'score';
  if (handle.toLowerCase() === 'aoi_sola' && (mode === 'score' || !mode)) mode = 'aoi_ca';
  if (!MODES[mode]) mode = builtin?.mode || 'alert';
  const userId = raw.userId != null ? String(raw.userId).trim() : (builtin?.userId || '');
  if (userId && !/^\d{1,20}$/.test(userId)) return null;
  const filters = { ...DEFAULT_FILTERS, ...(raw.filters && typeof raw.filters === 'object' ? {
    replies: raw.filters.replies !== false,
    retweets: raw.filters.retweets === true,
    quotes: raw.filters.quotes !== false,
  } : {}) };
  const syncDefault = mode === 'alert' ? false : true;
  const syncPostsLive = raw.syncPostsLive != null ? !!raw.syncPostsLive : (builtin?.syncPostsLive ?? syncDefault);
  return {
    handle,
    userId: userId || null,
    displayName: String(raw.displayName || builtin?.displayName || handle).slice(0, 80),
    role: String(raw.role || builtin?.role || (mode === 'score' ? '先手监控' : '观察账号')).slice(0, 80),
    mode,
    core: raw.core != null ? !!raw.core : !!builtin?.core,
    special: raw.special || builtin?.special || null,
    syncPostsLive,
    filters,
    note: String(raw.note || builtin?.note || MODES[mode].hint).slice(0, 300),
    addedAt: raw.addedAt || null,
  };
}

function parseDoc(raw) {
  const doc = JSON.parse(raw);
  if (!doc || typeof doc !== 'object') throw new Error('invalid');
  const accounts = Array.isArray(doc.accounts) ? doc.accounts.map((a) => sanitizeAccount(a)).filter(Boolean) : [];
  const seen = new Set();
  const uniq = [];
  for (const a of accounts) {
    const k = a.handle.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(a);
  }
  return {
    version: 1,
    updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : nowShanghai(),
    accounts: uniq,
  };
}

export function loadDoc({ create = true } = {}) {
  const file = accountsPath();
  if (!existsSync(file)) {
    const doc = builtinDoc();
    const canCreate = create && !process.env.X_MONITOR_ACCOUNTS_PATH;
    if (canCreate) {
      try { atomicWrite(file, JSON.stringify(doc, null, 2) + '\n'); } catch {}
    }
    return { doc, source: 'builtin', error: null, path: file };
  }
  try {
    const doc = parseDoc(readFileSync(file, 'utf8'));
    return { doc, source: 'file', error: null, path: file };
  } catch (e) {
    return { doc: builtinDoc(), source: 'builtin', error: '监控名单文件读不出来，暂时显示内置的 7 个账号，没有改文件。', path: file };
  }
}

export function listAccounts() {
  return loadDoc({ create: true }).doc.accounts;
}

export function loadMonitoredMap() {
  const out = {};
  for (const a of listAccounts()) {
    if (a.userId) out[a.handle] = a.userId;
  }
  return out;
}

export function monitoredById() {
  return Object.fromEntries(Object.entries(loadMonitoredMap()).map(([h, id]) => [id, h]));
}

export function pushExtraIds(coreIds = {}) {
  const out = {};
  for (const [h, id] of Object.entries(loadMonitoredMap())) {
    if (!coreIds[h]) out[h] = id;
  }
  return out;
}

export function findAccount(handleOrId) {
  const s = String(handleOrId || '').replace(/^@/, '').trim();
  const accs = listAccounts();
  return accs.find((a) => a.handle.toLowerCase() === s.toLowerCase() || (a.userId && a.userId === s)) || null;
}

export function shouldSyncPostsLive(handleOrId) {
  const a = findAccount(handleOrId);
  if (!a) return false;
  if (a.syncPostsLive != null) return !!a.syncPostsLive;
  return a.mode !== 'alert';
}

export function publicAccount(a, extra = {}) {
  if (!a) return null;
  const mode = MODES[a.mode] || MODES.alert;
  return {
    handle: a.handle,
    userId: a.userId,
    displayName: a.displayName,
    role: a.role,
    mode: a.mode,
    modeLabel: mode.label,
    modeHint: mode.hint,
    core: !!a.core,
    special: a.special || null,
    note: a.note,
    addedAt: a.addedAt || null,
    ...extra,
  };
}

function backup(file) {
  if (!existsSync(file)) return;
  try { copyFileSync(file, file.replace(/\.json$/, '') + '.bak.json'); } catch {}
}

export function saveDoc(doc) {
  const file = accountsPath();
  const next = {
    version: 1,
    updatedAt: nowShanghai(),
    accounts: (doc.accounts || []).map((a) => sanitizeAccount(a)).filter(Boolean),
  };
  backup(file);
  atomicWrite(file, JSON.stringify(next, null, 2) + '\n');
  return next;
}

export function addLocalAccount(input) {
  const norm = typeof input === 'string' ? { handle: input } : { ...input };
  const parsed = normalizeHandle(norm.handle);
  if (parsed.error) return { ok: false, error: parsed.error };
  const handle = parsed.handle;
  if (handle.toLowerCase() === 'aoi_sola') {
    norm.mode = 'aoi_ca';
    norm.special = 'aoi_ca';
    norm.syncPostsLive = true;
    norm.displayName = norm.displayName || '蒼井そら';
    norm.role = norm.role || '苍井空';
  }
  if (handle.toLowerCase() === 'gangdotfun') {
    norm.special = 'gang_feature_alert';
    norm.syncPostsLive = norm.syncPostsLive != null ? norm.syncPostsLive : true;
    norm.mode = norm.mode || 'alert';
    norm.displayName = norm.displayName || 'GANG';
    norm.role = norm.role || 'GANG 官方';
  }
  const { doc, error } = loadDoc({ create: true });
  if (error) return { ok: false, error };
  const exists = doc.accounts.find((a) => a.handle.toLowerCase() === handle.toLowerCase() || (norm.userId && a.userId === String(norm.userId)));
  if (exists) return { ok: false, error: `已经在监控 @${exists.handle}`, code: 'already_local', account: exists };
  const acc = sanitizeAccount({
    ...norm,
    handle,
    core: false,
    addedAt: nowShanghai(),
    mode: norm.mode || 'alert',
    syncPostsLive: norm.syncPostsLive != null ? norm.syncPostsLive : (norm.mode === 'score' || norm.mode === 'aoi_ca'),
  });
  if (!acc) return { ok: false, error: '账号信息不完整，无法添加' };
  if (!acc.userId) return { ok: false, error: '还没有拿到这个账号的数字 ID，无法加入接收名单' };
  doc.accounts.push(acc);
  const saved = saveDoc(doc);
  return { ok: true, account: saved.accounts.find((a) => a.handle.toLowerCase() === handle.toLowerCase()), doc: saved };
}

export function removeLocalAccount(handle) {
  const parsed = normalizeHandle(handle);
  if (parsed.error) return { ok: false, error: parsed.error };
  const { doc, error } = loadDoc({ create: true });
  if (error) return { ok: false, error };
  const idx = doc.accounts.findIndex((a) => a.handle.toLowerCase() === parsed.handle.toLowerCase());
  if (idx < 0) return { ok: false, error: `本地名单里没有 @${parsed.handle}`, code: 'not_local' };
  const removed = doc.accounts[idx];
  doc.accounts.splice(idx, 1);
  const saved = saveDoc(doc);
  return { ok: true, account: removed, doc: saved };
}

export function upsertLocalAccount(input) {
  const parsed = normalizeHandle(input.handle);
  if (parsed.error) return { ok: false, error: parsed.error };
  const { doc, error } = loadDoc({ create: true });
  if (error) return { ok: false, error };
  const idx = doc.accounts.findIndex((a) => a.handle.toLowerCase() === parsed.handle.toLowerCase());
  if (idx >= 0) return { ok: true, account: doc.accounts[idx], doc, already: true };
  return addLocalAccount(input);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { doc, source, error } = loadDoc({ create: false });
  console.log(JSON.stringify({ source, error, updatedAt: doc.updatedAt, handles: doc.accounts.map((a) => a.handle) }, null, 2));
}
