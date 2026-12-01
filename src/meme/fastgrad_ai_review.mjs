#!/usr/bin/env node
// 快速毕业 AI 复评（热门币捕捉）。--live：每个入队币由 AI 打分，写 fastgrad_decisions.jsonl（buy / skip），live.mjs 再按
// 维度闸门 / 买家闸 / 额度 / 档位等全部检查决定是否真的买（模拟盘不会真买）。没有 AI 密钥时只用程序核验的「自然龙头通道」。
// 本脚本自己不交易。
// 用法：
//   node meme/fastgrad_ai_review.mjs --loop            # 常驻轮询队列，只评启动后新入队的币
//   node meme/fastgrad_ai_review.mjs --backfill=30     # 回测最近 30 个已有 bot 决定的币（写 *_backfill.jsonl）
//   node meme/fastgrad_ai_review.mjs --token=0x...     # 单个币（不入 seen）
// 密钥只从环境变量 OPENAI_API_KEY 读（.env），不打印、不落盘。可用 OPENAI_BASE_URL 指向兼容 OpenAI 接口的其他服务。
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import '../core/env.mjs';
import { settings } from '../core/settings.mjs';
import { nameKeys, localIndex, queueMcaps, dsTokens, dsSearch, sameName, binPenalty } from './fg_gate.mjs';
import * as PA from './post_archive.mjs';
import { chainBuyerStats } from './fg_chain.mjs';   // 
import { isStockQuoteLabel } from '../stock_quotes.mjs';   // 
const D = MEME_DIR;
const F = { queue: D + 'fastgrad_queue.jsonl', botDec: D + 'fastgrad_decisions.jsonl', out: D + 'fastgrad_ai_review.jsonl', bf: process.env.FG_BF_FILE || D + 'fastgrad_decisions_openai_backfill.jsonl',
  seen: D + 'fastgrad_seen_ai.json', usage: D + 'openai_usage.jsonl', posts: D + 'posts_live.json', log: D + 'fastgrad_ai_review.log' };
const MODEL = process.env.FG_OPENAI_MODEL || settings().ai?.model || 'gpt-5.5'; const EFFORT = process.env.FG_OPENAI_EFFORT || settings().ai?.effort || 'low'; const VISION = process.env.FG_OPENAI_VISION ? process.env.FG_OPENAI_VISION !== '0' : settings().ai?.vision !== false;
const API_BASE = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const PRICE = { 'gpt-5.5': [5, 0.5, 30], 'gpt-5.4': [2.5, 0.25, 15], 'gpt-5.4-mini': [0.75, 0.075, 4.5], 'gpt-4.1-mini': [0.4, 0.1, 1.6], 'gpt-4.1': [2, 0.5, 8], 'gpt-4o-mini': [0.15, 0.075, 0.6], 'gpt-5-mini': [0.25, 0.025, 2] };   // $/1M：输入、缓存输入、输出
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rdJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const rdL = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const log = (...a) => { const s = new Date().toISOString() + ' ' + a.join(' '); console.log(s); try { fs.appendFileSync(F.log, s + '\n'); } catch {} };
const K = (n) => n == null ? '?' : '$' + (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : (n / 1e3).toFixed(1) + 'K');
const bj = (iso) => iso ? new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(5, 16).replace('T', ' ') : '?';

