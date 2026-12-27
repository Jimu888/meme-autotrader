// V2 Three-Channel BSC Meme Monitor (Read-Only Alert + Paper Trade Ledger)
// Channels:
//   1. Fast-Launch Radar: tails new_tokens.jsonl (flap/four/openfour, ALL quote tokens incl. POPMARTB/SPCXB/FXIon/BNCB/USDT/USD1/WBNB)
//   2. Second-Wave Radar (1h-7d): periodic sweep of surviving BSC pools on GeckoTerminal + recent launchpad tokens
//   3. Smart Money & Spray-Sniper Hold Check: cross-checks recent pool trades against v2_wallets.json
// Strictly V2_AUTO_BUY=false by default; NEVER executes real trades or reads private keys.
import fs from 'node:fs';
import { loadV2Config, loadV2Wallets, scoreTokenV2, isSupportedQuote } from './v2_engine.mjs';
import { enrichToken, getTrending, getGmgnStats } from './gmgn_enrich.mjs';
import { pollResonance, getResonance, getResonanceStats } from './resonance.mjs';
import { runEarlyResonance, getEarlyResonanceStats } from './early_resonance.mjs';

import { MEME_DIR } from '../core/paths.mjs';
import { findJsonlLine } from './v2_wallet.mjs';
const DIR = MEME_DIR;   // runtime data (data/meme/)
const F = {
  newTokens: DIR + 'new_tokens.jsonl',
  status: DIR + 'v2_status.json',
  blocked: DIR + 'v2_blocked.jsonl',
  decisions: DIR + 'v2_decisions.jsonl',
  reviewQueue: DIR + 'v2_review_queue.jsonl',
  alerts: DIR + 'v2_alerts.jsonl',
  paperLedger: DIR + 'v2_paper_ledger.jsonl',
  paperSummary: DIR + 'v2_paper_summary.json',
};

const cfg = loadV2Config();
const { smartSet, sprayMap } = loadV2Wallets();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const bjTime = (ms = Date.now()) => {
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' 北京时间';
};
const appendJsonl = (file, obj) => fs.appendFileSync(file, JSON.stringify(obj) + '\n');

