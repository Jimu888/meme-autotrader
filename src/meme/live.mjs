#!/usr/bin/env node
// 先手 live engine: detect -> launch-time score -> cluster pick -> buy -> stage-2 add -> curve stop-loss / take-profit.
// Caps come from data/settings.json (risk.*): normal tiers stop at base_cap_bnb per day; only 85+ may go up to hard_cap_bnb.
// --dry = paper mode (default): nothing is ever signed or sent. Risk guard: requireConfirmation -> skip.
// Platforms: four (tm2 BNB + OpenFour via ft), GANG v1/v2 BNB (via ft), Flap v6 open BNB (Portal swapExactInput, permit sells).
// Skipped: Genius (no buy path), quote-token pools, Flap NFT-gated, Flap agent zone.
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import * as IMG from './image_pipeline.mjs'; import { readJSONL as imageJSONL } from './image_context.mjs';
import fs from 'node:fs'; import { execFile } from 'node:child_process';
import * as L from '../lib.mjs'; import * as P from './rpcpool.mjs'; import * as FGC from './fg_chain.mjs'; import { mcapUsd } from './mcap.mjs'; import * as SN from './samename.mjs'; import * as XN from './xheat_notify.mjs'; import * as EX from './ewx.mjs'; import * as EL from './ewx_live.mjs'; import { newTracker, snapshot as ewxSnap } from './ewx_shadow.mjs'; import * as KS from './kscore.mjs'; import * as TH from './theme_score.mjs'; import * as KA from './kw_alias.mjs';
import { getParams, statusLine, settings as userSettings } from '../core/settings.mjs'; import { walletStatusText } from '../core/wallet.mjs';
import * as QP from './quote_px.mjs'; import * as FGG from './fg_gate.mjs'; import { DIRECT, directWhy, nvGradOk, nvTradeable, HEAT, heatWhy, intakeWatchPlan } from './nvdab_rules.mjs';
import * as AOI from './aoi_sola_ca.mjs';
const { ethers, read, erc20 } = L;
const D = MEME_DIR, ROOT = DATA_DIR, CODE = CODE_MEME_DIR + '../';
const DRY = process.argv.includes('--dry');
const F = { st: D + (DRY ? 'live_state.dry.json' : 'live_state.json'), led: D + (DRY ? 'live_trades.dry.jsonl' : 'live_trades.jsonl'), dec: D + (DRY ? 'live_decisions.dry.jsonl' : 'live_decisions.jsonl'), status: D + (DRY ? 'live_status.dry.json' : 'live_status.json'), kill: D + 'LIVE_KILL' };
const W = L.WALLETS.main; const baw = L.makeBaw(W);
const CFG_FALLBACK = { tiers: [[85, 0.15], [70, 0.1], [55, 0.05], [50, 0.02]], baseCap: 0.5, hardCap: 1.0, waitSec: 15, maxPerPlat: 2, addFastGrad: 0.2, reviewSec: [60, 180], stopHours: 12, deadAfter: 15, snReplace: true, xheatMin: 70, gradSlMinCost: 0.2, gradSlFrac: 0.4, gradSlEveryMs: 30000, slip: 15, reserve: 0.02, maxPostAgeH: 24, ewxAddOn: process.env.EWX_ADD === '1' || fs.existsSync(MEME_DIR + 'EWX_ADD.on') };
function liveCfg() {
  const p = getParams('meme_live');
  if (!p) return CFG_FALLBACK;
  return {
    tiers: [[85, p.tier85_bnb], [70, p.tier70_bnb], [55, p.tier55_bnb], [50, p.tier50_bnb]],
    baseCap: p.base_cap_bnb, hardCap: p.hard_cap_bnb, waitSec: p.wait_sec, maxPerPlat: 2,
    addFastGrad: p.add_fast_grad_bnb, reviewSec: [60, 180], stopHours: p.stop_hours, deadAfter: 15,
    snReplace: true, xheatMin: p.xheat_min, gradSlMinCost: p.grad_sl_min_cost, gradSlFrac: p.grad_sl_frac,
    gradSlEveryMs: 30000, slip: p.slip, reserve: p.reserve, maxPostAgeH: p.max_post_age_h,
    ewxAddOn: !!p.ewx_add_on,
  };
}
let CFG = liveCfg();
const ts = () => new Date().toLocaleString('sv-SE', { timeZone: userSettings().timezone || 'Asia/Shanghai' });
const log = (...a) => console.log(ts(), ...a);
log('config', statusLine('meme_live'));
setInterval(() => { try { const next = liveCfg(); if (JSON.stringify(next) !== JSON.stringify(CFG)) log('config reloaded', statusLine('meme_live')); CFG = next; } catch (e) { log('config 读取失败，沿用旧配置', e.message); } }, 10_000);
const jl = (f, o) => fs.appendFileSync(f, JSON.stringify({ ts: ts(), ...o }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = fs.existsSync(F.st) ? JSON.parse(fs.readFileSync(F.st)) : { spent: 0, pos: {}, clusters: {}, seen: {} };
state.aoiSolaBought ||= {}; state.aoiSolaTried ||= {};
// bak14：peak 拆分——peakProg=内盘进度峰值（原 peak 的真实含义），peakVal=持仓价值峰值（BNB），peakPx=代币价格峰值（BNB/枚）
for (const p of Object.values(state.pos)) { if (p.peakProg == null) p.peakProg = p.peak || 0; if (p.lastProg == null && p.last != null) p.lastProg = p.last; delete p.peak; }
const save = () => { fs.writeFileSync(F.st + '.tmp', JSON.stringify(state, null, 1)); fs.renameSync(F.st + '.tmp', F.st); };
const ALERTS = D + (DRY ? 'live_alerts.dry.jsonl' : 'live_alerts.jsonl');   // dry/replay never writes the live alert feed
// dry/replay never posts to the webhook either (logged to xheat_notify.dry.jsonl instead)
const XNsafe = DRY ? { notify: async (o) => { fs.appendFileSync(D + 'xheat_notify.dry.jsonl', JSON.stringify({ ts: new Date().toISOString(), ...o }) + '\n'); return 'dry'; }, postReview: async (b) => { fs.appendFileSync(D + 'xheat_notify.dry.jsonl', JSON.stringify({ ts: new Date().toISOString(), review: true, ca: b?.ca }) + '\n'); return 'dry'; } } : XN;
// ---------- NVDAB-quoted pools + direct-DEX launches ----------
// NVDAB auto-buy uses the SAME tiers / caps / reserve / slip as the BNB path. Kill switch: touch meme/NVDAB_AUTOBUY.off
const NVDAB_OFF = D + 'NVDAB_AUTOBUY.off';
const nvAutoBuy = () => !fs.existsSync(NVDAB_OFF);
const isNvTok = (t) => QP.isStock(QP.quoteOf(t));   // (2026-11-24): ANY tokenized-stock quote (NVDAB, ANTB, QQQB, …) = same rules as BNB; kill switch NVDAB_AUTOBUY.off covers all of them
const qLabel = (q) => (q ? (QP.stockSym(q) || q) : q);   // queue / reviewer label: stock symbol (NVDAB / ANTB …) or raw address (USDT …)
QP.quotePx().catch(() => {}); setInterval(() => QP.quotePx().catch(() => {}), 60e3);
const alert = (o) => { try { fs.appendFileSync(ALERTS, JSON.stringify({ ts: new Date().toISOString(), dry: DRY, ...o }) + '\n'); } catch {} };
const killed = () => fs.existsSync(F.kill) || fs.existsSync(ROOT + 'KILL');
// ---------- login guard ----------
let loggedIn = false;
async function chkLogin() { try { const r = await walletStatusText(); const ok = /logged in/i.test(r) && !/not logged in/i.test(r); if (ok !== loggedIn) log('钱包状态', ok ? '已登录' : '未登录'); loggedIn = ok; } catch { loggedIn = false; } }
// ---------- scoring library ----------
const C = JSON.parse(fs.readFileSync(D + 'scoring_config.json'));
const GENERIC = new Set((C.genericWords || []).map((x) => x.toLowerCase()));
const COINC = new Set('security usdt wolf help money nothing good november check 发现 covered first not fiat binance bnb'.split(' '));
const STOP = new Set('the and for with that this from have will your just about what more they been were than into only very when also there their them some like over https http amp'.split(' '));
const EMO = TH.EMO;
let lib = [], libPosts = [], libPostIds = new Set(), J = {};
function enrichRefs(ps) {
  try {
    const ev = JSON.parse(fs.readFileSync(D + 'x_discovery_runtime/x_discovery_state.json')).events || {};
    for (const p of ps.values()) {
      const e = ev[p.id];
      if (e?.referenced_tweets && !p.referenced_tweets) p.referenced_tweets = e.referenced_tweets;
    }
  } catch {}
}
function loadLib() {
  try {
    J = JSON.parse(fs.readFileSync(D + 'meme_judgments.json'));
    const ps = new Map(); for (const f of ['bt/posts_48h.json', 'posts_seed.json', 'posts_live.json']) { try { for (const p of JSON.parse(fs.readFileSync(D + f))) ps.set(p.id, p); } catch {} }
    enrichRefs(ps);
    libPosts = [...ps.values()];
    const PA = KA.loadPostAliases(); lib = TH.buildLib(libPosts, { generic: GENERIC, stop: STOP, now: Date.now(), C, aliases: (p) => KA.aliasesFor(p, { postAliases: PA }) });   // 中英别名
    libPostIds = new Set(lib.map((e) => e.post.id));
  } catch (e) { log('词库加载失败', e.message); }
}
loadLib(); setInterval(loadLib, 60000);
const norm = (s) => String(s || '').toLowerCase().trim();
function brev(n, s) { let b = 0; for (const t0 of [n || '', s || '']) { const t = t0.trim(); const cn = (t.match(/[\u4e00-\u9fff]/g) || []).length; const w = t.split(/\s+/).filter(Boolean).length; b = Math.max(b, (cn >= 2 && cn <= 4 && cn === t.length) || (cn === 0 && w === 1 && t.length <= 10) ? 5 : cn <= 6 && w <= 2 ? 3 : 1); } return b; }
// 带「币安/Binance」字样的名字：不靠名字拿高分。除非 ≥5 独立早期买家 且 帖子 <6h，否则封顶 54。
const BN_NAME = /币安|binance/i;
// 帖子新鲜度衰减：作用于 meme+rel 两项；≥24h 由 maxPostAgeH 硬拦
const postMult = (h) => h <= 0.5 ? 1 : h >= 24 ? 0 : Math.pow(0.5, (h - 0.5) / 2);   // 连续指数衰减，半衰期 2h；≥24h 归零
function decayed(s) { if (!s?.postAt) return s; const h = (Date.now() - Date.parse(s.postAt)) / 3600e3; const pm = (s.parts?.meme || 0) + (s.parts?.rel || 0); const m = postMult(h);
  return { ...s, preDecay: s.score, postAgeH: +h.toFixed(2), postMult: +m.toFixed(3), score: +(s.score - pm * (1 - m)).toFixed(1) }; }
function score(t, buyers = 0) { const s = decayed(scoreRaw(t, buyers)); if (!s || !BN_NAME.test(`${t.name || ''} ${t.symbol || ''}`)) return s;
  const ageH = s.postAt ? (Date.now() - Date.parse(s.postAt)) / 3600e3 : Infinity;
  if (buyers >= 5 && ageH <= 1) return s.score >= 80 ? { ...s, rawScore: s.score, score: 79.9, bnCap: true } : s; if (s.score <= 54) return s; return { ...s, rawScore: s.score, score: 54, bnCap: true }; }
function scoreRaw(t, buyers = 0) {
  return TH.scoreRaw(t, { lib, J, buyers, now: Date.now(), allPosts: libPosts, C, coinc: COINC });
}
function scoreWithEvidence(t,buyers=0) { if(t.imageEwxRow && t.originVerified && t.imageContext?.path==='existing-new-token') { const e=EX.scoreE(t.imageEwxRow);return {...t.imageEwxRow,score:EX.bnCap(e.E,e,buyers)}; }return score(t,buyers); }
const tierAmt = (s) => (CFG.tiers.find(([m]) => s >= m) || [0, 0])[1];
// ---------- on-chain helpers ----------
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
async function buyers(t) {
  const b = Number(t.block); if (!t?.token || !Number.isFinite(b) || b <= 0) throw new Error('无有效区块号或代币地址');
  const head = Number(await P.call('eth_blockNumber', [])); if (!Number.isFinite(head) || head <= 0) throw new Error('eth_blockNumber 失败');
  const to = Math.min(head, b + 1500);
  // 热门币日志多，单次 getLogs 在免费节点上常超时 → 改用分段重试（读不到仍抛错，调用方不得当 0）
  const logs = await FGC.transferLogs(t.token, b, to, { deadlineMs: 12000 });
  if (!Array.isArray(logs)) throw new Error('eth_getLogs 返回异常');
  const fr = {}; for (const l of logs) { const f = '0x' + l.topics[1].slice(26); fr[f] = (fr[f] || 0) + 1; }
  const curve = Object.entries(fr).sort((a, b) => b[1] - a[1])[0]?.[0];
  const set = new Set(logs.filter((l) => '0x' + l.topics[1].slice(26) === curve).map((l) => '0x' + l.topics[2].slice(26)));
  set.delete(W.address.toLowerCase()); return { buyers: set.size, transfers: logs.length };
}
const PORTAL = '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0'; const ZERO = ethers.ZeroAddress;
const PI = new ethers.Interface(['function swapExactInput((address inputToken,address outputToken,uint256 inputAmount,uint256 minOutputAmount,bytes permitData) p) payable returns (uint256)', 'function quoteExactInput((address inputToken,address outputToken,uint256 inputAmount) p) returns (uint256)',
  'function getTokenV8Safe(address) view returns (tuple(uint8 status,uint256 reserve,uint256 circulatingSupply,uint256 price,uint8 tokenVersion,uint256 r,uint256 h,uint256 k,uint256 dexSupplyThresh,address quoteTokenAddress,bool nativeToQuoteSwapEnabled,bytes32 extensionID,uint256 buyTaxRate,uint256 sellTaxRate,address pool,uint256 progress,uint8 lpFeeProfile,uint8 dexId) s)']);
async function flapState(tok) { const s = await read(PORTAL, PI, 'getTokenV8Safe', [tok]); return { status: Number(s.status), progress: Number(s.progress) / 1e16, quote: s.quoteTokenAddress, bt: Number(s.buyTaxRate), st: Number(s.sellTaxRate) }; }
function runFt(args, timeout = 180000) { return new Promise((res) => { const t0 = Date.now(); execFile('node', [CODE + 'ft.mjs', ...args, '--wallet', 'main', ...(DRY ? ['--dry'] : [])], { timeout, env: { ...process.env, PATH: `${process.env.PATH}` }, maxBuffer: 8 << 20 }, (e, o, se) => res({ ok: !e, out: String(o || ''), err: String(se || '').slice(-1500), ms: Date.now() - t0 })); }); }
async function route(tok) { const r = await runFt(['route', tok], 60000); try { return JSON.parse(r.out.trim().split('\n').pop()); } catch { return { venue: 'error', err: r.err.slice(-200) }; } }
async function progressOf(p) {
  if (p.platform === 'flap') { const s = await flapState(p.token); return { grad: s.status !== 1, progress: s.status === 1 ? s.progress : 100 }; }
  const r = await route(p.token); if (r.venue === 'error') throw new Error(r.err); return { grad: r.venue === 'pancake-v2', progress: r.venue === 'pancake-v2' ? 100 : r.progress };
}
// ---------- tx (flap) ----------
let chain = Promise.resolve(); const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
function guard(pre, label) { if (pre?.requireConfirmation === true) { const codes = (pre?.risks?.riskDetails || []).map((r) => r.code).join(',') || '无代码'; const e = new Error(`风控：${label} 需要 App 确认（${codes}），跳过不执行`); e.risk = true; throw e; } }
async function sendTx(label, to, value, data, opt = {}) {
  const pre = await baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', W.address, '--to', to, '--value', String(value), '--inputData', data], 45000);
  const sim = pre?.simulationResult?.simulationCode; if (!pre?.requestId) throw new Error('预演无 requestId'); if (sim && sim !== '000000000') throw new Error(`预演失败 ${sim}`);
  guard(pre, label); if (DRY) return { dry: true };
  const ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 150000);
  if (ex?.status === 'PENDING_CONFIRMATION') throw new Error('需要 App 确认，钱包被锁'); if (!ex?.txHash) throw new Error(`无 txHash ${ex?.status}`);
  const wait = L.waitReceipt(ex.txHash).then((rc) => { if (rc.status !== 1) throw new Error('链上失败'); return { hash: ex.txHash }; });
  if (opt.noWait) { wait.catch(() => {}); return { hash: ex.txHash, wait }; } return await wait;
}
const permitI = new ethers.Interface(['function name() view returns (string)', 'function nonces(address) view returns (uint256)']);
const PT = { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] };
async function signPermit(tok, amt) {
  const [name, nonce] = await Promise.all([read(tok, permitI, 'name'), read(tok, permitI, 'nonces', [W.address])]); const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const domain = { name, version: '1', chainId: 56, verifyingContract: ethers.getAddress(tok) }; const message = { owner: W.address, spender: PORTAL, value: amt.toString(), nonce: nonce.toString(), deadline: deadline.toString() };
  const td = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...PT }, primaryType: 'Permit', domain, message };
  const pre = await baw(['sign-message', 'preview', '--binanceChainId', '56', '--signType', 'EIP712', '--message', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_signTypedData_v4', params: [W.address, JSON.stringify(td)] })], 45000);
  if (!pre?.requestId) throw new Error('permit 预演无 requestId'); if (pre.parsedMessage?.spender && pre.parsedMessage.spender.toLowerCase() !== PORTAL.toLowerCase()) throw new Error('permit spender 异常'); guard(pre, 'permit');
  const ex = await baw(['sign-message', 'execute', '--requestId', pre.requestId], 120000); const raw = String(ex?.signature || '').replace(/^0x/, ''); if (ex?.status !== 'COMPLETED' || raw.length < 128) throw new Error('permit 未完成');
  const r = '0x' + raw.slice(0, 64), s = '0x' + raw.slice(64, 128); let v = raw.length >= 130 ? parseInt(raw.slice(128, 130), 16) : 27; if (v < 27) v += 27;
  if (ethers.verifyTypedData(domain, PT, message, { r, s, v }).toLowerCase() !== W.address.toLowerCase()) throw new Error('permit 验签失败');
  return ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint256', 'uint256', 'uint8', 'bytes32', 'bytes32'], [W.address, PORTAL, amt, deadline, v, r, s]);
}
// ---------- buy / sell ----------
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: userSettings().timezone || 'Asia/Shanghai' });
function dayRoll() { if (userSettings().risk?.cap_reset_daily !== false && state.spentDay !== today()) { if (state.spentDay) log('新的一天，每日额度清零（昨天已花', (state.spent || 0).toFixed(4), 'BNB）'); state.spentDay = today(); state.spent = 0; save(); } }
let inflight = 0; function capOk(amt, s) { dayRoll(); const sp = state.spent + inflight; if (sp + amt <= CFG.baseCap + 1e-9) return true; return s >= 85 && sp + amt <= CFG.hardCap + 1e-9; }
// 理智闸（doBuy 唯一入口，首次买入与加仓均适用）：真实买家（不含我们钱包）<10，或最大买家占比 >0.9 → 不买
// 有数据则按阈值判定；读取失败（含 eth_getLogs / 无区块号 / 返回异常）一律不买并记原因，禁止把失败当成 0 个买家而放行。
const ADD_SANITY = { minBuyers: 10, maxTop1: 0.9 };
function realBuyStats(tok) {
  const tr = LT[String(tok || '').toLowerCase()]; if (!tr?.buys || tr.buys.size === 0) return null; const me = W.address.toLowerCase();
  let n = 0, tokB = 0, top = 0; for (const [a, b] of tr.buys) { if (a === me) continue; const net = b.tok - (tr.sold.get(a) || 0); if (net > b.tok * 0.05) n++; tokB += b.tok; top = Math.max(top, b.tok); }
  return { buyers: n, top1Share: tokB ? top / tokB : 1 };
}
async function buySanity(t, { add } = {}) {
  const verb = add ? '不加仓' : '不买'; const tag = add ? '加仓闸' : '买家闸';
  try {
    let st = realBuyStats(t.token);
    if (!st) {
      const b = await buyers(t);   // 抛错则走下方 catch，不把失败当成 0 放行
      if (!b || !Number.isFinite(b.buyers)) return `${tag}：买家数读取失败，${verb}`;
      st = { buyers: b.buyers, top1Share: b.top1Share ?? null };
    }
    if (st.buyers < ADD_SANITY.minBuyers) return `${tag}：真实买家 ${st.buyers}<${ADD_SANITY.minBuyers}（不含我们），买家太少${verb}`;
    if (st.top1Share != null && st.top1Share > ADD_SANITY.maxTop1) return `${tag}：最大买家占 ${(st.top1Share * 100).toFixed(0)}%>${ADD_SANITY.maxTop1 * 100}%（不含我们），${verb}`;
    return null;
  } catch (e) { return `${tag}：买家数读取失败（${String(e.message || e).slice(0, 120)}），${verb}`; }
}
async function doBuy(t, amt, why, sc) {
  { const st = userSettings().strategies || {}; const fg = /^快速毕业/.test(String(why || '')); if (fg ? st.fastgrad === false : st.xianshou === false) return jl(F.dec, { act: 'skip', token: t.token, sym: t.symbol, why: (fg ? '热门币捕捉' : '消息先手') + '已在设置里关闭' }); }
  // Image queue never grants execution authority; replay and disabled gates precede all wallet calls.
  const imageBlock = await IMG.beforeExecute(t, amt);
  if (imageBlock) return jl(F.dec, { act: 'skip', token: t.token, why: imageBlock });
  { const aoiCa = t.aoiSolaCa === true || String(why || '').startsWith('AOI_SOLA_CA'); const add = /^加仓/.test(why); if (!aoiCa) { const g = await buySanity(t, { add }); if (g) { log(g, t.symbol); return jl(F.dec, { act: add ? 'skip-add' : 'skip-buy', token: t.token, sym: t.symbol, why: g, amt }); } } }   // 首次买入与加仓同一道闸；aoi_sola 本人 BSC CA 跳过买家闸与评分门槛
  let pend = null;
  const r0 = await serial(async () => {
    if (t.imageContext && (!IMG.enabled() || IMG.executionGate(t))) return jl(F.dec, {act:'skip',token:t.token,why:!IMG.enabled()?'IMAGE_CONTEXT_DISABLED':IMG.executionGate(t)});
    if (killed()) return jl(F.dec, { act: 'skip', token: t.token, sym: t.symbol, why: 'KILL' });
    if (IMG.existingPosition(state.pos, t.token) && !/^加仓/.test(why)) return jl(F.dec, { act: 'skip', token: t.token, sym: t.symbol, why: '已持有，防重复买' });
    if (!loggedIn) { await chkLogin(); if (!loggedIn) return jl(F.dec, { act: 'skip', token: t.token, sym: t.symbol, why: '钱包未就绪' }); }
    if (!capOk(amt, sc)) return jl(F.dec, { act: 'skip', token: t.token, sym: t.symbol, why: `额度：已花 ${state.spent.toFixed(3)}，${amt} 超出（分数 ${sc}）` });
    const bal = Number(ethers.formatEther(await L.bnbBal(W.address))); if (bal < amt + CFG.reserve && !(DRY && process.env.DRY_IGNORE_BAL === '1')) return jl(F.dec, { act: 'skip', token: t.token, sym: t.symbol, why: `余额 ${bal.toFixed(4)} 不足` });
    const t0 = Date.now(); const tok0 = await read(t.token, erc20, 'balanceOf', [W.address]).catch(() => null); const bnb0 = await L.bnbBal(W.address).catch(() => null);
    try {
      let res;
      if (t.platform === 'flap') {
        const s = await flapState(t.token); if (s.status !== 1) throw new Error('Flap 已不在内盘');
        const pv = DRY && +process.env.DRY_PREVIEW_BNB > 0 ? Math.min(amt, +process.env.DRY_PREVIEW_BNB) : amt;   // DRY-only: preview a smaller size the empty wallet can afford
        const v = ethers.parseEther(String(pv)); const q = await read(PORTAL, PI, 'quoteExactInput', [[ZERO, t.token, v]]);   // NVDAB curves: Portal swaps BNB→NVDAB→token (nativeToQuoteSwapEnabled)
        res = await sendTx(`买 ${t.symbol}`, PORTAL, v, PI.encodeFunctionData('swapExactInput', [[ZERO, t.token, v, L.minOut(q, CFG.slip), '0x']]), { noWait: true });
        if (res.wait) { inflight += amt; pend = { res, amt, t0, tok0, bnb0 }; return 'pending'; }   // bak11：广播后立即释放队列（不等确认），确认在锁外等
      } else {
        const WB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c'; const wb0 = await read(WB, erc20, 'balanceOf', [W.address]).catch(() => null); const bn0 = await L.bnbBal(W.address).catch(() => null);
        const r = await runFt(['buy', t.token, String(DRY && +process.env.DRY_PREVIEW_BNB > 0 ? Math.min(amt, +process.env.DRY_PREVIEW_BNB) : amt), '--slip', String(CFG.slip), '--reserve', String(CFG.reserve)]);
        if (!r.ok) { const e = new Error(r.err.split('\n').filter((x) => /✗|风控|Error/.test(x)).pop() || r.err.slice(-200)); e.risk = /风控/.test(r.err); throw e; } res = { ft: true };
        const wb1 = await read(WB, erc20, 'balanceOf', [W.address]).catch(() => null);
        const bn1 = await L.bnbBal(W.address).catch(() => null);
        if (!DRY && wb0 != null && wb1 != null && bn0 != null && bn1 != null) { const real = Number(ethers.formatEther(bn0 - bn1 + wb0 - wb1)); jl(F.led, { type: 'actual-spend', token: t.token, symbol: t.symbol, requested: amt, actual: +real.toFixed(6), wbnbDelta: Number(ethers.formatEther(wb1 - wb0)) }); if (real > 0) amt = real; }   // bak9：按实际花费记账
        if (wb0 != null && wb1 != null && wb1 > wb0) { const st = Number(ethers.formatEther(wb1 - wb0)); jl(F.led, { type: 'stranded-wbnb', token: t.token, symbol: t.symbol, wbnb: st }); log('⚠ 留下 WBNB', st, t.symbol); }
      }
      book(t, amt, why, sc, t0);
    } catch (e) { jl(F.led, { type: 'error', side: 'buy', dry: DRY, token: t.token, symbol: t.symbol, risk: !!e.risk, error: String(e.message).slice(0, 300) }); log('✗ 买失败', t.symbol, e.message);
      if (!DRY && !e.risk && tok0 != null) for (const d of [15, 90, 300]) setTimeout(() => reconcileBuy(t, tok0, bnb0, sc, why, d).catch((x) => log('对账出错', x.message)), d * 1000);   // bak9：超时/未知结果后按余额对账
    }
  });
  if (r0 !== 'pending' || !pend) return r0;
  try { await pend.res.wait; book(t, pend.amt, why, sc, pend.t0); }
  catch (e) { jl(F.led, { type: 'error', side: 'buy', dry: DRY, token: t.token, symbol: t.symbol, error: String(e.message).slice(0, 300) }); log('✗ 买失败（确认阶段）', t.symbol, e.message);
    if (!DRY && pend.tok0 != null) for (const d of [15, 90, 300]) setTimeout(() => reconcileBuy(t, pend.tok0, pend.bnb0, sc, why, d).catch((x) => log('对账出错', x.message)), d * 1000); }
  finally { inflight = Math.max(0, inflight - pend.amt); }
}
function book(t, amt, why, sc, t0) {
  if (!DRY) state.spent += amt;
  const p = state.pos[t.token] ||= { token: t.token, platform: t.platform, symbol: t.symbol, name: t.name, kw: t.kw, buyAt: Date.now(), cost: 0, peak: 0, closed: false, adds: 0, score: sc };
  { const tq = (t.quote && t.quote !== 'bnb') ? t.quote : QP.quoteOf(t); if (tq && tq !== 'bnb' && !p.quote) p.quote = tq; }   // NVDAB / USDT quote kept for sell + valuation paths 
  p.cost += amt; save();
  jl(F.led, { type: 'buy', dry: DRY, token: t.token, platform: t.platform, mode: t.mode, symbol: t.symbol, name: t.name, bnb: amt, why, score: sc, ms: Date.now() - t0, spentTotal: state.spent });
  log(`${DRY ? '[dry] ' : ''}✓ 买 ${t.symbol} ${amt} BNB（${why}）${Date.now() - t0}ms，累计 ${state.spent.toFixed(3)}`);
  if (t.dex || (t.imageContext && t.imageContext.path!=='existing-new-token')) p.graduated = true;
  if (t.imageContext) { p.imageContext = t.imageContext; state.seen[t.token] = t; }
  if (!p.reviewArmed && !t.dex && (!t.imageContext || t.imageContext.path==='existing-new-token')) { p.reviewArmed = true; for (const s of CFG.reviewSec) setTimeout(() => review(t.token).catch((e) => log('review 出错', e.message)), s * 1000); }
}
// bak9：买入报错（尤其超时）后，用代币余额对账；链上其实成交了就补记仓位，不当失败
async function reconcileBuy(t, tok0, bnb0, sc, why, d) {
  const rk = `${t.token}:${tok0}`; state.recon ||= {}; if (state.recon[rk]) return;   // 同一笔只补记一次
  const tok1 = await read(t.token, erc20, 'balanceOf', [W.address]); if (tok1 <= tok0) return jl(F.dec, { act: 'reconcile', token: t.token, sym: t.symbol, at: d + 's', result: '链上没有成交' });
  const bnb1 = await L.bnbBal(W.address).catch(() => null); const spend = bnb0 != null && bnb1 != null ? Math.max(0, Number(ethers.formatEther(bnb0 - bnb1))) : null;
  const reqAmt = Number(String(why).match(/[\d.]+/)?.[0]) || 0; const amt = spend != null && spend > 0 ? spend : 0; state.recon[rk] = true; state.spent += amt;
  const p = state.pos[t.token] ||= { token: t.token, platform: t.platform, symbol: t.symbol, name: t.name, kw: t.kw, buyAt: Date.now(), cost: 0, peak: 0, closed: false, adds: 0, score: sc };
  p.cost += amt; p.reconciled = true; save();
  jl(F.led, { type: 'buy', reconciled: true, token: t.token, platform: t.platform, symbol: t.symbol, name: t.name, bnb: amt, why: why + '（超时后对账补记）', score: sc, spentTotal: state.spent, spendUnknown: spend == null });
  alert({ kind: 'buy-reconciled', token: t.token, symbol: t.symbol, bnb: amt, msg: `${t.symbol} 买入报错但链上已成交，已补记 ${amt.toFixed(4)} BNB` });
  log(`⚠ 对账：${t.symbol} 实际已成交，补记 ${amt.toFixed(4)} BNB`);
  if (!p.reviewArmed && !t.dex && (!t.imageContext || t.imageContext.path==='existing-new-token')) { p.reviewArmed = true; for (const s of CFG.reviewSec) setTimeout(() => review(t.token).catch((e) => log('review 出错', e.message)), s * 1000); }
}
async function doSell(p, reason) {
  if (p._replay || p.imageContext?.replay) return jl(F.dec, {act:'skip-sell',token:p.token,why:'HISTORICAL_REPLAY_EXECUTION_FORBIDDEN'});
  if (p.selling || p.closed) return; p.selling = true;   // bak11：同一仓位不重复排队卖
  return serial(async () => {
    if (!loggedIn) { await chkLogin(); if (!loggedIn) return log('卖出等待登录', p.symbol); }
    try {
      const flapIn = p.platform === 'flap' && !p.graduated && (await flapState(p.token).then((s) => s.status === 1).catch(() => true));
      if (flapIn) {
        const amt = await read(p.token, erc20, 'balanceOf', [W.address]); if (amt === 0n) { p.closed = true; return save(); }
        const cur = await read(p.token, erc20, 'allowance', [W.address, PORTAL]).catch(() => 0n); const permit = cur >= amt || DRY ? '0x' : await signPermit(p.token, amt);
        const q = await read(PORTAL, PI, 'quoteExactInput', [[p.token, ZERO, amt]]);
        await sendTx(`卖 ${p.symbol}`, PORTAL, 0n, PI.encodeFunctionData('swapExactInput', [[p.token, ZERO, amt, L.minOut(q, CFG.slip), permit]]));
        jl(F.led, { type: 'sell', dry: DRY, token: p.token, symbol: p.symbol, reason, bnbQuoted: Number(ethers.formatEther(q)) });
      } else { if (p.platform === 'flap' && !p.graduated) { p.graduated = true; save(); }   // Flap 已毕业：走 ft → PancakeSwap（精确授权给 Pancake 路由）
        const r = await runFt(['sell', p.token, 'all', '--slip', String(CFG.slip)]); if (!r.ok) throw new Error(r.err.slice(-300)); jl(F.led, { type: 'sell', dry: DRY, token: p.token, symbol: p.symbol, reason }); }
      p.closed = true; p.closedWhy = reason; save(); log(`✓ 卖 ${p.symbol}（${reason}）`);
    } catch (e) { p.sellErr = (p.sellErr || 0) + 1; if (p.sellErr >= CFG.deadAfter) { p.dead = true; p.closed = true; p.closedWhy = `归零：卖出连续失败 ${p.sellErr} 次（可能没有池子/交易对）`; p.deadAt = Date.now(); alert({ type: 'dead_token', kind: 'dead_token', token: p.token, symbol: p.symbol, cost: p.cost, fails: p.sellErr, reason, error: String(e.message).slice(0, 200), msg: `${p.symbol} 卖出连续失败 ${p.sellErr} 次，可能已没有池子，按归零处理，不再重试` }); jl(D + 'dead_tokens.jsonl', { dry: DRY, token: p.token, symbol: p.symbol, platform: p.platform, cost: p.cost, fails: p.sellErr, reported: false }); log('☠ 归零', p.symbol); } else if (p.sellErr >= 8) { p.nextSellAt = Date.now() + Math.min(60, 2 * 2 ** Math.min(5, p.sellErr - 8)) * 60e3; if (p.sellErr === 8 || p.sellErr % 5 === 0) alert({ kind: 'stoploss-sell-failing', token: p.token, symbol: p.symbol, fails: p.sellErr, reason, error: String(e.message).slice(0, 200), msg: `${p.symbol} 止损卖出已连续失败 ${p.sellErr} 次，改为退避重试` }); } save(); jl(F.led, { type: 'error', side: 'sell', token: p.token, symbol: p.symbol, reason, error: String(e.message).slice(0, 300) }); log('✗ 卖失败', p.symbol, e.message); }
    finally { p.selling = false; }
  });
}
// ---------- stage 2 review ----------
async function review(tok) {
  const p = state.pos[tok]; if (!p || p.closed) return;
  const t = state.seen[tok]; if (t?.imageContext && t.imageContext.path!=='existing-new-token') return; const b = await buyers(t).catch(() => ({ buyers: 0 })); const pr = await progressOf(p).catch(() => null);
  const sc = scoreWithEvidence({ ...t }, b.buyers); const e2 = EX.scoreE(t.ewxRow || {}); if (sc) sc.score = EX.bnCap(e2.E, e2, b.buyers); let mc = null; if (pr?.grad) mc = (await mcapUsd({ ...t, platform: t.platform }).catch(() => ({}))).mcapUsd ?? null;
  const strongMeme = sc && sc.mi >= 0.6 && sc.relv >= 0.6, hot = b.buyers >= 40;
  const ageS = (Date.now() - p.buyAt) / 1000; let act = 'hold', why = [];
  why.push(`meme ${sc?.mi} rel ${sc?.relv} buyers ${b.buyers} progress ${pr?.progress?.toFixed?.(1)} grad ${pr?.grad} mcap ${mc}`);
  if (!pr?.grad && ageS >= CFG.reviewSec.at(-1) - 5) why.push('警告：复查窗口结束仍未毕业');
  if (!p.adds && strongMeme && hot && EL.ddBlocks(await quotePos(p).then(() => EL.drawdown(p.peakPx, p.px)).catch(() => null))) why.push('跌离峰值 >50% 或价格未知，禁止加仓');
  else if (!p.adds && strongMeme && hot) {
    if (pr?.grad && mc && mc >= 500e3 && mc <= 1.2e6) { act = `add ${CFG.addFastGrad}`; await doBuyAdd(p, t, CFG.addFastGrad, '快速毕业且市值 50–100 万美元', sc.score); }
    else if (!pr?.grad && pr?.progress >= 50) { const a = EX.tierE(p.score); act = `add ${a}`; await doBuyAdd(p, t, a, '强 meme + 热度 + 进度≥50%', p.score); }
  }
  jl(F.dec, { act: 'review', token: tok, sym: p.symbol, at: Math.round(ageS) + 's', result: act, why: why.join('；') });
}
async function doBuyAdd(p, t, a, why, s) { if (t?.imageContext) { const block = await IMG.beforeExecute(t, a); if (block) return jl(F.dec, {act:'skip-add',token:t.token,why:block}); } if (t.platform !== 'flap' && (await route(t.token)).venue === 'pancake-v2') { p.adds++; save(); return jl(F.dec, { act: 'skip-add', token: t.token, why: '已毕业，ft 外盘买入不在本策略范围，跳过加仓' }); } p.adds++; save(); await doBuy(t, a, '加仓：' + why, s); }
// bak14：持仓报价 → 价值峰值 peakVal、代币价格峰值 peakPx
const HELPER = '0xF251F83e40a78868FcfA3FA4599Dad6494E46034', HI = new ethers.Interface(['function trySell(address token, uint256 amount) view returns (address tokenManager, address quote, uint256 funds, uint256 fee)']);
function trackVal(p, val, bal) { p.val = +val.toFixed(6); p.valAt = Date.now(); p.peakVal = Math.max(p.peakVal || 0, p.val); const n = Number(ethers.formatEther(bal)); if (n > 0) { p.px = val / n; p.peakPx = Math.max(p.peakPx || 0, p.px); } }
async function quotePos(p) { if (p.valAt && Date.now() - p.valAt < 8000) return; const bal = await read(p.token, erc20, 'balanceOf', [W.address]); if (bal === 0n) return;
  let out = null; if (p.platform === 'flap' && !p.graduated) out = await read(PORTAL, PI, 'quoteExactInput', [[p.token, ZERO, bal]]);
  else if (!p.graduated && p.platform !== 'dex') { const s = await read(HELPER, HI, 'trySell', [p.token, bal]).catch(() => null); out = s ? s.funds - s.fee : null;
    if (out != null && QP.isStock(p.quote)) { const k = (await QP.quotePx(p.quote).catch(() => null))?.bnb ?? QP.lastBnb(p.quote); out = k ? BigInt(Math.floor(Number(out) * k)) : null; } }   // four stock-quote curve pays the stock quote (NVDAB / ANTB …)
  if (out == null) out = (await L.bestSellPath(p.token, bal, p.quote && p.quote !== 'bnb' ? p.quote : null))?.out ?? null; if (out != null) trackVal(p, Number(ethers.formatEther(out)), bal); }
