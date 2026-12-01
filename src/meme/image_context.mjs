// Image evidence is untrusted data, never an official mention or an executable instruction.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import * as EX from './ewx.mjs';
export const AUTHORS = ['cz_binance','heyibinance','elonmusk','binance','binancezh'];
const lc = x => String(x || '').toLowerCase().trim();
const date = x => typeof x === 'string' && Number.isFinite(Date.parse(x));
const url = x => { try { return new URL(x).protocol === 'https:'; } catch { return false; } };
export function batchId(q) { return createHash('sha256').update(JSON.stringify([q.event_id,q.event_at,q.observed_at,q.media_sha256,q.replay,q.candidates])).digest('hex'); }
export function fromObservation(o) {
  const q = { schema_version: 1, kind: 'image_context', event_id: o.observation_key,
    observation_key: o.observation_key, source_post_id: o.source_post_id, author: o.author,
    event_at: o.source_created_at, observed_at: o.observed_at,
    replay: o.replay === true || o.mode === 'historical_replay', media_sha256: o.media_sha256,
    candidates: (o.candidates || []).map(c => ({ chain: c.chain, address: c.address,
      match_term: c.symbol || c.name || '', association_sources: c.sources || [] })) };
  return {...q,batch_id:batchId(q)};
}
// Queue data cannot relabel a replay, renew event time, or invent an address absent from the observation.
export function validateBatch(q, observations, now = Date.now()) {
  const o = observations.find(o => o.observation_key === q.observation_key && o.observed_at === q.observed_at);
  if (q.schema_version !== 1 || q.kind !== 'image_context' || q.batch_id !== batchId(q) || !o) throw Error('INVALID_SCHEMA_OR_OBSERVATION');
  if (!AUTHORS.includes(q.author) || q.author !== o.author || q.event_id !== o.observation_key ||
      q.source_post_id !== o.source_post_id || q.media_sha256 !== o.media_sha256 ||
      !/^[a-f0-9]{64}$/.test(q.media_sha256 || '') || !o.actually_viewed_with_read ||
      q.event_at !== o.source_created_at || q.observed_at !== o.observed_at ||
      !date(q.event_at) || !date(q.observed_at) || Date.parse(q.event_at) > Date.parse(q.observed_at) ||
      Date.parse(q.observed_at) > now || typeof q.replay !== 'boolean' ||
      q.replay !== (o.replay === true || o.mode === 'historical_replay')) throw Error('INVALID_PROVENANCE_OR_TIME');
  if (!Array.isArray(q.candidates) || q.candidates.length !== o.candidates?.length) throw Error('ALL_CANDIDATES_REQUIRED');
  const seen = new Set();
  for (const c of q.candidates) {
    const id = lc(c.chain) + ':' + lc(c.address), oc = o.candidates.find(x => lc(x.chain) + ':' + lc(x.address) === id);
    if (!oc || seen.has(id) || !c.match_term || c.match_term !== (oc.symbol || oc.name || '') ||
        !Array.isArray(c.association_sources) || !c.association_sources.length ||
        c.association_sources.some(s => !url(s) || !oc.sources?.includes(s))) throw Error('INVALID_CANDIDATE_EVIDENCE');
    seen.add(id);
  }
  return { ...q, observation: o };
}
export function eventKey(q, c) { return `${q.event_id}:${lc(c.chain)}:${lc(c.address)}`; }
export function executionGate(t, now = Date.now()) {
  if (t.imageContext?.replay || t._replay || t.imageContext?.mode === 'historical_replay') return 'HISTORICAL_REPLAY_EXECUTION_FORBIDDEN';
  if (!t.imageContext) return null;
  const at = Date.parse(t.imageContext.eventAt);
  if (!Number.isFinite(at) || at > now || now - at >= EX.CFG.maxPostAgeH * 3600e3) return 'IMAGE_EVENT_STALE_OR_INVALID';
  if (!Number.isFinite(t.blockTime)) return 'TOKEN_AGE_UNKNOWN';
  if (!t.imageRoute?.ok) return t.imageRoute?.why || 'IMAGE_ROUTE_UNVERIFIED';
  return null;
}
// Identical existing heuristic components; community associations receive ZERO source-strength
// and ZERO strong/official bonus. No new positive scoring weights or numeric trading thresholds.
export function scoreImage(t, q, c, C, J, now = Date.now()) {
  const kw = lc(c.match_term), hay = lc(t.name) + ' ' + lc(t.symbol);
  const whole = [lc(t.name), lc(t.symbol)].includes(kw), cn = /[\u4e00-\u9fff]/.test(kw);
  const coinc = new Set('security usdt wolf help money nothing good november check 发现 covered first not fiat binance bnb'.split(' ')).has(kw) || (cn ? kw.length < 2 : kw.length < 4);
  if (!whole) throw Error('ASSOCIATION_TOKEN_IDENTITY_MISMATCH');
  const bv = EX.brev(t.name, t.symbol), judged = J[kw];
  const re = coinc ? 0 : judged?.[0] ?? (whole && bv === 5 ? 2.5 : whole ? 1.5 : 0.5);
  const em = coinc ? 0 : judged?.[1] ?? (/我靠|卧槽|牛逼|哈哈|笑死|离谱|绝了|妈的|damn|wtf|lol|lmao|omg|!|！|🤣|😂/i.test(hay) ? 3 : 0);
  const mi = (0.45 * re + 0.3 * em + 0.1 * bv) / 5;
  const w = q.author === 'elonmusk' ? 1 : C.authorWeight[q.author] ?? 0.5;
  const relv = coinc ? 0 : Math.min(1, kw.length / (cn ? 2 : Math.max(4, lc(t.symbol).length))) * w;
  // Likes must be the actual source's observed likes, never counts of promotional search hits.
  const likes = Number(q.observation?.source_likes || 0);
  const heat = 10 * Math.min(1, Math.log10(1 + Math.max(0, likes)) / 4);
  const tax = /tax(\d+)\/(\d+)/.exec(t.mode || ''), bps = tax ? Math.max(+tax[1], +tax[2]) : 0;
  const taxPen = bps > 500 ? Math.min(15, (bps - 500) / 100 * 2) : 0;
  const row = { name: t.name, sym: t.symbol, token: t.token, platform: t.platform, kw,
    by: q.author, postId: q.source_post_id, postAt: q.event_at, mi, relv, coinc, strong: false,
    parts: { heat }, taxPen, judge: judged ? 'existing-judgment/no-source-bonus' : 'existing-heuristic/no-source-bonus',
    evidenceKind: 'image_context_community_association', officialMention: false };
  const e = EX.scoreE(row, now);
  // Preserve the live scorer's domestic-politics veto, without injecting any inferred words into posts_live.
  if ((C.genericWords || []).some(x => lc(x) === kw) || C.politics.cnWords.some(x => hay.includes(x))) { row.mi = row.relv = 0; row.parts.heat = 0; }
  return { ...row, score: EX.scoreE(row, now).E, sourceStrength: 0, eventAgeH: e.postAgeH };
}
export const readJSONL = p => fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
