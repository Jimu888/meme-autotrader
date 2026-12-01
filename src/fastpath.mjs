// fastpath：1) 预先做好预演，触发时只发 execute；2) 同一进程查到最终结果；3) 卡单自动加速/取消 + gas 分级。
// 签名统一走 core/wallet.mjs（模拟盘 / 本地加密钱包 / 币安 baw）。
import { execFile } from 'node:child_process';
import * as L from './lib.mjs';
const { ethers } = L;

// gas 分级：snipe = 抢开池/内盘狙击；tp = 止盈/普通卖出
export const TIERS = {
  snipe: { gasLevel: 'HIGH', bump: 'HIGH', speedupS: 12, cancelS: 45 },
  tp:    { gasLevel: 'MEDIUM', bump: 'LOW', speedupS: 20, cancelS: 60 },
};
export const tierOf = (t) => TIERS[t] || TIERS.tp;

export function bawFor(W) {   // 和 lib.makeBaw 一样，但失败时返回 {success:false} 而不是抛错
  const b = L.makeBaw(W);
  return async (args, timeout = 90_000) => { try { const d = await b(args, timeout); return { success: true, data: d }; } catch (e) { return e?.baw || { success: false, error: { message: String(e?.message || e).slice(0, 300) } }; } };
}

// 预演风控闸：预演失败、没有 requestId、模拟会回滚、requireConfirmation、RISK 级风险或地址风险≥4 一律不放行
export function previewGate(pre) {
  if (!pre) return { ok: false, reason: '预演没有返回' };
  if (!pre.requestId) return { ok: false, reason: '预演没有 requestId（可能被风控拦截）' };
  const sim = pre?.simulationResult?.simulationCode;
  if (sim && sim !== '000000000') return { ok: false, reason: `预演模拟失败 ${sim}` };
  if (pre.requireConfirmation === true) return { ok: false, confirm: true, reason: 'requireConfirmation=true，需要币安 App 确认，不执行' };
  const det = pre?.risks?.riskDetails || [];
  const hard = det.filter((x) => x.riskType === 'RISK').map((x) => x.title || x.code || 'risk');
  const hi = Object.entries(pre?.risks?.addresses || {}).filter(([, v]) => Number(v?.riskLevel || 0) >= 4).map(([a]) => a);
  if (hard.length || hi.length) return { ok: false, risk: true, reason: `预演风险：${hard.join(';') || '高风险地址 ' + hi.join(',')}` };
  return { ok: true };
}

// 预先做好预演（stage），按时刷新，触发时 fire() 只发 execute
// build() 返回 {to, value, data, gas?}（每次刷新都重算，比如最新 minOut）
export class Stager {
  constructor(W, { ttlMs = 20_000, log = () => {} } = {}) { this.W = W; this.baw = L.makeBaw(W); this.ttl = ttlMs; this.log = log; this.slots = new Map(); }
  async stage(key, build) {
    const tx = await build();
    const pre = await this.baw(['contract-call', 'preview', '--binanceChainId', '56', '--from', this.W.address, '--to', tx.to, '--value', String(tx.value ?? 0), '--inputData', tx.data, ...(tx.gas ? ['--gasLimit', String(tx.gas)] : [])], 45_000);
    const g = previewGate(pre);
    const exp = Number(pre?.expiresAt) || 0;
    const slot = { key, build, tx, pre, gate: g, at: Date.now(), expiresAt: exp ? Math.min(exp - 3000, Date.now() + this.ttl) : Date.now() + this.ttl };
    this.slots.set(key, slot); this.log(`预演就绪 ${key} ${g.ok ? 'OK' : '拦下：' + g.reason}`);
    return slot;
  }
  fresh(key) { const s = this.slots.get(key); return s && s.gate.ok && Date.now() < s.expiresAt ? s : null; }
  async refreshAll() { for (const s of [...this.slots.values()]) if (Date.now() >= s.expiresAt - 2000) await this.stage(s.key, s.build).catch((e) => this.log(`刷新预演失败 ${s.key} ${e.message}`)); }
  startTimer(ms = 8000) { this.timer = setInterval(() => this.refreshAll().catch(() => {}), ms); this.timer.unref?.(); return this; }
  drop(key) { this.slots.delete(key); }
  // dry=true 只返回已就绪的预演，不发 execute
  async fire(key, { dry = false } = {}) {
    let s = this.fresh(key); if (!s) s = await this.stage(key, this.slots.get(key)?.build ?? (() => { throw new Error('没有预演'); }));
    if (!s.gate.ok) throw new Error(s.gate.reason);
    this.slots.delete(key);   // requestId 只能用一次
    if (dry) return { dry: true, requestId: s.pre.requestId };
    const ex = await this.baw(['contract-call', 'execute', '--requestId', s.pre.requestId], 150_000);
    if (ex?.status === 'PENDING_CONFIRMATION') throw new Error('执行后要求 App 确认');
    if (!ex?.txHash) throw new Error(`没有 txHash（${ex?.status}）`);
    return { hash: ex.txHash, tx: s.tx };
  }
}

