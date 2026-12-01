#!/usr/bin/env node
// gang_newpad — GANG 新发射模式提醒（只提醒，不买）。
// 每隔 pollSec 秒读 gang.fun 公开列表接口；第一次运行记下已有的 (track, pad, padVersion) 组合作为基线，
// 之后出现新的组合或未知发射台合约时，写一条提醒到 data/gang/newpad_alerts.jsonl（看板首页会显示）。
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import * as L from './lib.mjs';
import { getLegacy, GANG_DIR } from './unified/loader.mjs';
const F = { state: GANG_DIR + 'newpad_state.json', alerts: GANG_DIR + 'newpad_alerts.jsonl', status: GANG_DIR + 'newpad_status.json' };
const ts = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
const log = (...a) => console.log(ts(), ...a);
const lc = (a) => String(a || '').toLowerCase();
const ENDPOINTS = ['/api/v3/tokens?status=all&limit=60', '/api/fair/sales?status=minting&limit=60', '/api/fair/sales?status=launched&limit=30', '/api/tokens?sort=new&limit=60', '/api/stocks/tokens?limit=60'];
const KNOWN_PADS = new Set([L.GANG_OLD, ...L.GANG_V2_PADS, ...L.GANG_V3_PADS, '0x631e66560F4FAE4e486B65349edE48189E48B029'].map(lc));
let st = { baselined: false, combos: {} }; try { st = { ...st, ...JSON.parse(readFileSync(F.state, 'utf8')) }; } catch {}
const save = () => writeFileSync(F.state, JSON.stringify(st, null, 1));
const stats = { pid: process.pid, started: ts(), polls: 0, errors: 0, lastPoll: null, alerts: 0 };
const comboOf = (i) => `${i.track || '?'}|${lc(i.pad) || '-'}|${i.padVersion ?? '-'}`;
async function getJ(p) { const r = await fetch('https://gang.fun' + p, { signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); }
async function poll() {
  stats.polls++; stats.lastPoll = ts();
  for (const p of ENDPOINTS) {
    let j; try { j = await getJ(p); } catch (e) { stats.errors++; stats.lastErr = String(e.message).slice(0, 120); continue; }
    for (const i of j.items || []) {
      const k = comboOf(i); if (st.combos[k]) continue;
      st.combos[k] = { at: ts(), token: lc(i.address || i.token), symbol: i.symbol || null };
      if (!st.baselined) continue;
      const unknownPad = i.pad && !KNOWN_PADS.has(lc(i.pad));
      const row = { ts: ts(), type: 'gang_new_mode', combo: k, track: i.track || null, pad: lc(i.pad) || null, unknownPad, token: lc(i.address || i.token), symbol: i.symbol || null, msg: `GANG 出现新的发射模式/发射台（${k}），第一个币 ${i.symbol || ''}。只提醒，没有买。` };
      appendFileSync(F.alerts, JSON.stringify(row) + '\n'); stats.alerts++; log('★', row.msg);
    }
  }
  if (!st.baselined) { st.baselined = true; log('基线已记录', Object.keys(st.combos).length, '个组合'); }
  save(); writeFileSync(F.status, JSON.stringify({ ...stats, combos: Object.keys(st.combos).length }, null, 1));
}
log('gang_newpad 启动（只提醒）');
for (;;) { await poll().catch((e) => { stats.errors++; log('出错', e.message); }); await new Promise((r) => setTimeout(r, Math.max(10, Number(getLegacy('gang_newpad')?.pollSec) || 20) * 1000)); }