const SYSTEM = `你是 BSC meme 币「先手 快速毕业复评」的打分员。只能根据给你的数据判断，数据没有就当没有，不要编。输出严格 JSON：{"score":0-100整数,"decision":"buy"|"skip","reason":"中文，80-250字，写清关键数据与理由"}。
规则（必须遵守）：
1. 买入线 70：score≥70 才能 decision=buy；绝大多数币应 skip，分数通常 5-40。
2. 名字或符号含「币安/幣安/Binance」：最终分要 −15（你给的 score 已经扣过）。
3. 同名仿盘一律不买：同主题/同名的更早币已经跑出来（明显更高市值）时，本币是跟风仿盘 → skip。同名币一窝蜂时只有真实买家最多、市值最高的那个才算龙头。
4. 硬性底线（不满足就 skip）：市值 ≥ $15K（维度闸门地板）；真实买家 ≥10（不含机器人），最大买家占比 ≤90%。
5. DEX 直开（direct）且流动性 ≥ 市值：部署者自己加池，市值是虚的 → skip，低分。
6. 机器人刷量：触发买家数远高于 DexScreener 真实买单数、5 分钟买多卖极少且无讨论 → skip。
7. 注意：flap 平台的合约尾号 7777、four 的 ffff/4444 是平台默认靓号，本身不是坏信号。真正要扣分的是批量刷量系列：DEX 直开的生肖/属X/星座/emoji 名、ANT/Uranus/GTA/Batman 等一模板批量发的币，且没有真实催化剂 → skip。
8. 强加分只给真实催化剂：CZ（cz_binance）、何一（heyibinance）、Musk（elonmusk）、Binance 官方的帖子直接对应本币主题，且发帖时间与上线时间吻合（几分钟内）。数据里「名字命中帖子」那一行是程序做的匹配，命中且时间吻合就是强催化剂。同名币一窝蜂时，入队市值/买家明显最高的那个是龙头（可以买），其余是仿盘。有强催化剂 + 是龙头 + 满足底线 → 通常 70-80 分可买；没有这类催化剂的币很难到 70。
9. 计价币：BNB/WBNB 计价，以及币安代币化股票计价（NVDAB、ANTB、QQQB、SPCXB、BNCB 等「股票代码+B」计价币），一律按同样规则正常打分，计价币本身不扣分、不跳过；只有其他计价币（如 USDT 或别的 meme 币）的池子首买跳过。
10. X 搜索不可用时不要假装搜过。
11. 语义催化剂也算：币名可以是帖子内容的中文翻译、中文社区给的外号/梗（例如英文帖 "Binance will remain standing" → 屹立不倒；何一晒出亏损一个亿 → 亿姐；帖子图片里的表情包/文字 → 币名）、或帖子讨论的热点人物/口号（例如 Musk 连发某人 → 该人物口号）。只要上线时间紧跟帖子（几分钟内）且本币是同名龙头，就算强催化剂。你要主动做中英翻译与谐音/外号推理，但要在 reason 里写清对应的是哪条帖子；对不上就不要硬套。
12. 附带的图片是监控账号上线前 30 分钟内帖子的配图，用来判断币名是否来自图里的内容。
13. 有机龙头通道：数据里「有机龙头通道（程序核验）：符合」时，表示程序已核实：BNB/股票计价、链上真实买家 ≥150（已排除机器人/路由合约）、最大买家 ≤10%、是近 7 天 BSC 同名币里的龙头、入队市值 ≥ $200K。此时「没有 CZ/何一/Musk/币安帖子催化」不再是不买的理由；只要没有其他红旗（刷量/假市值/自加池/明显仿盘/机器人占比过高/数据矛盾），应给 70-80 分并 decision=buy。有红旗照样 skip。「不符合」时按第 8 条照旧。
buy 时理由里写风险。`;

function posts(q) { const L = Date.parse(q.launchTime) || Date.parse(q.queuedAt) || Date.now(); const w = PA.window(L, 3 * 3600e3, 90e3).slice(0, 40);
  const imgs = []; const lines = w.map((p) => { const dm = Math.round((L - p.t) / 60e3); const nImg = p.media.length + (p.quoted?.media?.length || 0);
    if (VISION && dm <= 30 && dm >= -2) for (const u of [...p.media, ...(p.quoted?.media || [])]) if (imgs.length < 4) imgs.push({ u, tag: `@${p.author} ${bj(new Date(p.t).toISOString())}` });
    return `[${bj(new Date(p.t).toISOString())} 上线前${dm}分钟 @${p.author}${p.reply ? ' 回复' : ''}${p.views ? ' 浏览' + p.views : ''}] ${p.text.replace(/\s+/g, ' ').replace(/https?:\/\/\S+/g, '[链接]').slice(0, 320)}${nImg ? ` [带图${nImg}张]` : ''}${p.quoted ? ` [引用 @${p.quoted.author}: ${p.quoted.text.replace(/\s+/g, ' ').slice(0, 200)}]` : ''}`; });
  return { lines, imgs, all: w }; }

