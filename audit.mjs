#!/usr/bin/env node
// Slippage auditor core math (Trading track).
// For each swap, compares the fill price with the market (arrival) price and
// totals the hidden execution cost. Costs are SIGNED: positive = the trader
// did worse than market (buyer overpaid / seller under-received), negative =
// favorable fill. Paper analysis only — no trading, no signing.

export function auditSwaps(swaps) {
  // swaps: [{ tx, timestamp, side: "buy"|"sell", amountUsd, fillPrice, marketPrice, ... }]
  const rows = swaps.map((s) => {
    const gapPct = ((s.fillPrice - s.marketPrice) / s.marketPrice) * 100;
    // Adverse direction depends on side: paying above market hurts a buyer,
    // receiving below market hurts a seller.
    const adversePct = s.side === "sell" ? -gapPct : gapPct;
    const costUsd = (s.amountUsd * adversePct) / 100;
    return {
      ...s,
      gapPct: round(gapPct, 4),
      adversePct: round(adversePct, 4),
      costUsd: round(costUsd, 4),
    };
  });
  const totalVolume = rows.reduce((sum, r) => sum + r.amountUsd, 0);
  const netCost = rows.reduce((sum, r) => sum + r.costUsd, 0);
  const grossAdverse = rows.reduce((sum, r) => sum + Math.max(0, r.costUsd), 0);
  const favorable = rows.reduce((sum, r) => sum + Math.min(0, r.costUsd), 0);
  return {
    rows,
    summary: {
      swaps: rows.length,
      total_volume_usd: round(totalVolume, 2),
      // Net signed cost; kept under the original field name for compatibility.
      total_slippage_cost_usd: round(netCost, 2),
      net_cost_usd: round(netCost, 2),
      gross_adverse_cost_usd: round(grossAdverse, 2),
      favorable_usd: round(favorable, 2),
      cost_bps_of_volume: totalVolume ? round((netCost / totalVolume) * 10_000, 2) : 0,
      avg_adverse_pct: rows.length
        ? round(rows.reduce((s, r) => s + r.adversePct, 0) / rows.length, 4)
        : 0,
      worst: rows.length ? rows.reduce((a, b) => (b.costUsd > a.costUsd ? b : a)) : null,
      best: rows.length ? rows.reduce((a, b) => (b.costUsd < a.costUsd ? b : a)) : null,
    },
  };
}

export function round(v, d = 2) {
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Fixture swaps — live wallet audit lives in audit-wallet.mjs.
  const demo = auditSwaps([
    { tx: "fixture1", timestamp: "2026-12-10T14:02:00Z", side: "buy", amountUsd: 500, fillPrice: 174.10, marketPrice: 172.40 },
    { tx: "fixture2", timestamp: "2026-12-10T15:40:00Z", side: "sell", amountUsd: 320, fillPrice: 0.00041, marketPrice: 0.00044 },
    { tx: "fixture3", timestamp: "2026-12-11T09:15:00Z", side: "buy", amountUsd: 120, fillPrice: 1.86, marketPrice: 1.85 },
  ]);
  console.log(JSON.stringify(demo, null, 2));
  console.log("Fixture data. Live mode: node audit-wallet.mjs <wallet>. Data by Coingecko API.");
}
