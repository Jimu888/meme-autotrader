// @aoi_sola (id 119609847) CA handling for 先手 .
// Own post/reply/quote TEXT only — never a CA that appears only in a quoted or
// replied-to post by someone else. BSC CA: auto-buy via live.mjs (main wallet, buy-line
// size, bypass score + buyer gate, keep cap / 风控 / nonce / TP). Other chains:
// alert only. Impostor / name-matched tokens stay on normal scoring.
// No network, no wallet — classification only. live.mjs performs chain checks and buys.
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ADDR_RE} from './wikifork_parse.mjs';
import {creatorBy} from './creator_watch.mjs';

export const AOI_SOLA_ID = '119609847';
export const AOI_SOLA_USER = 'aoi_sola';
export const FLAG = 'AOI_SOLA_CA';
export const BUY_SCORE = 70; // 先手买入线；仓位用 tier70（默认 0.1 BNB），额度走 base cap
const DIR = path.dirname(fileURLToPath(import.meta.url));
export const QUEUE_FILE = path.join(MEME_DIR, 'aoi_sola_ca_queue.jsonl');

const IGNORE_ADDR = new Set([
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
  '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  '0x55d398326f99059ff775485246999027b3197955',
  '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
  '0xe9e7cea3dedca5984780bafc599bd69add087d56',
  '0x02fca66c1d1afb4e2a7884261eb00f63598a7436',
].map((a) => a.toLowerCase()));

const HOST_CHAIN = [
  [/(?:^|\.)((?:four\.meme)|(?:flap\.sh)|(?:gang\.fun)|(?:bscscan\.com)|(?:pancakeswap\.finance))$/i, 'bsc'],
  [/(?:^|\.)((?:pump\.fun)|(?:pumpfun\.com)|(?:letsbonk\.fun)|(?:bags\.fm)|(?:axiom\.trade)|(?:jup\.ag)|(?:raydium\.io)|(?:solscan\.io)|(?:birdeye\.so))$/i, 'solana'],
  [/(?:^|\.)((?:fomo\.family)|(?:fomo\.fun)|(?:fomo\.ag))$/i, 'solana'],
  [/(?:^|\.)((?:etherscan\.io)|(?:ethereum\.org))$/i, 'eth'],
  [/(?:^|\.)((?:basescan\.org)|(?:base\.org))$/i, 'base'],
  [/(?:^|\.)((?:arbiscan\.io))$/i, 'arbitrum'],
];

const BASE58_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

export function isAoiSola(idOrUsername) {
  const s = String(idOrUsername || '').trim().replace(/^@/, '');
  return s === AOI_SOLA_ID || s.toLowerCase() === AOI_SOLA_USER;
}

export function ownText(tweet) {
  return typeof tweet?.text === 'string' ? tweet.text : '';
}

// Only URLs attached to THIS tweet (entities/urls). Do not walk quoted / retweetOf / replyTo.
export function ownUrls(tweet) {
  const out = [];
  const push = (u) => {
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) out.push(u);
  };
  for (const u of tweet?.entities?.urls || tweet?.urls || tweet?.entities?.Urls || []) {
    push(u.expanded_url || u.expandedUrl || u.unwound_url || u.unwoundUrl);
    push(u.url);
  }
  return [...new Set(out)];
}

function hostOf(raw) {
  try { return new URL(raw).hostname.replace(/^www\./i, '').toLowerCase(); } catch { return ''; }
}

function chainFromUrl(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    const path = (u.pathname || '').toLowerCase();
    if (host === 'dexscreener.com' || host.endsWith('.dexscreener.com')) {
      if (path.startsWith('/bsc/') || path.startsWith('/bnb/')) return 'bsc';
      if (path.startsWith('/solana/')) return 'solana';
      if (path.startsWith('/ethereum/') || path.startsWith('/eth/')) return 'eth';
      if (path.startsWith('/base/')) return 'base';
      if (path.startsWith('/arbitrum/')) return 'arbitrum';
    }
    for (const [re, chain] of HOST_CHAIN) {
      if (re.test(host)) return chain;
    }
  } catch {}
  return null;
}

function evmFrom(blob) {
  return [...new Set([...String(blob || '').matchAll(ADDR_RE)].map((m) => m[0].toLowerCase()))]
    .filter((a) => !IGNORE_ADDR.has(a));
}

function looksBase58(p) {
  return typeof p === 'string' && p.length >= 32 && p.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(p) && !/^0x/i.test(p);
}

function solanaFromUrl(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    if (!/(pump\.fun|pumpfun\.com|letsbonk\.fun|bags\.fm|axiom\.trade|solscan\.io|birdeye\.so|jup\.ag|fomo\.)/i.test(host)) return [];
    const parts = u.pathname.split('/').filter(Boolean);
    const out = [];
    for (const p of parts) {
      if (/^0x[a-f0-9]{40}$/i.test(p)) continue;
      if (looksBase58(p)) out.push(p);
    }
    return out;
  } catch { return []; }
}

function solanaFromText(text, { loose } = {}) {
  const t = String(text || '');
  const hinted = loose || /(solana|\bsol\b|pump\.fun|pumpfun|mint)/i.test(t);
  const out = [];
  // pump.fun style mints almost always end with "pump" — safe even without other hints
  for (const m of t.matchAll(/[1-9A-HJ-NP-Za-km-z]{30,40}pump\b/g)) out.push(m[0]);
  if (hinted) {
    for (const m of t.matchAll(BASE58_RE)) {
      const s = m[0];
      if (!looksBase58(s)) continue;
      if (!out.includes(s)) out.push(s);
    }
  }
  return out;
}