async function gather(q, { backfill = false } = {}) {
  const tok = q.address.toLowerCase(); const at = Date.parse(q.queuedAt) || Date.now();
  let ds = null; try { const m = await dsTokens([tok]); const ps = (m[tok] || []).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0)); const p = ps[0];
    if (p) ds = { pairs: ps.map((x) => String(x.pairAddress || '').toLowerCase()), dex: p.dexId, quote: p.quoteToken?.symbol, mcap: p.marketCap || p.fdv || null, liq: p.liquidity?.usd ?? null, m5: p.txns?.m5, h1: p.txns?.h1, h24: p.txns?.h24, vol1h: p.volume?.h1, chg5m: p.priceChange?.m5, chg1h: p.priceChange?.h1, pairCreated: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null, pools: ps.length }; } catch (e) { ds = { err: String(e.message).slice(0, 80) }; }
  // 同名（修正，2026-12-01）：只比 BSC 上本币发射前 7 天内发射的同名币；市值必须"可信"（有流动性和成交支撑）。
  //   旧版把 DexScreener 搜到的任何年代老币、自己加池的假市值（几千万~几十亿美元）都算进"更早同名币最高市值"，把龙头判成仿盘（TCC 的 $30.05M 即此类）。
  const idx = localIndex(); const qrows0 = rdL(F.queue); const qByTok = new Map(); for (const r of qrows0) { const a = r.address?.toLowerCase(); if (a && !qByTok.has(a)) qByTok.set(a, r); }
  const me = { name: q.name, symbol: q.symbol }; const cand = new Map(); const L0 = Date.parse(q.launchTime) || at; const PEER_MS = 7 * 86400e3;
  const meRow = idx.byTok.get(tok);
  for (const k of nameKeys(me)) for (const a of idx.byKey.get(k) || []) { if (a === tok) continue; const r = idx.byTok.get(a); if (!r?.blockTime) continue; const t = r.blockTime * 1000; if (t >= L0 || L0 - t > PEER_MS) continue; cand.set(a, { token: a, launch: new Date(t).toISOString(), platform: r.platform, src: 'local' }); }
  let oldSkipped = 0;
  try { for (const p of await dsSearch(q.symbol || q.name)) { const b = p.baseToken || {}; const a = String(b.address || '').toLowerCase(); if (a === tok || !sameName(me, b) || cand.has(a)) continue; if (!p.pairCreatedAt || p.pairCreatedAt >= L0 || L0 - p.pairCreatedAt > PEER_MS) { if (p.pairCreatedAt && p.pairCreatedAt < L0) oldSkipped++; continue; } const r = idx.byTok.get(a); if (r?.blockTime && (r.blockTime * 1000 >= L0 || L0 - r.blockTime * 1000 > PEER_MS)) continue; cand.set(a, { token: a, launch: new Date(p.pairCreatedAt).toISOString(), platform: p.dexId, src: 'dexscreener' }); } } catch {}
  const peers = [...cand.values()]; const top = peers.sort((a, b) => Date.parse(a.launch) - Date.parse(b.launch)).slice(-60);
  try { const m = await dsTokens(top.map((p) => p.token)); for (const p of top) { const ps = m[p.token] || []; const best = ps.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0]; p.mcapNow = best ? (best.marketCap || best.fdv || null) : null; p.liq = best?.liquidity?.usd ?? null; p.vol24h = best?.volume?.h24 ?? null; p.buys24 = best?.txns?.h24?.buys ?? null; } } catch {}
  // 可信市值：池子流动性 ≥ $3K、24h 成交 ≥ $10K 或买单 ≥ 30、市值 ≤ 40×流动性（假池/刷价排除）；入队市值只认非 DEX 直开的内盘毕业且 < $20M
  const cred = (p) => p.mcapNow != null && (p.liq || 0) >= 3e3 && ((p.vol24h || 0) >= 1e4 || (p.buys24 || 0) >= 30) && p.mcapNow <= 40 * (p.liq || 0);
  let fakeSkipped = 0;
  for (const p of top) { const qr = qByTok.get(p.token); const qOk = qr && qr.mcapUsd && !qr.direct && qr.mcapUsd < 2e7 && (!qr.quote || /^(bnb|wbnb)$/i.test(qr.quote) || isStockQuoteLabel(qr.quote));
    p.queuedMcap = qOk ? qr.mcapUsd : null; p.credNow = cred(p) ? p.mcapNow : null; p.best = Math.max(p.queuedMcap || 0, p.credNow || 0) || null;
    if (!p.best && Math.max(p.mcapNow || 0, qr?.mcapUsd || 0) >= 1e5) fakeSkipped++; }
  const peerLines = top.filter((p) => p.best).sort((a, b) => b.best - a.best).slice(0, 8)
    .map((p) => `${p.token.slice(0, 6)}…${p.token.slice(-4)} 上线${bj(p.launch)}（早本币${Math.round((L0 - Date.parse(p.launch)) / 60e3)}分钟） ${p.platform || ''} 入队市值${K(p.queuedMcap)} 现市值${K(p.credNow)} 流动性${K(p.liq)} 24h量${K(p.vol24h)}`);
  // 链上买家（复评时实时统计，截至入队时刻；读不到 = 未知，绝不是 0）
  let chain = null, chainErr = null;
  if (meRow?.block) { try { chain = await chainBuyerStats({ token: tok, block: Number(meRow.block), blockTime: meRow.blockTime, creator: meRow.creator }, { atMs: at, sources: [q.pool, ...(ds?.pairs || [])], deadlineMs: 20000 }); } catch (e) { chainErr = String(e.message).slice(0, 80); } }
  else chainErr = '本地无发射区块';
  // 之前的决定（同队列，早于本币入队）
  const prev = rdL(F.botDec).filter((d) => Date.parse(d.time || '') < at && d.address?.toLowerCase() !== tok).slice(-12);
  const qrows = qrows0; const qName = new Map(qrows.map((r) => [r.address?.toLowerCase(), `${r.name}/${r.symbol}`]));
  const prevLines = prev.map((d) => `${bj(d.time)} ${qName.get(d.address?.toLowerCase()) || d.address?.slice(0, 10)} ${d.action} ${d.score}`);
  // 催化剂：帖子文本命中名字/符号（归一后小写包含）
  const keys = [q.name, q.symbol].filter(Boolean).map((x) => String(x).normalize('NFKC').toLowerCase().trim()).filter((k) => k.length >= 2);
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hitOf = (txt, k) => /^[\x00-\x7f]+$/.test(k) ? (k.replace(/[^a-z0-9]/g, '').length >= 3 && new RegExp('(^|[^a-z0-9])' + esc(k).replace(/\s+/g, '\\s*') + '($|[^a-z0-9])').test(txt)) : txt.replace(/\s+/g, '').includes(k.replace(/\s+/g, ''));
  const PP = posts(q); const hits = []; for (const p of PP.all) { if (Date.parse(q.launchTime) - p.t > 3 * 3600e3) continue; const tx = (p.text + ' ' + (p.quoted?.text || '')).normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g, ' '); if (keys.some((k) => hitOf(tx, k))) hits.push(`@${p.author} ${bj(new Date(p.t).toISOString())}（上线前 ${Math.round((Date.parse(q.launchTime) - p.t) / 1000)} 秒）`); }
  const dsLive = ds && !ds.err ? { liq: ds.liq, mcap: ds.mcap } : null;
  const maxPeer = Math.max(0, ...top.map((p) => p.best || 0));
  if (backfill && ds && !ds.err) ds = { dex: ds.dex, quote: ds.quote, pools: ds.pools, pairCreated: ds.pairCreated, note: '回测：现在的市值/成交不代表入队时，已省略' };
  const G = { tok, ds, dsLive, hits, maxPeer, peerTotal: peers.length, peerLines, prevLines, posts: PP.lines, imgs: PP.imgs, backfill, chain, chainErr, oldSkipped, fakeSkipped }; G.organic = organicCheck(q, G); return G;
}