async function fetchJson(url, timeoutMs = 15000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// Runtime state
const stats = {
  version: cfg.version,
  mode: cfg.mode,
  V2_AUTO_BUY: Boolean(cfg.V2_AUTO_BUY),
  startedAt: nowIso(),
  startedAtBj: bjTime(),
  lastHeartbeat: nowIso(),
  lastHeartbeatBj: bjTime(),
  pid: process.pid,
  fastLaunchSeen: 0,
  fastLaunchChecked: 0,
  secondWaveScans: 0,
  secondWaveChecked: 0,
  smartChecks: 0,
  blockedTotal: 0,
  blockedByCode: {},
  scoredTotal: 0,
  alertsTotal: 0,
  paperBuysTotal: 0,
  lastSecondWaveAt: null,
  lastError: null,
  gmgnEnriched: 0,
  gmgnEnrichMiss: 0,
  gmgnBlocked: 0,
  gmgnTrendingPolls: 0,
  gmgnTrendingCandidates: 0,
  lastGmgnTrendingAt: null,
};

function recordBlocked(tok, code, reason, channel) {
  stats.blockedTotal += 1;
  stats.blockedByCode[code] = (stats.blockedByCode[code] || 0) + 1;
  appendJsonl(F.blocked, {
    ts: nowIso(),
    bj: bjTime(),
    channel,
    address: tok.address,
    symbol: tok.symbol,
    platform: tok.platform,
    quote: tok.quote,
    code,
    reason,
  });
}

// Dedup maps: don't spam alerts for the same token within 6 hours

const sameNameCache = new Map(); // normSym -> { ts, pairs }
async function findSameName1MLeader(addr, symbol, name) {
  const normSym = String(symbol || '').trim().toLowerCase();
  const normName = String(name || '').trim().toLowerCase();
  if (!normSym && !normName) return null;
  const qKey = normSym || normName;
  let pairs = null;
  const cached = sameNameCache.get(qKey);
  if (cached && Date.now() - cached.ts < 15 * 60 * 1000) {
    pairs = cached.pairs;
  } else {
    try {
      const r = await fetch('https://api.dexscreener.com/latest/dex/search?q=' + encodeURIComponent(symbol || name), { signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      pairs = Array.isArray(j?.pairs) ? j.pairs : [];
      sameNameCache.set(qKey, { ts: Date.now(), pairs });
    } catch { return null; }
  }
  const me = String(addr || '').toLowerCase();
  let best = null;
  for (const x of pairs) {
    if (x?.chainId !== 'bsc') continue;
    const xAddr = String(x?.baseToken?.address || '').toLowerCase();
    if (!xAddr || xAddr === me) continue;
    const xSym = String(x?.baseToken?.symbol || '').trim().toLowerCase();
    const xName = String(x?.baseToken?.name || '').trim().toLowerCase();
    const same = (normSym && xSym === normSym) || (normName && normName.length >= 2 && xName === normName);
    if (!same) continue;
    const mc = Number(x?.marketCap || x?.fdv || 0);
    const liq = Number(x?.liquidity?.usd || 0);
    if (mc >= 1_000_000 && liq >= 30_000) {
      if (!best || mc > best.mc) best = { addr: xAddr, symbol: x?.baseToken?.symbol || '', mc, liq };
    }
  }
  return best;
}

const alertedAt = new Map();
const paperOpened = new Set();
const seenNewTokens = new Set();
const pendingFastChecks = []; // { address, symbol, name, platform, launchMs, checkAtMs, stage }

// Restore 6h alert memory from v2_alerts.jsonl so a restart does not re-alert (and re-review) the same tokens
if (fs.existsSync(F.alerts)) {
  for (const line of fs.readFileSync(F.alerts, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      const t = Date.parse(r.ts || '');
      if (r.address && t && Date.now() - t < 6 * 3600 * 1000) alertedAt.set(r.address.toLowerCase(), Math.max(alertedAt.get(r.address.toLowerCase()) || 0, t));
    } catch {}
  }
}

// Load existing paper ledger addresses to avoid duplicates on restart
if (fs.existsSync(F.paperLedger)) {
  for (const line of fs.readFileSync(F.paperLedger, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r.address) paperOpened.add(r.address.toLowerCase());
    } catch {}
  }
}

// Load peer names from last 2000 lines of new_tokens.jsonl to check same-name leadership
const recentPeersBySym = new Map(); // lower(sym) -> Set(address)
function recordPeer(sym, addr) {
  const k = String(sym || '').trim().toLowerCase();
  if (!k || k.length < 2) return;
  let s = recentPeersBySym.get(k);
  if (!s) { s = new Set(); recentPeersBySym.set(k, s); }
  s.add(addr.toLowerCase());
}

// Channel 3: Check recent pool trades against v2_wallets.json
async function checkSmartWallets(pairAddress) {
  if (!cfg.channels.smartMoney.enabled || !pairAddress) {
    return { smartWalletHits: 0, spraySniperHoldHits: 0, smartAddrs: [], sprayHoldAddrs: [] };
  }
  stats.smartChecks += 1;
  const data = await fetchJson(`https://api.geckoterminal.com/api/v2/networks/bsc/pools/${pairAddress}/trades?trade_volume_in_usd_greater_than=50`);
  const rows = Array.isArray(data?.data) ? data.data : [];
  const buysByWallet = new Map();
  const sellsByWallet = new Map();
  for (const item of rows.slice(0, cfg.channels.smartMoney.checkRecentTradesLimit || 60)) {
    const a = item?.attributes || {};
    const w = String(a.tx_from_address || '').toLowerCase();
    const vol = Number(a.volume_in_usd || 0);
    if (!w || vol <= 0) continue;
    if (a.kind === 'buy') buysByWallet.set(w, (buysByWallet.get(w) || 0) + vol);
    else if (a.kind === 'sell') sellsByWallet.set(w, (sellsByWallet.get(w) || 0) + vol);
  }
  const smartAddrs = [];
  const sprayHoldAddrs = [];
  for (const [w, buyVol] of buysByWallet) {
    const sellVol = sellsByWallet.get(w) || 0;
    const held = sellVol < buyVol * 0.25;
    if (smartSet.has(w)) smartAddrs.push(w);
    const sp = sprayMap.get(w);
    if (sp && sp.holdFilterEligible && held) sprayHoldAddrs.push(w);
  }
  return {
    smartWalletHits: smartAddrs.length,
    spraySniperHoldHits: sprayHoldAddrs.length,
    smartAddrs,
    sprayHoldAddrs,
  };
}


// Token creation time: earliest of local launch record (new_tokens.jsonl blockTime) and earliest DexScreener pairCreatedAt.
const launchTimeCache = new Map();
async function launchRecordMs(addr) {
  if (launchTimeCache.has(addr)) return launchTimeCache.get(addr);
  let ms = 0;
  try {
    const line = findJsonlLine(DIR + 'new_tokens.jsonl', addr) || undefined;
    if (line) {
      const n = JSON.parse(line);
      if (Number(n.blockTime) > 0) ms = Number(n.blockTime) * 1000;
      else if (n.time) ms = Date.parse(n.time) || 0;
    }
  } catch {}
  launchTimeCache.set(addr, ms);
  return ms;
}
async function tokenCreatedMs(addr, dexEarliestMs) {
  const rec = await launchRecordMs(addr);
  const c = [rec, Number(dexEarliestMs) || 0].filter((x) => x > 0);
  return c.length ? Math.min(...c) : 0;
}

// Evaluate a batch of candidate tokens via DexScreener + V2 Engine
async function evaluateCandidates(cands, channel) {
  if (!cands.length) return;
  for (let i = 0; i < cands.length; i += 30) {
    const batch = cands.slice(i, i + 30);
    const addrs = batch.map((c) => c.address.toLowerCase());
    const data = await fetchJson('https://api.dexscreener.com/tokens/v1/bsc/' + addrs.join(','));
    if (!Array.isArray(data)) { await sleep(350); continue; }

    // Pick primary pool per token by highest liquidity
    const bestPool = new Map();
    const earliestPairMs = new Map(); // token -> earliest pairCreatedAt across its pools (age basis)
    for (const p of data) {
      const a = String(p?.baseToken?.address || '').toLowerCase();
      if (!a) continue;
      const pc = Number(p?.pairCreatedAt || 0);
      if (pc > 0 && (!earliestPairMs.has(a) || pc < earliestPairMs.get(a))) earliestPairMs.set(a, pc);
      const liq = Number(p?.liquidity?.usd || 0);
      const prev = bestPool.get(a);
      if (!prev || liq > Number(prev?.liquidity?.usd || 0)) bestPool.set(a, p);
    }

    for (const c of batch) {
      const a = c.address.toLowerCase();
      const p = bestPool.get(a);
      if (!p) continue;
      const quote = String(p?.quoteToken?.symbol || '').toUpperCase();
      if (!isSupportedQuote(quote)) continue;

      const mcapUsd = Number(p.fdv || p.marketCap || 0);
      const liqUsd = Number(p?.liquidity?.usd || 0);
      const vol1h = Number(p?.volume?.h1 || 0);
      const vol6h = Number(p?.volume?.h6 || 0);
      const vol24h = Number(p?.volume?.h24 || 0);
      const buys24 = Number(p?.txns?.h24?.buys || 0);
      const sells24 = Number(p?.txns?.h24?.sells || 0);

      // Channel-specific minimum activity pre-check before scoring
      if (channel === 'fastLaunch') {
        stats.fastLaunchChecked += 1;
        if (mcapUsd < cfg.channels.fastLaunch.minMcapUsd && vol1h < cfg.channels.fastLaunch.minVol1hUsd) continue;
      } else if (channel === 'secondWave') {
        stats.secondWaveChecked += 1;
        if (mcapUsd < cfg.channels.secondWave.minMcapUsd || mcapUsd > cfg.channels.secondWave.maxMcapUsd) continue;
        if (vol1h < cfg.channels.secondWave.minVol1hUsd && vol24h < cfg.channels.secondWave.minVol24hUsd) continue;
      }
 else if (channel === 'gmgnTrending') {
        stats.gmgnTrendingChecked = (stats.gmgnTrendingChecked || 0) + 1;
        if (mcapUsd < ((cfg.gmgn || {}).trendingMinMcapUsd ?? 25000)) continue;
        if (vol1h < 12000 && vol24h < 40000) continue;
      }

      const input = {
        address: a,
        symbol: p?.baseToken?.symbol || c.symbol || '',
        name: p?.baseToken?.name || c.name || '',
        platform: c.platform || (a.endsWith('7777') ? 'flap' : (a.endsWith('4444') || a.endsWith('ffff') ? 'four' : 'dex')),
        quote,
        pairAddress: p.pairAddress,
        channel,
        mcapUsd,
        liqUsd,
        vol1h,
        vol6h,
        vol24h,
        buys24,
        sells24,
        priceUsd: Number(p.priceUsd || 0),
        isSameNameLeader: true,
      };

      // Step 1: Prelim V2 score (without smart-money API call yet)
      let res = scoreTokenV2(input, cfg);
      if (!res.passedGate) {
        recordBlocked(input, res.gateCode, res.gateReason, channel);
        continue;
      }

      // Step 2: If prelim score >= 52, run Channel 3 Smart Money & Spray-Sniper Hold check!
      let sw = { smartWalletHits: 0, spraySniperHoldHits: 0, smartAddrs: [], sprayHoldAddrs: [] };
      if (res.score >= 52 && p.pairAddress) {
        sw = await checkSmartWallets(p.pairAddress);
        if (sw.smartWalletHits > 0 || sw.spraySniperHoldHits > 0) {
          res = scoreTokenV2({ ...input, ...sw }, cfg);
        }
        await sleep(300);
      }

      // Pre-compute age for gmgnTrending so old (>24h) tokens never trigger extra GMGN API calls.
      let ageHours = null;
      let ageNoAutoBuy = false;
      if (channel === 'gmgnTrending') {
        const createdMs = await tokenCreatedMs(a, earliestPairMs.get(a) || 0);
        if (createdMs > 0) ageHours = Math.round(((Date.now() - createdMs) / 3600000) * 10) / 10;
        const maxAgeH = Number((cfg.gmgn || {}).trendingMaxAgeHoursForBuy ?? 24);
        if (ageHours == null || ageHours > maxAgeH) ageNoAutoBuy = true;
      }

      // Step 2b (V2.1): GMGN enrichment — low-frequency mode:
      // only for tokens that passed hard filter, prelim score >= gmgn.minPrelimScore (60), and are not a same-name >=$1M copy.
      // Trending tokens reuse the already-fetched trending row (0 extra calls) unless <=24h & score>=65 & missing security fields.
      const gmgnCfg = cfg.gmgn || {};
      if (gmgnCfg.enabled !== false && res.passedGate && res.score >= (gmgnCfg.minPrelimScore ?? 60)) {
        const leaderPre = await findSameName1MLeader(a, input.symbol, input.name);
        let skipGmgn = false;
        if (leaderPre) skipGmgn = true; // same-name copy: no GMGN call; blocked later by existing same-name check if score >= alert
        const gmgn = skipGmgn ? null : await enrichToken(a, { fetchSecurityIfMissing: !ageNoAutoBuy && res.score >= 65 });
        if (!skipGmgn) {
        if (gmgn) {
          stats.gmgnEnriched += 1;
          input.gmgn = gmgn;
          res = scoreTokenV2({ ...input, ...sw }, cfg);
          if (!res.passedGate) {
            stats.gmgnBlocked += 1;
            recordBlocked(input, res.gateCode, res.gateReason, channel);
            console.log(`[${bjTime()}] BLOCKED ${res.gateCode} ${input.symbol} (${a.slice(0, 10)}…) ${res.gateReason}`);
            continue;
          }
        } else if (!skipGmgn) {
          stats.gmgnEnrichMiss += 1;
        }
        }
      }

      // V2.2 resonance dimension: local file lookup only (no API call). Applied after hard filters & GMGN checks.
      let reso = null;
      try { reso = getResonance(a, cfg); } catch { reso = null; }
      if (reso && !reso.stale && reso.active) {
        input.resonance = reso;
        res = scoreTokenV2({ ...input, ...sw }, cfg);
      }

      stats.scoredTotal += 1;
      if (ageNoAutoBuy && (res.action === 'auto_buy' || res.action === 'paper_buy')) res.action = 'alert';
      const decisionRec = {
        ts: nowIso(),
        bj: bjTime(),
        channel,
        address: a,
        symbol: input.symbol,
        name: input.name,
        platform: input.platform,
        quote: input.quote,
        pairAddress: p.pairAddress,
        mcapUsd: Math.round(mcapUsd),
        liqUsd: Math.round(liqUsd),
        vol1h: Math.round(vol1h),
        vol24h: Math.round(vol24h),
        priceUsd: input.priceUsd,
        score: res.score,
        action: res.action,
        ageHours,
        ageNoAutoBuy,
        breakdown: res.breakdown,
        notes: res.notes,
        smartAddrs: sw.smartAddrs,
        sprayHoldAddrs: sw.sprayHoldAddrs,
        gmgn: res.gmgn || null,
        resonance: res.resonance || null,
        resonanceBonus: res.breakdown?.resonance ?? 0,
      };
      appendJsonl(F.decisions, decisionRec);

      // Hard reject copycat if a same-name BSC leader already has >= $1M mcap (no X search needed!)
      // Same-name $1M leader hard reject stays BEFORE any alert (GMGN never overrides it)
      if (res.score >= cfg.thresholds.alertScore) {
        const leader = await findSameName1MLeader(a, input.symbol, input.name);
        if (leader) {
          const reason = `已有百万市值同名龙头 ${leader.symbol} (${leader.addr.slice(0, 10)}… 市值 $${(leader.mc / 1e6).toFixed(2)}M)`;
          recordBlocked(input, 'SAME_NAME_1M_LEADER_EXISTS', reason, channel);
          console.log(`[${bjTime()}] BLOCKED SAME_NAME_1M_LEADER ${input.symbol} (${a.slice(0, 10)}…) -> leader ${leader.addr.slice(0, 10)}… MC=$${Math.round(leader.mc / 1e3)}K`);
          continue;
        }
        const lastAlert = alertedAt.get(a) || 0;
        if (Date.now() - lastAlert > 6 * 3600 * 1000) {
          alertedAt.set(a, Date.now());
          stats.alertsTotal += 1;
          appendJsonl(F.reviewQueue, decisionRec);
          const tag = ageNoAutoBuy && res.score >= cfg.thresholds.paperBuyScore ? `【V2 潜力提醒 · 发行${ageHours == null ? '时间未知' : Math.round(ageHours) + '小时'}，超过24小时不自动买】` : (res.score >= cfg.thresholds.paperBuyScore ? (cfg.V2_AUTO_BUY ? '【V2 达标候选 · 待X复评后实盘】' : '【V2 影子达标 · 待观察】') : '【V2 潜力提醒】');
          const chLabel = channel === 'secondWave' ? '慢热二波雷达' : (channel === 'gmgnTrending' ? 'GMGN热门榜' : '发射台速通雷达');
          const msg = `${tag} ${input.symbol}（${res.score}分，${chLabel}，${input.platform}/${input.quote}）\n` +
            `市值 $${Math.round(mcapUsd / 1e3)}K · 流动性 $${Math.round(liqUsd / 1e3)}K · 1h量 $${Math.round(vol1h / 1e3)}K · 24h量 $${Math.round(vol24h / 1e3)}K\n` +
            `五维：动量${res.breakdown.momentum}/健康${res.breakdown.health}/叙事${res.breakdown.narrative}/社媒${res.breakdown.social}/聪明钱${res.breakdown.smartMoney} | ${res.notes.join('；') || '待X复评'}\n` +
            (res.gmgn ? `GMGN：持币${res.gmgn.holders ?? '?'} · 前10占${res.gmgn.top10 != null ? (res.gmgn.top10 * 100).toFixed(1) + '%' : '?'} · 税${res.gmgn.buyTax ?? '?'}/${res.gmgn.sellTax ?? '?'} · 貔貅${res.gmgn.honeypot === true ? '是' : '否'} · 锁池${res.gmgn.lockPct != null ? Math.round(res.gmgn.lockPct * 100) + '%' : '?'} · 头像复用${res.gmgn.imgDup ?? '?'} · 聪明钱${res.gmgn.smart ?? '?'} · KOL${res.gmgn.kol ?? '?'} · 老鼠仓${res.gmgn.rat != null ? (res.gmgn.rat * 100).toFixed(1) + '%' : '?'} · 捆绑${res.gmgn.bundler != null ? (res.gmgn.bundler * 100).toFixed(1) + '%' : '?'}\n` : '') +
            `当前模式：${cfg.V2_AUTO_BUY ? '实盘自动买（需X复评与同名龙头核查通过且最终≥70分后由v2_autobuy下单）' : '纯提醒+影子账本（V2_AUTO_BUY=false，未实盘下单）'}`;
          appendJsonl(F.alerts, { ts: nowIso(), bj: bjTime(), score: res.score, action: res.action, address: a, symbol: input.symbol, msg, gmgn: res.gmgn || null });
          console.log(`[${bjTime()}] ALERT ${res.score}分 ${input.symbol} (${input.platform}/${input.quote}) MC=$${Math.round(mcapUsd/1e3)}K ch=${channel}`);
        }
      }

      // Shadow / Paper Trade Ledger (>=70)
      if (res.score >= cfg.thresholds.paperBuyScore && !paperOpened.has(a)) {
        paperOpened.add(a);
        stats.paperBuysTotal += 1;
        appendJsonl(F.paperLedger, {
          ts: nowIso(),
          bj: bjTime(),
          status: 'open',
          mode: 'paper',
          channel,
          address: a,
          symbol: input.symbol,
          platform: input.platform,
          quote: input.quote,
          entryScore: res.score,
          entryMcapUsd: Math.round(mcapUsd),
          entryPriceUsd: input.priceUsd,
          entryLiqUsd: Math.round(liqUsd),
          breakdown: res.breakdown,
        });
      }
    }
    await sleep(280);
  }
}

// Tail new_tokens.jsonl cleanly from EOF on startup (plus seed recent 7d tokens for secondWave)
let ntOffset = 0;
if (fs.existsSync(F.newTokens)) {
  ntOffset = fs.statSync(F.newTokens).size;
}

function pollNewTokens() {
  if (!fs.existsSync(F.newTokens)) return;
  const st = fs.statSync(F.newTokens);
  if (st.size < ntOffset) ntOffset = 0;
  if (st.size === ntOffset) return;
  const fd = fs.openSync(F.newTokens, 'r');
  const len = Math.min(st.size - ntOffset, 2 * 1024 * 1024);
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, ntOffset);
  fs.closeSync(fd);
  ntOffset += len;

  const lines = buf.toString('utf8').split('\n');
  for (const l of lines) {
    if (!l.trim()) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }
    const a = String(d.token || '').toLowerCase();
    if (!a || seenNewTokens.has(a)) continue;
    seenNewTokens.add(a);
    recordPeer(d.symbol, a);

    const plat = String(d.platform || '').toLowerCase();
    // Hard-drop pure DEX direct launches from Channel 1 fast-launch queue (saves 72% noise!)
    if (!cfg.channels.fastLaunch.platforms.includes(plat)) {
      if (plat === 'dex') {
        recordBlocked({ address: a, symbol: d.symbol, platform: plat, quote: d.mode }, 'DEX_DIRECT_QUEUE_DROP', '纯DEX直开池不进速通主队列（防垃圾池淹没）', 'fastLaunch');
      }
      continue;
    }

    stats.fastLaunchSeen += 1;
    const launchMs = Date.now();
    for (const delaySec of cfg.channels.fastLaunch.checkDelaysSec) {
      pendingFastChecks.push({
        address: a,
        symbol: d.symbol || '',
        name: d.name || '',
        platform: plat,
        launchMs,
        checkAtMs: launchMs + delaySec * 1000,
        stage: delaySec + 's',
      });
    }
  }
}

