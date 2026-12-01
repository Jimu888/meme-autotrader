#!/usr/bin/env node
// Finite adapter: TwittrAPI monitor webhook (simple tweet) → x_discovery state.
// Also merges the post into posts_live.json so live.mjs text→token matching can see it.
// NO network, MCP, wallet, live, daemon, or credentials.
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {IDS, rebuildJobs, initial} from './x_discovery.mjs';
import * as XM from './x_monitor_accounts.mjs';
import * as TH from './theme_score.mjs';
import * as WF from './wikifork_parse.mjs';
import * as CW from './creator_watch.mjs';
import * as AOI from './aoi_sola_ca.mjs';

// Push allowlist comes from meme/x_monitor_accounts.json (dashboard add/remove writes that file).
// Do not add dashboard accounts to x_discovery QUERY / the five-account poll (that poll stays paused).
// @chainchomp131 was removed from monitoring on 2026-11-19 ; late pushes for that id are rejected
// unless the account is added again. gangdotfun remains push-only alerts for major features.
// @wikifork was removed from monitoring on 2026-11-12.
// aoi_sola : posts go to posts_live; standing name kws score tokens bearing
// her name (impostors keep normal 先手 rules). A CA in HER OWN text is flagged AOI_SOLA_CA:
// BSC auto-buys via live.mjs (main wallet, buy-line size); other chains alert only.
// CAs that only appear in a quoted/replied-to post by someone else are ignored.
export function getPushExtraIds() { return Object.freeze(XM.pushExtraIds(IDS)); }
export const PUSH_EXTRA_IDS = getPushExtraIds();
function byIdMap() { return XM.monitoredById(); }
function byIdLookup(id, fallback) {
  const map = byIdMap();
  return (id && map[id]) || fallback || null;
}
const ROOT_DEFAULT = path.join(MEME_DIR, 'x_discovery_runtime');
const iso = (x) => new Date(x).toISOString();
const validId = (x) => typeof x === 'string' && /^\d{1,20}$/.test(x);
const safeMediaURL = (x) => {
  try {
    const u = new URL(x);
    return u.protocol === 'https:' && u.hostname === 'pbs.twimg.com' ? u.href : null;
  } catch {
    return null;
  }
};
const atomic = (p, v) => {
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, v);
  fs.renameSync(tmp, p);
};

function parseArgs(argv) {
  const o = {dryRun: false, skipRetweets: true};
  for (const a of argv) {
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--allow-retweets') o.skipRetweets = false;
    else if (a.startsWith('--file=')) o.file = a.slice(7);
    else if (a.startsWith('--tweet-id=')) o.tweetId = a.slice(11);
    else if (a.startsWith('--root=')) o.root = a.slice(7);
    else if (a.startsWith('--received-at=')) o.receivedAt = a.slice(14);
    else if (a.startsWith('--now=')) o.now = a.slice(6);
    else if (a.startsWith('--posts-live=')) o.postsLive = a.slice(13);
    else if (a.startsWith('--aliases=')) o.aliases = a.slice(10).split(/[,，、|]/).map((x) => x.trim()).filter((x) => x.length >= 2 && x.length <= 24).slice(0, 12);   // 中英别名（AI 给的译名/社区叫法）
    else if (a.startsWith('--post-aliases=')) o.postAliases = a.slice(15);
    else if (a.startsWith('--aoi-queue=')) o.aoiQueue = a.slice(12);
    else throw Error('UNKNOWN_ARG:' + a);
  }
  return o;
}

