#!/usr/bin/env node
// TwittrAPI monitor list client. Never prints or returns the API key.
import '../core/env.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_API = 'https://api.twittrapi.com';
const DEFAULT_FILTERS = { replies: true, retweets: false, quotes: true };

function apiBase() {
  return (process.env.TWITTRAPI_API_BASE || DEFAULT_API).replace(/\/$/, '');
}

function readKey() {   // only from the environment (.env is loaded by core/env.mjs)
  const env = process.env.TWITTRAPI_API_KEY || process.env.TWITTRAPI_KEY;
  return env && String(env).trim() ? String(env).trim() : null;
}

export function hasApiKey() { return !!readKey(); }

function friendlyError(status, json) {
  const err = typeof json?.error === 'string' ? json.error : '';
  const blob = JSON.stringify(json || {});
  if (status === 401 || status === 403) return '推送服务认证失败，请检查接口密钥是否有效。';
  if (status === 402 || err === 'payment_required' || /limit|402/i.test(blob)) return '推送服务名额已满，或需要续费，这次没有改名单。';
  if (status === 404) return '找不到这个 X 账号，请检查用户名。';
  if (status === 422 || /protected/i.test(blob)) return '这个账号可能是锁推的，无法监控。';
  if (status === 0 || status >= 500) return '连接推送服务失败，请稍后再试。';
  return '推送服务返回了错误，名单没有改。';
}

function planInfo(p) {
  if (!p || typeof p !== 'object') return null;
  const latency = p.latencyClass || p.class || null;
  const latencyLabel = latency === 'realtime' || latency === 'real-time' ? '约 1 秒推送'
    : latency === 'fast' ? '约 5 秒推送'
    : latency === 'standard' ? '约 60 秒推送'
    : null;
  const max = p.maxAccounts ?? p.accounts ?? null;
  const used = p.usedAccounts ?? p.used ?? null;
  return {
    maxAccounts: Number.isFinite(Number(max)) ? Number(max) : null,
    usedAccounts: Number.isFinite(Number(used)) ? Number(used) : null,
    latencyClass: latency,
    latencyLabel,
    status: p.status || null,
  };
}

function accountRow(a) {
  if (!a) return null;
  const username = a.username || a.handle || null;
  if (!username) return null;
  return {
    handle: String(username).replace(/^@/, ''),
    userId: a.userId || a.id || null,
    state: a.state || a.status || null,
    stage: a.stage || null,
    filters: a.filters || null,
    latencyClass: a.latencyClass || null,
    subscribedAt: a.subscribedAt || null,
    monitoringSince: a.monitoringSince || null,
  };
}