function userMsg(q, g) {
  return [
    `待评币：${q.name} / ${q.symbol}  CA ${q.address}`,
    `平台 ${q.platform}  模式 ${q.modeClass || '?'}  ${q.direct ? 'DEX直开' : '内盘毕业'}  计价 ${q.quote || 'BNB'}  上线 ${bj(q.launchTime)}（北京）入队 ${bj(q.queuedAt)}`,
    `触发：${q.trigger}  入队时记录买家 ${q.buyers ?? '未知'}${q.buyers === 0 || q.buyers == null ? '（当时读取失败，不代表 0）' : ''}  入队市值 ${K(q.mcapUsd)}  池 ${q.pool || '?'} ${q.dex || ''}${q.heat ? '  升温：' + JSON.stringify(q.heat) : ''}`,
    `名字含币安：${binPenalty(q.name, q.symbol, 0).hit ? '是（score 需 −15）' : '否'}；合约尾号：${q.address.slice(-4)}`,
    g.backfill ? '注意：这是回测，下面 DexScreener 数据是现在的，不是入队时的；以入队时数据为主。' : '',
    g.chain ? `链上买家（复评时按入队时刻统计，不含池子/路由合约）：真实买家 ${g.chain.buyers}、持币地址 ${g.chain.holders}、最大买家占买入量 ${(g.chain.top1Share * 100).toFixed(1)}%、同块批量疑似机器人 ${(g.chain.botShare * 100).toFixed(0)}%、开发者自买 ${g.chain.creatorBuy ? '是' : '否'}（Transfer ${g.chain.logs} 条）` : `链上买家：读取失败（${g.chainErr || '?'}），买家数未知，不是 0`,
    `DexScreener：${g.ds ? JSON.stringify({ ...g.ds, pairs: undefined }) : '无数据'}`,
    g.dsLive?.liq != null && g.dsLive?.mcap ? `流动性/市值 = ${(g.dsLive.liq / g.dsLive.mcap).toFixed(2)}${q.direct && g.dsLive.liq >= 0.9 * g.dsLive.mcap ? '（DEX直开且流动性≥市值 → 自己加池，必须 skip）' : ''}` : '',
    `名字命中帖子：${g.hits.length ? g.hits.join('；') : '无'}`,
    `有机龙头通道（程序核验）：${g.organic?.ok ? '符合' : '不符合（' + (g.organic?.why || ['?']).join('、') + '）'}`,
    `同名比较范围：只算 BSC 上本币发射前 7 天内发射、市值有流动性和成交支撑的同名币（已排除 ${g.oldSkipped || 0} 个 7 天前的老项目、${g.fakeSkipped || 0} 个假市值/无成交的同名币）。`,
    `同名更早币可信最高市值 ${K(g.maxPeer || null)}，本币入队市值 ${K(q.mcapUsd)} → ${q.mcapUsd && q.mcapUsd > g.maxPeer ? '本币市值最高（像龙头）' : g.maxPeer ? '已有更早同名币市值更高（像仿盘）' : '无更早的同名币（本币是第一个 → 龙头候选）'}`,
    `近 7 天同名/近似名更早的币共 ${g.peerTotal} 个，可信市值最高的：${g.peerLines.length ? '\n  ' + g.peerLines.join('\n  ') : '无'}`,
    `最近队列里其他币的决定：${g.prevLines.length ? '\n  ' + g.prevLines.join('\n  ') : '无'}`,
    `监控账号（CZ/何一/Musk/币安/币安中文等）上线前 3 小时内的帖子（新→旧，含引用；上线前 30 分钟内的图片附在后面）：${g.posts.length ? '\n  ' + g.posts.join('\n  ') : '无'}`,
    'X 搜索：本脚本无 X 访问，未搜索 CA，也看不到别人的回复。',
  ].filter(Boolean).join('\n');
}

