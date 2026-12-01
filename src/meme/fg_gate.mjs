// (2026-11-15): 快速毕业 AI「买」的维度闸门。AI 说买还不够：
//   1) 同名正主禁买：同名/近似名（去大小写/空格/emoji/常见后缀）的更早 BSC 币已明显跑出来（峰值 ≥ 10 万美元且 ≥ 本币现市值 3 倍）→ 不买，
//      唯一例外：按 ewx.mjs 挑战者规则（增速 >1.5×、量/地址/市值 3 选 2、≥10 买家、各项 ≥ 龙头 25%）合格。
//   2) W（ewx.mjs scoreW，同组 = 本币 + 同名币）：本币必须是龙头或挑战者，且 W ≥ EX.CFG.eGate(55)。
//   3) 底线：独立买家 ≥ 20、持币地址 ≥ 20、市值 ≥ 1.5 万美元、最大 EOA 持仓 < 15% 供应、前 10 EOA < 50% 供应。
//   任何必要数据拿不到 → 不买（data missing = skip）。纯只读：DexScreener / GeckoTerminal / 免费 RPC。
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import * as EX from './ewx.mjs';
export const FG = { minBuyers: 20, minHolders: 20, minMcap: 15e3, maxTop1Supply: 0.15, maxTop10Supply: 0.5,
  leaderMinPeak: 100e3, leaderX: 3, peerMaxAgeH: 72, maxPeers: 6, peakPeers: 5, wGate: EX.CFG.eGate, botMax: 0.4, held1Max: 0.5 };
