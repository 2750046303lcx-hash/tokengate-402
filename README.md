# TokenGate-402

AI trading agents can screen Base tokens for rug-pull and honeypot risks at **$0.01 USDC per call via [x402](https://docs.x402.org/introduction)** with **zero API keys**.

**Public endpoint** · `https://tokengate-402.2750046303lcx.workers.dev/check`

[Service health](https://tokengate-402.2750046303lcx.workers.dev/health) · [x402 discovery](https://tokengate-402.2750046303lcx.workers.dev/.well-known/x402.json) · [Agent instructions](https://tokengate-402.2750046303lcx.workers.dev/llms.txt) · [MCP setup](#connect-an-mcp-client-in-one-minute)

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

## Connect an MCP client in one minute

Install [Node.js](https://nodejs.org/) 22 or newer with npm. The local stdio server uses `npx` to fetch a [pinned GitHub revision](https://github.com/2750046303lcx-hash/tokengate-402/tree/4e81ab57f2c0780ae571df9ed40d42d3ce4d2c69/mcp) on first launch. No clone or API key is required.

1. In [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers), open **Settings → Developer → Edit Config**. In [Cursor](https://cursor.com/docs/context/mcp), open `.cursor/mcp.json` in your project or `~/.cursor/mcp.json` for all projects.
2. Paste the configuration for your OS. If you already have an `mcpServers` object, add only its new `tokengate-402` entry.
3. Save, restart the client and enable `check_base_token`. Try the prompt below with automatic payments disabled.

**macOS and Linux**

```json
{
  "mcpServers": {
    "tokengate-402": {
      "command": "npx",
      "args": [
        "--yes", "--allow-remote=root", "--ignore-scripts",
        "https://codeload.github.com/2750046303lcx-hash/tokengate-402/tar.gz/4e81ab57f2c0780ae571df9ed40d42d3ce4d2c69"
      ]
    }
  }
}
```

**Windows**

```json
{
  "mcpServers": {
    "tokengate-402": {
      "command": "cmd.exe",
      "args": [
        "/d", "/c", "npx", "--yes", "--allow-remote=root", "--ignore-scripts",
        "https://codeload.github.com/2750046303lcx-hash/tokengate-402/tar.gz/4e81ab57f2c0780ae571df9ed40d42d3ce4d2c69"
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

This illustrative HTTP 200 response shows a liquidity lookup timeout. It does not describe the example token above.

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

### Handle failures without paying twice

| HTTP status | What your agent should do |
| --- | --- |
| `400`, `413`, `415` | Check the address, JSON and content type. Keep the request body within 4 KiB. |
| `402` | Read the quote and `error`. If you already submitted a payment, inspect the failure and any receipt before authorizing another payment. |
| `422` | The address has no contract code on Base. **Payment has already settled.** Verify the token address before another check. |
| `503` or lost connection | Check for `payment_settled: true`, a receipt or an uncertain settlement. Reconcile the original authorization with the wallet before retrying. |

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

The MCP wrapper in [`mcp/`](mcp/) is available under the [MIT License](mcp/LICENSE).
