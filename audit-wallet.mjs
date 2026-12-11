#!/usr/bin/env node
// Live slippage audit for a Solana wallet (Long Tail — Trading track).
//
// Usage: node audit-wallet.mjs <wallet-address> [--limit 20] [--json]
//
// For each recent swap from Coingecko's wallet-trades endpoint:
//   fill   = price_{from|to}_in_usd of the audited (non-stable) token side —
//            the effective USD price the wallet actually got.
//   market = close of the pool's 1-minute OHLCV candle immediately BEFORE the
//            trade minute (arrival-price proxy). The trade-minute candle is
//            deliberately not used: its close is set by the trade itself
//            (verified live), which would hide the very cost being measured.
//   cost   = signed USD vs market (positive = worse than market).
// If OHLCV is unavailable (rate limit, no candle near the trade, pool/token
// mismatch), the row falls back to the counter-side implied price and is
// labeled `implied-counter` and EXCLUDED from totals: that price equals the
// fill by construction, so it cannot measure slippage. Honest, not zero.
import { loadEnv } from "./packages/core/src/env.mjs";
import { CoingeckoClient } from "./packages/core/src/coingecko.mjs";
import { auditSwaps, round } from "./audit.mjs";

export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const WSOL = "So11111111111111111111111111111111111111112";
const STABLES = new Set([USDC, USDT]);
const MAX_CANDLE_AGE_SEC = 600; // arrival candle must start within 10 min before the trade minute

/**
 * Decide which side of the swap to audit. Normally the token being bought
 * (kind=buy -> to_token) or sold (kind=sell -> from_token); if that side is a
 * stablecoin and the other side is not, audit the other side instead (e.g.
 * buying USDC with SOL is really a SOL sale). SOL itself is audited when it
 * is the traded asset (USDC<->SOL), and treated as the quote currency when
 * paired with another token. Effective side: audited from_token = sell,
 * audited to_token = buy.
 */
export function pickAuditedSide(a) {
  let side = a.kind === "sell" ? "from" : "to";
  const addr = (s) => (s === "from" ? a.from_token_address : a.to_token_address);
  const other = side === "from" ? "to" : "from";
  if (STABLES.has(addr(side)) && !STABLES.has(addr(other))) side = other;
  const counter = side === "from" ? "to" : "from";
  return {
    side,
    counter,
    token: addr(side),
    counterToken: addr(counter),
    effectiveSide: side === "from" ? "sell" : "buy",
    fillPrice: Number(a[`price_${side}_in_usd`]),
    tokenAmount: Number(a[`${side}_token_amount`]),
    counterAmount: Number(a[`${counter}_token_amount`]),
    counterPriceUsd: Number(a[`price_${counter}_in_usd`]),
  };
}

/** Pick the arrival candle: latest 1m candle starting before the trade minute. */
export function pickArrivalCandle(ohlcvList, tradeTsSec) {
  const tradeMinute = Math.floor(tradeTsSec / 60) * 60;
  let best = null;
  for (const [ts, open, high, low, close] of ohlcvList ?? []) {
    if (ts < tradeMinute && tradeMinute - ts <= MAX_CANDLE_AGE_SEC) {
      if (!best || ts > best.ts) best = { ts, open, high, low, close };
    }
  }
  return best;
}

export async function auditWallet(client, wallet, { limit = 20 } = {}) {
  const resp = await client.walletTrades(wallet);
  const trades = (resp.data ?? []).slice(0, limit);

  // Cache: pool orientation (which side is base) + candles per pool/token/minute.
  const orientation = new Map(); // pool -> { base, quote }
  const candleCache = new Map(); // pool|token|tradeMinute -> Promise<result>

  async function marketPrice(pool, token, tradeTsSec) {
    const tradeMinute = Math.floor(tradeTsSec / 60) * 60;
    const key = `${pool}|${token}|${tradeMinute}`;
    if (!candleCache.has(key)) {
      candleCache.set(key, (async () => {
        // Ask for candles ending at the trade minute so the arrival candle
        // (previous minute) is included even for older trades.
        const before = tradeMinute + 60;
        let known = orientation.get(pool);
        let tokenParam = known ? (known.base === token ? "base" : known.quote === token ? "quote" : null) : "base";
        if (!tokenParam) return { error: "token not in pool meta" };
        let r = await client.poolOhlcv(pool, "minute", 1, 15, { beforeTimestamp: before, token: tokenParam });
        if (r.meta?.base?.address && r.meta?.quote?.address) {
          orientation.set(pool, { base: r.meta.base.address, quote: r.meta.quote.address });
          const want = r.meta.base.address === token ? "base" : r.meta.quote.address === token ? "quote" : null;
          if (!want) return { error: "token not in pool meta" };
          if (want !== tokenParam) {
            tokenParam = want;
            r = await client.poolOhlcv(pool, "minute", 1, 15, { beforeTimestamp: before, token: tokenParam });
          }
        }
        const candle = pickArrivalCandle(r.data?.attributes?.ohlcv_list, tradeTsSec);
        if (!candle) return { error: "no 1m candle within 10m before trade" };
        return { price: candle.close, candleTs: candle.ts, source: "ohlcv-1m-prev-close" };
      })().catch((e) => ({ error: String(e.message ?? e).slice(0, 160) })));
    }
    return candleCache.get(key);
  }

  // Bounded concurrency: the Analyst key answers slowly (~20-30s per call
  // measured live 2026-12-11), so parallelize, but cap it to stay polite to
  // rate limits. A 20-swap audit takes roughly 1-2 minutes end to end.
  const rows = new Array(trades.length);
  let next = 0;
  async function worker() {
    while (next < trades.length) {
      const i = next++;
      const a = trades[i].attributes;
      const pick = pickAuditedSide(a);
      const tradeTs = Math.floor(Date.parse(a.block_timestamp) / 1000);
      const mkt = await marketPrice(a.pool_address, pick.token, tradeTs);
      const measurable = Boolean(mkt.price) && !a.is_anomalous;
      // Fallback: counter-side implied price. Equals the fill by construction
      // (volume_in_usd is consistent on both sides), so it is shown for
      // transparency but never counted as a measured gap.
      const implied = pick.tokenAmount > 0
        ? (pick.counterAmount * pick.counterPriceUsd) / pick.tokenAmount
        : pick.fillPrice;
      rows[i] = {
        tx: a.tx_hash,
        timestamp: a.block_timestamp,
        side: pick.effectiveSide,
        kind: a.kind,
        token: pick.token,
        counterToken: pick.counterToken,
        dex: a.pool_dex,
        pool: a.pool_address,
        amountUsd: Number(a.volume_in_usd),
        tokenAmount: pick.tokenAmount,
        fillPrice: pick.fillPrice,
        marketPrice: mkt.price ?? implied,
        source: mkt.price ? mkt.source : "implied-counter",
        candleTs: mkt.candleTs ?? null,
        measurable,
        anomalous: Boolean(a.is_anomalous),
        note: a.is_anomalous
          ? "flagged anomalous by Coingecko; excluded from totals"
          : mkt.price ? null : `OHLCV unavailable (${mkt.error}); implied price = fill by construction, excluded from totals`,
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, trades.length || 1) }, worker));

  const measured = rows.filter((r) => r.measurable);
  const { rows: audited, summary } = auditSwaps(measured);
  const byTx = new Map(audited.map((r) => [r.tx + r.timestamp + r.token, r]));
  const allRows = rows.map((r) => {
    const hit = byTx.get(r.tx + r.timestamp + r.token);
    if (hit) return hit;
    const gapPct = r.marketPrice ? ((r.fillPrice - r.marketPrice) / r.marketPrice) * 100 : 0;
    return { ...r, gapPct: round(gapPct, 4), adversePct: null, costUsd: null };
  });

  return {
    wallet,
    mode: client.mode,
    rows: allRows,
    summary: {
      ...summary,
      swaps_returned: trades.length,
      swaps_measured: measured.length,
      swaps_unmeasured: rows.length - measured.length,
    },
    attribution: "Data by Coingecko API",
  };
}

