// Parse wikifork launch posts. No network, no wallet.
// Used by ingest_pushed_post.mjs (flag only) and wikifork_buy.mjs (resolve + name gate).
export const WIKIFORK_ID = '2118672882670690304';
export const WIKIFORK_USER = 'wikifork';
export const ADDR_RE = /0x[a-fA-F0-9]{40}/g;
const LAUNCH_HOST = /(?:^|\.)((?:four\.meme)|(?:flap\.sh))$/i;

export function isWikiforkAuthor(idOrUsername) {
  const s = String(idOrUsername || '');
  return s === WIKIFORK_ID || s.toLowerCase() === WIKIFORK_USER;
}

export function hostAllowed(hostname) {
  try { return LAUNCH_HOST.test(String(hostname || '')); } catch { return false; }
}

export function urlsFromTweet(tweet) {
  const out = [];
  const push = (u) => { if (typeof u === 'string' && /^https?:\/\//i.test(u)) out.push(u); };
  push(tweet?.url);
  for (const u of tweet?.entities?.urls || tweet?.urls || tweet?.entities?.Urls || []) {
    push(u.expanded_url || u.expandedUrl);
    push(u.unwound_url || u.unwoundUrl);
    push(u.url);
  }
  return [...new Set(out)];
}

export function extractLaunchHints(text, extraUrls = []) {
  const extras = (extraUrls || []).filter(Boolean);
  const blob = [text || '', ...extras].join('\n');
  const addresses = [...new Set([...blob.matchAll(ADDR_RE)].map((m) => m[0].toLowerCase()))];
  const launchpad_urls = [];
  const consider = [...blob.matchAll(/https?:\/\/[^\s<>"'）)\]】]+/gi)].map((m) => m[0].replace(/[).,，。]+$/g, ''));
  for (const raw of [...consider, ...extras]) {
    try {
      const u = new URL(raw);
      if (!hostAllowed(u.hostname)) continue;
      if (!launchpad_urls.includes(u.href)) launchpad_urls.push(u.href);
      for (const m of u.href.matchAll(ADDR_RE)) {
        const a = m[0].toLowerCase();
        if (!addresses.includes(a)) addresses.push(a);
      }
    } catch {}
  }
  return {
    addresses,
    launchpad_urls,
    mentions_fork: /\bfork\b/i.test(blob),
    has_contract_hint: addresses.length > 0 || launchpad_urls.length > 0,
  };
}

export function flagWikiforkPost(tweet, authorUsername) {
  if (!isWikiforkAuthor(authorUsername) && !isWikiforkAuthor(tweet?.author?.id || tweet?.author_id)) {
    return { is_wikifork: false };
  }
  const hints = extractLaunchHints(tweet?.text || '', urlsFromTweet(tweet));
  return {
    is_wikifork: true,
    has_contract_hint: hints.has_contract_hint,
    addresses: hints.addresses,
    launchpad_urls: hints.launchpad_urls,
    mentions_fork: hints.mentions_fork,
    buy_candidate: hints.has_contract_hint,
    next: hints.has_contract_hint
      ? ['node meme/wikifork_buy.mjs --dry-run --from-post=PAYLOAD.json  # then drop --dry-run to buy once']
      : ['no BSC address or four.meme/flap link found; skip buy'],
  };
}

export function isForkToken(name, symbol, required = 'FORK') {
  const want = String(required || 'FORK').trim().toLowerCase();
  return [name, symbol].some((s) => String(s || '').trim().toLowerCase() === want);
}
