import { getParams } from './unified/loader.mjs';
// Route-selection guards for pancake-v2 buy/sell (2026-11-10 牛逼 thin-pool sell).
// Never pick a near-empty direct PCS V2 WBNB pair when the aggregator (or another
// quote) is much better. Pure decision logic lives here so it can be unit-tested
// without sending transactions.
//
// Thresholds are in basis points (10000 = 100%):
//   minVsBestBps   chosen output must be >= this fraction of the best quote (default 90%)
//   maxImpactBps   abort if the chosen route's price impact exceeds this (default 15%)
//   sellRefMinBps  sells: abort if chosen output is < this fraction of the best
//                  route quote or of a dexscreener-type reference (default 50%)

export const DEFAULT_MIN_VS_BEST_BPS = 9000;
export const DEFAULT_MAX_IMPACT_BPS = 1500;
export const DEFAULT_SELL_REF_MIN_BPS = 5000;

export function impactFromSpot(execOut, spotOut, amountIn, spotIn) {
  execOut = BigInt(execOut ?? 0);
  spotOut = BigInt(spotOut ?? 0);
  amountIn = BigInt(amountIn ?? 0);
  spotIn = BigInt(spotIn ?? 0);
  if (!(execOut > 0n) || !(spotOut > 0n) || !(amountIn > 0n) || !(spotIn > 0n)) return null;
  const spotForSize = (spotOut * amountIn) / spotIn;
  if (!(spotForSize > 0n)) return null;
  if (execOut >= spotForSize) return 0;
  return Number((spotForSize - execOut) * 10000n / spotForSize) / 10000;
}

export const DEFAULT_SELL_COST_MIN_BPS = 3000;

function rg() {
  const p = getParams('route_guard');
  return {
    minVsBestBps: p?.min_vs_best_bps ?? DEFAULT_MIN_VS_BEST_BPS,
    maxImpactBps: p?.max_impact_bps ?? DEFAULT_MAX_IMPACT_BPS,
    sellRefMinBps: p?.sell_ref_min_bps ?? DEFAULT_SELL_REF_MIN_BPS,
    sellCostMinBps: p?.sell_cost_min_bps ?? DEFAULT_SELL_COST_MIN_BPS,
  };
}

export function decideRoute({
  side,
  v2Out = 0n,
  aggOut = 0n,
  v2Impact = null,
  aggImpact = null,
  v2Thin = false,
  refOut = 0n,
  costOut = 0n,
  prefer = 'best',
  force = false,
  minVsBestBps,
  maxImpactBps,
  sellRefMinBps,
  sellCostMinBps,
} = {}) {
  const live = rg();
  minVsBestBps = Number(minVsBestBps ?? live.minVsBestBps);
  maxImpactBps = Number(maxImpactBps ?? live.maxImpactBps);
  sellRefMinBps = Number(sellRefMinBps ?? live.sellRefMinBps);
  sellCostMinBps = Number(sellCostMinBps ?? live.sellCostMinBps);
  v2Out = BigInt(v2Out ?? 0);
  aggOut = BigInt(aggOut ?? 0);
  refOut = BigInt(refOut ?? 0);
  costOut = BigInt(costOut ?? 0);
  minVsBestBps = Number(minVsBestBps);
  maxImpactBps = Number(maxImpactBps);
  sellRefMinBps = Number(sellRefMinBps);
  sellCostMinBps = Number(sellCostMinBps);

  const avail = [];
  if (v2Out > 0n) avail.push({ kind: 'v2', out: v2Out, impact: v2Impact, thin: !!v2Thin });
  if (aggOut > 0n) avail.push({ kind: 'agg', out: aggOut, impact: aggImpact, thin: false });
  if (!avail.length) {
    return { ok: false, reason: 'V2 和聚合器都没有可用报价', chosen: null, best: null, v2Out, aggOut, refOut, costOut, v2Thin: !!v2Thin, force: !!force };
  }

  const best = avail.reduce((a, b) => (b.out > a.out ? b : a));

  let chosen;
  if (prefer === 'v2' && v2Out > 0n && !(v2Thin && aggOut > 0n && !force)) {
    chosen = avail.find((c) => c.kind === 'v2');
  } else if (prefer === 'agg' && aggOut > 0n) {
    chosen = avail.find((c) => c.kind === 'agg');
  } else {
    // Default: pick the better quote. Never pick a thin direct V2 pool when the
    // aggregator has any quote at all (the 2026-11-10 牛逼 failure mode).
    const eligible = avail.filter((c) => !(c.kind === 'v2' && c.thin && aggOut > 0n));
    chosen = (eligible.length ? eligible : avail).reduce((a, b) => (b.out > a.out ? b : a));
  }

  const reasons = [];
  if (best.out > 0n && chosen.out * 10000n < best.out * BigInt(minVsBestBps)) {
    const pct = Number(chosen.out * 10000n / best.out) / 100;
    reasons.push(`选中路线产出仅相当于最优报价的 ${pct.toFixed(2)}%（低于 ${minVsBestBps / 100}%）`);
  }

  if (chosen.impact != null && Number.isFinite(Number(chosen.impact))) {
    const impactBps = Math.round(Number(chosen.impact) * 10000);
    if (impactBps > maxImpactBps) {
      reasons.push(`价格冲击 ${(impactBps / 100).toFixed(2)}% 超过 ${maxImpactBps / 100}%`);
    }
  }

  // Empty-pool hole (2026-11-10 牛逼): never take a thin direct V2 route when the
  // aggregator could not be queried for a second opinion. Applies to buy and sell.
  if (chosen.kind === 'v2' && chosen.thin && !(aggOut > 0n)) {
    reasons.push('直连 V2 池过浅，且聚合器没有可用对照报价');
  }

  if (side === 'sell') {
    if (best.out > 0n && chosen.out * 10000n < best.out * BigInt(sellRefMinBps)) {
      const pct = Number(chosen.out * 10000n / best.out) / 100;
      reasons.push(`卖出产出仅相当于最优路线报价的 ${pct.toFixed(2)}%，亏损超过 50%`);
    }
    if (refOut > 0n && chosen.out * 10000n < refOut * BigInt(sellRefMinBps)) {
      const pct = Number(chosen.out * 10000n / refOut) / 100;
      reasons.push(`卖出产出仅相当于市场参考价值的 ${pct.toFixed(2)}%，亏损超过 50%`);
    }
    // Cost check only when the chosen pool is thin: a legitimate crash on a deep
    // pool may sell far below cost (authorized stop-loss). A thin pool paying
    // <30% of cost is the empty-pool dump failure mode.
    if (costOut > 0n && chosen.thin && chosen.out * 10000n < costOut * BigInt(sellCostMinBps)) {
      const pct = Number(chosen.out * 10000n / costOut) / 100;
      reasons.push(`浅池卖出产出仅相当于买入成本的 ${pct.toFixed(2)}%（低于 ${sellCostMinBps / 100}%）`);
    }
  }

  if (reasons.length && !force) {
    return {
      ok: false,
      reason: reasons.join('；') + '。已拦下未发送（加 --force 可强制执行）',
      chosen, best, v2Out, aggOut, refOut, costOut, v2Thin: !!v2Thin, force: false,
    };
  }
  return {
    ok: true,
    warnings: reasons,
    chosen, best, v2Out, aggOut, refOut, costOut, v2Thin: !!v2Thin, force: !!force,
  };
}
