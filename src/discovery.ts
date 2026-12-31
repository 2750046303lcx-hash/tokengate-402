import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar"

export const SERVICE_NAME = "tokengate-402"
export const SERVICE_VERSION = "1.0.0"
export const NETWORK = "eip155:8453"
export const CHAIN_ID = 8453
export const PRICE = "$0.01"
export const AMOUNT = "10000"
export const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
export const CHECK_DESCRIPTION =
  "Screen a Base token for honeypots, buy and sell taxes, and DEX liquidity using GoPlus, Honeypot.is, and DexScreener."

const addressSchema = {
  type: "string",
  pattern: "^0x[a-fA-F0-9]{40}$",
  description: "Base token contract address: 0x followed by 40 hexadecimal digits.",
}

const inputSchema = {
  type: "object",
  properties: { address: addressSchema },
  required: ["address"],
}

const getInputSchema = {
  type: "object",
  properties: { address: { ...addressSchema, default: USDC_ADDRESS } },
}

const sourceStatusSchema = {
  type: "string",
  enum: ["ok", "partial", "no_data", "timeout", "error"],
}

const outputSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "DANGER"] },
    risk_score: { type: "integer", minimum: 0, maximum: 100 },
    red_flags: { type: "array", items: { type: "string" }, description: "Risk reason codes." },
    liquidity_usd: {
      type: ["number", "null"],
      description: "Total reported USD liquidity across unique indexed Base pools. Null when unavailable.",
    },
    is_honeypot: { type: ["boolean", "null"] },
    buy_tax: { type: ["number", "null"], description: "Buy tax in percent, e.g. 5 means 5%." },
    sell_tax: { type: ["number", "null"], description: "Sell tax in percent, e.g. 5 means 5%." },
    sources_status: {
      type: "object",
      properties: {
        goplus: sourceStatusSchema,
        honeypot_is: sourceStatusSchema,
        dexscreener: sourceStatusSchema,
      },
      required: ["goplus", "honeypot_is", "dexscreener"],
    },
  },
  required: [
    "verdict", "risk_score", "red_flags", "liquidity_usd", "is_honeypot", "buy_tax", "sell_tax", "sources_status",
  ],
}

const checkInputExample = { address: USDC_ADDRESS }

export function getDiscoveryExtension(request: Request) {
  const discovery = {
    input: checkInputExample,
    inputSchema: request.method === "GET" ? getInputSchema : inputSchema,
    output: {
      example: {
        verdict: "SAFE",
        risk_score: 0,
        red_flags: [],
        liquidity_usd: 125000,
        is_honeypot: false,
        buy_tax: 0,
        sell_tax: 0,
        sources_status: { goplus: "ok", honeypot_is: "ok", dexscreener: "ok" },
      },
      schema: outputSchema,
    },
  }

  const declaration = request.method === "POST"
    ? declareDiscoveryExtension({ ...discovery, bodyType: "json" })
    : declareDiscoveryExtension(discovery)
  const path = new URL(request.url).pathname
  const context = {
    method: request.method,
    path,
    adapter: {
      getMethod: () => request.method,
      getPath: () => path,
      getUrl: () => request.url,
      getHeader: (name: string) => request.headers.get(name) ?? undefined,
      getAcceptHeader: () => request.headers.get("Accept") ?? "",
      getUserAgent: () => request.headers.get("User-Agent") ?? "",
    },
  }
  return { bazaar: bazaarResourceServerExtension.enrichDeclaration!(declaration.bazaar, context) }
}

export function getHealth() {
  return {
    status: "ok",
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    network: NETWORK,
    chainId: CHAIN_ID,
    endpoints: [
      { method: "GET", path: "/health", description: "Service status", paid: false },
      { method: "GET", path: "/.well-known/x402.json", description: "x402 service manifest", paid: false },
      { method: "GET", path: "/llms.txt", description: "Usage guide for AI agents", paid: false },
      { method: "GET", path: "/check", description: CHECK_DESCRIPTION, paid: true },
      { method: "POST", path: "/check", description: CHECK_DESCRIPTION, paid: true },
    ],
  }
}

interface DiscoveryConfig {
  origin: string
  payTo: string
  facilitatorUrl: string
}

export function getDiscoveryManifest({ origin, payTo, facilitatorUrl }: DiscoveryConfig) {
  const url = new URL("/check", origin).href

  return {
    version: 1,
    x402Version: 2,
    name: SERVICE_NAME,
    provider: { name: SERVICE_NAME },
    serviceVersion: SERVICE_VERSION,
    description: CHECK_DESCRIPTION,
    resources: [url],
    endpoints: [
      { method: "GET", path: "/check", url, input: { in: "query", schema: getInputSchema, example: checkInputExample } },
      {
        method: "POST",
        path: "/check",
        url,
        input: { in: "body", contentType: "application/json", schema: inputSchema, example: checkInputExample },
      },
    ],
    payment: {
      protocol: "x402",
      scheme: "exact",
      network: NETWORK,
      asset: USDC_ADDRESS,
      symbol: "USDC",
      decimals: 6,
      price: PRICE,
      amount: AMOUNT,
      unit: "request",
      payTo,
      facilitatorUrl,
    },
    output: { contentType: "application/json", schema: outputSchema },
    instructions: "Use the live HTTP 402 PAYMENT-REQUIRED header for payment terms and retry with PAYMENT-SIGNATURE.",
    docs: new URL("/llms.txt", origin).href,
  }
}

export function getLlmsTxt(origin: string) {
  const checkUrl = new URL("/check", origin)
  const getExample = new URL(checkUrl)
  getExample.searchParams.set("address", USDC_ADDRESS)

  return `# ${SERVICE_NAME}

> ${CHECK_DESCRIPTION} Each check costs ${PRICE} in USDC on Base mainnet (${NETWORK}), payable with x402 v2.

API base URL ${origin}

## Check a token

Use \`GET ${getExample.href}\` or \`POST ${checkUrl.href}\` with \`Content-Type: application/json\` and body \`${JSON.stringify(checkInputExample)}\`.

GET without a query checks Base USDC at the same price. POST requires the address. The \`address\` is a Base token contract address (\`0x\` followed by 40 hexadecimal digits). Submit the request, read the x402 quote in the \`PAYMENT-REQUIRED\` header of the HTTP 402 response, then repeat the same request with your x402 \`PAYMENT-SIGNATURE\` header. After successful settlement, the gateway checks for deployed code on Base and fetches risk data. Use a deployed token address. If the gateway finds no contract code, it returns HTTP 422 with the settlement receipt.

If the contract lookup is unavailable after settlement, the paid report includes BASE_CONTRACT_LOOKUP_UNAVAILABLE and a verdict of at least CAUTION. Treat HTTP 503 or a lost payment response as unresolved. Check the original authorization before paying again.

The JSON response includes \`verdict\` (SAFE, CAUTION, or DANGER), \`risk_score\` (0–100), \`red_flags\`, \`liquidity_usd\`, \`is_honeypot\`, \`buy_tax\`, \`sell_tax\`, and \`sources_status\`. Taxes are percentages. A null metric means it could not be determined. SAFE means the available checks did not detect a material risk.

## Machine-readable docs

- [x402 service manifest](${new URL("/.well-known/x402.json", origin).href}) — payment terms and request/response schemas.
- [Service status](${new URL("/health", origin).href}) — service version, network, and supported endpoints.
`
}