const D = MEME_DIR;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO = '0x0000000000000000000000000000000000000000', DEAD = '0x000000000000000000000000000000000000dead';
export const FLAP_PORTAL = '0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const K = (n) => n == null ? '?' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : Math.round(n / 1e3) + 'K';
// ---------- 名字归一 ----------
const SUF = /(token|coin|official|onbsc|bsc|bep20|v2|v3)$/;
export function normName(s) {
  let t = String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');   // 去空格/emoji/标点/$
  for (let i = 0; i < 3; i++) { const u = t.replace(SUF, ''); if (u === t || u.length < 2) break; t = u; }
  return t;
}
export const nameKeys = (o) => [...new Set([normName(o.name), normName(o.symbol)].filter((k) => k.length >= 2))];
export function sameName(a, b) { const ka = nameKeys(a), kb = new Set(nameKeys(b)); return ka.some((k) => kb.has(k)); }
// ---------- 链上：持币地址 / 买家 / 集中度（从发射块起全部 Transfer） ----------
// logs: 按区块顺序的 Transfer 日志；sources: 卖币给买家的地址（曲线/池子/Portal）；contracts(addr)->bool 可选
export function holderStats(logs, { sources = new Set(), creator = '', supply = 1e9, token = '' } = {}) {
  const bal = new Map(), cnt = {}, buys = new Map(), sold = new Map();
  for (const l of logs) { const f = '0x' + l.topics[1].slice(26); cnt[f] = (cnt[f] || 0) + 1; }
  const src = new Set([...sources].map((x) => x.toLowerCase()));
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]?.[0]; if (top && top !== ZERO) src.add(top);   // 曲线 = 最常发币的地址
  for (const l of logs) {
    const f = '0x' + l.topics[1].slice(26), to = '0x' + l.topics[2].slice(26), amt = Number(BigInt(l.data && l.data !== '0x' ? l.data : '0x0')) / 1e18;
    if (!(amt > 0)) continue;
    bal.set(f, (bal.get(f) || 0) - amt); bal.set(to, (bal.get(to) || 0) + amt);
    if (src.has(f) && !src.has(to) && to !== ZERO) { const b = buys.get(to) || { tok: 0, block: Number(l.blockNumber), n: 0 }; b.tok += amt; b.n++; buys.set(to, b); }
    else if (src.has(to) && !src.has(f)) sold.set(f, (sold.get(f) || 0) + amt);
  }
  const skip = new Set([...src, ZERO, DEAD, token.toLowerCase(), FLAP_PORTAL]);
  const held = [...bal].filter(([a, v]) => !skip.has(a) && v > supply * 1e-9).sort((a, b) => b[1] - a[1]);
  let buyers = 0, tokB = 0, topB = 0; const byBlock = {};
  for (const [a, b] of buys) { if (b.tok - (sold.get(a) || 0) > b.tok * 0.05) buyers++; tokB += b.tok; topB = Math.max(topB, b.tok); (byBlock[b.block] ||= []).push(b.tok); }
  let bot = 0; for (const arr of Object.values(byBlock)) { if (arr.length < 3) continue; arr.sort((x, y) => x - y); for (let i = 0; i + 2 < arr.length; i++) if (arr[i + 2] / arr[i] < 1.02) { bot += arr.length; break; } }
  const heldSum = held.reduce((s, [, v]) => s + v, 0);
  return { holders: held.length, buyers, top: held.slice(0, 15).map(([a, v]) => [a, v]), heldSum, supply, sources: [...src],
    top1Share: tokB ? +(topB / tokB).toFixed(3) : 0, botShare: buys.size ? +(bot / buys.size).toFixed(3) : 0, creatorBuy: !!creator && buys.has(creator.toLowerCase()), logs: logs.length };
}
// 去掉合约（池子/锁仓/金库）后算最大持仓、前 10 持仓占供应比例。isContract(addr) -> Promise<bool|null>
export async function concentration(hs, isContract) {
  const eoa = []; let checked = 0;
  for (const [a, v] of hs.top) { if (eoa.length >= 10) break; let c = null; try { c = await isContract(a); checked++; } catch {} if (c === true) continue; eoa.push([a, v]); }
  const sup = hs.supply || 1e9;
  return { top1Supply: eoa.length ? +(eoa[0][1] / sup).toFixed(4) : 0, top10Supply: +(eoa.reduce((s, [, v]) => s + v, 0) / sup).toFixed(4), top1Addr: eoa[0]?.[0] || null, checked };
}
// ---------- 市场特征 → ewx 行 ----------
// f: {mcap, liq, vol1h, vol24h, buys1h, buys24h, chg1h(%), launchMs}
export function wRow(token, platform, ageS, f, enrich) {
  const g = 1 + (f.chg1h ?? 0) / 100, prevMcap = f.mcap && g > 0 ? f.mcap / g : null, win = Math.min(3600, Math.max(1, ageS));
  const nz = (x) => x ?? null;
  return { token, platform, ageS, buyers: f.buys24h ?? 0, inflow: f.mcap ?? 0, gross: f.vol24h ?? 0, mcap: f.mcap ?? null,
    prev: { ageS: ageS - win, inflow: prevMcap ?? f.mcap ?? 0, buyers: f.buys24h != null && f.buys1h != null ? f.buys24h - f.buys1h : null, gross: f.vol24h != null && f.vol1h != null ? f.vol24h - f.vol1h : null, mcap: nz(prevMcap) },
    enrich: enrich || {} };
}
// ---------- 纯判定 ----------
// me: {token,name,symbol,platform,launchMs,mcap, feat, chain:{buyers,holders,top1Supply,top10Supply,top1Share,botShare,creatorBuy}}
// peers: [{token,name,symbol,platform,launchMs,mcapNow,peak,peakSrc,feat}]
export function evaluate(me, peers, now = Date.now(), C = FG) {
  const why = [], info = {};
  const ch = me.chain;
  if (!ch) return { ok: false, why: '数据缺失：链上持币/买家统计拿不到，不买' };
  if (me.mcap == null) return { ok: false, why: '数据缺失：当前市值拿不到，不买' };
  if (!me.feat) return { ok: false, why: '数据缺失：市场数据（DexScreener）拿不到，不买' };
  if (!Array.isArray(peers)) return { ok: false, why: '数据缺失：同名检索失败，不买' };
  // 1) 同名正主
  const earlier = peers.filter((p) => p.launchMs && me.launchMs && p.launchMs < me.launchMs && (me.launchMs - p.launchMs) <= C.peerMaxAgeH * 3600e3);
  const ran = earlier.map((p) => ({ ...p, best: Math.max(p.peak || 0, p.mcapNow || 0) })).filter((p) => p.best >= C.leaderMinPeak && p.best >= C.leaderX * me.mcap).sort((a, b) => b.best - a.best);
  const leader = ran[0] || null; let chk = null;
  if (leader) {
    if (!leader.feat) chk = { ok: false, why: '正主无市场数据' };
    else { const g = EX.scoreW([wRow(me.token, me.platform, (now - me.launchMs) / 1e3, me.feat, me.enrich), wRow(leader.token, leader.platform, (now - leader.launchMs) / 1e3, leader.feat)], {});
      const o = g.rows.find((r) => r.token === me.token), L = g.rows.find((r) => r.token === leader.token);
      chk = EX.isChallenger({ ...o, _s: wRow(me.token, me.platform, (now - me.launchMs) / 1e3, me.feat) }, { ...L, _s: wRow(leader.token, leader.platform, (now - leader.launchMs) / 1e3, leader.feat) }); }
    info.leader = { token: leader.token, sym: leader.symbol, peak: leader.peak ?? null, peakSrc: leader.peakSrc || null, mcapNow: leader.mcapNow ?? null, challenger: chk };
    info.ran = ran.slice(0, 3).map((p) => ({ token: p.token, sym: p.symbol, peak: p.peak ?? null, mcapNow: p.mcapNow ?? null, earlierMin: Math.round((me.launchMs - p.launchMs) / 60e3) }));
    const desc = (p) => `${p.token} ${p.symbol || ''} 峰值 ${K(p.peak)} / 当时市值 ${K(p.mcapNow)}，早 ${Math.round((me.launchMs - p.launchMs) / 60e3)} 分钟上线`;
    if (!chk.ok) return { ok: false, why: `同名正主已跑过（${ran.slice(0, 3).map(desc).join('；')}；本币市值 ${K(me.mcap)}）；挑战者不成立：${chk.why}`, info };
    why.push(`同名有正主 ${leader.token.slice(0, 10)} 但本币按 ewx 规则是挑战者（${(chk.pass || []).join('/')}）`);
  }
  // 2) 底线
  if ((ch.buyers ?? 0) < C.minBuyers) return { ok: false, why: `独立买家 ${ch.buyers ?? '?'} < ${C.minBuyers}`, info };
  if ((ch.holders ?? 0) < C.minHolders) return { ok: false, why: `持币地址 ${ch.holders ?? '?'} < ${C.minHolders}`, info };
  if (me.mcap < C.minMcap) return { ok: false, why: `市值 ${K(me.mcap)} < ${K(C.minMcap)}`, info };
  if (ch.top1Supply == null || ch.top10Supply == null) return { ok: false, why: '数据缺失：集中度算不出，不买', info };
  if (ch.top1Supply >= C.maxTop1Supply) return { ok: false, why: `集中度：最大 EOA 持仓 ${(ch.top1Supply * 100).toFixed(1)}% ≥ ${C.maxTop1Supply * 100}%`, info };
  if (ch.top10Supply >= C.maxTop10Supply) return { ok: false, why: `集中度：前 10 EOA 持仓 ${(ch.top10Supply * 100).toFixed(1)}% ≥ ${C.maxTop10Supply * 100}%`, info };
  // 3) W（同组 = 本币 + 同名币，按市值取前 maxPeers）
  const grpPeers = peers.filter((p) => p.feat && p.feat.mcap != null).sort((a, b) => (b.feat.mcap || 0) - (a.feat.mcap || 0)).slice(0, C.maxPeers - 1);
  if (leader && leader.feat && !grpPeers.some((p) => p.token === leader.token)) grpPeers.push(leader);
  const enrich = { top1Share: ch.top1Share, botShare: ch.botShare, creatorBuy: ch.creatorBuy };
  const grp = [wRow(me.token, me.platform, (now - me.launchMs) / 1e3, me.feat, enrich), ...grpPeers.map((p) => wRow(p.token, p.platform, Math.max(1, (now - (p.launchMs || now)) / 1e3), p.feat))];
  const w = EX.scoreW(grp, {}); const r = w.rows.find((x) => x.token === me.token);
  info.W = { W: r.W, role: r.role, rank: r.rank, pen: r.pen, capShare: r.capShare, bShare: r.bShare, group: grp.length, leader: w.leader, challenger: w.challenger };
  if (!(r.role === 'leader' || r.role === 'challenger')) return { ok: false, why: `W：同名组 ${grp.length} 个里本币不是龙头也不是挑战者（第 ${r.rank}，龙头 ${w.leader}${r.ch?.why ? '，' + r.ch.why : ''}）`, info };
  if (r.W < C.wGate) return { ok: false, why: `W ${r.W} < ${C.wGate}（${r.role}，扣分 ${r.pen}）`, info };
  why.push(`W ${r.W} ${r.role}`, `${ch.buyers} 买家/${ch.holders} 持币`, `最大 ${(ch.top1Supply * 100).toFixed(1)}% 前10 ${(ch.top10Supply * 100).toFixed(1)}%`, `市值 ${K(me.mcap)}`);
  return { ok: true, why: why.join('，'), info };
}
// ---------- IO（只读） ----------
async function getJ(url, ms = 10000) { const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } }); if (!r.ok) throw new Error(`${r.status} ${url.slice(0, 80)}`); return r.json(); }
export function dsFeat(pairs) {   // DexScreener 某币的所有池子 -> 特征（按流动性最大的池子）
  if (!pairs?.length) return null; const p = [...pairs].sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
  return { mcap: p.marketCap || p.fdv || null, liq: p.liquidity?.usd ?? null, vol1h: p.volume?.h1 ?? null, vol24h: p.volume?.h24 ?? null, buys1h: p.txns?.h1?.buys ?? null, buys24h: p.txns?.h24?.buys ?? null, chg1h: p.priceChange?.h1 ?? null,
    launchMs: Math.min(...pairs.map((x) => x.pairCreatedAt || Infinity)), pool: p.pairAddress, priceUsd: Number(p.priceUsd) || null, pairs: pairs.map((x) => x.pairAddress.toLowerCase()) };
}
export async function dsTokens(addrs) { const out = {}; for (let i = 0; i < addrs.length; i += 30) { const j = await getJ('https://api.dexscreener.com/tokens/v1/bsc/' + addrs.slice(i, i + 30).join(',')); for (const p of Array.isArray(j) ? j : []) { const a = String(p.baseToken?.address || '').toLowerCase(); (out[a] ||= []).push(p); } } return out; }
export async function dsSearch(q) { const j = await getJ('https://api.dexscreener.com/latest/dex/search?q=' + encodeURIComponent(q)); return (j.pairs || []).filter((p) => p.chainId === 'bsc'); }
let gtLast = 0; async function gt(url) { for (let i = 0; ; i++) { const w = gtLast + 2100 - Date.now(); if (w > 0) await sleep(w); gtLast = Date.now(); try { return await getJ(url, 12000); } catch (e) { if (i >= 2 || !/^429/.test(e.message)) throw e; await sleep(8000 * (i + 1)); } } }   // 免费额度有限，429 退避重试
// 某池子在 beforeSec 之前的最高价（美元）。小时 K 线，最多 limit 根
export async function gtPeakPx(pool, beforeSec, limit = 200) { const j = await gt(`https://api.geckoterminal.com/api/v2/networks/bsc/pools/${pool}/ohlcv/hour?aggregate=1&limit=${limit}&currency=usd&before_timestamp=${Math.floor(beforeSec)}`); const l = j?.data?.attributes?.ohlcv_list || []; return l.length ? Math.max(...l.map((c) => c[2])) : null; }
export async function gtMinutes(pool, beforeSec, limit = 1000) { const j = await gt(`https://api.geckoterminal.com/api/v2/networks/bsc/pools/${pool}/ohlcv/minute?aggregate=1&limit=${limit}&currency=usd&before_timestamp=${Math.floor(beforeSec)}`); return (j?.data?.attributes?.ohlcv_list || []).sort((a, b) => a[0] - b[0]); }
// 本地同名索引：new_tokens.jsonl（全量发射记录）+ fastgrad_queue.jsonl（入队时市值）
let NT = { off: 0, byKey: new Map(), byTok: new Map() };
export function localIndex() {
  try { const f = D + 'new_tokens.jsonl'; const sz = fs.statSync(f).size; if (sz > NT.off) { const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(sz - NT.off); fs.readSync(fd, b, 0, b.length, NT.off); fs.closeSync(fd); const txt = b.toString(); const cut = txt.lastIndexOf('\n') + 1; NT.off += Buffer.byteLength(txt.slice(0, cut));
    for (const l of txt.slice(0, cut).split('\n')) { try { const r = JSON.parse(l); if (!r.token) continue; const t = r.token.toLowerCase(); NT.byTok.set(t, r); for (const k of nameKeys(r)) { const a = NT.byKey.get(k) || []; a.push(t); NT.byKey.set(k, a); } } catch {} } } } catch {}
  return NT;
}
export function queueMcaps() { const m = {}; try { for (const l of fs.readFileSync(D + 'fastgrad_queue.jsonl', 'utf8').split('\n')) { try { const r = JSON.parse(l); const a = r.address?.toLowerCase(); if (a && r.mcapUsd) m[a] = Math.max(m[a] || 0, r.mcapUsd); } catch {} } } catch {} return m; }
// 找同名币（DexScreener 搜索 名字+符号 ∪ 本地 new_tokens），拿市场数据，并对最可能的几个查峰值（GeckoTerminal，截止 atSec）
export async function findPeers(me, { atSec = Date.now() / 1000, featOf = null } = {}) {
  const idx = localIndex(); const qm = queueMcaps(); const cand = new Map();
  let searched = 0;
  for (const q of [...new Set([me.symbol, me.name].filter(Boolean))]) { try { for (const p of await dsSearch(q)) { const b = p.baseToken || {}; const a = String(b.address || '').toLowerCase(); if (a === me.token || !sameName(me, b)) continue; cand.set(a, { token: a, name: b.name, symbol: b.symbol }); } searched++; } catch {} }
  for (const k of nameKeys(me)) for (const a of idx.byKey.get(k) || []) { if (a === me.token) continue; const r = idx.byTok.get(a); if (r?.blockTime && Math.abs(atSec - r.blockTime) > FG.peerMaxAgeH * 3600) continue; if (!cand.has(a)) cand.set(a, { token: a, name: r?.name, symbol: r?.symbol }); }
  if (!searched) throw new Error('DexScreener 同名搜索失败');
  const list = [...cand.values()]; if (!list.length) return [];
  const ds = await dsTokens(list.map((p) => p.token).slice(0, 150));
  for (const p of list) { const r = idx.byTok.get(p.token); const f = dsFeat(ds[p.token]); p.platform = r?.platform || 'dex'; p.launchMs = r?.blockTime ? r.blockTime * 1000 : (f?.launchMs && isFinite(f.launchMs) ? f.launchMs : null); p.mcapNow = f?.mcap ?? null; p.ds = f; p.feat = f; p.peak = qm[p.token] || null; p.peakSrc = qm[p.token] ? 'fastgrad_queue 入队市值' : null; }
  // 峰值：同名、更早上线、按现市值/24h 量/入队市值排前几个，查 GeckoTerminal 小时 K 线最高价 × 供应
  const early = list.filter((p) => p.launchMs && p.launchMs < (me.launchMs || Infinity) && p.ds?.pool);
  const pick = new Set([...[...early].sort((a, b) => (b.mcapNow || 0) - (a.mcapNow || 0)).slice(0, 3), ...[...early].sort((a, b) => (b.ds.vol24h || 0) - (a.ds.vol24h || 0)).slice(0, 2), ...early.filter((p) => qm[p.token]).slice(0, 2)]);
  for (const p of [...pick].slice(0, FG.peakPeers)) { try { const px = await gtPeakPx(p.ds.pool, atSec); const supply = p.ds.mcap && p.ds.priceUsd ? p.ds.mcap / p.ds.priceUsd : null; if (px && supply) { const pk = px * supply; if (pk > (p.peak || 0)) { p.peak = pk; p.peakSrc = `GeckoTerminal 小时K线（截至 ${new Date(atSec * 1e3).toISOString().slice(0, 16)}Z）`; } } } catch {} }
  if (featOf) for (const p of list) p.feat = await featOf(p).catch(() => null);
  return list;
}