function loadPayload(o, state) {
  if (o.file) {
    const raw = JSON.parse(fs.readFileSync(o.file, 'utf8'));
    if (raw?.event === 'test') return {kind: 'test', raw};
    if (raw?.event === 'tweet' && raw.tweet) return {kind: 'webhook', raw, tweet: raw.tweet};
    if (raw?.tweet && raw.tweet.id) return {kind: 'webhook', raw, tweet: raw.tweet};
    if (raw?.id && (raw.author || raw.author_id || raw.createdAt || raw.created_at))
      return {kind: 'simple_tweet', raw, tweet: raw};
    throw Error('UNRECOGNIZED_PAYLOAD');
  }
  if (o.tweetId) {
    if (!validId(o.tweetId)) throw Error('INVALID_TWEET_ID');
    const ev = state.events?.[o.tweetId];
    if (!ev) throw Error('TWEET_ID_NOT_IN_STATE:' + o.tweetId);
    // Synthesize a TwittrAPI-simple-shaped object from a stored discovery event for dry-run.
    const refs = ev.referenced_tweets || [];
    const replied = refs.find((r) => r.type === 'replied_to');
    const quotedRef = refs.find((r) => r.type === 'quoted');
    const rtRef = refs.find((r) => r.type === 'retweeted');
    const quoted = quotedRef && state.context?.[quotedRef.id] ? simpleFromV2(state.context[quotedRef.id], state) : quotedRef ? {id: quotedRef.id, unavailable: true} : null;
    const retweetOf = rtRef && state.context?.[rtRef.id] ? simpleFromV2(state.context[rtRef.id], state) : null;
    const tweet = {
      id: ev.id,
      url: ev.url || `https://x.com/${byIdLookup(ev.author_id, 'i')}/status/${ev.id}`,
      text: ev.text || '',
      createdAt: ev.created_at,
      lang: ev.lang || null,
      author: {id: ev.author_id, username: byIdLookup(ev.author_id), name: null},
      counts: {
        likes: Number.isFinite(ev.public_metrics?.like_count) ? ev.public_metrics.like_count : 0,
        retweets: Number.isFinite(ev.public_metrics?.retweet_count) ? ev.public_metrics.retweet_count : 0,
        replies: Number.isFinite(ev.public_metrics?.reply_count) ? ev.public_metrics.reply_count : 0,
        quotes: Number.isFinite(ev.public_metrics?.quote_count) ? ev.public_metrics.quote_count : 0,
        bookmarks: Number.isFinite(ev.public_metrics?.bookmark_count) ? ev.public_metrics.bookmark_count : 0,
        views: Number.isFinite(ev.public_metrics?.impression_count) ? ev.public_metrics.impression_count : null,
      },
      media: mediaFromV2(ev, state),
      replyTo: replied ? {tweetId: replied.id, userId: null, username: null} : null,
      quoted,
      retweetOf,
      conversationId: ev.conversation_id || ev.id,
    };
    return {
      kind: 'synthetic_from_state',
      raw: {
        event: 'tweet',
        id: 'dryrun',
        monitoredUserId: ev.author_id,
        tweetId: ev.id,
        tweetCreatedAt: ev.created_at,
        detectedAt: ev.first_detected_at || ev.created_at,
        tweet,
      },
      tweet,
    };
  }
  throw Error('NEED_--file_OR_--tweet-id');
}

function mediaFromV2(post, state) {
  const out = [];
  for (const key of post.attachments?.media_keys || []) {
    const m = state.media?.[key];
    if (!m) continue;
    const url = safeMediaURL(m.url) || safeMediaURL(m.preview_image_url);
    out.push({
      type: m.type === 'animated_gif' ? 'gif' : m.type || 'photo',
      url: url,
      previewUrl: safeMediaURL(m.preview_image_url) || url,
      width: null,
      height: null,
      altText: m.alt_text || null,
      durationMs: null,
      _media_key: key,
    });
  }
  return out;
}

function simpleFromV2(post, state) {
  return {
    id: post.id,
    url: post.url || null,
    text: post.text || '',
    createdAt: post.created_at,
    lang: post.lang || null,
    author: {id: post.author_id, username: byIdLookup(post.author_id), name: null},
    counts: {
      likes: Number.isFinite(post.public_metrics?.like_count) ? post.public_metrics.like_count : 0,
      retweets: Number.isFinite(post.public_metrics?.retweet_count) ? post.public_metrics.retweet_count : 0,
      replies: Number.isFinite(post.public_metrics?.reply_count) ? post.public_metrics.reply_count : 0,
      quotes: Number.isFinite(post.public_metrics?.quote_count) ? post.public_metrics.quote_count : 0,
      bookmarks: Number.isFinite(post.public_metrics?.bookmark_count) ? post.public_metrics.bookmark_count : 0,
      views: Number.isFinite(post.public_metrics?.impression_count) ? post.public_metrics.impression_count : null,
    },
    media: mediaFromV2(post, state),
    replyTo: null,
    quoted: null,
    retweetOf: null,
    conversationId: post.conversation_id || post.id,
  };
}

