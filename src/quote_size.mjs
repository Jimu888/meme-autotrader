// Shared helper: after a BNB→quote-token swap, size the inner-market buy
// from the ACTUAL amount received (balance delta), both up and down.
// Never keep a too-low pre-swap estimate (the 2026-11-10 oANTHROPIC undersize bug).
export function applyReceivedQuoteSize(planned, received) {
  planned = BigInt(planned ?? 0);
  received = BigInt(received ?? 0);
  if (received <= 0n) throw new Error('报价币到账为 0，无法买入');
  // planned < 80% of received → undersize; always spend the received amount.
  const underspend = planned > 0n && planned * 10000n < received * 8000n;
  const ratio = planned > 0n ? Number(planned * 100000n / received) / 100000 : null;
  return { qIn: received, underspend, planned, received, ratio };
}

export function underspendMessage({ planned, received, ratio }, fmtPlanned, fmtReceived, sym) {
  const pct = ratio != null ? `${(ratio * 100).toFixed(2)}%` : '?';
  return `⚠ 内盘原计划只用 ${fmtPlanned} ${sym}，仅相当于到账 ${fmtReceived} 的 ${pct}（不足 80%），改用全部到账数量，避免报价币留在钱包`;
}
