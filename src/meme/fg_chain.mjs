// 热门币的链上买家统计。
// 问题：热门币几分钟内就有几千条 Transfer，单次 eth_getLogs 回包大，免费节点 8 秒内超时；
//       调用方把"读取失败"当成 0 个买家（TCC 入队 buyers:0），AI 复评据此判"买家为 0"。
// 这里：先整段取一次，失败再按 250 块分段并行取，总时限内重试；读不到就抛错（调用方必须当"未知"，绝不当 0）。
// 只读，只用 rpcpool.mjs 的免费公共节点。
import * as P from './rpcpool.mjs';
import { holderStats, FLAP_PORTAL } from './fg_gate.mjs';
export const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 稳健取某代币 [from,to] 的 Transfer 日志
export async function transferLogs(token, from, to, { deadlineMs = 20000 } = {}) {
  const end = Date.now() + deadlineMs; let last = null;
  const plans = [[2000, 8000], [250, 12000], [100, 15000]];
  for (const [chunk, ms] of plans) {
    const rem = end - Date.now(); if (rem < 500) break;
    try { return await P.getLogs({ address: token, topics: [TRANSFER] }, from, to, chunk, Date.now() + Math.min(ms, rem)); }
    catch (e) { last = e; await sleep(200); }
  }
  throw new Error('Transfer 日志读取失败：' + String(last?.message || last || 'timeout').slice(0, 80));
}

// 估算某时间点的区块号（BSC 出块间隔从 head 与发射块推出来）
export async function blockAtMs(launchBlock, launchSec, atMs) {
  const hb = await P.call('eth_getBlockByNumber', ['latest', false]); const head = Number(hb.number), headSec = Number(hb.timestamp);
  if (!(launchBlock > 0) || !(launchSec > 0) || !Number.isFinite(atMs)) return head;
  const per = head > launchBlock && headSec > launchSec ? (headSec - launchSec) / (head - launchBlock) : 0.45;
  return Math.min(head, launchBlock + Math.ceil((atMs / 1000 - launchSec) / per) + 10);
}

// me: {token, block, blockTime, creator}；opts.atMs = 统计截至时间（默认现在）；opts.sources = 卖币方（池子/Portal）
export async function chainBuyerStats(me, { atMs = Date.now(), sources = [], deadlineMs = 20000 } = {}) {
  const from = Number(me.block); if (!(from > 0)) throw new Error('无发射区块');
  const to = await blockAtMs(from, Number(me.blockTime) || 0, atMs); if (to < from) throw new Error('区块范围无效');
  const logs = await transferLogs(me.token, from, to, { deadlineMs });
  if (!logs.length) throw new Error('Transfer 日志为空');
  // 路由/聚合器合约（从池子收币再转给用户）不能算买家：发币次数多的地址查一下是不是合约，是就当卖币方
  const src = new Set([...sources.filter(Boolean).map((s) => s.toLowerCase()), FLAP_PORTAL]);
  const sent = {}; for (const l of logs) { const f = '0x' + l.topics[1].slice(26); sent[f] = (sent[f] || 0) + 1; }
  const heavy = Object.entries(sent).filter(([a, n]) => n >= 10 && !src.has(a) && !/^0x0{40}$/.test(a)).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([a]) => a);
  await Promise.all(heavy.map(async (a) => { try { const c = await P.call('eth_getCode', [a, 'latest']); if (c && c !== '0x' && !String(c).toLowerCase().startsWith('0xef0100')) src.add(a); } catch {} }));
  const hs = holderStats(logs, { sources: src, creator: me.creator || '', token: me.token });
  return { buyers: hs.buyers, holders: hs.holders, top1Share: hs.top1Share, botShare: hs.botShare, creatorBuy: hs.creatorBuy, logs: hs.logs, fromBlock: from, toBlock: to };
}
