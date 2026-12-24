#!/usr/bin/env node
// V2 X review recorder.
// The V2 monitor puts every token scoring >= alertScore (60) into data/meme/v2_review_queue.jsonl.
// Before any buy (paper or real), the candidate must pass an "X review": look at the token's X / social
// discussion (real community vs bots / vote-farming), confirm it is the same-name leader, and give a final score.
// This review is done by you or your AI agent. Record the result here:
//
//   node src/meme/v2_review.mjs list                                   # pending candidates (latest first)
//   node src/meme/v2_review.mjs pass <CA> <finalScore> "<reason>"      # review passed
//   node src/meme/v2_review.mjs fail <CA> "<reason>"                  # review failed -> never bought
//   node src/meme/v2_review.mjs buy  <CA>                             # after pass: run v2_autobuy with the reviewed score

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEME_DIR } from '../core/paths.mjs';
import { loadV2Config } from './v2_engine.mjs';

const QUEUE = MEME_DIR + 'v2_review_queue.jsonl';
const REVIEWS = MEME_DIR + 'v2_reviews.jsonl';
const bj = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);

function readJsonl(f) { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } }

export function latestReview(token) {
  const t = String(token).toLowerCase();
  const rows = readJsonl(REVIEWS).filter((r) => String(r.token || '').toLowerCase() === t);
  return rows.length ? rows[rows.length - 1] : null;
}

export function recordReview(token, verdict, finalScore, reason) {
  const t = String(token || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(t)) throw new Error('token 必须是 0x 开头的 40 位合约地址');
  if (!['pass', 'fail'].includes(verdict)) throw new Error('verdict 只能是 pass 或 fail');
  const sc = verdict === 'pass' ? Number(finalScore) : null;
  if (verdict === 'pass' && !(sc >= 0 && sc <= 100)) throw new Error('finalScore 必须是 0-100');
  if (!String(reason || '').trim()) throw new Error('必须写 reason（复评理由）');
  const q = readJsonl(QUEUE).filter((r) => String(r.address || '').toLowerCase() === t).pop() || null;
  const rec = { ts: new Date().toISOString(), bj: bj(), token: t, symbol: q?.symbol || '', channel: q?.channel || '', monitorScore: q?.score ?? null, ageNoAutoBuy: Boolean(q?.ageNoAutoBuy), verdict, finalScore: sc, reason: String(reason).slice(0, 500) };
  fs.appendFileSync(REVIEWS, JSON.stringify(rec) + '\n');
  return rec;
}

function pending() {
  const reviewed = new Set(readJsonl(REVIEWS).map((r) => String(r.token).toLowerCase()));
  const seen = new Set(); const out = [];
  for (const q of readJsonl(QUEUE).reverse()) {
    const a = String(q.address || '').toLowerCase();
    if (!a || seen.has(a)) continue; seen.add(a);
    if (reviewed.has(a)) continue;
    out.push({ bj: q.bj, address: a, symbol: q.symbol, channel: q.channel, score: q.score, mcapUsd: q.mcapUsd, liqUsd: q.liqUsd, ageHours: q.ageHours, ageNoAutoBuy: q.ageNoAutoBuy, resonanceBonus: q.resonanceBonus ?? 0 });
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'list') { console.log(JSON.stringify(pending().slice(0, 50), null, 2)); }
    else if (cmd === 'pass') { console.log(JSON.stringify(recordReview(rest[0], 'pass', rest[1], rest.slice(2).join(' ')))); }
    else if (cmd === 'fail') { console.log(JSON.stringify(recordReview(rest[0], 'fail', null, rest.slice(1).join(' ')))); }
    else if (cmd === 'buy') {
      const t = String(rest[0] || '').toLowerCase();
      const rv = latestReview(t);
      if (!rv || rv.verdict !== 'pass') { console.log(JSON.stringify({ ok: false, error: 'no_pass_review' })); process.exit(1); }
      const cfg = loadV2Config();
      if (rv.ageNoAutoBuy) { console.log(JSON.stringify({ ok: true, bought: false, skipped: 'older_than_24h_alert_only' })); process.exit(0); }
      if (!(rv.finalScore >= Number(cfg.thresholds?.paperBuyScore ?? 70))) { console.log(JSON.stringify({ ok: true, bought: false, skipped: 'final_score_below_buy_line', finalScore: rv.finalScore })); process.exit(0); }
      const r = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'v2_autobuy.mjs'), '--token', t, '--score', String(rv.finalScore), '--symbol', rv.symbol || '', '--channel', rv.channel || 'unknown', '--reason', rv.reason || '', ...(rest.includes('--dry-run') ? ['--dry-run'] : [])], { stdio: 'inherit', env: process.env });
      process.exit(r.status ?? 1);
    } else {
      console.log('用法: node src/meme/v2_review.mjs list | pass <CA> <finalScore> "<reason>" | fail <CA> "<reason>" | buy <CA> [--dry-run]');
    }
  } catch (e) { console.error('错误：' + e.message); process.exit(2); }
}