export function classifyOwnPost(tweet) {
  const text = ownText(tweet);
  const urls = ownUrls(tweet);
  const blob = [text, ...urls].join('\n');
  const evm = evmFrom(blob);
  const launchpad_urls = [];
  const urlChains = [];
  const solana = [];
  for (const raw of urls.concat((text.match(/https?:\/\/[^\s<>"'）)\]]+/gi) || []).map((u) => u.replace(/[).,，。]+$/g, '')))) {
    const ch = chainFromUrl(raw);
    if (ch) {
      urlChains.push(ch);
      if (!launchpad_urls.includes(raw)) launchpad_urls.push(raw);
    }
    for (const m of solanaFromUrl(raw)) if (!solana.includes(m)) solana.push(m);
  }
  for (const m of solanaFromText(text, { loose: urlChains.includes('solana') })) {
    if (!solana.includes(m)) solana.push(m);
  }

  const urlChainSet = [...new Set(urlChains)];
  let chain = null;
  if (urlChainSet.length === 1) chain = urlChainSet[0];
  else if (urlChainSet.length > 1) {
    if (urlChainSet.includes('bsc') && evm.length) chain = 'bsc';
    else if (urlChainSet.find((c) => c !== 'bsc')) chain = urlChainSet.find((c) => c !== 'bsc');
  } else if (solana.length && !evm.length) chain = 'solana';
  else if (evm.length && !solana.length) chain = 'bsc'; // bare 0x: treat as candidate BSC, live.mjs verifies code on chain
  else if (evm.length && solana.length) chain = 'mixed';

  const needs_bsc_check = chain === 'bsc' && evm.length > 0 && !urlChains.includes('bsc') && !launchpad_urls.some((u) => /four\.meme|flap\.sh|gang\.fun|bscscan|pancakeswap/i.test(u));
  const has = evm.length > 0 || solana.length > 0 || launchpad_urls.length > 0;
  let action = 'none';
  if (has) {
    if (chain === 'bsc' || (chain === 'mixed' && evm.length)) action = 'auto_buy_bsc';
    else if (chain && chain !== 'bsc') action = 'alert_other_chain';
    else action = 'alert_other_chain';
  }
  // mixed: buy BSC addresses (after check), alert the non-BSC ones
  return {
    has_contract_hint: has,
    chain,
    needs_bsc_check: !!needs_bsc_check && action === 'auto_buy_bsc',
    addresses: evm,
    solana_mints: solana,
    launchpad_urls,
    action,
    other_chain: action === 'alert_other_chain' ? (chain && chain !== 'bsc' ? chain : 'unknown') : (chain === 'mixed' ? 'mixed' : null),
  };
}

export function flagAoiSolaPost(tweet, authorUsername) {
  const authorOk = isAoiSola(authorUsername) || isAoiSola(tweet?.author?.username) || isAoiSola(tweet?.author?.id || tweet?.author_id);
  if (!authorOk) return { flag: null, alert: false, auto_buy: false };
  // still require she is in CREATOR_WATCH (same person)
  if (!creatorBy(AOI_SOLA_ID) && !creatorBy(AOI_SOLA_USER)) return { flag: null, alert: false, auto_buy: false };
  const c = classifyOwnPost(tweet);
  if (!c.has_contract_hint) {
    return {
      flag: null,
      alert: false,
      auto_buy: false,
      handle: AOI_SOLA_USER,
      has_contract_hint: false,
      addresses: [],
      solana_mints: [],
      launchpad_urls: [],
      action: 'none',
      note: 'no CA or launchpad link in her own text',
    };
  }
  const auto_buy = c.action === 'auto_buy_bsc';
  return {
    flag: FLAG,
    alert: true,
    auto_buy,
    handle: AOI_SOLA_USER,
    author_id: AOI_SOLA_ID,
    tweet_id: tweet?.id ? String(tweet.id) : null,
    url: tweet?.url || (tweet?.id ? `https://x.com/${AOI_SOLA_USER}/status/${tweet.id}` : null),
    text: ownText(tweet).slice(0, 280),
    ...c,
    note: auto_buy
      ? (c.needs_bsc_check
        ? 'AOI_SOLA_CA: bare 0x in her own text; live.mjs will verify it is a BSC contract then auto-buy (main wallet, buy-line size); alert on fill or if not BSC'
        : 'AOI_SOLA_CA: BSC CA/launchpad in her own text; live.mjs auto-buy on main wallet at buy-line size, bypass score and buyer gate, keep cap/风控/nonce/TP, once per CA')
      : `AOI_SOLA_CA: non-BSC token in her own text (chain=${c.other_chain || c.chain}); do not buy; alert the user with post link, chain and CA`,
  };
}

export function queueRecord(flag, { at } = {}) {
  if (!flag?.flag) return null;
  return {
    at: at || new Date().toISOString(),
    flag: FLAG,
    tweet_id: flag.tweet_id,
    url: flag.url,
    text: flag.text,
    action: flag.action,
    chain: flag.chain,
    needs_bsc_check: !!flag.needs_bsc_check,
    addresses: flag.addresses || [],
    solana_mints: flag.solana_mints || [],
    launchpad_urls: flag.launchpad_urls || [],
    other_chain: flag.other_chain || null,
    auto_buy: !!flag.auto_buy,
  };
}

export function appendQueue(rec, file = QUEUE_FILE) {
  if (!rec) return false;
  fs.appendFileSync(file, JSON.stringify(rec) + '\n');
  return true;
}
