#!/usr/bin/env node
// 看板 + 进程管家（一个进程搞定）：
//  * 网页：首次打开是新手引导（设看板密码 → 填接口密钥 → 连钱包 → 选策略和额度 → 默认模拟盘启动）。
//  * 管家：启动并看住 detect（新币扫描）、live（评分买卖）、fastgrad（AI 复评）、xpoll（X 帖子接收）、kol（聪明钱参考），
//    退出 5 秒后自动拉起。模拟盘时 live 带 --dry，永远不会签名或发送交易。
// 默认只监听 127.0.0.1（只有这台电脑能打开）。所有密钥只写本机 .env（权限 600），接口永远不返回密钥本身。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import '../src/core/env.mjs';
import { writeEnv } from '../src/core/env.mjs';
import { REPO_DIR, DATA_DIR, MEME_DIR, LOG_DIR, ensureData } from '../src/core/paths.mjs';
import { settings, saveSettings, DEFAULTS } from '../src/core/settings.mjs';
import { createLocalWallet, hasLocalWallet, checkLocalPassword, walletAddress, walletType, PAPER_ADDRESS } from '../src/core/wallet.mjs';
import * as XM from '../src/meme/x_monitor_accounts.mjs';
import * as TM from '../src/meme/twittrapi_monitors.mjs';
import { GANG_DIR } from '../src/unified/loader.mjs';

ensureData();
const PORT = Number(process.env.DASHBOARD_PORT || 8787), HOST = process.env.DASHBOARD_HOST || '127.0.0.1';
const PUB = path.join(REPO_DIR, 'dashboard', 'public');
const AUTH = path.join(DATA_DIR, 'auth.json');
const KILL = path.join(DATA_DIR, 'KILL');
const NO_SUPERVISE = process.argv.includes('--no-supervise');
const log = (...a) => console.log(new Date().toISOString(), ...a);
const rdJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const tailL = (f, n = 30) => { try { const st = fs.statSync(f); const sz = Math.min(st.size, 512 * 1024); const b = Buffer.alloc(sz); const fd = fs.openSync(f, 'r'); fs.readSync(fd, b, 0, sz, st.size - sz); fs.closeSync(fd); return b.toString().split('\n').filter(Boolean).slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const tailText = (f, n = 60) => { try { const st = fs.statSync(f); const sz = Math.min(st.size, 64 * 1024); const b = Buffer.alloc(sz); const fd = fs.openSync(f, 'r'); fs.readSync(fd, b, 0, sz, st.size - sz); fs.closeSync(fd); return b.toString().split('\n').slice(-n).join('\n'); } catch { return ''; } };

// ---------------- password / sessions ----------------
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 64).toString('hex');
const hasPassword = () => !!rdJ(AUTH, null)?.hash;
function setPassword(pw) { const salt = crypto.randomBytes(16).toString('hex'); fs.writeFileSync(AUTH, JSON.stringify({ salt, hash: hashPw(pw, salt), at: new Date().toISOString() }), { mode: 0o600 }); }
function checkPw(pw) { const a = rdJ(AUTH, null); if (!a?.hash) return false; const h = Buffer.from(hashPw(pw, a.salt), 'hex'); const e = Buffer.from(a.hash, 'hex'); return h.length === e.length && crypto.timingSafeEqual(h, e); }
const sessions = new Map(); const SESSION_MS = 7 * 24 * 3600e3;
const newSession = () => { const t = crypto.randomBytes(32).toString('hex'); sessions.set(t, Date.now() + SESSION_MS); return t; };
const cookieOf = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]));
const authed = (req) => { const t = cookieOf(req).mat_session; const exp = t && sessions.get(t); if (!exp) return false; if (exp < Date.now()) { sessions.delete(t); return false; } return true; };
const fails = new Map();
const rateLimited = (ip) => { const f = fails.get(ip) || { n: 0, at: 0 }; if (Date.now() - f.at > 15 * 60e3) { f.n = 0; f.at = Date.now(); } return f.n >= 10; };
const noteFail = (ip) => { const f = fails.get(ip) || { n: 0, at: Date.now() }; f.n++; fails.set(ip, f); };