function mediaKeyFromUrl(url, fallbackId) {
  // Prefer real media_key if TwittrAPI ever adds it; else derive a stable local key from URL path.
  try {
    const u = new URL(url);
    const base = path.basename(u.pathname).replace(/\.[^.]+$/, '');
    if (/^\d+_\d+$/.test(base)) return base;
    return `push_${fallbackId}_${base}`.slice(0, 64);
  } catch {
    return `push_${fallbackId}`;
  }
}

function toV2Post(simple, {isMonitoredAuthor = false} = {}) {
  if (!simple || simple.unavailable) return null;
  if (!validId(simple.id)) throw Error('INVALID_SIMPLE_TWEET_ID');
  const authorId = simple.author?.id;
  if (!validId(authorId)) throw Error('INVALID_AUTHOR_ID');
  if (isMonitoredAuthor && !byIdLookup(authorId)) throw Error('UNEXPECTED_MONITORED_AUTHOR:' + authorId);
  const created = simple.createdAt || simple.created_at;
  if (!Number.isFinite(Date.parse(created))) throw Error('INVALID_CREATED_AT');
  const counts = simple.counts || {};
  const refs = [];
  if (simple.replyTo?.tweetId && validId(String(simple.replyTo.tweetId)))
    refs.push({type: 'replied_to', id: String(simple.replyTo.tweetId)});
  if (simple.quoted?.id && validId(String(simple.quoted.id)) && !simple.quoted.unavailable)
    refs.push({type: 'quoted', id: String(simple.quoted.id)});
  if (simple.retweetOf?.id && validId(String(simple.retweetOf.id)))
    refs.push({type: 'retweeted', id: String(simple.retweetOf.id)});
  const mediaKeys = [];
  const mediaObjs = {};
  for (const m of simple.media || []) {
    if (!m || (m.type && m.type !== 'photo' && m.type !== 'image')) {
      // Still record non-photo for completeness in media map; rebuildJobs skips non-photo jobs.
    }
    const url = safeMediaURL(m?.url) || safeMediaURL(m?.previewUrl);
    if (!url && !m?.url) continue;
    const key =
      (typeof m.mediaKey === 'string' && /^\d+_\d+$/.test(m.mediaKey) && m.mediaKey) ||
      (typeof m.media_key === 'string' && /^\d+_\d+$/.test(m.media_key) && m.media_key) ||
      (typeof m._media_key === 'string' && m._media_key) ||
      mediaKeyFromUrl(url || m.url, simple.id);
    mediaKeys.push(key);
    mediaObjs[key] = {
      media_key: key,
      type: m.type === 'gif' ? 'animated_gif' : m.type || 'photo',
      url: safeMediaURL(m.url) || null,
      preview_image_url: safeMediaURL(m.previewUrl) || safeMediaURL(m.url) || null,
      alt_text: m.altText || m.alt_text || null,
    };
  }
  return {
    post: {
      id: String(simple.id),
      author_id: String(authorId),
      created_at: iso(created),
      text: typeof simple.text === 'string' ? simple.text : '',
      lang: simple.lang || null,
      conversation_id: simple.conversationId || simple.conversation_id || String(simple.id),
      url: simple.url || null,
      public_metrics: {
        like_count: Number.isFinite(counts.likes) ? counts.likes : null,
        retweet_count: Number.isFinite(counts.retweets) ? counts.retweets : null,
        reply_count: Number.isFinite(counts.replies) ? counts.replies : null,
        quote_count: Number.isFinite(counts.quotes) ? counts.quotes : null,
        bookmark_count: Number.isFinite(counts.bookmarks) ? counts.bookmarks : null,
        impression_count: Number.isFinite(counts.views) ? counts.views : null,
      },
      referenced_tweets: refs.length ? refs : undefined,
      attachments: mediaKeys.length ? {media_keys: mediaKeys} : undefined,
    },
    mediaObjs,
  };
}


function annotateTweetFlags(out, tweet) {
  if (!tweet) return;
  const author = byIdLookup(tweet.author?.id, tweet.author?.username);
  out.wikifork = WF.flagWikiforkPost(tweet, author);
  out.creator_ca = CW.flagCreatorCa(tweet, author);
  out.aoi_sola = AOI.flagAoiSolaPost(tweet, author);
  if (out.aoi_sola?.flag) {
    out.flag = out.aoi_sola.flag;
    out.action = out.aoi_sola.action;
    out.chain = out.aoi_sola.chain;
    out.auto_buy = out.aoi_sola.auto_buy;
    out.creator_ca = { ...out.creator_ca, ...out.aoi_sola, alert: true };
  }
}