async function ask(q, g, purpose) {
  const key = process.env.OPENAI_API_KEY; if (!key) throw new Error('OPENAI_API_KEY 未设置');
  const isR = /^(gpt-5|o\d)/.test(MODEL); const content = [{ type: 'text', text: userMsg(q, g) }];
  for (const im of g.imgs || []) { content.push({ type: 'text', text: `图片：${im.tag}` }); content.push({ type: 'image_url', image_url: { url: im.u, detail: 'low' } }); }
  const body = { model: MODEL, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: g.imgs?.length ? content : content[0].text }], ...(isR ? { reasoning_effort: EFFORT } : { temperature: 0 }) };
  const t0 = Date.now();
  let r, j; for (let i = 0; i < 3; i++) { r = await fetch(API_BASE + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify(body), signal: AbortSignal.timeout(60e3) });
    j = await r.json().catch(() => ({})); if (r.ok) break; if (r.status === 400 && body.messages[1].content !== content[0].text && /image|url|download/i.test(JSON.stringify(j.error || ''))) { body.messages[1].content = content[0].text; continue; } if (r.status !== 429 && r.status < 500) break; await sleep(5000 * (i + 1)); }
  if (!r.ok) throw new Error(`OpenAI ${r.status} ${j?.error?.code || j?.error?.type || ''}`);
  const u = j.usage || {}; const nz = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0); const cached = nz(u.prompt_tokens_details?.cached_tokens); const pr = PRICE[MODEL] || PRICE['gpt-4.1-mini'];
  // t1008 fix (2026-11-24): missing usage -> cost NaN; record null instead of NaN, never NaN in openai_usage.jsonl
  const hasU = Number.isFinite(Number(u.prompt_tokens)) && Number.isFinite(Number(u.completion_tokens));
  const cost0 = hasU ? ((nz(u.prompt_tokens) - cached) * pr[0] + cached * pr[1] + nz(u.completion_tokens) * pr[2]) / 1e6 : NaN; const cost = Number.isFinite(cost0) ? +cost0.toFixed(6) : null;
  const ms = Date.now() - t0; const rt = nz(u.completion_tokens_details?.reasoning_tokens);
  // t1008 fix: an empty / unparseable / malformed reply is an OpenAI ERROR (caller wakes the bot), never a skip with score 0
  const raw = j.choices?.[0]?.message?.content; const fin = j.choices?.[0]?.finish_reason || null; let o = null, bad = null;
  if (typeof raw !== 'string' || !raw.trim()) bad = `空回复（finish_reason=${fin}）`;
  else { try { o = JSON.parse(raw); } catch { bad = `回复不是 JSON（finish_reason=${fin}）`; } }
  if (!bad && (!o || typeof o !== 'object')) bad = '回复不是 JSON 对象';
  if (!bad && !(o.score !== '' && o.score != null && Number.isFinite(Number(o.score)))) bad = '回复缺少有效 score';
  if (!bad && !['buy', 'skip'].includes(o.decision)) bad = '回复缺少 decision=buy|skip';
  if (!bad && !String(o.reason || '').trim()) bad = '回复缺少 reason';
  fs.appendFileSync(F.usage, JSON.stringify({ at: new Date().toISOString(), model: j.model || MODEL, purpose, token: q.address, in: hasU ? nz(u.prompt_tokens) : null, cached, out: hasU ? nz(u.completion_tokens) : null, reasoning: rt, imgs: (g.imgs || []).length, ms, effort: isR ? EFFORT : null, costUsd: cost, ...(bad ? { error: bad } : {}) }) + '\n');
  if (bad) throw new Error('OpenAI ' + bad);
  let score = Math.max(0, Math.min(100, Math.round(Number(o.score)))); let decision = o.decision === 'buy' && score >= 70 ? 'buy' : 'skip';
  return { score, decision, reason: String(o.reason || '').slice(0, 600), usage: { in: nz(u.prompt_tokens), out: nz(u.completion_tokens), ms, costUsd: cost }, hits: g.hits };
}