// bak14：AI 复评决定执行器（ai_review_decisions.jsonl，按 id 只执行一次）
const AID = D + 'ai_review_decisions.jsonl'; state.aiDone ||= {}; let aiBusy = false;
async function aiDecisions() { if (aiBusy || !fs.existsSync(AID)) return; aiBusy = true;
  try { for (const l of fs.readFileSync(AID, 'utf8').split('\n')) { if (!l.trim()) continue; let d; try { d = JSON.parse(l); } catch { continue; } if (!d.id || state.aiDone[d.id]) continue;
    const key = Object.keys(state.pos).find((k) => k.toLowerCase() === String(d.token).toLowerCase()); const p = key && state.pos[key];
    const done = (res, why) => { state.aiDone[d.id] = { res, at: ts() }; if (p) p.aiPendingAt = 0; save(); jl(F.dec, { act: 'ai-decision', id: d.id, token: d.token, sym: p?.symbol, decided: d.act, size: d.size, result: res, why, reason: d.reason }); log('🤖 AI 决定', p?.symbol || d.token, d.act, res, why || ''); };
    state.aiDone[d.id] = { res: 'running' }; if (p && (p.aiCount || 0) === 1 && !p.ai1Dec) p.ai1Dec = d.act; save();
    if (d.act === 'add' && p) await quotePos(p).catch(() => {});
    const c = EL.checkAiDecision(d, p, { dd: p ? EL.drawdown(p.peakPx, p.px) : null, capOk: (a) => capOk(a, p?.score?.score ?? p?.score ?? 0), k: p?.imageContext ? IMG.lastK(p.imageContext.id, p.token) : p ? KS.readK(p.token) : null });
    if (!c.ok) { done('skip', c.why); continue; }
    if (d.act === 'hold') { done('hold', d.reason); continue; }
    if (d.act === 'sell') { await doSell(p, `AI 复评卖出：${String(d.reason).slice(0, 200)}`); done(p.closed ? 'sold' : 'sell-failed', p.closed ? '' : '见 ledger/日志'); if (p.closed) alert({ kind: 'ai-sell', token: p.token, symbol: p.symbol, cost: p.cost, val: p.val, msg: `${p.symbol} 已按决定卖出：${d.reason}` }); continue; }
    const c0 = p.cost; p.lastAddAt = Date.now(); save(); await doBuyAdd(p, { ...state.seen[key] }, c.size, `AI 复评：${String(d.reason).slice(0, 200)}`, p.score?.score ?? p.score); done(p.cost > c0 ? 'added' : 'add-failed', `${c.size} BNB`); } }
  finally { aiBusy = false; } }