// ---------------- supervisor ----------------
const PROCS = {
  detect:   { label: '新币扫描', args: () => ['src/meme/detect.mjs'] },
  live:     { label: '评分与买卖', args: () => ['src/meme/live.mjs', ...(isPaperRun() ? ['--dry'] : [])], env: () => (isPaperRun() ? { DRY_IGNORE_BAL: '1' } : {}) },
  fastgrad: { label: '热门币 AI 复评', args: () => ['src/meme/fastgrad_ai_review.mjs', '--live'] },
  xpoll:    { label: 'X 帖子接收', args: () => ['src/x/x_poll.mjs'] },
  kol:      { label: '聪明钱参考', args: () => ['src/meme/kol_watch.mjs'] },
  // GANG watchers: only run when switched on; simulation / alert-only (--dry + forced paper wallet) unless real mode AND GANG 自动交易.
  gangwatch:  { label: 'GANG 内盘进度', gang: 'gangWatch',   args: () => ['src/watch_gang.mjs', ...gangDry()], env: () => gangEnv() },
  gangfair:   { label: 'GANG 打新',     gang: 'gangFair',    args: () => ['src/gang_fair.mjs', ...gangDry()], env: () => gangEnv() },
  gangnew:    { label: 'GANG 持续打新', gang: 'gangNewmode', args: () => ['src/gang_newmode.mjs', ...gangDry()], env: () => gangEnv() },
  gangnewpad: { label: 'GANG 新模式提醒', gang: 'gangNewpad', args: () => ['src/gang_newpad.mjs'], env: () => ({ WALLET_FORCE_PAPER: '1' }) },
  // 先手 V2 (read-only scoring monitor + take-profit/stop-loss watcher). Buys happen only via v2_review.mjs -> v2_autobuy.mjs.
  v2monitor: { label: '先手 V2 监控', v2: true, args: () => ['src/meme/v2_monitor.mjs'] },
  v2tp:      { label: '先手 V2 止盈止损', v2: true, args: () => ['src/meme/v2_tp_watch.mjs'] },
};
const gangSimRun = () => isPaperRun() || !settings().gang?.autoTrade;
const gangDry = () => (gangSimRun() ? ['--dry'] : []);
const gangEnv = () => (gangSimRun() ? { WALLET_FORCE_PAPER: '1', PAPER_BALANCE_BNB: '1' } : {});
const wantProc = (n) => (!PROCS[n].gang || !!settings().strategies?.[PROCS[n].gang]) && (!PROCS[n].v2 || settings().strategies?.xianshouV2 !== false);
const isPaperRun = () => { const s = settings(); if (s.mode !== 'real') return true; if (s.wallet?.type === 'local') return !hasLocalWallet() || !walletPassword; if (s.wallet?.type === 'binance') return !s.wallet?.address; return true; };
let walletPassword = process.env.WALLET_PASSWORD || null;
const kids = {};
function startProc(name) {
  const def = PROCS[name]; if (!def) return; const k = kids[name] ||= { name, restarts: 0, wanted: true };
  k.wanted = true; k.manual = false; if (k.child) return;
  const out = fs.openSync(path.join(LOG_DIR, name + '.log'), 'a');
  const env = { ...process.env, ...(def.env ? def.env() : {}), ...(walletPassword ? { WALLET_PASSWORD: walletPassword } : {}) };
  const child = spawn(process.execPath, def.args(), { cwd: REPO_DIR, env, stdio: ['ignore', out, out] });
  k.child = child; k.startedAt = Date.now(); k.paper = name === 'live' ? isPaperRun() : PROCS[name].gang ? gangSimRun() : undefined;
  child.on('exit', (code, sig) => { fs.closeSync(out); k.child = null; k.lastExit = { code, sig, at: new Date().toISOString() };
    if (k.wanted && !shuttingDown) { k.restarts++; setTimeout(() => k.wanted && startProc(name), 5000); } });
}
function stopProc(name) { const k = kids[name]; if (!k) return; k.wanted = false; if (k.child) k.child.kill('SIGTERM'); }
function restartProc(name) { const k = kids[name]; if (k?.child) { k.wanted = true; k.child.once('exit', () => setTimeout(() => startProc(name), 300)); k.child.kill('SIGTERM'); } else startProc(name); }
let shuttingDown = false;
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { shuttingDown = true; for (const n of Object.keys(kids)) stopProc(n); setTimeout(() => process.exit(0), 800); });
function startAll() { if (NO_SUPERVISE) return; if (!settings().setupDone) return; for (const n of Object.keys(PROCS)) if (wantProc(n)) startProc(n); }
// keep GANG watchers in line with the switches / simulation state (checked every 5 s)
setInterval(() => { if (NO_SUPERVISE || shuttingDown || !settings().setupDone) return; for (const n of Object.keys(PROCS)) { if (!PROCS[n].gang && !PROCS[n].v2) continue; const k = kids[n]; const want = wantProc(n); if (k?.manual) continue;
  if (want && !k?.child && !(k && k.wanted && k.lastExit)) startProc(n); else if (!want && k?.child) stopProc(n); else if (want && k?.child && PROCS[n].gang && k.paper !== gangSimRun()) restartProc(n); } }, 5000);