async function processPendingFastChecks() {
  const now = Date.now();
  const ready = [];
  for (let i = pendingFastChecks.length - 1; i >= 0; i--) {
    if (pendingFastChecks[i].checkAtMs <= now) {
      ready.push(pendingFastChecks[i]);
      pendingFastChecks.splice(i, 1);
    }
  }
  if (ready.length) {
    await evaluateCandidates(ready, 'fastLaunch');
  }
}

// Channel 2: 1h-7d Second-Wave Radar (scans GeckoTerminal BSC trending & volume pools created 1h-168h ago)
async function runSecondWaveScan() {
  stats.secondWaveScans += 1;
  stats.lastSecondWaveAt = nowIso();
  const urls = [
    'https://api.geckoterminal.com/api/v2/networks/bsc/trending_pools?page=1&duration=24h',
    'https://api.geckoterminal.com/api/v2/networks/bsc/trending_pools?page=2&duration=24h',
    'https://api.geckoterminal.com/api/v2/networks/bsc/pools?page=1&sort=h24_volume_usd_desc',
    'https://api.geckoterminal.com/api/v2/networks/bsc/pools?page=2&sort=h24_volume_usd_desc',
  ];
  const now = Date.now();
  const minAgeMs = cfg.channels.secondWave.minAgeHours * 3600 * 1000;
  const maxAgeMs = cfg.channels.secondWave.maxAgeHours * 3600 * 1000;
  const found = new Map();

  for (const u of urls) {
    const data = await fetchJson(u);
    const list = Array.isArray(data?.data) ? data.data : [];
    for (const item of list) {
      const attr = item?.attributes || {};
      const createdMs = attr.pool_created_at ? Date.parse(attr.pool_created_at) : 0;
      if (!createdMs) continue;
      const ageMs = now - createdMs;
      if (ageMs < minAgeMs || ageMs > maxAgeMs) continue;
      const btId = item?.relationships?.base_token?.data?.id || '';
      const addr = btId.replace('bsc_', '').toLowerCase();
      if (!addr || !addr.startsWith('0x')) continue;
      const plat = addr.endsWith('7777') ? 'flap' : ((addr.endsWith('4444') || addr.endsWith('ffff')) ? 'four' : 'dex');
      if (!found.has(addr)) {
        found.set(addr, { address: addr, symbol: (attr.name || '').split('/')[0].trim(), name: attr.name || '', platform: plat });
      }
    }
    await sleep(1100);
  }

  const cands = Array.from(found.values());
  console.log(`[${bjTime()}] Channel 2 Second-Wave scan #${stats.secondWaveScans}: found ${cands.length} pools aged 1h-7d`);
  if (cands.length) {
    await evaluateCandidates(cands, 'secondWave');
  }
}