async function call(method, path, body) {
  const key = readKey();
  if (!key) return { status: 0, json: null, noKey: true };
  let r;
  try {
    r = await fetch(apiBase() + path, {
      method,
      headers: { 'X-API-KEY': key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    return { status: 0, json: null };
  }
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: r.status, json };
}

export async function listRemote() {
  if (!hasApiKey()) {
    return { ok: false, code: 'need_api_key', error: '还不能核对推送服务上的名单（未配置接口密钥）。本地名单仍可查看。', accounts: [], plan: null };
  }
  const res = await call('GET', '/monitors/accounts');
  if (res.status !== 200) {
    return { ok: false, code: 'list_failed', error: friendlyError(res.status, res.json), accounts: [], plan: planInfo(res.json?.plan || res.json) };
  }
  const accounts = res.json?.data || res.json?.accounts || [];
  const rows = Array.isArray(accounts) ? accounts.map(accountRow).filter(Boolean) : [];
  return { ok: true, accounts: rows, plan: planInfo(res.json?.plan || res.json) };
}

export async function addRemote(handle, { userId = null, filters = DEFAULT_FILTERS } = {}) {
  if (!hasApiKey()) {
    return { ok: false, code: 'need_api_key', error: '还不能同步到推送服务（未配置接口密钥）。为避免两边名单不一致，这次没有改本地名单。' };
  }
  const listed = await listRemote();
  if (!listed.ok) return { ok: false, code: listed.code, error: listed.error, plan: listed.plan };
  const already = listed.accounts.find((a) => a.handle.toLowerCase() === handle.toLowerCase() || (userId && a.userId === String(userId)));
  if (!already) {
    const used = listed.plan?.usedAccounts;
    const max = listed.plan?.maxAccounts;
    if (Number.isFinite(used) && Number.isFinite(max) && used >= max) {
      return { ok: false, code: 'payment_or_limit', error: '推送服务名额已满，这次没有添加，也没有改本地名单。', plan: listed.plan };
    }
    const body = userId ? { userIds: [String(userId)] } : { usernames: [handle] };
    const added = await call('POST', '/monitors/accounts', body);
    if (added.status === 402 || added.json?.error === 'payment_required' || /limit|402/i.test(JSON.stringify(added.json || {}))) {
      return { ok: false, code: 'payment_or_limit', error: friendlyError(402, added.json), plan: planInfo(added.json?.plan) || listed.plan };
    }
    const item = Array.isArray(added.json?.data) ? added.json.data[0] : added.json?.data || added.json;
    if (item?.error || (added.status >= 400 && added.status !== 201)) {
      return { ok: false, code: 'add_failed', error: friendlyError(added.status, item || added.json), plan: planInfo(added.json?.plan) || listed.plan };
    }
    const username = item?.username || handle;
    const id = item?.userId || userId || null;
    const patch = await call('PATCH', `/monitors/accounts/${encodeURIComponent(username)}`, { filters });
    return {
      ok: true,
      already: false,
      handle: username,
      userId: id,
      filters: patch.json?.data?.filters || patch.json?.filters || filters,
      plan: planInfo(patch.json?.plan) || planInfo(added.json?.plan) || listed.plan,
    };
  }
  const patch = await call('PATCH', `/monitors/accounts/${encodeURIComponent(already.handle)}`, { filters });
  return {
    ok: true,
    already: true,
    handle: already.handle,
    userId: already.userId || userId || null,
    filters: patch.json?.data?.filters || patch.json?.filters || already.filters || filters,
    plan: planInfo(patch.json?.plan) || listed.plan,
  };
}

export async function removeRemote(handle) {
  if (!hasApiKey()) {
    return { ok: false, code: 'need_api_key', error: '还不能同步到推送服务（未配置接口密钥）。为避免两边名单不一致，这次没有改本地名单。' };
  }
  const listed = await listRemote();
  if (!listed.ok) return { ok: false, code: listed.code, error: listed.error, plan: listed.plan };
  const already = listed.accounts.find((a) => a.handle.toLowerCase() === handle.toLowerCase());
  if (!already) return { ok: true, alreadyGone: true, handle, plan: listed.plan };
  const res = await call('DELETE', `/monitors/accounts/${encodeURIComponent(already.handle)}`);
  if (res.status === 404) return { ok: true, alreadyGone: true, handle: already.handle, plan: listed.plan };
  if (res.status >= 400) return { ok: false, code: 'remove_failed', error: friendlyError(res.status, res.json), plan: planInfo(res.json?.plan) || listed.plan };
  return { ok: true, handle: already.handle, userId: already.userId, plan: planInfo(res.json?.plan) || listed.plan };
}

export function remoteStatusLabel(row) {
  if (!row) return { text: '推送服务上没有', kind: 'warn' };
  const stage = row.stage || '';
  const state = row.state || '';
  if (state === 'failed' || stage === 'failed') return { text: '推送接入失败', kind: 'bad' };
  if (state === 'pending' || ['queued', 'retrying', 'starting'].includes(stage)) return { text: '正在接入推送', kind: 'warn' };
  if (state === 'active' || stage === 'monitoring') return { text: '即时推送中', kind: 'ok' };
  if (state) return { text: '推送状态：' + state, kind: '' };
  return { text: '已在推送名单', kind: 'ok' };
}