function row(q, a, extra = {}) { return { address: q.address.toLowerCase(), action: a.decision, score: a.score, ...(a.rawDecision ? { rawDecision: a.rawDecision } : {}), ...(a.decision === 'buy' ? { amountBNB: 0.1 } : {}), reason: a.reason, time: new Date().toISOString(), src: 'openai-shadow', ...(a.organic ? { organicOk: a.organic.ok } : {}), model: MODEL, name: q.name, symbol: q.symbol, usage: a.usage, ...extra }; }

// 程序硬闸（不靠模型理解）：市值<15K、DEX 直开且流动性≥市值、非 BNB/股票计价、无程序可验证催化剂 → buy 降为 skip（记 rawDecision）
// 有机龙头通道：全部满足才算；买家数据未知 → 不适用
export const ORGANIC = { minBuyers: 150, maxTop1: 0.10, minMcap: 200e3 };
function organicCheck(q, g) { const no = [];
  if (q.quote && !/^(bnb|wbnb)$/i.test(q.quote) && !isStockQuoteLabel(q.quote)) no.push('非BNB/股票计价');
  if (!g.chain) no.push('链上买家数据未知');
  else { const nb = Math.round(g.chain.buyers * (1 - (g.chain.botShare || 0))); g.chain.nonBotBuyers = nb;   // 去掉同块批量机器人后的真实买家
    if (!(nb >= ORGANIC.minBuyers)) no.push(`去机器人后真实买家 ${nb}<${ORGANIC.minBuyers}`); if (!(g.chain.top1Share <= ORGANIC.maxTop1)) no.push(`最大买家 ${(g.chain.top1Share * 100).toFixed(1)}%>${ORGANIC.maxTop1 * 100}%`); }
  if (!(q.mcapUsd >= ORGANIC.minMcap)) no.push(`入队市值 ${K(q.mcapUsd)}<$200K`);
  if (!(q.mcapUsd > (g.maxPeer || 0))) no.push(`不是近7天同名龙头（更早同名可信最高 ${K(g.maxPeer)}）`);
  return { ok: no.length === 0, why: no, buyers: g.chain?.nonBotBuyers ?? null, rawBuyers: g.chain?.buyers ?? null, botShare: g.chain?.botShare ?? null, top1Share: g.chain?.top1Share ?? null, mcap: q.mcapUsd ?? null, maxPeer: g.maxPeer || 0 }; }
function guards(q, g, a) { const why = []; const mc = q.mcapUsd ?? g.ds?.mcap ?? null; const org = g.organic || organicCheck(q, g); a = { ...a, organic: org };
  if (!(mc >= 15e3)) why.push('市值<15K');
  if (q.direct && g.dsLive?.liq != null && g.dsLive?.mcap && g.dsLive.liq >= 0.9 * g.dsLive.mcap) why.push('DEX直开且流动性≥市值');
  if (q.quote && !/^(bnb|wbnb)$/i.test(q.quote) && !isStockQuoteLabel(q.quote)) why.push('非BNB/股票计价');   // stock quotes (NVDAB/ANTB …) = same as BNB
  if (settings().strategies?.organicLeader === false) org.ok = false, org.why = [...(org.why || []), '设置里关闭了自然龙头通道'];
  if (!g.hits.length && !org.ok) why.push('无程序可验证催化剂（无X访问）');   // 有机龙头通道核验通过时不因无催化剂降级
  if (a.decision === 'buy' && why.length) return { ...a, rawDecision: 'buy', decision: 'skip', reason: `[硬闸：${why.join('、')}] ` + a.reason };
  return a; }
async function review(q, purpose) { const g = await gather(q, { backfill: purpose === 'backfill' }); return guards(q, g, await ask(q, g, purpose)); }