setInterval(() => aiDecisions().catch((e) => log('AI 决定出错', e.message)), 5000);
// ---------- stop-loss monitor ----------
async function monitor() {
  for (const p of Object.values(state.pos)) {
    if (p.closed || p.dead) continue;
    await tpCheck(p).catch((e) => log('止盈检查出错', p.symbol, e.message)); if (p.closed) continue;
    if (p.graduated) { await gradStop(p).catch((e) => log('毕业止损检查出错', p.symbol, e.message)); continue; }
    try {
      const pr = await progressOf(p); if (pr.grad) { p.graduated = true; save(); jl(F.dec, { act: 'graduated', token: p.token, sym: p.symbol, why: '已毕业，持有（用户手动卖）' }); if (!(p.cost > CFG.gradSlMinCost)) alert({ kind: 'graduated-unprotected', token: p.token, symbol: p.symbol, msg: `${p.symbol} 已毕业，本金 ${(+p.cost).toFixed(3)} BNB ≤ ${CFG.gradSlMinCost}，按规则外盘不设止损` }); continue; }
      p.peakProg = Math.max(p.peakProg || 0, pr.progress); p.last = p.lastProg = pr.progress; await quotePos(p).catch(() => {});
      let r = null; if (p.peakProg >= 80 && pr.progress <= 40) r = `内盘曾 ${p.peakProg.toFixed(0)}% 跌回 ${pr.progress.toFixed(0)}%`; else if (p.peakProg > 50 && pr.progress <= 25) r = `内盘曾 ${p.peakProg.toFixed(0)}% 跌回 ${pr.progress.toFixed(0)}%`; else if (Date.now() - p.buyAt > CFG.stopHours * 3600e3) r = `${CFG.stopHours} 小时未毕业`;
      if (r && ((p.sellErr || 0) < 8 || Date.now() >= (p.nextSellAt || 0))) await doSell(p, '止损：' + r);   // bak9：8 次失败后退避重试，不再永久停
    } catch (e) { log('监控出错', p.symbol, e.message); }
  }
  save();
}
// bak10：毕业后止损——只管本金 >0.2 BNB 的仓位；当前可卖价值 < 本金 40%（亏 >60%）就全部卖出
async function gradStop(p) {
  if (!(p.cost > CFG.gradSlMinCost)) return;
  if (Date.now() - (p.gsAt || 0) < CFG.gradSlEveryMs) return; p.gsAt = Date.now();
  const bal = await read(p.token, erc20, 'balanceOf', [W.address]); if (bal === 0n) { if (!DRY) { p.closed = true; p.closedWhy = '余额为 0'; save(); } return; }
  const best = await L.bestSellPath(p.token, bal, p.quote && p.quote !== 'bnb' ? p.quote : null); const val = best ? Number(ethers.formatEther(best.out)) : null;
  p.gradVal = val; p.gradValAt = Date.now(); if (val != null) trackVal(p, val, bal);
  if (val == null) { p.noQuote = (p.noQuote || 0) + 1; save(); if (p.noQuote >= CFG.deadAfter) await doSell(p, '毕业止损：连续无报价'); return; }   // bak11：无报价也计数，满 15 次去卖，卖不掉走归零
  p.noQuote = 0;
  if (val >= CFG.gradSlFrac * p.cost) return;
  const r = `毕业后价值 ${val.toFixed(4)} BNB < 本金 ${(+p.cost).toFixed(4)} 的 ${CFG.gradSlFrac * 100}%`;
  if ((p.sellErr || 0) < 8 || Date.now() >= (p.nextSellAt || 0)) await doSell(p, '毕业止损：' + r);
}
// 先手止盈：可卖价值 ≥ 2× 实际花费 → 卖出刚好收回本金的部分（+5% 余量抵滑点/税），其余继续拿；
// 买入有效分（含币安扣分后）≥ 85 的仓位不止盈。只止盈一次（tpDone）。外盘卖走 ft sell N%（内部 route_guard，不加 --force）；Flap 内盘走 Portal。
const TP = { mult: 2, buffer: 1.05, noTpScore: 85, everyMs: 15000, maxErr: 5 };
const posScore = (p) => Number(p.score && typeof p.score === 'object' ? p.score.score : p.score) || 0;
async function tpCheck(p) {
  if (p.closed || p.dead || p.selling || p.tpDone || p._replay || p.imageContext?.replay || !(p.cost > 0)) return;
  if (posScore(p) >= TP.noTpScore) { if (!p.tpExempt) { p.tpExempt = true; save(); jl(F.dec, { act: 'take-profit', token: p.token, sym: p.symbol, result: 'exempt', why: `买入有效分 ${posScore(p)} ≥ ${TP.noTpScore}，不止盈` }); } return; }
  if (Date.now() - (p.tpChkAt || 0) < TP.everyMs) return; p.tpChkAt = Date.now();
  p.valAt = 0; await quotePos(p);
  if (!(p.val >= TP.mult * p.cost)) return;
  const frac = Math.min(1, TP.buffer * p.cost / p.val);
  await doSellPart(p, frac, `止盈：价值 ${p.val.toFixed(4)} BNB ≥ 本金 ${(+p.cost).toFixed(4)} 的 ${TP.mult} 倍，卖 ${(frac * 100).toFixed(1)}% 收回本金，其余留着`);
}
async function doSellPart(p, frac, reason) {
  if (p.selling || p.closed) return; p.selling = true;
  return serial(async () => {
    if (!loggedIn) { await chkLogin(); if (!loggedIn) return log('止盈等待登录', p.symbol); }
    try {
      const bal = await read(p.token, erc20, 'balanceOf', [W.address]); if (bal === 0n) return;
      const pct = Math.min(100, Math.ceil(frac * 10000) / 100); const bnb0 = await L.bnbBal(W.address).catch(() => null); let quoted = null;
      const flapIn = p.platform === 'flap' && !p.graduated && (await flapState(p.token).then((s) => s.status === 1).catch(() => true));
      if (flapIn) {
        const amt = bal * BigInt(Math.round(pct * 100)) / 10000n;
        const cur = await read(p.token, erc20, 'allowance', [W.address, PORTAL]).catch(() => 0n); const permit = cur >= amt || DRY ? '0x' : await signPermit(p.token, amt);
        const q = await read(PORTAL, PI, 'quoteExactInput', [[p.token, ZERO, amt]]); quoted = Number(ethers.formatEther(q));
        await sendTx(`止盈卖 ${p.symbol}`, PORTAL, 0n, PI.encodeFunctionData('swapExactInput', [[p.token, ZERO, amt, L.minOut(q, CFG.slip), permit]]));
      } else { const r = await runFt(['sell', p.token, pct + '%', '--slip', String(CFG.slip)]); if (!r.ok) throw new Error(r.err.slice(-300)); }
      const bnb1 = await L.bnbBal(W.address).catch(() => null); const back = bnb0 != null && bnb1 != null ? +Number(ethers.formatEther(bnb1 - bnb0)).toFixed(6) : null;
      p.tpDone = true; p.tpAt = Date.now(); p.tpPct = pct; p.tpBnb = back ?? quoted; save();
      jl(F.led, { type: 'sell', partial: true, takeProfit: true, dry: DRY, token: p.token, symbol: p.symbol, pct, reason, bnbBack: back, bnbQuoted: quoted, cost: p.cost, val: p.val });
      jl(F.dec, { act: 'take-profit', token: p.token, sym: p.symbol, result: 'sold', pct, cost: p.cost, val: p.val, bnbBack: back ?? quoted, why: reason });
      alert({ kind: 'take-profit', token: p.token, symbol: p.symbol, cost: p.cost, val: p.val, pct, msg: `${p.symbol} 止盈：卖出 ${pct}% 收回本金约 ${(back ?? quoted ?? 0).toFixed(4)} BNB，其余继续持有` });
      log(`✓ 止盈 ${p.symbol} 卖 ${pct}%（${reason}）`);
    } catch (e) { p.tpErr = (p.tpErr || 0) + 1; jl(F.led, { type: 'error', side: 'sell', partial: true, takeProfit: true, dry: DRY, token: p.token, symbol: p.symbol, error: String(e.message).slice(0, 300) }); log('✗ 止盈卖失败', p.symbol, e.message);
      if (p.tpErr >= TP.maxErr) { p.tpDone = true; p.tpGaveUp = true; jl(F.dec, { act: 'take-profit', token: p.token, sym: p.symbol, result: 'gave-up', why: `止盈卖出连续失败 ${p.tpErr} 次，不再尝试（其他卖出规则照旧）` }); } save(); }
    finally { p.selling = false; }
  });
}
// ---------- intake + clusters ----------
const OKMODE = (t) => { const m = t.modeClass || '';
  if (t.platform === 'dex') return 'DEX 直开池：不走 T0，交给快速上涨队列';
  if (nvTradeable(t, isNvTok(t))) return nvAutoBuy() ? null : '股票计价池：自动买已关闭（NVDAB_AUTOBUY.off），只评分提醒';
  if (t.platform === 'flap') return /^flap-v\d+-open-bnb/.test(m) ? null : 'Flap 非 BNB / 非股票计价开放池（其他报价币 / NFT / agent）'; if (t.platform === 'four') return /four-classic-bnb|openfour/.test(m) ? null : 'four 非股票报价币池'; if (t.platform === 'gang') return /gang-v[123]/.test(m) ? null : 'GANG 未知模式'; if (t.platform === 'genius') return 'Genius 无买入路径'; return '未知平台'; };