function applyPush(state, payload, {now, receivedAt, skipRetweets}) {
  if (payload.kind === 'test') {
    return {status: 'ignored_test_event', executed: false, dry_hint: 'TwittrAPI test events do not create discovery events'};
  }
  const tweet = payload.tweet;
  if (tweet?.retweetOf && skipRetweets) {
    return {
      status: 'skipped_retweet',
      tweet_id: tweet.id || null,
      author: tweet.author?.username || byIdLookup(tweet.author?.id) || null,
      executed: false,
      note: 'Matches existing QUERY -is:retweet; set --allow-retweets to keep',
    };
  }
  const main = toV2Post(tweet, {isMonitoredAuthor: true});
  if (!main) throw Error('EMPTY_TWEET');
  const received = iso(receivedAt ?? now);
  if (Date.parse(received) > now + 5000) throw Error('FUTURE_RECEIPT_TIME');
  const existing = state.events[main.post.id];
  if (existing && (existing.created_at !== main.post.created_at || existing.author_id !== main.post.author_id))
    throw Error('IMMUTABLE_EVENT_IDENTITY_CHANGED');
  const wasNew = !existing;
  state.events[main.post.id] = {
    ...main.post,
    first_detected_at: existing?.first_detected_at ?? received,
    push_source: 'twittrapi_monitor',
  };
  Object.assign(state.media, main.mediaObjs);

  // Nested quoted / retweet originals become context (+ their media).
  for (const nested of [tweet.quoted, tweet.retweetOf]) {
    if (!nested || nested.unavailable) continue;
    const n = toV2Post(nested, {isMonitoredAuthor: false});
    if (!n) continue;
    state.context[n.post.id] = n.post;
    Object.assign(state.media, n.mediaObjs);
  }
  // replyTo is id-only in simple format → leave for plan-context lookup.
  const missingContext = [];
  for (const r of main.post.referenced_tweets || []) {
    if (!state.context[r.id]) missingContext.push(r.id);
  }

  rebuildJobs(state);
  const oldCur = state.author_cursors[main.post.author_id];
  if (!oldCur || BigInt(main.post.id) > BigInt(oldCur)) state.author_cursors[main.post.author_id] = main.post.id;
  // Push path does not invent a search window; only advance watermark to detected time if newer.
  if (!state.watermark || Date.parse(received) > Date.parse(state.watermark)) state.watermark = received;

  const jobs = Object.values(state.jobs).filter((j) => j.source_post_id === main.post.id);
  return {
    status: wasNew ? 'ingested_push' : 'duplicate_push_refreshed',
    tweet_id: main.post.id,
    author: byIdLookup(main.post.author_id),
    created_at: main.post.created_at,
    first_detected_at: state.events[main.post.id].first_detected_at,
    refs: main.post.referenced_tweets || [],
    missing_context_ids: missingContext,
    image_jobs_for_post: jobs.map((j) => ({job_id: j.job_id, status: j.status, media_relation: j.media_relation})),
    needs_plan_context: missingContext.length > 0,
    next_commands: missingContext.length
      ? ['node meme/x_discovery.mjs plan-context', '(agent calls x.get_posts_by_ids then) node meme/x_discovery.mjs ingest --request=REQUEST_ID --file=TOOL_RESULT']
      : ['live.mjs loadLib reads posts_live (CJK Musk posts now enter the keyword lib)', 'text→token matching is the original intake against new_tokens (theme aliases: CJK / niubi / 牛X / Chinese 𝕏)', 'node meme/image_score_only.mjs --retry-failed'],
    events: Object.keys(state.events).length,
    executed: true,
  };
}