const hashIn = (o) => (JSON.stringify(o || {}).match(/0x[0-9a-fA-F]{64}/) || [])[0];
async function anyReceipt(hashes) {
  return Promise.any(hashes.flatMap((h) => L.provs.slice(0, 3).map((p) => p.getTransactionReceipt(h).then((r) => r || Promise.reject(0))))).catch(() => null);
}
// 同一进程等到最终结果；卡住先加速，再取消。返回 {status:'success'|'failed'|'cancelled'|'replaced'|'timeout', rc, hash, hashes, actions}
export async function confirmFinal(hash, { W, tier = 'tp', maxMs = 180_000, log = () => {}, dry = false } = {}) {
  const T = tierOf(tier), t0 = Date.now(), hashes = [hash], actions = [];
  const baw = W ? bawFor(W) : null;
  let from = null, nonce = null, sped = false, cancelled = false;
  while (Date.now() - t0 < maxMs) {
    const rc = await anyReceipt(hashes);
    if (rc) {
      const selfSend = rc.to && rc.from && rc.to.toLowerCase() === rc.from.toLowerCase();   // bak9：取消交易是自转 0，原交易永远不是自转
      const st = selfSend ? 'cancelled' : rc.status === 1 ? 'success' : 'failed';
      return { status: st, rc, hash: rc.hash, hashes, actions, ms: Date.now() - t0 };
    }
    if (nonce == null) { const tx = await L.rpc((p) => p.getTransaction(hash)).catch(() => null); if (tx) { from = tx.from; nonce = tx.nonce; } }
    if (from && nonce != null) {   // nonce 已被别的交易用掉（比如在 App 里替换了）
      const n = await L.rpc((p) => p.getTransactionCount(from, 'latest')).catch(() => null);
      if (n != null && n > nonce) { await L.sleep(1500); const r2 = await anyReceipt(hashes); if (r2) continue; return { status: 'replaced', hash, hashes, actions, ms: Date.now() - t0 }; }
    }
    const el = (Date.now() - t0) / 1000;
    if (baw && !sped && el >= T.speedupS) {
      sped = true; actions.push(`speedup@${Math.round(el)}s`); log(`${Math.round(el)}s 未确认，加速（${T.bump}）`);
      if (!dry) { const r = await baw(['wallet', 'speed-up', hash, '--level', T.bump, '--binanceChainId', '56'], 30_000); const h = hashIn(r?.data); if (h && !hashes.includes(h)) hashes.push(h); if (!r?.success) log('加速失败 ' + (r?.error?.message || '').slice(0, 120)); }
    }
    if (baw && !cancelled && el >= T.cancelS) {
      cancelled = true; actions.push(`cancel@${Math.round(el)}s`); log(`${Math.round(el)}s 仍未确认，取消`);
      if (!dry) { const r = await baw(['wallet', 'cancel', hashes.at(-1), '--binanceChainId', '56'], 30_000); const h = hashIn(r?.data); if (h && !hashes.includes(h)) hashes.push(h); if (!r?.success) log('取消失败 ' + (r?.error?.message || '').slice(0, 120)); }
    }
    await L.sleep(400);
  }
  return { status: 'timeout', hash, hashes, actions, ms: Date.now() - t0 };
}

// 兼容旧调用：只在成功/失败时返回 receipt，取消/替换/超时抛错（不会被当成成交）
export async function waitFinal(hash, opts) {
  const r = await confirmFinal(hash, opts);
  if (r.rc && (r.status === 'success' || r.status === 'failed')) { r.rc.fastpath = r; return r.rc; }   // bak9：取消/替换的回执不再当成交
  throw new Error(`交易没有成交（${r.status}${r.actions.length ? '，' + r.actions.join(',') : ''}）：${hash}`);
}

// 市价单：按 orderId 在同一进程查到 FINISHED/FAILED，拿实际成交量；卡单加速/取消
export async function marketOrderFinal(orderId, { W, tier = 'tp', maxMs = 600_000, log = () => {}, dry = false } = {}) {
  const baw = bawFor(W), t0 = Date.now(); let o = null, txSeen = null, txAt = 0, conf = null;
  while (Date.now() - t0 < maxMs) {
    const r = await baw(['market-order', 'list', '--orderId', String(orderId)], 20_000);
    o = r?.data?.list?.[0] || o;
    if (o?.status === 'FINISHED' || o?.status === 'FAILED') return { status: o.status === 'FINISHED' ? 'success' : 'failed', order: o, conf, ms: Date.now() - t0 };
    if (o?.txHash && o.txHash !== txSeen) { txSeen = o.txHash; txAt = Date.now(); }
    if (txSeen && !conf) {   // 已广播：交给 confirmFinal 处理加速/取消
      conf = await confirmFinal(txSeen, { W, tier, maxMs: Math.max(30_000, maxMs - (Date.now() - t0)), log, dry });
      log(`链上结果 ${conf.status}`);
    }
    await L.sleep(conf ? 3000 : 1500);
  }
  return { status: 'timeout', order: o, conf, ms: Date.now() - t0 };
}
