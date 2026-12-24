// V2 Meme Hard Filter & 100-Point Five-Dimension Scoring Engine
// Shared identically by live v2_monitor.mjs and offline v2_backtest.mjs.
// Pure analysis module: NEVER places real trades or touches private keys.
import fs from 'node:fs';
import { isStockQuoteLabel } from '../stock_quotes.mjs';

import { MEME_DIR, CODE_MEME_DIR } from '../core/paths.mjs';
const DIR = MEME_DIR;   // runtime data (data/meme/)
const CODE = CODE_MEME_DIR;

export function loadV2Config() {
  const f = fs.existsSync(DIR + 'v2_config.json') ? DIR + 'v2_config.json' : CODE + 'seed/v2_config.json';
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

export function loadV2Wallets() {
  const wf = fs.existsSync(DIR + 'v2_wallets.json') ? DIR + 'v2_wallets.json' : CODE + 'seed/v2_wallets.json';
  const raw = JSON.parse(fs.readFileSync(wf, 'utf8'));
  const smartSet = new Set((raw.selectiveSmart || []).map((w) => w.address.toLowerCase()));
  const sprayMap = new Map((raw.spraySnipers || []).map((w) => [w.address.toLowerCase(), w]));
  return { raw, smartSet, sprayMap };
}

const KNOWN_CONTROLLED_HINT_RE = /(资金盘|自建池|自加池|空投伪造|99%以上筹码在池外|预告式发射|预告式项目盘|刷量机器人|最大买家占买入量8)/;
const GENERIC_SPAM_RE = /^(test|token|coin|web3coin|airdrop|claim|usdt|bnb)$/i;
const CULTURAL_MEME_RE = /(羊|绵绵|马|牛|龙|虎|猫|狗|鼠|屎壳郎|人生|春晚|泡泡|玛特|火星|太空|火种|使命|雪球|蝴蝶|中本聪|币安|不打羊|alm|asian|spacex|rats|virus|cashcow|marvin|jacket|scarab|sheep|goat)/i;
const STOCK_QUOTE_SET = new Set(['POPMARTB', 'SPCXB', 'FXION', 'BNCB', 'NVDAB', 'ANTB', 'QQQB', 'TSLAB', 'AAPLB', 'COINB']);

export function isStockQuoteLike(quoteSym) {
  const raw = String(quoteSym || '').trim();
  const q = raw.toUpperCase();
  if (!q || ['WBNB', 'BNB', 'USDT', 'USD1', 'USDC', 'BUSD', 'FDUSD', 'ETH', 'WETH', 'BTCB', 'CAKE'].includes(q)) return false;
  if (STOCK_QUOTE_SET.has(q) || isStockQuoteLabel(q)) return true;
  // Dynamically match new tokenized stocks (Binance xxxB, Ondo xxxON, xStocks xxxX, OpenStocks/Paimon/Anchored oXXX/xXXX/aXXX)
  if (/^[A-Z0-9]{2,10}(B|ON)$/.test(q)) return true;
  if (/^(o|x|a|p)[A-Z]{2,10}$/.test(raw)) return true;
  return false;
}

export function isSupportedQuote(quoteSym) {
  const q = String(quoteSym || '').trim().toUpperCase();
  if (!q) return false;
  // Accept BNB, stablecoins, all known & newly listed tokenized stock pools, and any valid BSC quote pool (hardFilter enforces real USD liquidity/volume)
  return true;
}


// ---- V2.1 GMGN helpers (only active when tok.gmgn is attached by v2_monitor) ----
const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const pct = (v) => `${(Number(v) * 100).toFixed(1)}%`;

/** GMGN-based hard rejects. Thresholds calibrated on BSC samples (see gmgn config). */
export function runGmgnHardFilter(g, cfg = loadV2Config()) {
  if (!g || g.ok === false) return { pass: true, code: 'GMGN_NONE', reason: '' };
  const gc = cfg.gmgn || {};
  if (gc.hardFilterEnabled === false) return { pass: true, code: 'GMGN_OFF', reason: '' };
  const maxTax = gc.maxTax ?? 0.10;
  const maxTop10 = gc.maxTop10HolderRate ?? 0.85; // 0.55 falsely hits legit tokens whose top10 includes LP/locked wallets
  const maxRat = gc.maxRatRate ?? 0.30;
  if (g.honeypot === true) return { pass: false, code: 'GMGN_HONEYPOT', reason: 'GMGN 标记为貔貅盘（买得进卖不出）' };
  if (g.canNotSell === true) return { pass: false, code: 'GMGN_CANNOT_SELL', reason: 'GMGN 标记无法卖出' };
  if (g.blacklist === true) return { pass: false, code: 'GMGN_BLACKLIST', reason: 'GMGN 标记合约带黑名单' };
  const bt = numOrNull(g.buyTax), st = numOrNull(g.sellTax);
  if ((bt !== null && bt > maxTax) || (st !== null && st > maxTax)) {
    return { pass: false, code: 'GMGN_HIGH_TAX', reason: `GMGN 买卖税过高（买 ${pct(bt || 0)} / 卖 ${pct(st || 0)}）` };
  }
  const top10 = numOrNull(g.top10);
  if (top10 !== null && top10 > maxTop10) {
    return { pass: false, code: 'GMGN_TOP10_CONCENTRATED', reason: `GMGN 前10持仓占比 ${pct(top10)} 过高，筹码高度集中` };
  }
  const rat = numOrNull(g.ratRate);
  if (rat !== null && rat > maxRat) {
    return { pass: false, code: 'GMGN_RAT_HEAVY', reason: `GMGN 老鼠仓占比 ${pct(rat)} 过高` };
  }
  return { pass: true, code: 'GMGN_PASS', reason: '' };
}

/** Compact GMGN summary stored in decisions / review queue / alerts. */
export function compactGmgn(g) {
  if (!g) return null;
  const r3 = (v) => { const n = numOrNull(v); return n === null ? null : Math.round(n * 1000) / 1000; };
  return {
    holders: numOrNull(g.holderCount), top10: r3(g.top10), buyTax: r3(g.buyTax), sellTax: r3(g.sellTax),
    honeypot: g.honeypot ?? null, blacklist: g.blacklist ?? null, openSource: g.openSource ?? null,
    renounced: g.renounced ?? null, lockPct: r3(g.lockPercent), imgDup: numOrNull(g.imageDup),
    smart: numOrNull(g.smartWallets), kol: numOrNull(g.renownedWallets), rat: r3(g.ratRate),
    bundler: r3(g.bundlerRate), entrap: r3(g.entrapmentRate), fresh: r3(g.freshWalletRate),
  };
}

/**
 * Step 1: Hard Pre-Filter (前置硬拦截器)
 * Blocks self-added DEX junk pools, fake-FDV thin pools, wash-trading spikes, and China politics veto.
 */
export function runHardFilter(tok, cfg = loadV2Config()) {
  const hf = cfg.hardFilter;
  const plat = String(tok.platform || '').toLowerCase();
  const isDexDirect = plat === 'dex' || plat.startsWith('panca') || plat.startsWith('metri');
  const mcap = Number(tok.mcapUsd || tok.fdv || 0);
  const liq = Number(tok.liqUsd || tok.liq || 0);
  const vol1h = Number(tok.vol1h || 0);
  const vol24h = Number(tok.vol24h || tok.vol24 || 0);
  const buys24 = Number(tok.buys24 || 0);
  const sells24 = Number(tok.sells24 || 0);
  const txns24 = buys24 + sells24;
  const nameText = [tok.symbol || '', tok.name || '', tok.narrativeHint || ''].join(' ');

  // 0. China domestic politics absolute veto
  const polRe = new RegExp(cfg.chinaPoliticsVetoRegex, 'i');
  if (polRe.test(nameText)) {
    return { pass: false, code: 'VETO_POLITICS', reason: '命中中国国内政治一票否决红线' };
  }

  // 1. Liquidity floor
  const minLiq = tok.channel === 'secondWave' ? hf.secondWaveMinLiquidityUsd : hf.minLiquidityUsd;
  if (liq < minLiq) {
    return { pass: false, code: 'LOW_LIQ', reason: `真实流动性过低 ($${Math.round(liq)} < $${minLiq})` };
  }

  // 2. Self-added pool anomaly (liq >= 85% of mcap)
  if (mcap > 0 && liq / mcap >= hf.maxLiqToMcapRatio) {
    return { pass: false, code: 'SELF_LP_ANOMALY', reason: `流动性/市值异常偏高 (${Math.round((liq / mcap) * 100)}%)，疑似自加池` };
  }

  // 3. Extreme thin pool / fake FDV (mcap / liq > 45x)
  if (mcap > 0 && liq > 0 && mcap / liq > hf.maxMcapToLiqRatio) {
    return { pass: false, code: 'FAKE_FDV_THIN_POOL', reason: `市值/流动性达 ${(mcap / liq).toFixed(1)} 倍（池外高度控盘/虚高市值）` };
  }

  // 4. DEX-direct strict gate (eliminates the 72% DEX junk flood & controlled project pools)
  if (isDexDirect) {
    // Allow DEX-direct ONLY if it has genuine high organic depth, healthy ratio, and non-wash volume
    if (mcap > 0 && liq > 0 && mcap / liq > hf.dexDirectMaxMcapToLiq) {
      return { pass: false, code: 'DEX_DIRECT_CONTROLLED', reason: `DEX直开池市值/流动性达 ${(mcap / liq).toFixed(1)} 倍，疑似项目控盘盘` };
    }
    if (mcap > 15000000) {
      return { pass: false, code: 'DEX_DIRECT_INFLATED', reason: `DEX直开池虚高市值 ($${(mcap / 1e6).toFixed(1)}M)，非早期有机Meme` };
    }
    if (vol1h > 0 && liq > 0 && vol1h / liq > hf.dexDirectMaxVolToLiq1h) {
      return { pass: false, code: 'DEX_DIRECT_WASH', reason: `DEX直开池1h成交/池子达 ${(vol1h / liq).toFixed(1)} 倍，疑似刷量对敲` };
    }
    if (txns24 > 0 && txns24 < hf.dexDirectMinTxns24h) {
      return { pass: false, code: 'DEX_DIRECT_LOW_TX', reason: `DEX直开池24h真实成交仅 ${txns24} 笔，无有机散户换手` };
    }
    if (tok.quote && String(tok.quote).toUpperCase() === 'USDT' && mcap > 1000000) {
      return { pass: false, code: 'DEX_USDT_PROJECT', reason: 'DEX直开USDT高市值项目盘/地推盘，非发射台Meme' };
    }
  }

  // 5. Zombie / fake high-mcap with zero real volume
  if (mcap >= 500000 && vol24h > 0 && vol24h < hf.minVolume24hUsd && vol1h < hf.minVolume24hUsd) {
    return { pass: false, code: 'DEAD_VOLUME_HIGH_MCAP', reason: `高市值但成交枯竭 (24h量 $${Math.round(vol24h)})，疑似控盘僵尸盘` };
  }

  // 6. Known on-chain manipulation red flags (e.g., single buyer > 60%, deployer airdrop fake buyers)
  if (tok.topBuyerShare && tok.topBuyerShare > 0.50) {
    return { pass: false, code: 'WHALE_MONOPOLY', reason: `单一地址垄断 ${Math.round(tok.topBuyerShare * 100)}% 早期买盘` };
  }
  if (tok.airdropFakeBuyers) {
    return { pass: false, code: 'AIRDROP_FAKE_BUYERS', reason: '检测到部署者批量空投伪造买家数' };
  }
  if (tok.auditRedFlag && KNOWN_CONTROLLED_HINT_RE.test(tok.auditRedFlag)) {
    return { pass: false, code: 'CONTROLLED_RED_FLAG', reason: '命中链上控盘/自加池/地推预告红旗' };
  }

  // 7. Extreme inflated FDV cap for early meme discovery
  if (mcap > hf.maxValidFdvUsd) {
    return { pass: false, code: 'FDV_OUT_OF_RANGE', reason: `市值 $${(mcap / 1e6).toFixed(1)}M 超出早期Meme监控范围` };
  }

  // 8. V2.1 GMGN security hard rejects (honeypot / blacklist / cannot sell / abusive tax / extreme concentration)
  if (tok.gmgn) {
    const gg = runGmgnHardFilter(tok.gmgn, cfg);
    if (!gg.pass) return gg;
  }

  return { pass: true, code: 'PASS', reason: '通过前置硬过滤' };
}

/**
 * Step 2: 100-Point Five-Dimension Scoring Card (五维打分卡)
 * 1. 真实资金动量 (30)
 * 2. 筹码与池子健康度 (20)
 * 3. 叙事强度与同名龙头 (25) — NO 5-account tweet hard requirement!
 * 4. X 社媒传播斜率 (15) — decoupled deterministic base (0-8) + async X enrichment (0-7)
 * 5. 聪明钱与车头持仓 (10)
 */
export function scoreTokenV2(tok, cfg = loadV2Config(), walletCtx = null) {
  const gate = runHardFilter(tok, cfg);
  if (!gate.pass) {
    return {
      passedGate: false,
      gateCode: gate.code,
      gateReason: gate.reason,
      score: 0,
      action: 'blocked',
      breakdown: { momentum: 0, health: 0, narrative: 0, social: 0, smartMoney: 0 },
      notes: [gate.reason],
      gmgn: compactGmgn(tok.gmgn),
    };
  }

  const mcap = Number(tok.mcapUsd || tok.fdv || 0);
  const liq = Number(tok.liqUsd || tok.liq || 0);
  const vol1h = Number(tok.vol1h || 0);
  const vol6h = Number(tok.vol6h || 0);
  const vol24h = Number(tok.vol24h || tok.vol24 || 0);
  const buys24 = Number(tok.buys24 || 0);
  const sells24 = Number(tok.sells24 || 0);
  const txns24 = buys24 + sells24;
  const plat = String(tok.platform || '').toLowerCase();
  const quote = String(tok.quote || 'WBNB').toUpperCase();
  const sym = String(tok.symbol || '').trim();
  const name = String(tok.name || '').trim();
  const notes = [];

  // --- Dim 1: 真实资金动量 (30分) ---
  let momentum = 0;
  const effVol = Math.max(vol1h, vol6h * 0.5, vol24h * 0.25);
  if (effVol >= 500000) momentum += 22;
  else if (effVol >= 200000) momentum += 20;
  else if (effVol >= 80000) momentum += 17;
  else if (effVol >= 30000) momentum += 13;
  else if (effVol >= 12000) momentum += 8;
  else momentum += 2;

  // Buy pressure & sustained turnover (up to +8)
  const buyRatio = txns24 > 0 ? buys24 / txns24 : (tok.buyRatio ?? 0.55);
  if (buyRatio >= 0.55 && buyRatio <= 0.88) momentum += 4;
  else if (buyRatio >= 0.48) momentum += 2;

  const turnover = liq > 0 ? Math.max(vol1h, vol24h * 0.35) / liq : 0;
  if (turnover >= 1.2 && turnover <= 20) momentum += 4;
  else if (turnover >= 0.4 && turnover < 1.2) momentum += 2;
  momentum = Math.min(30, momentum);
  if (effVol >= 200000) notes.push(`资金动量强(有效量 $${Math.round(effVol / 1e3)}K)`);

  // --- Dim 2: 筹码与池子健康度 (20分) ---
  let health = 0;
  if (plat === 'flap' || plat === 'four' || plat === 'openfour') health += 9;
  else health += 1;

  if (liq >= 60000) health += 6;
  else if (liq >= 35000) health += 5;
  else if (liq >= 20000) health += 3;
  else health += 1;

  const ratio = liq > 0 ? mcap / liq : 99;
  if (ratio >= 2.5 && ratio <= 16) health += 6;
  else if (ratio > 16 && ratio <= 28) health += 3;
  else if (ratio >= 1.3 && ratio < 2.5) health += 3;
  health = Math.min(20, health);

  // --- Dim 3: 叙事强度与同名龙头 (25分) ---
  // NO 5-account tweet requirement! Stock-quote pairing, cultural/event memeability, and same-name leader count.
  let narrative = 0;
  // Same-name leader (default true if checked or top in peers; false if explicitly marked copycat)
  if (tok.isSameNameLeader !== false) narrative += (plat === 'flap' || plat === 'four' || plat === 'openfour') ? 11 : 5;
  else {
    narrative += 2;
    notes.push('非同名龙头，叙事降权');
  }

  // Stock-quote ecosystem bonus (POPMARTB / SPCXB / FXIon / BNCB / NVDAB)
  const isStock = isStockQuoteLike(tok.quote);
  if (isStock) {
    narrative += 7;
    notes.push(`币股底池联动(${quote})`);
  }

  // Memeable / cultural / Chinese community / event story
  const fullName = sym + ' ' + name;
  const hasCjk = /[\u4e00-\u9fff]/.test(fullName);
  if (!GENERIC_SPAM_RE.test(sym)) {
    if (CULTURAL_MEME_RE.test(fullName)) narrative += 7;
    else if (hasCjk && sym.length >= 2 && sym.length <= 8) narrative += 5;
    else if (sym.length >= 2 && sym.length <= 12) narrative += 3;
  }

  // Optional major X / KOL / CZ / Heyi / Musk catalyst bonus (pure upside, NEVER a penalty if absent!)
  if (tok.hasMajorCatalyst) {
    narrative += 5;
    notes.push('叠加头部账号催化');
  }
  narrative = Math.min(25, narrative);

  // --- Dim 4: X 社媒传播斜率 (15分) ---
  // Deterministic traction proxy (0-8) so pipeline NEVER stalls when external APIs fail, + optional X slope (0-7)
  let social = 0;
  if (txns24 >= 800 || effVol >= 400000) social += 8;
  else if (txns24 >= 300 || effVol >= 120000) social += 6;
  else if (txns24 >= 100 || effVol >= 35000) social += 5;
  else social += 2;

  if (typeof tok.xOrganicAccounts === 'number') {
    if (tok.xOrganicAccounts >= 10) social += 7;
    else if (tok.xOrganicAccounts >= 4) social += 5;
    else if (tok.xOrganicAccounts >= 1) social += 3;
  } else if (effVol >= 250000 && (hasCjk || isStock)) {
    // High organic on-chain traction prior before async X enrichment completes
    social += 4;
  }
  social = Math.min(15, social);

  // --- Dim 5: 聪明钱与车头持仓 (10分) ---
  let smartMoney = 0;
  const smartHits = Number(tok.smartWalletHits || 0);
  const sprayHoldHits = Number(tok.spraySniperHoldHits || 0);
  if (smartHits >= 2) {
    smartMoney += 10;
    notes.push(`${smartHits}个精选聪明钱切入`);
  } else if (smartHits === 1) {
    smartMoney += 6;
    notes.push('1个精选聪明钱切入');
  } else if (sprayHoldHits >= 3) {
    smartMoney += 8;
    notes.push(`${sprayHoldHits}个车头拿住不砸盘`);
  } else if (sprayHoldHits >= 2) {
    smartMoney += 4;
    notes.push(`${sprayHoldHits}个车头拿住不砸盘`);
  } else if (tok.earlyHoldRate != null && tok.earlyHoldRate >= 55 && effVol >= 100000) {
    // Early buyer retention proxy when wallet-level trace is pending
    smartMoney += 4;
  }
  smartMoney = Math.min(10, smartMoney);

  // --- V2.1 GMGN adjustments (health within 20, smart money within 10) ---
  const g = tok.gmgn;
  if (g && g.ok !== false) {
    let hd = 0;
    const top10 = numOrNull(g.top10);
    const holders = numOrNull(g.holderCount);
    const dup = numOrNull(g.imageDup);
    const rat = numOrNull(g.ratRate);
    const bun = numOrNull(g.bundlerRate);
    const tax = Math.max(numOrNull(g.buyTax) ?? 0, numOrNull(g.sellTax) ?? 0);
    if (top10 !== null) {
      if (top10 <= 0.22) hd += 1;
      else if (top10 > 0.45) { hd -= 5; notes.push(`前10持仓 ${pct(top10)} 偏集中`); }
      else if (top10 > 0.35) { hd -= 3; notes.push(`前10持仓 ${pct(top10)} 偏集中`); }
      else if (top10 > 0.25) hd -= 1;
    }
    if (holders !== null) {
      if (holders >= 800) hd += 1;
      else if (holders < 150) hd -= 2;
    }
    if (g.openSource === true && g.renounced === true && (g.locked === true || (numOrNull(g.lockPercent) ?? 0) >= 0.8)) hd += 1;
    if (tax > 0.05) { hd -= 2; notes.push(`交易税 ${pct(tax)} 偏高`); }
    if (dup !== null) {
      if (dup >= 10) { hd -= 4; notes.push(`头像被复用 ${dup} 次，疑似批量仿盘`); }
      else if (dup >= 3) { hd -= 3; notes.push(`头像被复用 ${dup} 次，疑似仿盘`); }
      else if (dup >= 2) hd -= 1;
    }
    if (rat !== null && rat > 0.15) { hd -= 3; notes.push(`老鼠仓占比 ${pct(rat)}`); }
    else if (rat !== null && rat > 0.08) hd -= 1;
    if (bun !== null && bun > 0.60) { hd -= 3; notes.push(`捆绑钱包占比 ${pct(bun)}`); }
    else if (bun !== null && bun > 0.45) hd -= 1;
    if (hd !== 0) notes.push(`GMGN健康度调整 ${hd > 0 ? '+' : ''}${hd}`);
    health = Math.max(0, Math.min(20, health + hd));

    const gs = numOrNull(g.smartWallets) ?? 0;
    const kol = numOrNull(g.renownedWallets) ?? 0;
    let sd = 0;
    if (gs >= 5) sd += 4;
    else if (gs >= 3) sd += 3;
    else if (gs >= 1) sd += 1;
    if (kol >= 10) sd += 3;
    else if (kol >= 5) sd += 2;
    else if (kol >= 2) sd += 1;
    if (sd > 0) {
      const before = smartMoney;
      smartMoney = Math.min(10, smartMoney + sd);
      if (smartMoney > before) notes.push(`GMGN聪明钱${gs}个/KOL${kol}个 (+${smartMoney - before})`);
    }
  }

  const th = cfg.thresholds;
  // --- V2.2 Resonance dimension : BSC, 15 min, >=15 distinct smart-money/KOL wallets bought the same token.
  // Small bonus only. Never lifts a token that was below paperBuyScore (70) up to 70, never lifts below 85 up to 85 (size step),
  // and never applies to tokens that failed the hard filter (those returned above). Age limit and X review are unchanged.
  let resonance = 0;
  const baseScore = Math.round(momentum + health + narrative + social + smartMoney);
  const rc = cfg.resonance || {};
  const ri = tok.resonance;
  if (rc.enabled !== false && ri && !ri.stale && ri.active) {
    const bonus = Math.max(0, Number(rc.bonusPoints ?? 3));
    let cand = baseScore + bonus;
    const buyLine = Number(th.paperBuyScore ?? 70);
    if (rc.cannotLiftToBuyLine !== false && baseScore < buyLine && cand >= buyLine) cand = buyLine - 1;
    if (rc.cannotLiftTo85 !== false && baseScore < 85 && cand >= 85) cand = 84;
    cand = Math.min(100, cand);
    resonance = Math.max(0, cand - baseScore);
    notes.push(`共振：15分钟内${ri.wallets ?? '?'}个聪明钱/KOL钱包买入${ri.lastHitBj ? '（最近达到' + (ri.threshold ?? 15) + '个：' + ri.lastHitBj + '）' : ''} (+${resonance})`);
  }

  const score = Math.min(100, baseScore + resonance);
  let action = 'skip';
  if (score >= th.paperBuyScore) action = cfg.V2_AUTO_BUY ? 'auto_buy' : 'paper_buy';
  else if (score >= th.alertScore) action = 'alert';

  return {
    passedGate: true,
    gateCode: 'PASS',
    gateReason: gate.reason,
    score,
    action,
    breakdown: { momentum, health, narrative, social, smartMoney, resonance },
    baseScore,
    resonance: ri ? { active: Boolean(ri.active), stale: Boolean(ri.stale), wallets: ri.wallets ?? null, lastHitBj: ri.lastHitBj ?? null } : null,
    notes,
    gmgn: compactGmgn(tok.gmgn),
  };
}
