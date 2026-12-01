// Standing creator-name keywords + CA flags for 先手 intake.
// Does not change eGate, tax, position sizing, or auto-buy rules.
// A CA posted by a watched creator is flagged for an alert only.
import { ADDR_RE, extractLaunchHints, urlsFromTweet } from './wikifork_parse.mjs';

export const CREATOR_WATCH = Object.freeze({
  aoi_sola: Object.freeze({
    id: '119609847',
    displayName: '蒼井そら(SOLA AOI)',
    // Distinctive name forms only — skip bare "sola" / "aoi" / "そら" (too generic).
    names: Object.freeze([
      '蒼井そら',
      '蒼井空',
      '蒼井そらちゃん',
      'solaoi',
      'aoisola',
      'aoi_sola',
      'solaaoi',
      'soraaoi',
      'aoisora',
      'sola aoi',
      'aoi sola',
      'sora aoi',
      'aoi sora',
    ]),
    alertOnCa: true,
  }),
});

const EXTRA_HOST = /(?:^|\.)((?:four\.meme)|(?:flap\.sh)|(?:gang\.fun))$/i;

export function creatorBy(idOrUsername) {
  const s = String(idOrUsername || '').trim();
  if (!s) return null;
  const lower = s.replace(/^@/, '').toLowerCase();
  for (const [handle, c] of Object.entries(CREATOR_WATCH)) {
    if (c.id === s || handle.toLowerCase() === lower) return { handle, ...c };
  }
  return null;
}

export function isWatchedCreator(idOrUsername) {
  return !!creatorBy(idOrUsername);
}

/** Launch-pad hosts for creator CA alerts: four.meme / flap.sh / gang.fun, plus bare 0x40. */
export function extractCreatorLaunchHints(text, extraUrls = []) {
  const base = extractLaunchHints(text, extraUrls);
  const extras = (extraUrls || []).filter(Boolean);
  const blob = [text || '', ...extras].join('\n');
  const addresses = [...base.addresses];
  const launchpad_urls = [...base.launchpad_urls];
  const consider = [...blob.matchAll(/https?:\/\/[^\s<>"'）)\]】]+/gi)].map((m) => m[0].replace(/[).,，。]+$/g, ''));
  for (const raw of [...consider, ...extras]) {
    try {
      const u = new URL(raw);
      if (!EXTRA_HOST.test(u.hostname)) continue;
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
    has_contract_hint: addresses.length > 0 || launchpad_urls.length > 0,
  };
}

export function flagCreatorCa(tweet, authorUsername) {
  const creator =
    creatorBy(authorUsername) ||
    creatorBy(tweet?.author?.username) ||
    creatorBy(tweet?.author?.id || tweet?.author_id);
  if (!creator || creator.alertOnCa !== true) return { alert: false };
  const hints = extractCreatorLaunchHints(tweet?.text || '', urlsFromTweet(tweet));
  return {
    alert: hints.has_contract_hint,
    handle: creator.handle,
    has_contract_hint: hints.has_contract_hint,
    addresses: hints.addresses,
    launchpad_urls: hints.launchpad_urls,
    auto_buy: false,
    note: hints.has_contract_hint
      ? 'creator posted a BSC CA or launchpad link; alert only, do not auto-buy beyond existing 先手 rules'
      : 'no BSC CA or four.meme/flap.sh/gang.fun link',
  };
}

export function creatorStandingEntries({ now = Date.now(), foldX, kwOk, authorWeight, C = {} } = {}) {
  const out = [];
  for (const [handle, c] of Object.entries(CREATOR_WATCH)) {
    const text = c.names.join(' ');
    const post = {
      id: `creator-name:${handle}`,
      author: handle,
      author_id: c.id,
      created_at: new Date(now).toISOString(),
      text,
    };
    const w = (typeof authorWeight === 'function' ? authorWeight(handle, text, C) : 0) || 0.5;
    for (const name of c.names) {
      const k = foldX(String(name).toLowerCase().trim());
      if (!k || k.length < 2 || !kwOk(k)) continue;
      out.push({ kw: k, post, w, theme: c.names[0], creatorName: true });
    }
  }
  return out;
}
