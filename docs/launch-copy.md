# Launch Copy (Post-Verification)

Ready-to-paste copy for use **after** running `npm run test:pay` and `npm run test:pay:scrape` on Base mainnet. Replace `<BASESCAN_TX_URL>` with a verified receipt if you want to link live proof of settlement.

---

## 1. PayAPI Market Submission Blurb

**Name:** TokenGate-402

**Base URL:** `https://api.paygate402.xyz`

**Discovery:** `https://api.paygate402.xyz/.well-known/x402.json`

**Short description:**
Pay-per-call x402 v2 API on Base (`eip155:8453`) with two endpoints and zero signup or subscriptions:
- `POST /scrape` (`$0.02 USDC`) — Renders a public webpage to clean Markdown and metadata (Firecrawl v2 backend).
- `GET /check` (`$0.01 USDC`) — Screens a Base token contract for honeypots, buy/sell taxes, and DEX liquidity using GoPlus, Honeypot.is, and DexScreener.

All unpaid requests return an HTTP 402 quote (`PAYMENT-REQUIRED`). Settlement runs in native Base USDC via EIP-3009 (`exact`), returning `PAYMENT-RESPONSE` with the transaction hash.

---

## 2. Glama / MCP Directory Update Description

**Title:** TokenGate-402 — Webpage-to-Markdown & Base Token Safety over x402

**Summary:**
A zero-signup stdio MCP server backed by `https://api.paygate402.xyz` (Base mainnet x402 v2). Exposes two pay-per-call tools with no API keys, credit cards, or monthly plans:
- `scrape_clean_markdown` (`$0.02 USDC` / call) — Fetches a public HTTP(S) webpage and returns Markdown plus resolved URL/title metadata.
- `check_base_token` (`$0.01 USDC` / call) — Aggregates GoPlus, Honeypot.is, and DexScreener into a normalized safety verdict (`SAFE` / `CAUTION` / `DANGER`), risk score, taxes, and liquidity.

Unsigned calls return a free HTTP 402 x402 quote. Wallet-enabled clients attach the signed `PaymentPayload` in `_meta["x402/payment"]`; the server never signs or retries payments on its own.

**Machine-readable docs:**
- Manifest: `https://api.paygate402.xyz/.well-known/x402.json`
- Agent guide: `https://api.paygate402.xyz/llms.txt`
- Health: `https://api.paygate402.xyz/health`

---

## 3. X Post (Overseas AI Agent Developers)

Shipped two pay-per-call x402 v2 endpoints for AI agents on Base — no signup, no credit card, no monthly plan:

- `POST /scrape` → clean Markdown + metadata ($0.02 USDC)
- `GET /check` → Base token honeypot/tax/liquidity report ($0.01 USDC)

Hit them unpaid for a live HTTP 402 quote, sign with EIP-3009 USDC, get JSON back. Ships with a stdio MCP wrapper too.

Docs & manifest: https://api.paygate402.xyz/llms.txt
Repo: https://github.com/2750046303lcx-hash/tokengate-402
Verified mainnet tx: <BASESCAN_TX_URL>