function themeExtras(sc, key, now = Date.now(), extraTok = null) {
  const postAt = Date.parse(sc?.postAt);
  const cl = state.clusters[key];
  let herdN = 0; const seenToks = new Set();
  if (cl) for (const c of cl.cands) {
    seenToks.add(c.token);
    const row = state.seen[c.token];
    const launchMs = row?.blockTime ? row.blockTime * 1000 : c.at;
    if (Number.isFinite(postAt) && launchMs >= postAt && launchMs <= postAt + TH.BONUS.herdWindowMs) herdN++;
  }
  if (extraTok?.token && extraTok.blockTime && Number.isFinite(postAt) && !seenToks.has(extraTok.token)) {
    const launchMs = extraTok.blockTime * 1000;
    if (launchMs >= postAt && launchMs <= postAt + TH.BONUS.herdWindowMs) herdN++;
  }
  const follow = TH.followUpFor({ id: sc?.postId, created_at: sc?.postAt }, libPosts, now);
  let fastest = cl?.fastestGradSec ?? null;
  if (cl) for (const c of cl.cands) {
    const tr = LT[String(c.token || '').toLowerCase()];
    const snap = tr?.snaps?.at(-1);
    if (snap && (snap.grad || snap.progress >= 100) && (fastest == null || snap.ageS < fastest)) fastest = snap.ageS;
  }
  for (const w of Object.values(fgWatch)) {
    if (!w.gradAt || !w.t) continue;
    const row = state.seen[w.t.token];
    if (row?.kw !== key) continue;
    const sec = (w.gradAt - w.launch) / 1000;
    if (fastest == null || sec < fastest) fastest = sec;
  }
  return { herdN, followUp: !!follow, follow, themeFastestGradSec: fastest };
}
async function intake(t) {
  if (!t.token || state.seen[t.token]) return;
  const age = Date.now() / 1000 - (t.blockTime || 0);
  const nv = isNvTok(t), dex = t.platform === 'dex';
  const fgEligible = (!OKMODE(t) || /^gang-v[123]/.test(t.modeClass || '') || nv || dex);
  const plan = intakeWatchPlan({ ageS: age, isNv: nv, isDex: dex, fgEligible, replay: !!(DRY && t._replay) });
  const launch = (t.blockTime || Date.now() / 1000) * 1000;
  if (plan.heat && !heatWatch[t.token]) heatWatch[t.token] = { t, launch };   // late stock-quote / dex still heat-watched (≤6 h)
  if (plan.fg && !fgWatch[t.token]) fgWatch[t.token] = { t, launch, peak: 0, nv, direct: dex };
  if (plan.skipT0) {
    state.seen[t.token] = { token: t.token, platform: t.platform, mode: t.mode, modeClass: t.modeClass, quote: QP.quoteOf(t) || null, name: t.name, symbol: t.symbol, block: t.block, blockTime: t.blockTime, creator: t.creator, late: true };
    return save();
  }
  try { t._mcap = (await mcapUsd(t).catch(() => ({}))).mcapUsd ?? null; } catch {}
  // DRY replay only: score as of launch+15s (post-age decay uses the launch clock, not today's clock)
  const realNow = Date.now; if (DRY && t._replay && t.blockTime) Date.now = () => t.blockTime * 1000 + 15e3;   // restored right after T0 (sync section)
  let sc; try { sc = scoreWithEvidence(t); } catch (e) { Date.now = realNow; throw e; }
  if (!sc) { Date.now = realNow; return; }
  state.seen[t.token] = { token: t.token, platform: t.platform, mode: t.mode, modeClass: t.modeClass, quote: QP.quoteOf(t) || null, name: t.name, symbol: t.symbol, block: t.block, blockTime: t.blockTime, creator: t.creator, kw: sc.kw, _mcap: t._mcap, ...(t.imageContext?{imageContext:t.imageContext,imageRoute:t.imageRoute,originVerified:t.originVerified,creationStatus:t.creationStatus,imageEwxRow:t.imageEwxRow}:{}) };
  const skip = OKMODE(t);
  jl(F.dec, { act: 'scored', token: t.token, platform: t.platform, mode: t.modeClass, sym: t.symbol, name: t.name, ...sc, tierBnb: tierAmt(sc.score), skip, ...(isNvTok(t) ? { quote: qLabel(QP.quoteOf(t)), mcapUsd: t._mcap } : {}) });
  const postAgeH = sc.postAt ? (Date.now() - Date.parse(sc.postAt)) / 3600e3 : null;
  if (postAgeH !== null && postAgeH > CFG.maxPostAgeH) { Date.now = realNow; jl(F.dec, { act: 'skip', token: t.token, sym: t.symbol, why: `匹配的帖子已 ${postAgeH.toFixed(1)}h（>${CFG.maxPostAgeH}h），旧梗不买` }); return save(); }
  // bak12：旧打分退役，E/W/X 决定。T0
  if (DRY && process.env.EWX_DRY_FORCE && t._replay) sc.strong = true;   // 仅 dry 回放测试：强制 E=100 以走通 T1/W/X 路径
  const extras = themeExtras(sc, sc.kw, Date.now(), t);
  const bnp = FGG.binPenalty(t.name, t.symbol, 0); const ewxRow = { ...sc, name: t.name, sym: t.symbol, token: t.token, platform: t.platform, kw: sc.kw, ...extras, ...(bnp.hit ? { namePen: bnp.pen } : {}) };   // 名字含币安：E −15（bnCap 里扣）
  let t0; try { t0 = EX.stageT0(ewxRow); } finally { Date.now = realNow; } state.seen[t.token].ewxRow = ewxRow;
  // T0 试探不能只靠关键词——相关度 0（coinc 或 rel 0）且热度 0 时不试探（降为 wait，T1 仍按 E/W/X + 加仓闸）。核实过的 $SYMBOL strong 例外。
  if (t0.act === 'probe' && !sc.strong) { const relEff = sc.coinc ? 0 : (sc.parts?.rel ?? 25 * (sc.relv || 0)); if (!(relEff > 0) && !((sc.parts?.heat || 0) > 0)) { t0.act = 'wait'; t0.size = 0; t0.why = [t0.why, '纯关键词（rel 0 / heat 0）不试探'].filter(Boolean).join('；'); } }
  jl(F.dec, { act: 'ewx-T0', token: t.token, sym: t.symbol, ...(bnp.hit ? { namePen: `名字含币安 −${bnp.pen}` } : {}), E: t0.E, Eraw: t0.Eraw, Ebase: t0.Ebase, prior: t0.prior, t0: t0.act, why: t0.why, skip, herdN: extras.herdN, followUp: extras.followUp, gradSec: extras.themeFastestGradSec });
  if (t0.E >= CFG.xheatMin && (!skip || isNvTok(t) || t.platform === 'dex')) XNsafe.notify({ ca: t.token, name: t.name, symbol: t.symbol, platform: t.platform, score: t0.E, kw: sc.kw, reason: 'high-score', ...(isNvTok(t) ? { quote: qLabel(QP.quoteOf(t)) } : {}) });
  if (t0.E >= CFG.xheatMin && isNvTok(t)) alert({ kind: 'nvdab-high-score', token: t.token, symbol: t.symbol, E: t0.E, kw: sc.kw, mcapUsd: t._mcap, autoBuy: !skip, msg: `${qLabel(QP.quoteOf(t))} 计价新币 ${t.symbol} 评分 E ${t0.E}（${sc.kw}）${skip ? '，自动买关闭只提醒' : '，按 BNB 同规则处理'}` });
  if (t0.act === 'skip' || skip) return save();
  const key = sc.kw; const cl = state.clusters[key] ||= { first: Date.now(), cands: [], held: [], replaced: 0, decided: false };
  cl.cands.push({ token: t.token, score: t0.E, platform: t.platform, at: Date.now() }); save();
  if (t0.act === 'probe') { const n = openHeld(cl).filter((h) => h.platform === t.platform).length;
    if (n < EX.CFG.maxPerPlat) { cl.held.push({ token: t.token, platform: t.platform, buyers: 0 }); save(); doBuy({ ...state.seen[t.token] }, t0.size, `E/W/X T0 试探 E ${t0.E}`, t0.E).then(() => markFirstBuy(cl)).catch((e) => log('试探出错', e.message)); } }
  if (!cl.decided && cl.cands.length === 1) setTimeout(() => decide(key).catch((e) => log('decide 出错', e.message)), CFG.waitSec * 1000);
  else if (cl.decided) setTimeout(() => late(key, t.token).catch((e) => log('late 出错', e.message)), CFG.waitSec * 1000);
}
// bak12：E/W/X 快照与组评分
const LT = {};
function trk(tok, key) { const image = state.clusters[key]?.imageBatch; if (image) return IMG.tracker(image.eventId, tok);  const m = state.seen[tok]; const lk = tok.toLowerCase(); if (!LT[lk]) LT[lk] = newTracker({ ...(m.ewxRow || {}), token: tok, platform: m.platform, kw: m.kw, sym: m.symbol }, { block: m.block, blockTime: m.blockTime, creator: m.creator }); return LT[lk]; }
function metaFor(key, tok) { return state.clusters[key]?.imageBatch?.entries.find(e => e.t?.token === tok.toLowerCase())?.t || state.seen[tok]; }
async function ewxGroup(key) {
  const cl = state.clusters[key];
  if (cl.imageBatch) return IMG.refreshGroup(cl.imageBatch, {pos:state.pos}); const toks = [...new Set([...cl.cands.map((c) => c.token), ...cl.held.map((h) => h.token)])].filter((x) => state.seen[x]);
  for (const x of toks) { try { await ewxSnap(trk(x)); } catch (e) { log('ewx 快照出错', state.seen[x].symbol, e.message); } }
  const ts0 = toks.map(trk).filter((t) => t.snaps.length); if (!ts0.length) return null; const first = Math.min(...ts0.map((t) => t.born));
  const grp = ts0.map((t) => { const s = t.snaps.at(-1), p = t.snaps.at(-2); return { token: t.token, platform: t.platform, ageS: s.ageS, buyers: s.buyers, inflow: s.inflow, gross: s.gross, mcap: s.price ? s.price * 1e9 : null, prev: p && { ageS: p.ageS, inflow: p.inflow, buyers: p.buyers, gross: p.gross, mcap: p.price ? p.price * 1e9 : null }, enrich: { top1Share: s.top1Share, botShare: s.botShare, creatorBuy: s.creatorBuy } }; });
  const w = EX.scoreW(grp, {});
  let fastest = cl.fastestGradSec ?? null;
  for (const tr of ts0) { const s0 = tr.snaps.at(-1); if (s0 && (s0.grad || s0.progress >= 100) && (fastest == null || s0.ageS < fastest)) fastest = s0.ageS; }
  if (fastest != null) cl.fastestGradSec = fastest;
  const rows = w.rows.map((r) => { const t = LT[r.token.toLowerCase()], s = t.snaps.at(-1), row = state.seen[Object.keys(state.seen).find((k) => k.toLowerCase() === r.token)] ;
    const extras = themeExtras(row?.ewxRow || {}, key, Date.now());
    if (fastest != null) extras.themeFastestGradSec = fastest;
    if (row) row.ewxRow = { ...(row.ewxRow || {}), ...extras };
    if (extras.follow && !cl.followNoted) {
      cl.followNoted = true;
      TH.noteFollowUpRescore({ source_post_id: row?.ewxRow?.postId, follow_post_id: extras.follow.id, follow_by: extras.follow.by, theme: key, leaderToken: w.leader || null, at: new Date().toISOString() });
    }
    const e = EX.scoreE(row?.ewxRow || {}); const E = EX.bnCap(e.E, e, s.buyers);
    const x = EX.scoreX({ runUp: t.price0 && s.price ? s.price / t.price0 : 1, buyTax: s.bt, sellTax: s.st, slip: s.slip || 0, delayS: Math.max(0, t.born - first) + Math.max(0, s.ageS || 0), progress: s.progress || 0 });
    const tok = row?.token || r.token; const pos = state.pos[tok]; return { ...r, token: tok, E, X: x.X, xParts: x.parts, buyers: s.buyers, inflow: s.inflow, held: pos && !pos.closed ? pos.cost : 0, s }; });
  return { w, rows };
}
async function decide(key) {
  const cl = state.clusters[key]; cl.decided = true; const g = await ewxGroup(key); if (!g) return jl(F.dec, { act: 'cluster', key, why: '无快照' });
  const per = {}; for (const h of openHeld(cl)) per[h.platform] = (per[h.platform] || 0) + 1; for (const r of g.rows) if (r.held) per[r.platform] = Math.max(0, (per[r.platform] || 0) - 1);
  for (const r of g.rows) { const k = cl.imageBatch ? r.k : KS.readK(r.token); if (k) { r.K = k.K; r.Ek = KS.eForTier(r.E, k); } }   // bak16：K 通常此时未就绪 → 正常档位
  const pick = EL.pickT1(g.rows, per);
  jl(F.dec, { act: 'cluster', key, stage: 'T1', cands: g.rows.map((r) => `${metaFor(key, r.token).symbol}@${r.platform}:E${r.E}/W${r.W}/${r.role}#${r.rank}/X${r.X}/${r.buyers}买家→${r.d?.act}${r.d?.size ? ' ' + r.d.size : ''}${r.d?.why ? '(' + r.d.why + ')' : ''}`), picked: pick.map((r) => `${metaFor(key, r.token).symbol} ${r.size}`) });
  [...g.rows].sort((a, b) => a.rank - b.rank).slice(0, 2).forEach((r, i) => XNsafe.notify({ ca: r.token, name: metaFor(key, r.token).name, symbol: metaFor(key, r.token).symbol, platform: r.platform, score: r.E, kw: key, reason: `leader${i + 1}` }));
  for (const r of pick) { if (!cl.held.some((h) => h.token === r.token)) cl.held.push({ token: r.token, platform: r.platform, buyers: r.buyers }); save();
    await doBuy({ ...metaFor(key, r.token) }, r.size, `${r.act === 'add' ? '加仓：' : ''}E/W/X T1 簇「${key}」E ${r.E} ${r.role}#${r.rank} X ${r.X}`, r.E); markFirstBuy(cl); }
  armHold(key);
}
const openHeld = (cl) => cl.held.filter((h) => state.pos[h.token] && !state.pos[h.token].closed).map((h) => ({ ...h, platform: h.platform || state.pos[h.token].platform }));
function markFirstBuy(cl) { if (!cl.firstBuyAt && openHeld(cl).length) { cl.firstBuyAt = Date.now(); save(); } }
async function late(key, tok) {
  const cl = state.clusters[key]; if (cl.pruned) return; const g = await ewxGroup(key); if (!g) return;
  const me = g.rows.find((r) => r.token === tok); if (!me) return; const oh = openHeld(cl); const nOn = oh.filter((h) => h.platform === me.platform).length;
  const d = EL.size(me.E, me.role, me.rank, me.X, 0);
  if (!(d.size > 0)) return jl(F.dec, { act: 'late-skip', key, token: tok, E: me.E, W: me.W, role: me.role, rank: me.rank, X: me.X, why: d.why });
  if (nOn < EX.CFG.maxPerPlat) { cl.replaced = (cl.replaced || 0) + 1; cl.held.push({ token: tok, platform: me.platform, buyers: me.buyers }); save();
    await doBuy({ ...state.seen[tok] }, d.size, `E/W/X 簇「${key}」后来者（旧的保留）E ${me.E} ${me.role}#${me.rank} X ${me.X}`, me.E); return markFirstBuy(cl); }
  const heldRows = g.rows.filter((r) => oh.some((h) => h.token === r.token)); const weak = EL.replaceTarget(heldRows, me);
  jl(F.dec, { act: 'challenger-check', key, token: tok, enabled: CFG.snReplace, role: me.role, W: me.W, weak: weak?.token });
  if (weak && CFG.snReplace) { cl.held.push({ token: tok, platform: me.platform, buyers: me.buyers }); save();
    await Promise.all([doBuy({ ...state.seen[tok] }, d.size, `E/W/X 簇「${key}」挑战者替换 E ${me.E} X ${me.X}`, me.E), doSell(state.pos[weak.token], `同名挑战者替换（${key}）`)]); return markFirstBuy(cl); }
  jl(F.dec, { act: 'late-skip', key, token: tok, why: `${me.platform} 已持 ${nOn} 个同名，且不是可替换的挑战者` });
}
// bak12：持仓复评（60–180s 每分钟，30 分钟内每 2 分钟，之后每 10 分钟，至 12h）。新卖出/加仓只记 shadow
function armHold(key) { const cl = state.clusters[key]; if (cl.holdArmed) return; cl.holdArmed = true; save(); const t0 = cl.firstBuyAt || Date.now();
  const tick = async () => { const age = (Date.now() - t0) / 1000; if (age > 12 * 3600 || !openHeld(cl).length && age > 1800) return;
    try { await holdReview(key); } catch (e) { log('复评出错', e.message); } setTimeout(tick, (age < 180 ? 60 : age < 1800 ? 120 : 600) * 1000); };
  setTimeout(tick, 60e3); }