// ---------- 实盘入口 ----------
// P: rpcpool；me0: {token,name,symbol,platform,block,blockTime,creator,mcapNow,queueMcap,queueBuyers}
export async function isContractP(P, a) { const c = await P.call('eth_getCode', [a, 'latest']); return !!c && c !== '0x' && !String(c).toLowerCase().startsWith('0xef0100'); }
export async function chainStatsLive(P, me0, sources) {
  const head = Number(await P.call('eth_blockNumber', [])); const from = Number(me0.block);
  if (!(from > 0) || from > head) throw new Error('无发射区块');
  // b：热门币日志多，单次大段在免费节点上常超时 → 失败再按 250 块分段重试（读不到仍抛错 = 数据缺失不买；阈值不变）
  let logs; try { logs = await P.getLogs({ address: me0.token, topics: [TRANSFER] }, from, head, 2000, Date.now() + 8000); }
  catch { logs = await P.getLogs({ address: me0.token, topics: [TRANSFER] }, from, head, 250, Date.now() + 25000); }
  if (!logs.length) throw new Error('Transfer 日志为空');
  let supply = 1e9; try { const r = await P.call('eth_call', [{ to: me0.token, data: '0x18160ddd' }, 'latest']); const v = Number(BigInt(r)) / 1e18; if (v > 0) supply = v; } catch {}
  const hs = holderStats(logs, { sources, creator: me0.creator, supply, token: me0.token });
  const cc = await concentration(hs, (a) => isContractP(P, a));
  return { ...hs, ...cc, top: undefined, head };
}
export async function gateLive(P, me0, { timeoutMs = 90e3 } = {}) {
  const run = async () => {
    const token = me0.token.toLowerCase(); const now = Date.now();
    const ds = await dsTokens([token]).catch(() => ({})); let feat = dsFeat(ds[token]);
    const mcap = feat?.mcap ?? me0.mcapNow ?? null;
    let chain = null, chainErr = null;
    try { chain = await chainStatsLive(P, { ...me0, token }, new Set([...(feat?.pairs || []), FLAP_PORTAL])); } catch (e) { chainErr = e.message; }
    if (!feat && mcap != null && chain) feat = { mcap, liq: null, vol1h: null, vol24h: null, buys1h: chain.buyers, buys24h: chain.buyers, chg1h: me0.queueMcap ? (mcap / me0.queueMcap - 1) * 100 : 0, src: 'onchain-fallback' };
    const me = { token, name: me0.name, symbol: me0.symbol, platform: me0.platform, launchMs: (me0.blockTime || 0) * 1000 || feat?.launchMs, mcap, feat, chain };
    let peers = null, peerErr = null; try { peers = await findPeers(me, { atSec: now / 1000 }); } catch (e) { peerErr = e.message; }
    const r = evaluate(me, peers, now);
    if (!chain && chainErr) r.why += `（${chainErr}）`; if (!peers && peerErr) r.why += `（${peerErr}）`;
    r.data = { mcap, buyers: chain?.buyers ?? null, holders: chain?.holders ?? null, top1Supply: chain?.top1Supply ?? null, top10Supply: chain?.top10Supply ?? null, top1Share: chain?.top1Share ?? null, botShare: chain?.botShare ?? null, creatorBuy: chain?.creatorBuy ?? null, logs: chain?.logs ?? null, peers: peers?.length ?? null, featSrc: feat?.src || (feat ? 'dexscreener' : null) };
    return r;
  };
  return Promise.race([run(), sleep(timeoutMs).then(() => ({ ok: false, why: `数据缺失：维度闸门 ${Math.round(timeoutMs / 1e3)} 秒内没算完，不买` }))]);
}

// 名字/符号含 币安 / 幣安 / binance（不分大小写）→ 分数 −15
export const BIN_RE = /币安|幣安|binance/i, BIN_PEN = 15;
export function binPenalty(name, symbol, score) { const hit = BIN_RE.test(`${name || ''} ${symbol || ''}`); const s = Number(score) || 0;
  return { hit, pen: hit ? BIN_PEN : 0, eff: hit ? +(s - BIN_PEN).toFixed(1) : s, note: hit ? `名字含币安 −${BIN_PEN}（${s}→${+(s - BIN_PEN).toFixed(1)}）` : '' }; }