function exportViews(root, s) {
  atomic(
    path.join(root, 'x_discovery_events.jsonl'),
    Object.values(s.events).map(JSON.stringify).join('\n') + (Object.keys(s.events).length ? '\n' : ''),
  );
  atomic(
    path.join(root, 'x_discovery_image_jobs.jsonl'),
    Object.values(s.jobs).map(JSON.stringify).join('\n') + (Object.keys(s.jobs).length ? '\n' : ''),
  );
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const root = path.resolve(o.root || ROOT_DEFAULT);
  fs.mkdirSync(root, {recursive: true});
  const statePath = path.join(root, 'x_discovery_state.json');
  const lock = path.join(root, '.lock');
  fs.mkdirSync(lock);
  try {
    const s = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : initial();
    if (s.schema_version !== 1) throw Error('STATE_SCHEMA_MISMATCH');
    const now = o.now ? Date.parse(o.now) : Date.now();
    if (!Number.isFinite(now)) throw Error('INVALID_NOW');
    const payload = loadPayload(o, s);
    const draft = structuredClone(s);
    const out = applyPush(draft, payload, {
      now,
      receivedAt: o.receivedAt || payload.raw?.detectedAt || null,
      skipRetweets: o.skipRetweets,
    });
    out.dry_run = !!o.dryRun;
    out.payload_kind = payload.kind;
    annotateTweetFlags(out, payload.tweet);
    if (o.dryRun) {
      out.executed = false;
      out.note = (out.note ? out.note + '; ' : '') + 'dry-run: state not written';
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    // 别名单独存 post_aliases.json（不写进 posts_live）。先写别名再写 posts_live，live 一次重载就能用上；重复推送也可补别名。
    const tid = payload.tweet?.id || o.tweetId || null;
    const aliasDest = o.postAliases || (path.resolve(root) === path.resolve(ROOT_DEFAULT) ? path.join(MEME_DIR, 'post_aliases.json') : null);
    if (o.aliases?.length && tid && aliasDest) {
      let pa = {}; try { pa = JSON.parse(fs.readFileSync(aliasDest, 'utf8')) || {}; } catch {}
      const cut = now - 48 * 3600e3; for (const [k, v] of Object.entries(pa)) if (!(Date.parse(v?.at) > cut)) delete pa[k];
      const prev = pa[String(tid)]?.aliases || [];
      pa[String(tid)] = {aliases: [...new Set([...prev, ...o.aliases])], at: new Date(now).toISOString()};
      atomic(aliasDest, JSON.stringify(pa, null, 1) + '\n');
      out.post_aliases = pa[String(tid)].aliases;
    }
    if (out.executed) {
      Object.assign(s, draft);
      atomic(statePath, JSON.stringify(s, null, 2) + '\n');
      exportViews(root, s);
      const dest = o.postsLive || (path.resolve(root) === path.resolve(ROOT_DEFAULT) ? path.join(MEME_DIR, 'posts_live.json') : null);
      annotateTweetFlags(out, payload.tweet);
      const allowPostsLive = XM.shouldSyncPostsLive(out.author || payload.tweet?.author?.username || payload.tweet?.author?.id);
      if (dest && payload.tweet && out.wikifork?.is_wikifork !== true && allowPostsLive) {
        const rec = TH.toPostsLiveRecord(payload.tweet, {byId: byIdMap()});
        let existing = [];
        try { existing = JSON.parse(fs.readFileSync(dest, 'utf8')); } catch {}
        if (!Array.isArray(existing)) existing = [];
        const merged = TH.mergePostsLive(existing, rec, {now});
        atomic(dest, JSON.stringify(merged, null, 2) + '\n');
        const ext = TH.extractFromPost(rec);
        out.posts_live_synced = true;
        out.posts_live_n = merged.length;
        out.text_match = {
          author: rec.author,
          musk_eligible: rec.author === 'elonmusk' ? TH.muskEligible(rec.text) : null,
          weight: TH.authorWeight(rec.author, rec.text, {}),
          theme: ext.theme,
          aliases: [...ext.aliases],
        };
      } else {
        out.posts_live_synced = false;
      }
      if (out.aoi_sola?.flag) {
        const prod = path.resolve(root) === path.resolve(ROOT_DEFAULT);
        const qf = o.aoiQueue || (prod ? AOI.QUEUE_FILE : null);
        if (qf) {
          AOI.appendQueue(AOI.queueRecord(out.aoi_sola), qf);
          out.queued = true;
          out.queue_file = 'aoi_sola_ca_queue.jsonl';
        }
      }
    }
    console.log(JSON.stringify(out, null, 2));
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {}
  }
}

try {
  main();
} catch (e) {
  console.error(JSON.stringify({status: 'error_not_zero', error: String(e.message), executed: false}));
  process.exitCode = 1;
}