async function holdReview(key) { const cl = state.clusters[key]; const g = await ewxGroup(key); if (!g) return; const prevL = cl.lastLeader; cl.lastLeader = g.w.leader;
  for (const r of g.rows) { const p = state.pos[r.token]; if (!p || p.closed || (cl.imageBatch && p.imageContext?.id !== cl.imageBatch.eventId)) continue; const t = trk(r.token, key), s = r.s, p0 = t.snaps.at(-2) || s;
    const inD = s.inflow - p0.inflow; p.inflowStreak = inD > 0 ? (p.inflowStreak || 0) + 1 : 0; p.cost0 ||= p.cost;
    const d = EX.review(r.E, { w: r, X: r.X, inflowDelta: inD, inflowStreak: p.inflowStreak, earlyExit: s.earlyExit, leaderSwitched: !!prevL && prevL !== g.w.leader, peakProg: p.peakProg || 0, last: p.last ?? 0, ageH: (Date.now() - p.buyAt) / 3600e3, ageS: (Date.now() - p.buyAt) / 1000, graduated: !!p.graduated, adds: p.adds, lastAddAt: p.lastAddAt, now: Date.now(), cost: p.cost, cost0: p.cost0, buyers: s.buyers, enrich: { top1Share: s.top1Share, botShare: s.botShare, creatorBuy: s.creatorBuy } });
    const k = cl.imageBatch ? r.k : KS.readK(r.token); { const d2 = KS.kAdd(d, r.E, k, { cost: p.cost, cost0: p.cost0, X: r.X }, EX); if (d2 !== d) { jl(F.dec, { act: 'k-adj', token: r.token, K: k?.K, from: d.act + ' ' + (d.size || ''), to: d2.act + ' ' + (d2.size || '') }); Object.assign(d, d2); if (d2.act !== 'add') delete d.size; } }
    const gt = EL.gateReview(d, { addOn: CFG.ewxAddOn }); jl(F.dec, { act: 'ewx-review', key, token: r.token, sym: p.symbol, E: r.E, W: r.W, role: r.role, rank: r.rank, X: r.X, result: d.act, why: d.why, size: d.size, exec: !!gt.exec, shadowOnly: !!gt.shadow, note: gt.note });
    if (gt.shadow) jl(D + 'ewx_live_questions.jsonl', { key, token: r.token, sym: p.symbol, act: d.act, why: d.why, size: d.size });
    await quotePos(p).catch(() => {}); const dd = EL.drawdown(p.peakPx, p.px), ai = EL.aiMode(p);
    const plan = EL.reviewPlan(d, gt, { ai, pendingAt: p.aiPendingAt, dd, aiCount: p.aiCount || 0, ai1At: p.ai1At, ai1Dec: p.ai1Dec, firstBuyAt: cl.firstBuyAt || p.buyAt }); if (plan.note) jl(F.dec, { act: 'ewx-plan', key, token: r.token, sym: p.symbol, ai, dd, note: plan.note, proposed: d.act });
    if (plan.sell) { log('↓ 复评卖出', p.symbol, d.why); await doSell(p, `E/W/X 复评：${d.why}（${key}）`); }
    if (plan.add) { p.lastAddAt = Date.now(); save(); await doBuyAdd(p, { ...metaFor(key, r.token) }, d.size, `E/W/X ${d.why}`, r.E); }
    if (plan.post) { p.aiPendingAt = Date.now(); p.aiCount = plan.n; if (plan.n === 1) p.ai1At = Date.now(); save(); const body = EL.reviewPayload(r, p, d, { aiReviewN: plan.n, key, inflowDelta: inD, buyers: s.buyers, top1Share: s.top1Share, botShare: s.botShare, creatorBuy: s.creatorBuy, dd, k });
      const st = await XNsafe.postReview(body); jl(F.dec, { act: 'ai-review-post', key, token: r.token, sym: p.symbol, status: st, proposed: d.act }); log('🤖 复评交给 AI', p.symbol, st); } }
  save();
}
// 30 min after first buy: rank all same-name holdings, keep top 2, sell rest (state persisted -> survives restart)
async function pruneScan() {
  for (const [key, cl] of Object.entries(state.clusters)) {
    if (cl.pruned || !cl.firstBuyAt || Date.now() - cl.firstBuyAt < SN.PRUNE_MS) continue;
    cl.pruned = true; save(); const oh = openHeld(cl);
    if (oh.length <= SN.KEEP) { jl(F.dec, { act: 'prune', key, why: `同名持仓 ${oh.length} 个 ≤ ${SN.KEEP}，全部保留` }); continue; }
    const g = await ewxGroup(key).catch(() => null); const rows = []; for (const h of oh) { const wr = g?.rows.find((x) => x.token === h.token); const pr = await progressOf(state.pos[h.token]).catch(() => null); rows.push({ token: h.token, platform: h.platform, sym: state.pos[h.token].symbol, W: wr?.W ?? 0, buyers: wr?.buyers, grad: !!pr?.grad }); }
    const r = EX.cull(rows); jl(F.dec, { act: 'prune', by: 'W', key, keep: r.keep.map((x) => `${x.sym}@${x.platform}:W${x.W}`), sell: r.sell.map((x) => `${x.sym}@${x.platform}:W${x.W}`), rows });
    for (const x of r.sell) { const p = state.pos[x.token]; if (x.grad) p.graduated = true; await doSell(p, `同名 30 分钟对比淘汰（${key}，W ${x.W}）`); }
  }
}
for (const [k, cl] of Object.entries(state.clusters)) if (!cl.decided && cl.cands?.length) { if (Date.now() - cl.first < 120e3) setTimeout(() => decide(k).catch((e) => log('decide 出错', e.message)), CFG.waitSec * 1000); else { cl.decided = true; cl.stale = true; } }   // bak11：重启后未决定的簇
for (const p of Object.values(state.pos)) p.selling = false;
setTimeout(() => { for (const [k, cl] of Object.entries(state.clusters)) { if (openHeld(cl).length && cl.cands?.length) { cl.holdArmed = false; armHold(k); } } }, 5000);   // bak12：重启后恢复复评
setInterval(() => pruneScan().catch((e) => log('prune 出错', e.message)), 30000);

