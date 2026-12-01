#!/usr/bin/env node
// X 帖子接收（消息先手的入口）。用 TwittrAPI「账号监控」的 Pull API（GET /monitors/events）每隔几秒拉一次新帖，
// 不需要公网地址 / webhook。每条帖子存进 data/meme/push_inbox/，再交给 ingest_pushed_post.mjs 写入词库，live.mjs 自动匹配新币。
// 监控哪些账号：在 TwittrAPI 后台（或看板「X 监控账号」）添加；本机只接收 data/meme/x_monitor_accounts.json 里的账号。
// 密钥只从 .env 的 TWITTRAPI_API_KEY 读取，不打印。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import '../core/env.mjs';
import { MEME_DIR, CODE_MEME_DIR } from '../core/paths.mjs';
import { settings } from '../core/settings.mjs';

const API = (process.env.TWITTRAPI_API_BASE || 'https://api.twittrapi.com').replace(/\/$/, '');
const STATE = MEME_DIR + 'x_poll_state.json', INBOX = MEME_DIR + 'push_inbox/', STATUS = MEME_DIR + 'x_poll_status.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const st = rd(STATE, {}); if (!st.since) st.since = new Date().toISOString();   // first run: only posts from now on
const stats = { started: new Date().toISOString(), events: 0, ingested: 0, errors: 0, lastOk: null, lastErr: null };
const save = () => { fs.writeFileSync(STATE, JSON.stringify(st)); fs.writeFileSync(STATUS, JSON.stringify({ ...stats, at: new Date().toISOString(), since: st.since, keySet: !!process.env.TWITTRAPI_API_KEY })); };

function ingest(file) {
  return new Promise((res) => execFile(process.execPath, [CODE_MEME_DIR + 'ingest_pushed_post.mjs', '--file=' + file], { timeout: 60000, maxBuffer: 4 << 20 }, (e, o, se) => res({ ok: !e, out: String(o || '').slice(-400), err: String(se || e?.message || '').slice(-300) })));
}
export async function handleEvent(ev) {
  if (!ev || ev.event !== 'tweet' || !ev.tweet?.id) return false;
  const f = path.join(INBOX, `${String(ev.id).replace(/\D/g, '')}_${String(ev.tweetId || ev.tweet.id).replace(/\D/g, '')}.json`);
  if (fs.existsSync(f)) return false;
  fs.writeFileSync(f, JSON.stringify(ev));
  const r = await ingest(f); stats.ingested++;
  log('帖子', '@' + (ev.tweet.author?.username || ev.monitoredUserId), String(ev.tweet.text || '').replace(/\s+/g, ' ').slice(0, 60), r.ok ? '已入库' : '入库失败 ' + r.err);
  return true;
}

async function pollOnce() {
  const key = process.env.TWITTRAPI_API_KEY; if (!key) return 'nokey';
  for (let page = 0; page < 10; page++) {
    const u = `${API}/monitors/events?since=${encodeURIComponent(st.since)}&limit=100`;
    const r = await fetch(u, { headers: { 'X-API-KEY': key, accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (r.status === 401 || r.status === 403) throw new Error('TwittrAPI 密钥无效（401/403）');
    if (!r.ok) throw new Error('TwittrAPI ' + r.status);
    const j = await r.json();
    for (const ev of j.data || []) { stats.events++; await handleEvent(ev).catch((e) => log('处理帖子出错', e.message)); }
    if (j.nextSince) st.since = String(j.nextSince);
    save(); if (!j.hasMore) break;
  }
  return 'ok';
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  log('X 接收启动', settings().x?.provider || 'twittrapi');
  let warned = false;
  for (;;) {
    const s = settings(); const every = Math.max(1, Number(s.x?.pollSec) || 3) * 1000;
    if (s.x?.provider === 'none') { await sleep(10000); continue; }
    try { const r = await pollOnce(); if (r === 'nokey') { if (!warned) log('没有设置 TWITTRAPI_API_KEY，消息先手暂停（看板 → 设置 里填）'); warned = true; } else { warned = false; stats.lastOk = new Date().toISOString(); } }
    catch (e) { stats.errors++; stats.lastErr = String(e.message).slice(0, 200); log('拉取出错', stats.lastErr); await sleep(5000); }
    save(); await sleep(every);
  }
}
