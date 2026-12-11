// Offline unit tests with a fake Coingecko client. Run: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { auditWallet, pickAuditedSide, pickArrivalCandle, USDC, WSOL } from "./audit-wallet.mjs";
import { auditSwaps } from "./audit.mjs";

const TOKEN = "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh";
const POOL = "8Vy5Rjb9vg5nLb8L1r4Di8p9py5BTkp8UJSMHG8AD2zs";
const TS = "2026-12-11T14:06:58Z";
const tradeMinute = Math.floor(Date.parse(TS) / 1000 / 60) * 60;

function trade(over = {}) {
  return {
    attributes: {
      pool_address: POOL, pool_dex: "orca", block_timestamp: TS, tx_hash: "tx1",
      kind: "buy", from_token_address: USDC, to_token_address: TOKEN,
      from_token_amount: "101", to_token_amount: "1",
      price_from_in_usd: "1", price_to_in_usd: "101",
      volume_in_usd: "101", is_anomalous: false, ...over,
    },
  };
}

function fakeClient(trades, ohlcv) {
  return {
    mode: "test",
    walletTrades: async () => ({ data: trades }),
    poolOhlcv: ohlcv,
  };
}
const ohlcvBase = (close) => async () => ({
  meta: { base: { address: TOKEN }, quote: { address: USDC } },
  data: { attributes: { ohlcv_list: [[tradeMinute - 60, close, close, close, close, 1]] } },
});

test("buy overpaying vs arrival market is a positive cost", async () => {
  const r = await auditWallet(fakeClient([trade()], ohlcvBase(100)), "wallet", { limit: 20 });
  assert.equal(r.rows[0].source, "ohlcv-1m-prev-close");
  assert.equal(r.rows[0].gapPct, 1);
  assert.equal(r.rows[0].costUsd, 1.01);
  assert.equal(r.summary.net_cost_usd, 1.01);
  assert.equal(r.summary.swaps_measured, 1);
});

test("sell below market costs; favorable fill is negative", () => {
  const { rows, summary } = auditSwaps([
    { side: "sell", amountUsd: 100, fillPrice: 99, marketPrice: 100 },
    { side: "buy", amountUsd: 100, fillPrice: 99, marketPrice: 100 },
  ]);
  assert.equal(rows[0].costUsd, 1);
  assert.equal(rows[1].costUsd, -1);
  assert.equal(summary.net_cost_usd, 0);
  assert.equal(summary.gross_adverse_cost_usd, 1);
  assert.equal(summary.favorable_usd, -1);
});

test("stablecoin side is never audited when the other side is a real token", () => {
  // Buying USDC with SOL audits SOL as a sale; buying SOL with USDC audits SOL as a buy.
  const a = pickAuditedSide(trade({ kind: "buy", from_token_address: WSOL, to_token_address: USDC }).attributes);
  assert.equal(a.token, WSOL);
  assert.equal(a.effectiveSide, "sell");
  const b = pickAuditedSide(trade({ kind: "buy", from_token_address: USDC, to_token_address: WSOL }).attributes);
  assert.equal(b.token, WSOL);
  assert.equal(b.effectiveSide, "buy");
});

test("quote-token pools re-request OHLCV with token=quote", async () => {
  const calls = [];
  const ohlcv = async (pool, tf, agg, limit, opts) => {
    calls.push(opts.token);
    if (opts.token === "base") {
      return { meta: { base: { address: USDC }, quote: { address: TOKEN } },
               data: { attributes: { ohlcv_list: [[tradeMinute - 60, 1, 1, 1, 1, 1]] } } };
    }
    return { meta: { base: { address: TOKEN }, quote: { address: USDC } },
             data: { attributes: { ohlcv_list: [[tradeMinute - 60, 100, 100, 100, 100, 1]] } } };
  };
  const r = await auditWallet(fakeClient([trade()], ohlcv), "wallet", {});
  assert.deepEqual(calls, ["base", "quote"]);
  assert.equal(r.rows[0].marketPrice, 100);
});

test("OHLCV failure falls back to implied-counter and is excluded from totals", async () => {
  const ohlcv = async () => { throw new Error("Coingecko 429"); };
  const r = await auditWallet(fakeClient([trade()], ohlcv), "wallet", {});
  assert.equal(r.rows[0].source, "implied-counter");
  assert.equal(r.rows[0].costUsd, null);
  assert.equal(r.summary.swaps_measured, 0);
  assert.equal(r.summary.net_cost_usd, 0);
});

test("arrival candle ignores the trade minute itself and stale candles", () => {
  const list = [
    [tradeMinute, 999, 999, 999, 999, 1],
    [tradeMinute - 60, 100, 100, 100, 100, 1],
    [tradeMinute - 3600, 50, 50, 50, 50, 1],
  ];
  assert.equal(pickArrivalCandle(list, tradeMinute + 30).close, 100);
  assert.equal(pickArrivalCandle([[tradeMinute - 3600, 50, 50, 50, 50, 1]], tradeMinute + 30), null);
});
