#!/usr/bin/env node
// Minimal web UI for the slippage auditor. Zero dependencies.
// Usage: node server.mjs   (PORT env, default 8787)
// The Coingecko key stays server-side; the browser only sees audit results.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { loadEnv } from "./packages/core/src/env.mjs";
import { CoingeckoClient } from "./packages/core/src/coingecko.mjs";
import { auditWallet } from "./audit-wallet.mjs";

loadEnv();
const client = new CoingeckoClient();
const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const cache = new Map(); // wallet|limit -> { at, body } — API is slow, demo repeats should be instant
const CACHE_MS = 5 * 60 * 1000;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }
  if (url.pathname === "/api/audit") {
    const wallet = url.searchParams.get("wallet") ?? "";
    const limit = Math.min(20, Math.max(1, Number(url.searchParams.get("limit")) || 20));
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Invalid Solana wallet address." }));
    }
    if (!client.apiKey) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "COINGECKO_API_KEY not set on the server. See README setup." }));
    }
    const key = `${wallet}|${limit}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(hit.body);
    }
    try {
      const result = await auditWallet(client, wallet, { limit });
      const body = JSON.stringify(result);
      cache.set(key, { at: Date.now(), body });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(body);
    } catch (e) {
      res.writeHead(502, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: `Audit failed: ${String(e.message ?? e).slice(0, 200)}` }));
    }
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

const port = Number(process.env.PORT) || 8787;
server.listen(port, () => console.log(`Slippage auditor UI: http://localhost:${port} (mode: ${client.mode})`));