// Channel 4 (V2.1): GMGN BSC trending discovery (5m + 1h). Read-only; candidates go through the same evaluateCandidates pipeline.
const gmgnSeenAt = new Map(); // addr -> last evaluated ms
async function runGmgnTrendingDiscovery() {
  const gc = cfg.gmgn || {};
  if (gc.enabled === false || gc.trendingDiscovery === false) return;
  stats.gmgnTrendingPolls += 1;
  stats.lastGmgnTrendingAt = nowIso();
  const rows = new Map();
  for (const iv of gc.trendingIntervals || ['5m', '1h']) {
    const list = await getTrending(iv, 100);
    for (const r of list || []) {
      const a = String(r?.address || '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(a) || rows.has(a)) continue;
      rows.set(a, r);
    }
  }
  const now = Date.now();
  const recheckMs = (gc.trendingRecheckMin ?? 30) * 60 * 1000;
  const cands = [];
  for (const [a, r] of rows) {
    const mc = Number(r.market_cap || 0);
    const liq = Number(r.liquidity || 0);
    // lightweight pre-filter before DexScreener evaluation
    if (liq < cfg.hardFilter.minLiquidityUsd) continue;
    if (mc < (gc.trendingMinMcapUsd ?? 25000) || mc > (gc.trendingMaxMcapUsd ?? 15000000)) continue;
    if (mc > 0 && liq / mc >= cfg.hardFilter.maxLiqToMcapRatio) continue;
    const last = gmgnSeenAt.get(a) || 0;
    if (now - last < recheckMs) continue;
    gmgnSeenAt.set(a, now);
    const lp = String(r.launchpad_platform || r.launchpad || '').toLowerCase();
    const plat = lp.startsWith('flap') ? 'flap' : (lp.startsWith('four') || lp === 'openfour' ? 'four' : (a.endsWith('7777') ? 'flap' : ((a.endsWith('4444') || a.endsWith('ffff')) ? 'four' : 'dex')));
    cands.push({ address: a, symbol: r.symbol || '', name: r.name || r.symbol || '', platform: plat });
  }
  if (gmgnSeenAt.size > 5000) for (const [k, v] of gmgnSeenAt) if (now - v > 6 * 3600 * 1000) gmgnSeenAt.delete(k);
  stats.gmgnTrendingCandidates += cands.length;
  console.log(`[${bjTime()}] Channel 4 GMGN trending poll #${stats.gmgnTrendingPolls}: ${rows.size} rows, ${cands.length} new candidates`);
  if (cands.length) await evaluateCandidates(cands, 'gmgnTrending');
}

function writeStatus() {
  stats.lastHeartbeat = nowIso();
  stats.lastHeartbeatBj = bjTime();
  stats.gmgn = getGmgnStats();
  try { stats.resonance = getResonanceStats(); } catch {}
  try { stats.earlyResonance = getEarlyResonanceStats(); } catch {}
  fs.writeFileSync(F.status, JSON.stringify(stats, null, 2));
}

console.log(`[${bjTime()}] V2.1 (GMGN) Meme Monitor started (pid=${process.pid}, mode=${cfg.mode}, V2_AUTO_BUY=${cfg.V2_AUTO_BUY})`);
writeStatus();

// Main loop
let lastSecondWave = 0;
let lastGmgnTrending = 0;
async function loop() {
  while (true) {
    try {
      pollNewTokens();
      await processPendingFastChecks();
      try { await pollResonance(cfg); } catch (e) { stats.resonanceError = String(e?.message || e).slice(0, 160); }
      // 2026-12-26 early small-scale resonance alerts (<=100K new tokens). Alert only, never buys.
      try { await runEarlyResonance(cfg); } catch (e) { stats.earlyResonanceError = String(e?.message || e).slice(0, 160); }
      const gmgnIntervalMs = ((cfg.gmgn || {}).trendingIntervalSec ?? 180) * 1000;
      if (Date.now() - lastGmgnTrending >= gmgnIntervalMs) {
        lastGmgnTrending = Date.now();
        await runGmgnTrendingDiscovery();
      }
      const swIntervalMs = (cfg.channels.secondWave.intervalSec || 600) * 1000;
      if (cfg.channels.secondWave.enabled && Date.now() - lastSecondWave >= swIntervalMs) {
        lastSecondWave = Date.now();
        await runSecondWaveScan();
      }
      writeStatus();
    } catch (e) {
      stats.lastError = String(e?.message || e).slice(0, 200);
      console.error(`[${bjTime()}] Loop error:`, stats.lastError);
      writeStatus();
    }
    await sleep(15000);
  }
}

loop();