const args = Object.fromEntries(process.argv.slice(2).map((s) => { const m = s.match(/^--([^=]+)(?:=(.*))?$/); return m ? [m[1], m[2] ?? true] : [s, true]; }));
if (args.dryorganic) {   // 只读：最近 N 个入队币的有机龙头通道核验（不调 OpenAI、不写文件）
  const n = Number(args.dryorganic) || 40; const qs = []; const sa = new Set(); for (const q of rdL(F.queue).reverse()) { const k = q.address?.toLowerCase(); if (!k || sa.has(k)) continue; sa.add(k); qs.push(q); if (qs.length >= n) break; }
  for (const x of String(args.extra || '').split(',').filter(Boolean)) { const q = rdL(F.queue).find((r) => r.address?.toLowerCase() === x.toLowerCase()); if (q && !sa.has(x.toLowerCase())) qs.push(q); }
  for (const q of qs) { try { const g = await gather(q, { backfill: true }); const o = g.organic; console.log(JSON.stringify({ bj: bj(q.queuedAt), sym: q.symbol, ca: q.address, quote: q.quote || 'BNB', direct: !!q.direct, mcap: q.mcapUsd, buyers: g.chain?.buyers ?? null, top1: g.chain?.top1Share ?? null, maxPeer: g.maxPeer, organic: o.ok, why: o.why, chainErr: g.chainErr || null })); } catch (e) { console.log(JSON.stringify({ sym: q.symbol, err: e.message })); } }
} else if (args.dryprompt) {   // 只打印将发给模型的数据（不调用 OpenAI、不写任何文件）
  const q = rdL(F.queue).reverse().find((r) => r.address?.toLowerCase() === String(args.dryprompt).toLowerCase()); if (!q) { console.error('不在队列'); process.exit(2); }
  const g = await gather(q, { backfill: !!args.asbackfill }); console.log(userMsg(q, g).split('\n').filter((l) => !/^\s*\[\d/.test(l)).join('\n')); console.log('\n[chain]', JSON.stringify(g.chain), g.chainErr || '');
} else if (args.token) {
  const q = rdL(F.queue).reverse().find((r) => r.address?.toLowerCase() === String(args.token).toLowerCase()); if (!q) { console.error('不在队列'); process.exit(2); }
  const a = await review(q, args.asbackfill ? 'backfill' : 'single'); console.log(JSON.stringify(row(q, a)));
} else if (args.backfill) {
  const n = Number(args.backfill) || 30; const bot = new Map(); for (const d of rdL(F.botDec)) { const k = d.address?.toLowerCase(); if (k && !bot.has(k)) bot.set(k, d); }
  const qs = []; const seenA = new Set(); for (const q of rdL(F.queue).reverse()) { const k = q.address?.toLowerCase(); if (!k || seenA.has(k) || !bot.has(k)) continue; seenA.add(k); qs.push(q); if (qs.length >= n) break; }
  // 额外加入历史上 bot 说 buy 的币（若不在最近 n 个里）
  for (const [k, d] of bot) if (d.action === 'buy' && !seenA.has(k)) { const q = rdL(F.queue).find((r) => r.address?.toLowerCase() === k); if (q) { qs.push(q); seenA.add(k); } }
  let agree = 0, done = 0;
  for (const q of qs.reverse()) { const b = bot.get(q.address.toLowerCase());
    try { const a = await review(q, 'backfill'); const r = row(q, a, { bot: { action: b.action, score: b.score } }); fs.appendFileSync(F.bf, JSON.stringify(r) + '\n'); done++; if (a.decision === b.action) agree++;
      log(`回测 ${q.symbol} openai=${a.decision}/${a.score} bot=${b.action}/${b.score} ${a.decision === b.action ? '一致' : '不一致'}`); } catch (e) { log('回测出错', q.symbol, e.message); }
    await sleep(1500); }
  log(`回测完成 ${done} 个，一致 ${agree}（${done ? Math.round(agree / done * 100) : 0}%）`);
} else if (args.loop) {
  let seen = new Set(rdJ(F.seen, null) || []); if (!fs.existsSync(F.seen)) { for (const q of rdL(F.queue)) seen.add(q.address.toLowerCase()); fs.writeFileSync(F.seen, JSON.stringify([...seen])); }
  log('shadow 轮询启动', MODEL, '已有', seen.size);
  for (;;) {
    try { for (const q of rdL(F.queue)) { const k = q.address?.toLowerCase(); if (!k || seen.has(k)) continue; seen.add(k); fs.writeFileSync(F.seen, JSON.stringify([...seen]));
        try { const t0 = Date.now(); const a = await review(q, 'live-shadow'); fs.appendFileSync(F.out, JSON.stringify(row(q, a, { queuedAt: q.queuedAt, latencyMs: Date.now() - t0 })) + '\n'); log(`影子 ${q.symbol} ${a.decision}/${a.score} ${a.usage.in}+${a.usage.out}tok $${a.usage.costUsd}`); }
        catch (e) { log('影子出错', q.symbol, e.message); } } } catch (e) { log('轮询出错', e.message); }
    await sleep(15e3); }
} else if (args.live) {
  // 独立版：AI 决定写进 fastgrad_decisions.jsonl。buy 只在 ①模型说买且 ≥70 分 ②通过硬闸（有程序可验证的催化剂，或自然龙头通道核验通过）时写入；
  // 其余一律写 skip。之后 live.mjs 还会做维度闸门/买家闸/额度/档位检查。无 OPENAI_API_KEY：只走程序核验的自然龙头通道（需 ai.ruleOnlyOrganicBuy=true）。
  const BOTSEEN = D + 'fastgrad_seen.json';
  const decided = (k) => { if ((rdJ(BOTSEEN, []) || []).some((a) => String(a).toLowerCase() === k)) return true; try { return fs.readFileSync(F.botDec, 'utf8').toLowerCase().includes(`"address":"${k}"`); } catch { return false; } };
  const buyAmt = () => Math.max(0, Number(settings().risk?.tier70_bnb) || 0);
  const write = (q, d) => { fs.appendFileSync(F.botDec, JSON.stringify(d) + '\n');
    const seen = rdJ(BOTSEEN, []); if (Array.isArray(seen) && !seen.includes(d.address)) { seen.push(d.address); const tmp = BOTSEEN + '.tmp' + process.pid; fs.writeFileSync(tmp, JSON.stringify(seen)); fs.renameSync(tmp, BOTSEEN); } };
  const writeSkip = (q, score, reason) => write(q, { address: q.address.toLowerCase(), action: 'skip', score: Number.isFinite(score) ? score : 0, reason: String(reason).slice(0, 700), time: new Date().toISOString(), src: 'ai-review' });
  const writeBuy = (q, a, path) => { if (a.decision !== 'buy' || !(a.score >= 70)) throw new Error('not a buy>=70');
    const o = a.organic || {}; write(q, { address: q.address.toLowerCase(), action: 'buy', score: a.score, amountBNB: buyAmt(), reason: `[${path === 'organic-leader' ? '自然龙头通道' : '催化剂'} ${MODEL}] ${a.reason}`.slice(0, 700), time: new Date().toISOString(), src: 'ai-review', path,
      organic: o.ok ? { buyers: o.buyers, rawBuyers: o.rawBuyers, botShare: o.botShare, top1Share: o.top1Share, mcap: o.mcap, maxPeer: o.maxPeer } : null });
    log('🟢 买入决定', q.symbol, a.score, path); };
  let seen = new Set(rdJ(F.seen, null) || []); if (!fs.existsSync(F.seen)) for (const q of rdL(F.queue)) seen.add(q.address.toLowerCase()); fs.writeFileSync(F.seen, JSON.stringify([...seen]));
  log('AI 复评启动', process.env.OPENAI_API_KEY ? MODEL : '无 AI 密钥（只用程序核验）');
  let active = 0;
  async function handle(q) { const k = q.address.toLowerCase(); const t0 = Date.now(); let a = null, err = null, act = 'none';
    if (settings().strategies?.fastgrad === false) { log('热门币捕捉已关闭，跳过', q.symbol); return; }
    if (decided(k)) return;
    try {
      if (process.env.OPENAI_API_KEY) { try { a = await review(q, 'live'); } catch (e) { err = e.message; } }
      if (a) {
        if (a.decision === 'buy') { writeBuy(q, a, a.organic?.ok && !a.hits?.length ? 'organic-leader' : 'catalyst'); act = 'buy'; }
        else { writeSkip(q, a.score, `[AI ${MODEL}] ${a.reason}`); act = 'skip'; }
      } else {
        // 无 AI / AI 出错：程序核验的自然龙头通道
        const g = await gather(q); const org = settings().strategies?.organicLeader === false ? { ok: false, why: ['已关闭'] } : g.organic;
        if (org?.ok && settings().ai?.ruleOnlyOrganicBuy === true) { writeBuy(q, { decision: 'buy', score: 70, reason: '程序核验：自然龙头通道全部条件满足（无 AI 复评）', organic: org, hits: [] }, 'organic-leader'); act = 'buy(rule-only)'; }
        else { writeSkip(q, 0, `[程序] ${err ? 'AI 出错：' + err + '；' : '未配置 AI；'}${org?.ok ? '自然龙头条件满足但未开启无 AI 自动买' : '自然龙头条件不满足：' + (org?.why || []).join('、')}`); act = 'skip'; }
      }
    } catch (e) { err = (err ? err + '; ' : '') + e.message; }
    fs.appendFileSync(F.out, JSON.stringify({ ...(a ? row(q, a) : { address: k, name: q.name, symbol: q.symbol, error: err, time: new Date().toISOString() }), queuedAt: q.queuedAt, latencyMs: Date.now() - t0, act }) + '\n');
    log(`复评 ${q.symbol} ${a ? a.decision + '/' + a.score : (err ? 'ERR ' + err : '')} → ${act} ${a?.usage ? a.usage.ms + 'ms $' + a.usage.costUsd : ''}`); }
  for (;;) {
    try { for (const q of rdL(F.queue)) { const k = q.address?.toLowerCase(); if (!k || seen.has(k)) continue; while (active >= 3) await sleep(500); seen.add(k); fs.writeFileSync(F.seen, JSON.stringify([...seen])); active++; handle(q).catch((e) => log('处理出错', q.symbol, e.message)).finally(() => active--); } } catch (e) { log('轮询出错', e.message); }
    await sleep(5e3); }
} else { console.log('用法见文件头'); }