// ---------------- helpers ----------------
const json = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((resolve, reject) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) { reject(new Error('too big')); req.destroy(); } }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(new Error('bad json')); } }); });
const keyState = () => ({ twittrapi: !!process.env.TWITTRAPI_API_KEY, openai: !!process.env.OPENAI_API_KEY, privateRpc: !!process.env.BSC_RPC_PRIVATE, walletPasswordSaved: !!process.env.WALLET_PASSWORD });
async function bnbBalance(addr) {
  for (const u of ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org']) { try { const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [addr, 'latest'] }), signal: AbortSignal.timeout(6000) }); const j = await r.json(); if (j.result) return Number(BigInt(j.result)) / 1e18; } catch {} }
  return null;
}
function publicSettings() { const s = settings(); return { ...s, wallet: { ...s.wallet, address: s.wallet?.type === 'none' ? null : walletAddress(), hasLocal: hasLocalWallet(), unlocked: !!walletPassword }, keys: keyState(), defaults: DEFAULTS }; }

async function testTwittr() {
  const key = process.env.TWITTRAPI_API_KEY; if (!key) return { ok: false, msg: '还没填 TwittrAPI 密钥' };
  try { const r = await fetch('https://api.twittrapi.com/monitors', { headers: { 'X-API-KEY': key }, signal: AbortSignal.timeout(10000) }); const j = await r.json().catch(() => ({}));
    if (r.status === 401 || r.status === 403) return { ok: false, msg: '密钥无效' };
    if (!r.ok) return { ok: false, msg: `TwittrAPI 返回 ${r.status}（可能还没在后台开通 Monitors 套餐，免费版可监控 1 个账号）` };
    return { ok: true, msg: '连接成功', plan: j?.plan || j?.data?.plan || null }; } catch (e) { return { ok: false, msg: '连接失败：' + e.message }; }
}
async function testOpenAI() {
  const key = process.env.OPENAI_API_KEY; if (!key) return { ok: false, msg: '没填（可选：不填时热门币只用程序核验）' };
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  try { const r = await fetch(base + '/models', { headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(10000) }); if (r.status === 401) return { ok: false, msg: '密钥无效' }; if (!r.ok) return { ok: false, msg: 'AI 接口返回 ' + r.status }; return { ok: true, msg: '连接成功' }; } catch (e) { return { ok: false, msg: '连接失败：' + e.message }; }
}

function gangFeed() {
  const sim = gangSimRun(); const sfx = sim ? '.dry' : '';
  const rows = [
    ...tailL(GANG_DIR + `alerts${sfx}.jsonl`, 15).map((r) => ({ src: '内盘进度', ...r })),
    ...tailL(GANG_DIR + `trades${sfx}.jsonl`, 15).map((r) => ({ src: '交易', ...r })),
    ...tailL(GANG_DIR + 'gang_newmode_alerts.jsonl', 10).map((r) => ({ src: '持续打新', ...r })),
    ...tailL(GANG_DIR + 'newpad_alerts.jsonl', 10).map((r) => ({ src: '新模式', ...r })),
  ].sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || ''))).slice(0, 25)
   .map((r) => ({ ts: r.ts, src: r.src, type: r.type || r.event || null, symbol: r.symbol || null, token: r.token || null, level: r.level ?? null, msg: r.msg || r.reason || r.error || null }));
  return { sim, enabled: Object.fromEntries(Object.entries(PROCS).filter(([, d]) => d.gang).map(([n, d]) => [n, !!settings().strategies?.[d.gang]])), rows };
}
function statusPayload() {
  const s = settings();
  const procs = Object.fromEntries(Object.entries(PROCS).map(([n, d]) => { const k = kids[n]; return [n, { label: d.label, running: !!k?.child, restarts: k?.restarts || 0, since: k?.startedAt ? new Date(k.startedAt).toISOString() : null, lastExit: k?.lastExit || null, paper: k?.paper }]; }));
  const live = rdJ(MEME_DIR + (isPaperRun() ? 'live_status.dry.json' : 'live_status.json'), null);
  const detect = rdJ(MEME_DIR + 'detect_status.json', null);
  const xpoll = rdJ(MEME_DIR + 'x_poll_status.json', null);
  const dec = tailL(MEME_DIR + (isPaperRun() ? 'live_decisions.dry.jsonl' : 'live_decisions.jsonl'), 40).reverse();
  const trades = tailL(MEME_DIR + (isPaperRun() ? 'live_trades.dry.jsonl' : 'live_trades.jsonl'), 30).reverse();
  const fg = tailL(MEME_DIR + 'fastgrad_decisions.jsonl', 20).reverse();
  const tokens = tailL(MEME_DIR + 'new_tokens.jsonl', 15).reverse().map((t) => ({ time: t.time, platform: t.platform, symbol: t.symbol, name: t.name, token: t.token }));
  return { at: new Date().toISOString(), mode: s.mode, paperRun: isPaperRun(), killed: fs.existsSync(KILL), supervise: !NO_SUPERVISE, procs,
    detect: detect && { at: detect.at, lag: detect.lag, head: detect.head, counts: detect.counts }, live: live && { at: live.at, spent: live.spent, open: live.open, libKws: live.libKws, loggedIn: live.loggedIn },
    xpoll, decisions: dec, trades, fastgrad: fg, tokens, gang: gangFeed() };
}

