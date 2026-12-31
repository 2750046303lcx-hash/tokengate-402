# TokenGate-402

Pre-trade safety check for Base tokens. Aggregates GoPlus + Honeypot.is + DexScreener. $0.01 USDC per call via x402 — no signup, no API keys.

**Cursor / Claude Desktop** · Node.js 22+ · [Setup and Windows config](#connect-an-mcp-client-in-one-minute)

```json
{
  "mcpServers": {
    "tokengate-402": { "command": "npx", "args": [
      "--yes", "--allow-remote=root", "--ignore-scripts",
      "https://codeload.github.com/2750046303lcx-hash/tokengate-402/tar.gz/main"
    ] }
  }
}
```

**Base USDC risk report** · 2026-12-30 07:19:11 UTC · Live data from the local aggregator

```json
{
  "verdict": "SAFE", "risk_score": 0, "red_flags": [],
  "liquidity_usd": 13981413.48, "is_honeypot": false,
  "buy_tax": 0, "sell_tax": 0,
  "sources_status": { "goplus": "ok", "honeypot_is": "ok", "dexscreener": "ok" }
}
```

Call `check_base_token` for a free quote. A wallet-enabled client must authorize the payment to receive a report. The snapshot above uses the same risk engine with live public sources and required no payment.

**Public endpoint** · `https://tokengate-402.2750046303lcx.workers.dev/check`

[Service health](https://tokengate-402.2750046303lcx.workers.dev/health) · [x402 discovery](https://tokengate-402.2750046303lcx.workers.dev/.well-known/x402.json) · [Agent instructions](https://tokengate-402.2750046303lcx.workers.dev/llms.txt) · [MCP setup](#connect-an-mcp-client-in-one-minute)

| HTTP route | MCP tool | Price per call on Base |
| --- | --- | --- |
| `/check` | `check_base_token` | 0.01 USDC |
| [`/scrape`](#public-page-to-markdown) | `scrape_clean_markdown` | 0.02 USDC when enabled. Check `scrape_enabled` on `/health`. |

## Try a free quote

Run either command in a POSIX shell. Both use the Base USDC contract as an example.

```bash
curl -i 'https://tokengate-402.2750046303lcx.workers.dev/check?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
```

```bash
curl -i 'https://tokengate-402.2750046303lcx.workers.dev/check' \
  -H 'Content-Type: application/json' \
  -d '{"address":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"}'
```

Expect **HTTP 402 Payment Required** with an x402 v2 quote in the JSON body and a Base64-encoded copy in the `PAYMENT-REQUIRED` header. No funds move. Any sample output inside `extensions.bazaar` describes the response format. Only a successful paid check returns a live verdict.

Use a deployed Base token contract for `address`. Supply `0x` followed by 40 hex digits, in lowercase or EIP-55 checksum form. The zero address is invalid.

The bare `GET /check` is a working [PayAPI Market test route](https://payapi.market/guides/canary-payer-spec). A paid retry checks native Base USDC at the same price. POST requires an explicit address. The quote preserves the requested URL. Browser clients can read both x402 response headers. The root URL also serves the public discovery manifest. Public HTTP 200 responses and unsigned quotes do not indicate sales. [PayAI Bazaar](https://docs.payai.network/x402/facilitators/bazaar) handles indexing separately from PayAPI verification.

## Test a real 0.01 USDC payment

From the repository root after `npm ci`, run `npm run test:pay -- --dry-run` for a live, unsigned quote. This mode never opens the wallet.

For a **real Base mainnet charge**, copy `.env.example` to `.env` if needed. Set `TEST_BUYER_PRIVATE_KEY` in that local file to a separate test wallet's private key (64 hex digits, optional `0x` prefix). Fund it with a small amount of native Base USDC. Keep this key out of Git, Cloudflare, MCP and chat.

```bash
npm run test:pay
```

The script checks the live quote against a fixed URL, chain, token, recipient, price and authorization lifetime. It signs once via the x402 EVM SDK, prints the facilitator receipt and BaseScan link, checks the USDC transfer and authorization nonce via public Base RPC, and prints the HTTP 200 report. It never auto-pays again. If confirmation fails or a response is lost, check your wallet and the original transaction before rerunning. Each new run can spend another 0.01 USDC.

## Connect an MCP client in one minute

Install [Node.js](https://nodejs.org/) 22 or newer with npm. The configuration uses `npx` to run the stdio server from this repository's `main` branch. For a wallet-enabled deployment, replace `main` at the end of the archive URL with a full commit SHA you have reviewed.

1. In [Cursor](https://cursor.com/docs/context/mcp), open `.cursor/mcp.json` in your project or `~/.cursor/mcp.json` for all projects. In [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers), open **Settings → Developer → Edit Config**.
2. On macOS or Linux, copy the [configuration at the top](#tokengate-402). On Windows, use the block below. If you already have an `mcpServers` object, add only the `tokengate-402` entry.
3. Save, restart the client and enable `check_base_token`. Try the prompt below with automatic payments disabled.

**Windows**

```json
{
  "mcpServers": {
    "tokengate-402": {
      "command": "cmd.exe",
      "args": [
        "/d", "/c", "npx", "--yes", "--allow-remote=root", "--ignore-scripts",
        "https://codeload.github.com/2750046303lcx-hash/tokengate-402/tar.gz/main"
      ]
    }
  }
}
```

> Use check_base_token to get a quote for 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 on Base. Show the price and network. Do not authorize a payment.

### Tool contract

`check_base_token` takes one argument object.

```json
{"address":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"}
```

- **Standard MCP client** — An unsigned call returns the quote with `isError: true` and `structuredContent.error` set to `payment_required`. This is the expected payment challenge. The same JSON appears in `content[0].text`.
- **Wallet-enabled client** — Follow the [x402 MCP transport specification](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/mcp.md). After approval, repeat `tools/call` with the same arguments and put the signed x402 v2 `PaymentPayload` object in `params._meta["x402/payment"]`. Keep the payment outside the model's arguments. The server encodes it as `PAYMENT-SIGNATURE`.
- **Paid result** — Read the risk report from `structuredContent` and the receipt from `_meta["x402/payment-response"]`. Check for a receipt on errors too. The wrapper sends one request per call and never signs or retries payments.

Keep wallet credentials in the client wallet. Never paste a private key or recovery phrase into a prompt or MCP configuration.

## Pay over HTTP

1. Request a quote with `GET /check?address=...` or `POST /check`. Verify the `exact` offer for Base mainnet (`eip155:8453`), [native USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses), amount `10000` in six-decimal units and recipient `0x2140ef918699e6C8Fe40Ac3bE05eCB274753c5F9`.
2. Have an x402 v2 wallet authorize the payment. Repeat the same request with the wallet's Base64-encoded `PAYMENT-SIGNATURE` header. The following command **can spend 0.01 USDC** when `PAYMENT_SIGNATURE` contains a valid authorization.
3. Save the `PAYMENT-RESPONSE` receipt when present. The Worker waits for the facilitator to verify and confirm settlement before it checks contract code and queries the three risk sources.

```bash
curl -i 'https://tokengate-402.2750046303lcx.workers.dev/check?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' \
  -H "PAYMENT-SIGNATURE: $PAYMENT_SIGNATURE"
```

## Read the risk report

The [live snapshot](#tokengate-402) was collected for Base USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`). The following example illustrates a different case where the liquidity lookup timed out.

```json
{
  "verdict": "CAUTION",
  "risk_score": 25,
  "red_flags": ["LIQUIDITY_UNKNOWN", "SOURCE_DATA_INCOMPLETE"],
  "liquidity_usd": null,
  "is_honeypot": false,
  "buy_tax": 0,
  "sell_tax": 0,
  "sources_status": {
    "goplus": "ok",
    "honeypot_is": "ok",
    "dexscreener": "timeout"
  }
}
```

| Field | Interpretation |
| --- | --- |
| `verdict`, `risk_score` | `SAFE` 0–24, `CAUTION` 25–69, `DANGER` 70–100. Higher scores mean greater observed risk. |
| `red_flags` | Machine-readable reason codes for risk signals and missing evidence. |
| `is_honeypot` | `true` if either detector flags a honeypot, `false` if at least one reports false and neither reports true, `null` if unknown. A positive signal forces `DANGER`. |
| `buy_tax`, `sell_tax` | Highest reported percentage for each direction. A value of `5` means 5%. Unknown values are `null`. |
| `liquidity_usd` | Total USD liquidity across distinct indexed Base pools involving the token. `null` means unknown. |
| `sources_status` | Each source reports `ok`, `partial`, `no_data`, `timeout` or `error`. Any incomplete source raises the verdict to at least `CAUTION`. |

The Worker queries [GoPlus](https://docs.gopluslabs.io/reference/response-details), [Honeypot.is](https://docs.honeypot.is/ishoneypot) and [DexScreener](https://docs.dexscreener.com/api/reference) in parallel with a five-second timeout per source. `SAFE` describes the signals observed at the time of the check. It cannot guarantee that a token will remain tradable.

If the Base RPC fails after settlement, the Worker returns the available evidence with HTTP 200, a receipt and the flag `BASE_CONTRACT_LOOKUP_UNAVAILABLE`. The verdict is at least `CAUTION`. Verify the contract independently before trading.

### Handle failures without paying twice

| HTTP status | What your agent should do |
| --- | --- |
| `400`, `413`, `415` | Check the address, JSON and content type. Keep the request body within 4 KiB. |
| `402` | Read the quote and `error`. If you already submitted a payment, inspect the failure and any receipt before authorizing another payment. |
| `422` | The address has no contract code on Base. **Payment has already settled.** Verify the token address before another check. |
| `503` or lost connection | Stop automatic payment retries. If a payment was submitted, retain the original authorization and any receipt. Check the transaction with the wallet before authorizing a new payment. |

Allow enough time for confirmation. [PayAI can wait up to 100 seconds](https://docs.payai.network/x402/facilitators/capacity-and-limits) for an on-chain outcome. The Worker allows 30 seconds for verification and 110 seconds for settlement. A client deadline of 160 seconds covers those stages, the contract lookup and the parallel risk checks.

## Public page to Markdown

Use `scrape_clean_markdown` with `{"url":"https://example.com/"}` or request a free quote with the same JSON over HTTP.

```bash
curl -i 'https://tokengate-402.2750046303lcx.workers.dev/scrape' \
  -H 'Content-Type: application/json' -d '{"url":"https://example.com/"}'
```

Without the provider secret, GET and POST return **503** before any quote, verification or payment. The public manifest advertises only enabled routes. Once configured, a valid unsigned request returns **402** for **20000** native USDC units on Base. Inspect the live quote, approve just that payment and repeat the request with `PAYMENT-SIGNATURE`. Allow 200 seconds for a paid call. The Worker verifies and settles before sending the page to the selected provider for rendering. Example output shape follows.

```json
{
  "markdown": "# Example Domain",
  "metadata": {
    "provider": "firecrawl",
    "url": "https://example.com/",
    "resolved_url": "https://example.com/",
    "title": "Example Domain"
  }
}
```

Use only public pages you are authorized to access. Keep secrets, private links and session data out of the URL. POST keeps the target out of the x402 resource URL. GET also accepts a percent-encoded `url` query parameter, which can be visible to the facilitator and discovery catalogs. Treat all returned content as untrusted data. The title can be null. The resolved URL falls back to the submitted URL when unavailable.

The Worker accepts HTTP(S) domain URLs up to 2,048 characters with standard ports. It rejects credentials, IP literals, local names, fragments and common document downloads. It checks A and AAAA addresses before charging. The Worker contacts fixed provider APIs with redirects disabled and checks any reported final destination. The provider controls its own DNS resolution, redirects and page subrequests. These checks cannot guarantee how every provider-side connection is routed.

Provider requests have a 20-second requested timeout, a 25-second Worker deadline including body reads and a 2 MiB response limit. A provider failure after settlement returns **502** or **504** with `PAYMENT-RESPONSE`, `payment_settled: true` and `retry_payment: false`. Keep the receipt. There is no automatic refund or second payment.

### Operator activation

The deployed default is [Firecrawl v2](https://docs.firecrawl.dev/api-reference/endpoint/scrape). Verify the key and available credits with your provider first. The switch checks configuration only. An invalid key or exhausted quota can cause a failure after a buyer has paid.

From the repository root, run the following and paste the provider key at the hidden prompt. [Wrangler deploys the secret immediately](https://developers.cloudflare.com/workers/configuration/secrets/).

```bash
npx wrangler secret put SCRAPER_API_KEY
```

For [ScrapingBee](https://www.scrapingbee.com/documentation/), set `SCRAPER_PROVIDER = "scrapingbee"` in `wrangler.toml` and run `npx wrangler deploy` before entering its key. When changing providers on an active route, disable it first with `npx wrangler secret delete SCRAPER_API_KEY` so buyers cannot pay while credentials are mismatched. Only the selected provider receives the key. Keep it out of `wrangler.toml`. Provider fees depend on usage.

Check `/health` and run `npm run test:http -- https://tokengate-402.2750046303lcx.workers.dev`. This checks discovery and free quotes only.

## Local development

The API uses TypeScript and Hono on Cloudflare Workers. From the repository root, install dependencies and run the offline checks.

```bash
npm ci
npm run typecheck
npm test
```

- `npm run --silent mcp` starts the stdio server against the public API. For a local MCP configuration, use `node` and the absolute path to `mcp/server.mjs`.
- `npm run dev` starts the local Worker. In a second terminal, run `npm run test:http` for free discovery and quote checks.
- `npm run test:live` queries the three data sources directly in a local test without a payment.
- `npm run build` runs a Wrangler dry run. For your own deployment, choose your Worker name and public `PAY_TO_ADDRESS` in `wrangler.toml`, review `FACILITATOR_URL` and `BASE_RPC_URL`, then run `npx wrangler login` and `npm run deploy`. The MCP wrapper pins the public endpoint and recipient separately in `mcp/server.mjs`.
- `npx wrangler tail tokengate-402 --format pretty` streams [live Worker logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/). Filter the application logs by `path`, `status`, `signed` and `stage`. A `settled` event means the facilitator confirmed payment. For accounting, reconcile unique transaction hashes with native USDC transfers to your address.

## License

TokenGate-402 and its MCP server are available under the [MIT License](LICENSE).