// ---------- fast-graduation handoff ----------
const FGQ = D + 'fastgrad_queue.jsonl', FGD = D + 'fastgrad_decisions.jsonl';   // paper mode shares the queue so the AI review also runs in simulation
const fgWatch = {}; state.fgQueued ||= {}; state.fgDone ||= {};
async function dexInfo(tok) { try { const j = await (await fetch('https://api.dexscreener.com/tokens/v1/bsc/' + tok)).json(); const p = j.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0]; return p ? { mcap: p.marketCap || p.fdv || null, pool: p.pairAddress, dex: p.dexId } : {}; } catch { return {}; } }
let fgBusy = false;
// 入队后立即唤醒 AI 复评，不等 15 分钟一轮。POST 到例程 webhook（默认 TwittrAPI 推送例程，kind:"fastgrad_review"），
// 20 秒内入队的合成一批，全局每 60 秒最多 1 次；失败只记日志，15 分钟定时例程照旧兜底。开关：meme/FG_WEBHOOK.on（存在才发）；
// 目标：meme/fastgrad_webhook.json {"url":..., "authEnv":"NOTIFY_WEBHOOK_AUTH"}。日志 fastgrad_webhook.jsonl（不记 URL / 密钥）。
const FGW = { on: D + 'FG_WEBHOOK.on', conf: D + 'fastgrad_webhook.json', log: D + (DRY ? 'fastgrad_webhook.dry.jsonl' : 'fastgrad_webhook.jsonl'), batchMs: 20e3, minGapMs: 60e3 };
const fgHookQ = new Map(); let fgHookTimer = null, fgHookLast = 0;
function fgHook(row) {
  try { if (!fs.existsSync(FGW.on)) return; } catch { return; }
  fgHookQ.set(row.address, { address: row.address, name: row.name, symbol: row.symbol, platform: row.platform, trigger: row.trigger, mcapUsd: row.mcapUsd ?? null, buyers: row.buyers ?? null, quote: row.quote || null, queuedAt: row.queuedAt });
  if (!fgHookTimer) fgHookTimer = setTimeout(fgHookFlush, FGW.batchMs);
}
async function fgHookFlush() {
  fgHookTimer = null; if (!fgHookQ.size) return;
  const wait = fgHookLast + FGW.minGapMs - Date.now(); if (wait > 0) { fgHookTimer = setTimeout(fgHookFlush, wait); return; }
  const tokens = [...fgHookQ.values()]; fgHookQ.clear(); fgHookLast = Date.now();
  const body = { kind: 'fastgrad_review', at: new Date().toISOString(), queueFile: 'meme/fastgrad_queue.jsonl', decisionsFile: 'meme/fastgrad_decisions.jsonl', tokens };
  const rec = { at: body.at, n: tokens.length, tokens: tokens.map((t) => `${t.symbol}:${t.address}`) };
  try {
    if (DRY) return fs.appendFileSync(FGW.log, JSON.stringify({ ...rec, status: 'dry' }) + '\n');
    let c = {}; try { c = JSON.parse(fs.readFileSync(FGW.conf, 'utf8')); } catch {}
    const url = c.url, raw = process.env[c.authEnv || 'NOTIFY_WEBHOOK_AUTH'] || '';
    if (!url || !raw) return fs.appendFileSync(FGW.log, JSON.stringify({ ...rec, status: 'no-config' }) + '\n');
    const auth = /^[A-Za-z][A-Za-z0-9+.-]*\s+\S/.test(raw) ? raw : `Bearer ${raw}`;
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    fs.appendFileSync(FGW.log, JSON.stringify({ ...rec, status: r.status }) + '\n'); log('⚡ 即时复评已唤醒', tokens.map((t) => t.symbol).join(','), r.status);
  } catch (e) { try { fs.appendFileSync(FGW.log, JSON.stringify({ ...rec, err: String(e.message).slice(0, 120) }) + '\n'); } catch {} log('即时复评唤醒失败（15 分钟例程兜底）', String(e.message).slice(0, 80)); }
}
// market cap straight from the token's V2 pool (DexScreener often has not indexed a 1-minute-old pair)
const PAIRI = new ethers.Interface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)', 'function totalSupply() view returns (uint256)']);
const FACI = new ethers.Interface(['function getPair(address,address) view returns (address)']);
async function poolMcap(t) {
  const qa = t.quote && t.quote !== 'bnb' ? t.quote.toLowerCase() : QP.WBNB; let pair = t.pair;
  if (!pair) { pair = await read('0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', FACI, 'getPair', [t.token, qa]); if (/^0x0+$/.test(pair)) return null; }
  const [[r0, r1], t0, sup] = await Promise.all([read(pair, PAIRI, 'getReserves'), read(pair, PAIRI, 'token0'), read(t.token, PAIRI, 'totalSupply')]);
  const tokIs0 = t0.toLowerCase() === t.token.toLowerCase(); const rq = Number(tokIs0 ? r1 : r0), rt = Number(tokIs0 ? r0 : r1); if (!(rt > 0)) return null;
  const qUsd = qa === QP.WBNB ? await QP.bnbUsdOnchain() : qa === '0x55d398326f99059ff775485246999027b3197955' ? 1 : QP.isStock(qa) ? (await QP.quotePx(qa)).usd : null;   // all 18 decimals on BSC 
  return qUsd ? Math.round(rq / rt * Number(sup) / 1e18 * qUsd) : null;
}
async function fgScan() {
  if (fgBusy) return; fgBusy = true;
  try {
    for (const [tok, w] of Object.entries(fgWatch)) {
      const ageS = (Date.now() - w.launch) / 1000;
      if (ageS > 330 || state.fgQueued[tok]) { delete fgWatch[tok]; continue; }
      try {
        let why = null, pr = { grad: true, progress: 100 }, mcPool = null;
        if (w.direct) {
          const b = await buyers(w.t).catch(() => ({ buyers: null })); w.buyers = b.buyers;
          mcPool = await poolMcap(w.t).catch(() => null); if (mcPool && w.mc0 == null) w.mc0 = mcPool;
          why = directWhy({ ageS, buyers: b.buyers, mcap: mcPool, mc0: w.mc0 });
        } else {
          pr = await progressOf({ token: tok, platform: w.t.platform }); w.peak = Math.max(w.peak, pr.progress || 0); if (pr.grad && !w.gradAt) w.gradAt = Date.now();
          if (pr.grad && ageS <= 300) why = `上线 ${Math.round(ageS)} 秒内毕业`;
          else if (ageS <= 120 && w.peak >= 80) why = `${Math.round(ageS)} 秒内内盘到 ${w.peak.toFixed(0)}%`;
          else if (ageS <= 180 && ageS > 60) { const b = await buyers(w.t).catch(() => ({ buyers: null })); if (b.buyers >= 60) why = `${Math.round(ageS)} 秒内 ${b.buyers} 个独立买家`; w.buyers = b.buyers; }
          if (why && w.nv) {   // stock-quote quality gate (NVDAB / ANTB …: curves graduate after a tiny raise)
            const b = await buyers(w.t).catch(() => ({ buyers: null })); w.buyers = b.buyers;
            mcPool = pr.grad ? await poolMcap({ ...w.t, quote: QP.quoteOf(w.t) || QP.NVDAB }).catch(() => null) : (await mcapUsd(w.t, 0).catch(() => ({}))).mcapUsd ?? null;
            if (!nvGradOk({ buyers: b.buyers, mcap: mcPool })) { w.nvWeak = why; why = null; }
            else why += `（${qLabel(QP.quoteOf(w.t))} 计价，${b.buyers} 买家，市值 ${mcPool ? Math.round(mcPool / 1e3) + 'K' : '?'}）`;
          }
        }
        if (!why) continue;
        const b = w.buyers ?? (await buyers(w.t).catch(() => ({ buyers: null }))).buyers;
        const di = pr.grad ? await dexInfo(tok) : {}; const mc = di.mcap ?? mcPool ?? (await mcapUsd(w.t).catch(() => ({}))).mcapUsd ?? null;
        const q = QP.quoteOf(w.t);
        const row = { queuedAt: new Date().toISOString(), address: tok, name: w.t.name, symbol: w.t.symbol, platform: w.t.platform, modeClass: w.t.modeClass, launchTime: new Date(w.launch).toISOString(), gradTime: pr.grad ? new Date().toISOString() : null, graduated: pr.grad, progress: pr.grad ? 100 : +(+pr.progress).toFixed(1), buyers: b, mcapUsd: mc, pool: di.pool || w.t.pair || null, dex: di.dex || null, trigger: why, ...(q ? { quote: qLabel(q) } : {}), ...(w.direct ? { direct: true } : {}) };
        state.fgQueued[tok] = { mcap: mc, at: Date.now(), symbol: w.t.symbol, platform: w.t.platform, name: w.t.name, quote: q || null, block: w.t.mintBlock ?? w.t.block ?? null, blockTime: w.t.blockTime ?? null, creator: w.t.creator ?? null }; save();
        fs.appendFileSync(FGQ, JSON.stringify(row) + '\n'); jl(F.dec, { act: 'fastgrad-queued', token: tok, sym: w.t.symbol, why }); fgHook(row); log('⚡ 快速毕业入队', w.t.symbol, why); delete fgWatch[tok];
      } catch (e) {}
    }
  } finally { fgBusy = false; }
}
// ---------- slow heat watch for NVDAB-quoted + direct-DEX tokens (6 h, DexScreener batch of 30, every 2 min) ----------
const heatWatch = {};
// rebuild after a restart from the detector output (last 6 h)
try { const st0 = fs.statSync(D + 'new_tokens.jsonl'); const n0 = Math.min(st0.size, 16 << 20); const b0 = Buffer.alloc(n0); const fd0 = fs.openSync(D + 'new_tokens.jsonl', 'r'); fs.readSync(fd0, b0, 0, n0, st0.size - n0); fs.closeSync(fd0);
  const now0 = Date.now() / 1000; for (const l of b0.toString().split('\n').slice(1)) { try { const r = JSON.parse(l); if (r.token && now0 - (r.blockTime || 0) < HEAT.maxAgeMin * 60 && (isNvTok(r) || r.platform === 'dex')) heatWatch[r.token] ||= { t: r, launch: r.blockTime * 1000 }; } catch {} } } catch {}