// ---------------- routes ----------------
async function api(req, res, url) {
  const ip = req.socket.remoteAddress || '?'; const p = url.pathname; const M = req.method;
  if (M === 'GET' && p === '/api/state') return json(res, 200, { hasPassword: hasPassword(), authed: authed(req), setupDone: settings().setupDone });
  if (M === 'POST' && p === '/api/setup/password') {
    if (hasPassword()) return json(res, 409, { error: '已经设置过密码，请登录' });
    const b = await body(req); if (String(b.password || '').length < 8) return json(res, 400, { error: '密码至少 8 位' });
    setPassword(b.password); return json(res, 200, { ok: true }, { 'set-cookie': `mat_session=${newSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` });
  }
  if (M === 'POST' && p === '/api/login') {
    if (rateLimited(ip)) return json(res, 429, { error: '尝试次数太多，15 分钟后再试' });
    const b = await body(req); if (!checkPw(b.password || '')) { noteFail(ip); return json(res, 401, { error: '密码不对' }); }
    return json(res, 200, { ok: true }, { 'set-cookie': `mat_session=${newSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` });
  }
  if (!authed(req)) return json(res, 401, { error: '请先登录' });
  // CSRF guard: state-changing calls must come from our own page
  if (M !== 'GET' && req.headers['x-requested-with'] !== 'meme-autotrader') return json(res, 403, { error: 'bad origin' });
  if (M === 'POST' && p === '/api/logout') { sessions.delete(cookieOf(req).mat_session); return json(res, 200, { ok: true }, { 'set-cookie': 'mat_session=; Path=/; Max-Age=0' }); }
  if (M === 'GET' && p === '/api/settings') return json(res, 200, publicSettings());
  if (M === 'POST' && p === '/api/settings') {
    const b = await body(req); const patch = {};
    for (const k of ['x', 'ai', 'strategies', 'risk', 'timezone']) if (b[k] !== undefined) patch[k] = b[k];
    if (b.gang && typeof b.gang === 'object') { patch.gang = { ...b.gang }; if (b.gang.autoTrade === true && !settings().gang?.autoTrade && b.confirm !== '我已了解风险') return json(res, 400, { error: '要让 GANG 监控真实自动交易，请输入确认语「我已了解风险」' }); }
    if (b.setupDone === true) patch.setupDone = true;
    if (b.mode === 'paper') { patch.mode = 'paper'; }
    if (b.mode === 'real') {
      const s = settings();
      if (b.confirm !== '我已了解风险') return json(res, 400, { error: '要开启真实交易，请输入确认语「我已了解风险」' });
      if (s.wallet?.type === 'none') return json(res, 400, { error: '还没有连接钱包' });
      if (s.wallet?.type === 'local' && !hasLocalWallet()) return json(res, 400, { error: '本地钱包文件不存在' });
      patch.mode = 'real'; patch.realConfirmedAt = new Date().toISOString();
    }
    const before = settings(); const next = saveSettings(patch);
    if (before.mode !== next.mode || !before.setupDone) { if (!before.setupDone && next.setupDone) startAll(); else restartProc('live'); }
    return json(res, 200, publicSettings());
  }
  if (M === 'POST' && p === '/api/keys') {
    const b = await body(req); const up = {};
    for (const k of ['TWITTRAPI_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'BSC_RPC_PRIVATE']) if (typeof b[k] === 'string') { const v = b[k].trim(); if (v || b.clear?.includes(k)) up[k] = v; }
    if (Object.keys(up).length) { writeEnv(up); for (const n of ['xpoll', 'fastgrad', 'detect', 'live']) if (kids[n]?.child) restartProc(n); }
    return json(res, 200, { ok: true, keys: keyState() });
  }
  if (M === 'POST' && p === '/api/test/twittrapi') return json(res, 200, await testTwittr());
  if (M === 'POST' && p === '/api/test/openai') return json(res, 200, await testOpenAI());
  if (M === 'POST' && p === '/api/wallet/create') {
    const b = await body(req); if (hasLocalWallet() && !b.overwrite) return json(res, 409, { error: '已经有本地钱包了。要换钱包，请先把旧钱包里的钱转走，再勾选“覆盖”。' });
    try { const r = await createLocalWallet(b.password, b.privateKey || null); saveSettings({ wallet: { type: 'local', address: r.address } }); walletPassword = String(b.password);
      if (b.remember) writeEnv({ WALLET_PASSWORD: String(b.password) });
      return json(res, 200, { ok: true, address: r.address, mnemonic: r.mnemonic }); } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (M === 'POST' && p === '/api/wallet/unlock') {
    const b = await body(req); if (!hasLocalWallet()) return json(res, 400, { error: '没有本地钱包' });
    if (!(await checkLocalPassword(String(b.password || '')))) { noteFail(ip); return json(res, 401, { error: '钱包密码不对' }); }
    walletPassword = String(b.password); if (b.remember) writeEnv({ WALLET_PASSWORD: walletPassword });
    restartProc('live'); return json(res, 200, { ok: true });
  }
  if (M === 'POST' && p === '/api/wallet/lock') { walletPassword = null; writeEnv({ WALLET_PASSWORD: '' }); restartProc('live'); return json(res, 200, { ok: true }); }
  if (M === 'POST' && p === '/api/wallet/binance') {
    const b = await body(req); if (!/^0x[0-9a-fA-F]{40}$/.test(String(b.address || ''))) return json(res, 400, { error: '地址格式不对' });
    saveSettings({ wallet: { type: 'binance', address: b.address } }); return json(res, 200, { ok: true });
  }
  if (M === 'POST' && p === '/api/wallet/none') { saveSettings({ wallet: { type: 'none', address: null }, mode: 'paper' }); restartProc('live'); return json(res, 200, { ok: true }); }
  if (M === 'GET' && p === '/api/wallet/balance') { const a = walletAddress(); if (a === PAPER_ADDRESS) return json(res, 200, { address: null, bnb: null }); return json(res, 200, { address: a, bnb: await bnbBalance(a), type: walletType() }); }
  if (M === 'GET' && p === '/api/status') return json(res, 200, statusPayload());
  if (M === 'GET' && p === '/api/logs') { const n = String(url.searchParams.get('name') || ''); if (!PROCS[n]) return json(res, 404, { error: 'no such log' }); return json(res, 200, { name: n, text: tailText(path.join(LOG_DIR, n + '.log'), 80) }); }
  if (M === 'POST' && p === '/api/control') {
    const b = await body(req); const names = b.name === 'all' ? Object.keys(PROCS) : [b.name].filter((n) => PROCS[n]);
    if (b.action === 'kill-on') { fs.writeFileSync(KILL, new Date().toISOString()); return json(res, 200, { ok: true }); }
    if (b.action === 'kill-off') { try { fs.unlinkSync(KILL); } catch {} return json(res, 200, { ok: true }); }
    for (const n of names) { if (b.action === 'stop') { stopProc(n); if (kids[n]) kids[n].manual = true; } else if (b.action === 'start' || !kids[n]?.child) { if (wantProc(n)) startProc(n); } else restartProc(n); }
    return json(res, 200, { ok: true });
  }
  if (M === 'GET' && p === '/api/accounts') {
    const local = XM.listAccounts(); let remote = null;
    if (process.env.TWITTRAPI_API_KEY) { try { remote = await TM.listRemote(); } catch (e) { remote = { ok: false, error: e.message }; } }
    const rows = (remote?.ok ? remote.accounts : []) || [];
    return json(res, 200, { accounts: local.map((a) => ({ handle: a.handle, displayName: a.displayName, role: a.role, mode: a.mode, core: !!a.core, remote: remote?.ok ? TM.remoteStatusLabel(rows.find((r) => r.handle.toLowerCase() === a.handle.toLowerCase())) : null })), plan: remote?.plan || null, remoteError: remote && !remote.ok ? remote.error : null });
  }
  if (M === 'POST' && p === '/api/accounts/add') {
    const b = await body(req); const h = XM.normalizeHandle(b.handle); if (h.error) return json(res, 400, { error: h.error });
    const mode = b.mode === 'score' ? 'score' : 'alert';
    const existing = XM.findAccount(h.handle);
    const r = await TM.addRemote(h.handle, { userId: existing?.userId || null }); if (!r.ok) return json(res, 400, { error: r.error || '推送服务添加失败' });
    if (existing) return json(res, 200, { ok: true, account: existing, note: '本地已有，已同步到推送服务' });
    const l = XM.addLocalAccount({ handle: r.handle || h.handle, userId: r.userId, mode }); if (!l.ok) return json(res, 400, { error: l.error });
    return json(res, 200, { ok: true, account: l.account });
  }
  if (M === 'POST' && p === '/api/accounts/sync') {   // push one local account (e.g. a built-in) to TwittrAPI
    const b = await body(req); const a = XM.findAccount(String(b.handle || '')); if (!a) return json(res, 404, { error: '本地名单里没有这个账号' });
    const r = await TM.addRemote(a.handle, { userId: a.userId }); return json(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { error: r.error });
  }
  if (M === 'POST' && p === '/api/accounts/remove') {
    const b = await body(req); const h = XM.normalizeHandle(b.handle); if (h.error) return json(res, 400, { error: h.error });
    if (process.env.TWITTRAPI_API_KEY) { const r = await TM.removeRemote(h.handle); if (!r.ok) return json(res, 400, { error: r.error }); }
    const l = XM.removeLocalAccount(h.handle); return json(res, l.ok ? 200 : 400, l.ok ? { ok: true } : { error: l.error });
  }
  return json(res, 404, { error: 'not found' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('x-frame-options', 'DENY'); res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'");
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let f = path.normalize(path.join(PUB, url.pathname === '/' ? 'index.html' : url.pathname)); if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUB, 'index.html');
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' }); fs.createReadStream(f).pipe(res);
  } catch (e) { json(res, 500, { error: String(e.message).slice(0, 200) }); }
});
server.listen(PORT, HOST, () => { log(`看板已启动：http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}  （模式：${settings().mode === 'real' ? '真实交易' : '模拟盘'}）`); if (!settings().setupDone) log('第一次使用：用浏览器打开上面的地址，按新手引导一步步设置'); startAll(); });
