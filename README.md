# Solana Slippage Auditor


**Live demo:** https://slippage-auditor-production.up.railway.app

**What did a wallet's swaps really cost?** Paste any Solana wallet and get a
per-swap audit: the effective price the wallet actually got (fill) vs the
market price at that moment, the gap in %, and the signed dollar cost —
totalled into net execution cost and basis points of volume.

Built for the CoinGecko **Long Tail** hackathon, Trading & Financial Markets
track. Paper analysis only: no trading, no signing, no wallet connection.

## Example (live, 2026-12-11)

Auditing 20 recent swaps of an active arbitrage wallet
(`C6FoDh43VuGYXPLLoW1XRrerbaasHFiXAEnNcmXbhWPn`):

```
Measured 20/20 swaps (0 unmeasured, excluded).
Total volume (measured): $933.36
Net execution cost vs arrival market: $0.54 (5.78 bps of volume)
Gross adverse: $0.59 · favorable fills: -$0.05 · avg adverse gap: 0.0495%
Worst fill: buy So11…1112 $119.53 cost $0.22 (gap +0.186%)
```

Even a professional arb wallet leaks ~6 bps to pool fees, price impact and
drift — invisible in any wallet UI, obvious here. Retail wallets swapping
illiquid long-tail tokens typically leak far more.

## Setup

Requirements: Node.js ≥ 18. No dependencies to install.

```bash
cp .env.example .env   # then put your CoinGecko API key in .env
```

`.env` (never commit a real key):

```
COINGECKO_API_KEY=your_key_here
COINGECKO_PLAN=analyst
```

The loader looks for `.env` in this folder, then in the repo root
(`./.env`), so a monorepo with one shared key also works.

## Run

```bash
# CLI audit (default 20 swaps, max 100)
node audit-wallet.mjs <solana-wallet-address> [--limit 20] [--json]

# Web UI (key stays server-side)
node server.mjs            # http://localhost:8787  (PORT env to change)

# Offline unit tests (fake API client, no key needed)
node --test

# Fixture demo of the core math
node audit.mjs
```

Note: the CoinGecko onchain API answers slowly on the Analyst plan
(~20–30 s per call measured live), so a 20-swap audit takes roughly
1–2 minutes. The UI says so while loading and caches results for 5 minutes.

## How Coingecko API is used

Two onchain endpoints, both on Solana, via the shared client in
`./packages/core/src/coingecko.mjs`:

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/wallets/{address}/trades` | The wallet's recent swaps: `kind`, from/to token + amounts, `price_from_in_usd` / `price_to_in_usd` (the fill), `volume_in_usd`, `pool_address`, `pool_dex`, `block_timestamp`, `tx_hash`, `is_anomalous`. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&before_timestamp=…&token=base\|quote` | The market reference: 1-minute OHLCV of the exact pool the swap executed in. `meta` identifies base/quote so the price is always for the audited token; `before_timestamp` anchors candles at the trade time, so older trades audit correctly too. |

Every number on screen comes from these two calls; the source of each row's
market price is printed in the table (`ohlcv-1m-prev-close` or
`implied-counter`). Data by Coingecko API.

## How Solana is used

The audit is entirely about Solana DEX execution: wallet swap history across
Solana DEXes (Orca, Meteora, Raydium CLMM, PancakeSwap v3, … — the DEX is
shown per row), the specific pool each swap routed through, and that pool's
minute-by-minute price path. Token handling is Solana-native: USDC
(`EPjF…Dt1v`) and USDT (`Es9v…NYB`) are treated as stable quote currencies
and never audited when the other side is a real token; wrapped SOL
(`So11…1112`) is audited as the traded asset against stables and treated as
the quote currency against other tokens. Multi-hop routes appear as one row
per leg, exactly as executed on-chain.

## Methodology, assumptions, limitations

- **Fill price** = `price_{from|to}_in_usd` of the audited token side: the
  effective USD price the wallet got, as valued by CoinGecko.
- **Market price** = close of the pool's 1-minute OHLCV candle immediately
  *before* the trade minute (arrival-price proxy). The trade-minute candle is
  deliberately not used — verified live, its close is set by the trade itself,
  which would hide the cost being measured.
- **Cost is signed**: positive = worse than market (buyer overpaid / seller
  under-received), negative = favorable fill. Summary shows net cost, gross
  adverse, favorable total, and net bps of measured volume.
- The gap bundles **pool fee + price impact + market drift** since the
  previous minute's close (up to ~2 minutes). It is an execution-cost estimate
  vs the *same pool's* arrival price, not vs a global best price across DEXes.
- **Fallback honesty**: if OHLCV is unavailable (rate limit, no candle within
  10 minutes before the trade, token not in pool meta), the row falls back to
  the counter-side implied price, is labeled `implied-counter`, and is
  **excluded from all totals** — that price equals the fill by construction
  (`volume_in_usd` is consistent on both sides), so counting it would fake a
  zero gap. Swaps CoinGecko flags `is_anomalous` are likewise shown but
  excluded.
- `volume_in_usd` is used as the swap's USD size; cost = volume × adverse %.
- Only the swaps the wallet-trades endpoint returns are audited (most recent
  first, `--limit` caps how many). This is an estimate for analysis, not
  financial advice.

## Files

- `audit-wallet.mjs` — live fetcher + audit + CLI table (exports `auditWallet`)
- `audit.mjs` — signed-cost core math (`auditSwaps`)
- `server.mjs` + `index.html` — zero-dependency web UI
- `audit-wallet.test.mjs` — offline tests (`node --test`)
- `./packages/core/` — shared CoinGecko client + `.env` loader

Data by Coingecko API.

## Screenshots

![Home](screenshots/01-home.png)

![Live audit result](screenshots/02-audit-result.png)