let heatBusy = false;
async function heatScan() {
  if (heatBusy) return; heatBusy = true;
  try {
    const now = Date.now(); const toks = [];
    for (const [tok, w] of Object.entries(heatWatch)) { if ((now - w.launch) / 60e3 > HEAT.maxAgeMin || state.fgQueued[tok]) { delete heatWatch[tok]; continue; } toks.push(tok); }
    for (let i = 0; i < toks.length; i += 30) {
      const part = toks.slice(i, i + 30); let j = [];
      try { j = await (await fetch('https://api.dexscreener.com/tokens/v1/bsc/' + part.join(','), { signal: AbortSignal.timeout(8000) })).json(); } catch { continue; }
      if (!Array.isArray(j)) continue;
      const best = {}; for (const p of j) { const a = String(p.baseToken?.address || '').toLowerCase(); if (!heatWatch[a]) continue; if (!best[a] || (p.liquidity?.usd || 0) > (best[a].liquidity?.usd || 0)) best[a] = p; }
      for (const [tok, p] of Object.entries(best)) {
        const w = heatWatch[tok]; const ageMin = (now - w.launch) / 60e3; const mcap = p.marketCap || p.fdv || null; const buys1h = p.txns?.h1?.buys ?? 0; const liq = p.liquidity?.usd ?? 0;
        const why = heatWhy({ ageMin, mcap, buys1h, liq }); if (!why || state.fgQueued[tok]) continue;
        const q = QP.quoteOf(w.t); const b = (await buyers(w.t).catch(() => ({ buyers: null }))).buyers;
        const row = { queuedAt: new Date().toISOString(), address: tok, name: w.t.name, symbol: w.t.symbol, platform: w.t.platform, modeClass: w.t.modeClass, launchTime: new Date(w.launch).toISOString(), gradTime: null, graduated: true, progress: 100, buyers: b, mcapUsd: mcap, pool: p.pairAddress || null, dex: p.dexId || null, trigger: why, heat: { buys1h, sells1h: p.txns?.h1?.sells ?? null, vol1h: p.volume?.h1 ?? null, chg1h: p.priceChange?.h1 ?? null, liq }, ...(q ? { quote: qLabel(q) } : {}), ...(w.t.platform === 'dex' ? { direct: true } : {}) };
        state.fgQueued[tok] = { mcap, at: Date.now(), symbol: w.t.symbol, platform: w.t.platform, name: w.t.name, quote: q || null, heat: true, block: w.t.mintBlock ?? w.t.block ?? null, blockTime: w.t.blockTime ?? null, creator: w.t.creator ?? null }; save();
        fs.appendFileSync(FGQ, JSON.stringify(row) + '\n'); jl(F.dec, { act: 'fastgrad-queued', token: tok, sym: w.t.symbol, why }); fgHook(row); log('🔥 升温入队', w.t.symbol, why); delete heatWatch[tok];
      }
    }
  } finally { heatBusy = false; }
}
setInterval(() => heatScan().catch((e) => log('升温扫描出错', e.message)), HEAT.everyMs);
const fgFirstSeen = {}; let fgDecBusy = false;   // 闸门要几十秒，防止 10 秒定时器重入同一决定
async function fgDecisions() { if (fgDecBusy) return; fgDecBusy = true; try { await fgDecisionsRun(); } finally { fgDecBusy = false; } }
async function fgDecisionsRun() {
  if (!fs.existsSync(FGD)) return;
  const lines = fs.readFileSync(FGD, 'utf8').split('\n').filter((l) => l.trim());
  for (const l of lines) {
    let d; try { d = JSON.parse(l); } catch { continue; }
    const tok = String(d.address || '').toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(tok)) continue;
    const id = tok; if (state.fgDone[id]) continue; fgFirstSeen[id] ||= Date.now();
    const done = (res, why) => { state.fgDone[id] = { res, why, at: ts() }; save(); jl(F.dec, { act: 'fastgrad-decision', token: tok, result: res, why, decision: d }); log('⚡ 决定', tok.slice(0, 10), res, why); };
    if (d.action !== 'buy') { done('ignored', 'action 不是 buy'); continue; }
    const dt = Date.parse(d.time || d.decidedAt || '') || fgFirstSeen[id];
    if (Date.now() - dt > 30 * 60e3) { done('skip', '决定已超过 30 分钟'); continue; }
    const key = Object.keys(state.fgQueued).find((k) => k.toLowerCase() === tok);
    if (!key) { done('skip', '不在快速毕业队列里'); continue; }
    const q = state.fgQueued[key];
    if (Object.values(state.pos).some((p) => p.token.toLowerCase() === tok)) { done('skip', '已持有，不重复买'); continue; }
    let amt = Math.min(CFG.tiers[0][1], Number(d.amountBNB) || 0); if (!(amt > 0)) { done('skip', 'amountBNB 无效'); continue; }
    const sc0 = Number(d.score) || 0; const bnp = FGG.binPenalty(q.name ?? d.name, q.symbol ?? d.symbol, sc0); const sc = bnp.eff; const pn = bnp.note ? bnp.note + '；' : '';   // 名字含币安 −15，之后门槛/档位/额度都用有效分
    if (sc < 70) { done('skip', `${pn}有效分 ${sc} < 70`); continue; }
    amt = Math.min(amt, tierAmt(sc)); if (!(amt > 0)) { done('skip', `${pn}有效分 ${sc} 无对应档位`); continue; }
    if (!capOk(amt, sc)) { done('skip', `${pn}额度：已花 ${state.spent.toFixed(3)}，${amt} 超出（分数 ${sc}）`); continue; }
    const r = await route(key); if (r.venue !== 'pancake-v2') { done('skip', `还没有外盘路线（${r.venue}）`); continue; }
    const now = (await dexInfo(key)).mcap ?? (await mcapUsd({ token: key, platform: q.platform }, 0).catch(() => ({}))).mcapUsd;
    if (q.mcap && now && now > 3 * q.mcap) { done('skip', `市值 ${Math.round(now)} 已超过入队值 ${Math.round(q.mcap)} 的 3 倍`); continue; }
    // AI 说买还不够——同名正主禁买 + E/W/X 的 W（市值/买家/增速/集中度/机器人/创建者）+ 底线；数据缺失一律不买
    { const meta = FGG.localIndex().byTok.get(tok) || {}; const blks = [q.block, meta.mintBlock, meta.block].map((x) => Number(x)).filter((x) => x > 0);
      let g; try { g = await FGG.gateLive(P, { token: key, name: q.name ?? meta.name, symbol: q.symbol ?? meta.symbol, platform: q.platform ?? meta.platform, block: blks.length ? Math.min(...blks) : null, blockTime: q.blockTime ?? meta.blockTime ?? null, creator: q.creator ?? meta.creator ?? '', mcapNow: now ?? null, queueMcap: q.mcap ?? null }); }
      catch (e) { g = { ok: false, why: `数据缺失：维度闸门出错（${String(e.message).slice(0, 120)}），不买` }; }
      jl(F.dec, { act: 'fastgrad-gate', token: tok, sym: q.symbol, aiScore: sc0, effScore: sc, ...(bnp.hit ? { namePen: bnp.note } : {}), ok: !!g.ok, why: g.why, data: g.data || null, info: g.info || null }); log('⚡ 维度闸门', q.symbol, g.ok ? '通过' : '拦下', g.why);
      if (!g.ok) { done('skip', pn + '维度闸门：' + g.why); continue; } }
    state.fgDone[id] = { res: 'buying', at: ts() }; save();
    { const _m = FGG.localIndex().byTok.get(tok) || {}; var _fgBlk = [q.block, _m.mintBlock, _m.block].map((x) => Number(x)).filter((x) => x > 0); }
    await doBuy({ token: key, platform: 'dex', symbol: q.symbol, name: q.name, kw: 'fastgrad', dex: true, quote: q.quote || null, block: _fgBlk.length ? Math.min(..._fgBlk) : null, pair: q.pair || q.pool || null }, amt, '快速毕业外盘买入：' + String(d.reason || '').slice(0, 200), sc);
    const ok = Object.values(state.pos).some((p) => p.token === key);
    done(ok ? 'bought' : 'failed', pn + (ok ? `${amt} BNB（有效分 ${sc}）` : '买入失败，见 ledger'));
  }
}
setInterval(() => fgScan().catch(() => {}), 15000); setInterval(() => fgDecisions().catch((e) => log('fg 决定出错', e.message)), 10000);
// ---------- disabled-by-default image-context intake ----------
// Reuses decide/holdReview/prune/doBuy/global spent+positions. NOT the fastgrad handoff.
let imageBusy = false;
async function imageTick() {
  if (!IMG.enabled() || imageBusy) return;
  imageBusy = true;
  try {
    const observations = imageJSONL(D + 'image_observations.jsonl');
    state.imageDone ||= {};
    for (const q of imageJSONL(D + 'image_context_queue.jsonl')) {
      if (state.imageDone[q.batch_id]) continue;
      const batch = await IMG.prepare(q, observations);
      // Complete all candidates, including low-E/unsupported/unsafe ones, before dispatch.
      const g = await IMG.refreshGroup(batch, {pos:state.pos,respectT0:true});
      state.imageDone[q.batch_id] = {at:Date.now(),replay:batch.queue.replay}; save();
      for (const e of batch.entries) jl(F.dec, {act:'image-scored',eventId:batch.eventId,token:e.address,
        E:e.latest?.E??e.E??null,X:e.latest?.X??null,decision:e.decision,error:e.error||null,
        sourceKind:'community-association',officialMention:false,replay:batch.queue.replay});
      // Historical replays can be scored but never create live clusters, timers, buys, or notifications.
      if (batch.queue.replay) continue;
      // Fresh, independently proven original-platform tokens reuse ORIGINAL intake, including its 120s gate.
      for(const e of batch.entries)if(e.t&&IMG.existingNewImage(e.t))await intake({...e.t,imageEwxRow:e.score});
      const oldBatch={...batch,entries:batch.entries.filter(e=>!e.t||!IMG.existingNewImage(e.t))};
      if(!g.rows.length||!oldBatch.entries.length)continue;
      const key = 'image:' + batch.eventId;
      const cl = state.clusters[key] ||= {first:Date.now(),cands:[],held:[],replaced:0,decided:false,imageBatch:oldBatch};
      const merged = new Map((cl.imageBatch.entries || []).map(e=>[e.id,e]));
      for (const e of oldBatch.entries) merged.set(e.id,e);
      cl.imageBatch = {...oldBatch,entries:[...merged.values()]};
      for (const e of oldBatch.entries) if (e.t && !cl.cands.some(c=>c.token===e.t.token)) {
        cl.cands.push({token:e.t.token,score:e.latest?.E??e.E,platform:e.t.platform,at:Date.now()});
        // Discovery stays event-keyed; state.seen is only set after an actual image position is booked.
      }
      save();
      setTimeout(()=>decide(key).catch(e=>log('image decide error',e.message)),CFG.waitSec*1000);
    }
  } finally {imageBusy=false;}
}
setInterval(()=>imageTick().catch(e=>log('image intake rejected',e.message)),60000);