const short = (s) => (s && s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s);
const fmtPrice = (v) => (v == null ? "—" : v >= 1 ? v.toFixed(4) : v.toPrecision(4));
const fmtUsd = (v) => (v == null ? "—" : `${v < 0 ? "-" : ""}$${Math.abs(v).toFixed(2)}`);

export function printReport(result) {
  const { wallet, mode, rows, summary } = result;
  console.log(`Slippage audit — wallet ${wallet} (mode: ${mode})`);
  console.log("Fill = effective USD price received/paid. Market = pool 1m OHLCV close of the minute before the trade.");
  console.log("Cost is signed: + = worse than market, − = favorable. Rows marked implied-counter are excluded from totals.\n");
  const head = ["time (UTC)", "side", "token", "dex", "volume", "fill", "market", "gap%", "cost", "source"];
  const body = rows.map((r) => [
    r.timestamp.replace("T", " ").slice(0, 19),
    r.side,
    short(r.token),
    r.dex ?? "—",
    fmtUsd(r.amountUsd),
    fmtPrice(r.fillPrice),
    fmtPrice(r.marketPrice),
    r.gapPct == null ? "—" : `${r.gapPct >= 0 ? "+" : ""}${r.gapPct.toFixed(3)}`,
    fmtUsd(r.costUsd),
    r.source + (r.anomalous ? " (anomalous)" : ""),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => String(b[i]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join("  ");
  console.log(line(head));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const b of body) console.log(line(b));
  console.log(`\nMeasured ${summary.swaps_measured}/${summary.swaps_returned} swaps (${summary.swaps_unmeasured} unmeasured, excluded).`);
  console.log(`Total volume (measured): ${fmtUsd(summary.total_volume_usd)}`);
  console.log(`Net execution cost vs arrival market: ${fmtUsd(summary.net_cost_usd)} (${summary.cost_bps_of_volume} bps of volume)`);
  console.log(`Gross adverse: ${fmtUsd(summary.gross_adverse_cost_usd)} · favorable fills: ${fmtUsd(summary.favorable_usd)} · avg adverse gap: ${summary.avg_adverse_pct}%`);
  if (summary.worst) {
    console.log(`Worst fill: ${summary.worst.side} ${short(summary.worst.token)} ${fmtUsd(summary.worst.amountUsd)} cost ${fmtUsd(summary.worst.costUsd)} tx ${short(summary.worst.tx)}`);
  }
  console.log("\nAssumptions: gap bundles pool fee + price impact + market drift since the previous minute close;");
  console.log("it is an execution-cost estimate vs the same pool's arrival price, not vs a global best price.");
  console.log("Data by Coingecko API");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadEnv();
  const args = process.argv.slice(2);
  const wallet = args.find((x) => !x.startsWith("--"));
  const limitArg = args.indexOf("--limit");
  const limit = limitArg >= 0 ? Math.min(100, Math.max(1, Number(args[limitArg + 1]) || 20)) : 20;
  if (!wallet || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) {
    console.error("Usage: node audit-wallet.mjs <solana-wallet-address> [--limit 20] [--json]");
    process.exit(1);
  }
  const client = new CoingeckoClient();
  if (!client.apiKey) {
    console.error("COINGECKO_API_KEY not set. Copy .env.example to .env (repo root or this folder) and add your key.");
    process.exit(1);
  }
  const result = await auditWallet(client, wallet, { limit });
  if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else printReport(result);
}