// ---------- @aoi_sola own-text CA (BSC auto-buy / other-chain alert) ----------
const AOI_META = new ethers.Interface(['function name() view returns (string)', 'function symbol() view returns (string)']);
function aoiLookupNewToken(addr) {
  const want = String(addr || '').toLowerCase();
  try {
    const file = D + 'new_tokens.jsonl'; const st = fs.statSync(file); const n = Math.min(st.size, 2 * 1024 * 1024);
    const b = Buffer.alloc(n); const fd = fs.openSync(file, 'r'); fs.readSync(fd, b, 0, n, st.size - n); fs.closeSync(fd);
    let hit = null;
    for (const l of b.toString().split('\n')) {
      if (!l.trim()) continue;
      try { const t = JSON.parse(l); if (String(t?.token || '').toLowerCase() === want) hit = t; } catch {}
    }
    return hit;
  } catch { return null; }
}
function aoiTaxPct(v) {
  const n = Number(v); if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1e10) return n / 1e16; // flap-style 1e16 = 1%
  if (n > 100) return n / 100;   // basis points
  return n;                      // already percent
}
async function aoiOnBsc(addr) {
  try {
    const code = await L.rpc((p) => p.getCode(addr));
    return !!(code && code !== '0x');
  } catch { return null; }
}
async function aoiNotify(payload) {
  const rec = { ts: new Date().toISOString(), kind: 'aoi_sola_ca', dry: DRY, ...payload };
  try { fs.appendFileSync(ALERTS, JSON.stringify(rec) + '\n'); } catch {}
  try { fs.appendFileSync(D + (DRY ? 'aoi_sola_webhook.dry.jsonl' : 'aoi_sola_webhook.jsonl'), JSON.stringify({ at: rec.ts, event: rec.event, token: rec.token, chain: rec.chain, tweet: rec.tweet_id, status: DRY ? 'dry' : 'local' }) + '\n'); } catch {}
  if (DRY) return log('[dry] AOI_SOLA_CA', rec.event, rec.symbol || rec.token || rec.chain || '');
  try {
    if (!fs.existsSync(FGW.on)) return;
    let c = {}; try { c = JSON.parse(fs.readFileSync(FGW.conf, 'utf8')); } catch {}
    const url = c.url, raw = process.env[c.authEnv || 'NOTIFY_WEBHOOK_AUTH'] || '';
    if (!url || !raw) return;
    const auth = /^[A-Za-z][A-Za-z0-9+.-]*\s+\S/.test(raw) ? raw : `Bearer ${raw}`;
    const body = { kind: 'aoi_sola_ca', flag: 'AOI_SOLA_CA', ...payload, at: rec.ts };
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    fs.appendFileSync(D + 'aoi_sola_webhook.jsonl', JSON.stringify({ at: rec.ts, event: rec.event, token: rec.token, status: r.status }) + '\n');
    log('⚡ AOI_SOLA_CA 已通知例程', rec.event, rec.symbol || rec.token || '', r.status);
  } catch (e) { log('AOI_SOLA_CA 例程通知失败', String(e.message).slice(0, 80)); }
}
async function aoiResolve(addr) {
  const on = await aoiOnBsc(addr);
  if (on === false) return { onBsc: false };
  if (on == null) return { onBsc: null, error: 'BSC getCode failed' };
  const known = aoiLookupNewToken(addr);
  let name = known?.name || '', symbol = known?.symbol || '', platform = known?.platform || null, quote = known?.quote || null;
  if (!symbol || !name) {
    const [nm, sy] = await Promise.all([read(addr, AOI_META, 'name').catch(() => ''), read(addr, AOI_META, 'symbol').catch(() => '')]);
    name = name || nm || ''; symbol = symbol || sy || '';
  }
  if (!platform) {
    try {
      const s = await flapState(addr);
      if (s && Number.isFinite(s.status) && s.status === 1) {
        platform = 'flap';
        const tax = Math.max(aoiTaxPct(s.bt), aoiTaxPct(s.st));
        if (tax > 10) return { onBsc: true, platform, name, symbol, quote, taxBlock: `Flap 买卖税 ${tax.toFixed(1)}%>10%` };
      }
    } catch {}
  }
  return { onBsc: true, platform: platform || 'dex', name, symbol: symbol || addr.slice(0, 8), quote };
}
let aoiQOff = 0, aoiBusy = false;
async function aoiTick() {
  if (aoiBusy) return; aoiBusy = true;
  try {
    const f = AOI.QUEUE_FILE;
    if (!fs.existsSync(f)) return;
    const sz = fs.statSync(f).size; if (sz < aoiQOff) aoiQOff = 0; if (sz <= aoiQOff) return;
    const b = Buffer.alloc(sz - aoiQOff); const fd = fs.openSync(f, 'r'); fs.readSync(fd, b, 0, b.length, aoiQOff); fs.closeSync(fd);
    aoiQOff = sz;
    const lines = b.toString().split('\n').filter((l) => l.trim());
    for (const l of lines) {
      let rec; try { rec = JSON.parse(l); } catch { continue; }
      if (rec?.flag !== 'AOI_SOLA_CA') continue;
      if (rec.action === 'alert_other_chain') continue; // routine alerts from ingest; do not double-buy
      if (rec.action !== 'auto_buy_bsc') continue;
      for (const addr of rec.addresses || []) {
        const tok = String(addr).toLowerCase();
        if (state.aoiSolaBought[tok] || (state.pos[tok] && !state.pos[tok].closed)) {
          jl(F.dec, { act: 'skip-buy', token: tok, why: 'AOI_SOLA_CA 已买过或已持有（每 CA 只买一次）' });
          continue;
        }
        const tried = state.aoiSolaTried[tok];
        if (tried && Date.now() - tried.at < 10 * 60e3) continue;
        const info = await aoiResolve(tok);
        if (info.onBsc === false) {
          state.aoiSolaTried[tok] = { at: Date.now(), why: 'not_bsc' }; save();
          await aoiNotify({ event: 'not_bsc', action: 'alert_other_chain', auto_buy: false, token: tok, chain: 'unknown_non_bsc', tweet_id: rec.tweet_id, url: rec.url, text: rec.text, note: '0x in her post has no bytecode on BSC; not buying' });
          continue;
        }
        if (info.onBsc == null) {
          state.aoiSolaTried[tok] = { at: Date.now(), why: 'codecheck_failed' }; save();
          jl(F.dec, { act: 'skip-buy', token: tok, why: 'AOI_SOLA_CA：BSC 合约检查失败，不买' });
          await aoiNotify({ event: 'check_failed', action: 'skip', token: tok, tweet_id: rec.tweet_id, url: rec.url, why: info.error || 'getCode failed' });
          continue;
        }
        if (info.taxBlock) {
          state.aoiSolaTried[tok] = { at: Date.now(), why: info.taxBlock }; save();
          jl(F.dec, { act: 'skip-buy', token: tok, why: 'AOI_SOLA_CA：' + info.taxBlock });
          await aoiNotify({ event: 'skipped', action: 'skip', token: tok, symbol: info.symbol, name: info.name, tweet_id: rec.tweet_id, url: rec.url, why: info.taxBlock });
          continue;
        }
        const amt = tierAmt(AOI.BUY_SCORE); const sc = AOI.BUY_SCORE;
        const tkn = { token: tok, platform: info.platform, symbol: info.symbol, name: info.name, aoiSolaCa: true, quote: info.quote || null, ...(info.platform === 'dex' ? { dex: true } : {}) };
        const why = 'AOI_SOLA_CA 本人帖 BSC 合约买入' + (rec.url ? ' ' + rec.url : '');
        const spent0 = state.spent; const had = !!(state.pos[tok] && !state.pos[tok].closed);
        try { await doBuy(tkn, amt, why, sc); }
        catch (e) { jl(F.led, { type: 'error', side: 'buy', token: tok, error: String(e.message).slice(0, 300) }); log('✗ AOI_SOLA_CA 买失败', info.symbol, e.message); }
        const bought = !!(state.pos[tok] && !state.pos[tok].closed) && (!had || state.spent > spent0);
        state.aoiSolaTried[tok] = { at: Date.now(), why: bought ? 'bought' : 'attempted' };
        if (bought) { state.aoiSolaBought[tok] = { at: Date.now(), tweet: rec.tweet_id, amt, url: rec.url }; }
        save();
        await aoiNotify({
          event: bought ? 'bought' : (DRY ? 'dry_buy' : 'buy_attempted'),
          action: 'auto_buy_bsc', auto_buy: true, bought: !!bought, dry: DRY,
          token: tok, symbol: info.symbol, name: info.name, platform: info.platform,
          amt, scoreUsed: sc, tweet_id: rec.tweet_id, url: rec.url,
          note: bought || DRY ? `主钱包按先手买入线 ${amt} BNB` : 'buy attempted but position not booked; see live_decisions',
        });
      }
    }
  } finally { aoiBusy = false; }
}

// ---------- tail detector output ----------
const NT = D + 'new_tokens.jsonl'; let off = fs.statSync(NT).size, buf = '';
let postsLiveMtime = 0;
function recentUnseenTokens(maxAgeS = 150) {
  try {
    const st = fs.statSync(NT); const readN = Math.min(st.size, 512 * 1024);
    const b = Buffer.alloc(readN); const fd = fs.openSync(NT, 'r'); fs.readSync(fd, b, 0, readN, st.size - readN); fs.closeSync(fd);
    const nowS = Date.now() / 1000; const out = [];
    for (const l of b.toString().split('\n').slice(1)) {
      if (!l.trim()) continue;
      try { const t = JSON.parse(l); if (t?.token && !state.seen[t.token] && nowS - (t.blockTime || 0) <= maxAgeS) out.push(t); } catch {}
    }
    return out;
  } catch { return []; }
}
function reloadLibIfChanged() {
  let mt = 0; try { mt = fs.statSync(D + 'posts_live.json').mtimeMs; } catch {} try { mt += fs.statSync(KA.POST_ALIAS_FILE).mtimeMs; } catch {} try { mt += fs.statSync(KA.DICT_FILE).mtimeMs; } catch {}   // 别名文件变了也重载
  if (!mt || mt === postsLiveMtime) return;
  const before = new Set(libPostIds), kb = new Set(lib.map((e) => e.kw + '|' + e.post.id)); loadLib(); postsLiveMtime = mt;
  let added = 0; for (const id of libPostIds) if (!before.has(id)) added++; if (!added) for (const e of lib) if (!kb.has(e.kw + '|' + e.post.id)) { added++; break; }   // 后补的别名也补扫 120 秒内的新币
  if (added) for (const t of recentUnseenTokens()) intake(t).catch((e) => log('词库更新补扫出错', e.message));
}
async function tail() { reloadLibIfChanged(); const sz = fs.statSync(NT).size; if (sz < off) off = 0; if (sz > off) { const fd = fs.openSync(NT, 'r'); const b = Buffer.alloc(sz - off); fs.readSync(fd, b, 0, b.length, off); fs.closeSync(fd); off = sz; buf += b.toString(); const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) { if (!l.trim()) continue; try { intake(JSON.parse(l)); } catch {} } } }
const stats = { pid: process.pid, dry: DRY, started: ts() };
setInterval(() => tail().catch(() => {}), 300); setInterval(() => aoiTick().catch((e) => log('AOI_SOLA_CA 队列出错', e.message)), 300); setInterval(() => monitor().catch(() => {}), 10000); setInterval(chkLogin, 60000);
setInterval(() => fs.writeFileSync(F.status, JSON.stringify({ ...stats, at: ts(), loggedIn, spent: state.spent, open: Object.values(state.pos).filter((p) => !p.closed).map((p) => ({ sym: p.symbol, platform: p.platform, cost: p.cost, peakProg: p.peakProg, last: p.last, val: p.val, peakVal: p.peakVal, px: p.px, peakPx: p.peakPx, dd: EL.drawdown(p.peakPx, p.px), ai: EL.aiMode(p), graduated: !!p.graduated })), libKws: lib.length }, null, 1)), 5000);
if (DRY && process.argv.includes('--replay')) { const H = +process.argv[process.argv.indexOf('--replay') + 1] || 2; const rs = fs.readFileSync(NT, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && Date.now() / 1000 - r.blockTime < H * 3600).filter((r) => process.env.REPLAY_FILTER !== 'nvdab' || isNvTok(r)).filter((r) => !process.env.REPLAY_TOKENS || process.env.REPLAY_TOKENS.toLowerCase().split(',').includes(String(r.token).toLowerCase())); log('[dry] 回放', rs.length, '个代币'); (async () => { for (const r of rs) await intake({ ...r, _replay: true }).catch((e) => log('回放出错', e.message)); log('[dry] 回放完成'); })(); }
await chkLogin(); log(`live 启动 ${DRY ? 'DRY' : 'REAL'} pid ${process.pid} 词条 ${lib.length} 已花 ${state.spent}`);
if (process.argv.includes('--test')) { const t = JSON.parse(process.argv[process.argv.indexOf('--test') + 1]); console.log(JSON.stringify(score(t))); process.exit(0); }
