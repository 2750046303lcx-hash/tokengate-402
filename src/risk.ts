import { readJson, withDeadline } from "./http";

const BASE_CHAIN_ID = 8453;
const SOURCE_TIMEOUT_MS = 5_000;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const CAUTION_SCORE = 25;
const DANGER_SCORE = 70;

export type SourceStatus = "ok" | "partial" | "no_data" | "timeout" | "error";

export interface RiskResult {
  verdict: "SAFE" | "CAUTION" | "DANGER";
  risk_score: number;
  red_flags: string[];
  liquidity_usd: number | null;
  is_honeypot: boolean | null;
  buy_tax: number | null;
  sell_tax: number | null;
  sources_status: {
    goplus: SourceStatus;
    honeypot_is: SourceStatus;
    dexscreener: SourceStatus;
  };
}

export function flagUnknownContract(report: RiskResult): RiskResult {
  return {
    ...report,
    verdict: report.verdict === "SAFE" ? "CAUTION" : report.verdict,
    risk_score: Math.max(report.risk_score, CAUTION_SCORE),
    red_flags: [...report.red_flags, "BASE_CONTRACT_LOOKUP_UNAVAILABLE"],
  };
}

type JsonObject = Record<string, unknown>;

type SourceResult<Data> =
  | { status: "ok" | "partial"; data: Data }
  | { status: "no_data" | "timeout" | "error"; data: null };

interface TradingSignals {
  honeypot: boolean | null;
  buyTax: number | null;
  sellTax: number | null;
}

const contractRiskRules = [
  { field: "is_open_source", value: false, flag: "UNVERIFIED_CONTRACT_SOURCE", points: 25 },
  { field: "cannot_buy", value: true, flag: "CANNOT_BUY", points: 35 },
  { field: "cannot_sell_all", value: true, flag: "SELL_RESTRICTIONS", points: 35 },
  { field: "owner_change_balance", value: true, flag: "OWNER_CAN_CHANGE_BALANCES", points: 40 },
  { field: "hidden_owner", value: true, flag: "HIDDEN_OWNER", points: 30 },
  { field: "selfdestruct", value: true, flag: "CONTRACT_CAN_SELF_DESTRUCT", points: 25 },
  { field: "slippage_modifiable", value: true, flag: "TAX_CAN_CHANGE", points: 15 },
  { field: "personal_slippage_modifiable", value: true, flag: "WALLET_SPECIFIC_TAX_CAN_CHANGE", points: 25 },
  { field: "transfer_pausable", value: true, flag: "TRANSFERS_CAN_PAUSE", points: 10 },
  { field: "is_blacklisted", value: true, flag: "BLACKLIST_CAPABILITY", points: 10 },
] as const;

function objectValue(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function numericValue(value: unknown, maximum = Number.MAX_VALUE): number | null {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0 && number <= maximum
    ? number
    : null;
}

function goPlusBoolean(value: unknown): boolean | null {
  if (value === "1" || value === 1) return true;
  if (value === "0" || value === 0) return false;
  return null;
}

function parseGoPlus(payload: unknown, address: string): SourceResult<TradingSignals & { contract: JsonObject }> {
  const response = objectValue(payload);
  if (numericValue(response?.code) !== 1) return { status: "error", data: null };

  const results = objectValue(response?.result);
  if (!results) return { status: "no_data", data: null };
  const matchingAddress = Object.keys(results).find(key => key.toLowerCase() === address);
  const contract = matchingAddress ? objectValue(results[matchingAddress]) : null;
  if (!contract || Object.keys(contract).length === 0) return { status: "no_data", data: null };

  const honeypot = goPlusBoolean(contract.is_honeypot);
  const buyFraction = numericValue(contract.buy_tax, 1);
  const sellFraction = numericValue(contract.sell_tax, 1);
  return {
    status: honeypot === null || buyFraction === null || sellFraction === null ? "partial" : "ok",
    data: {
      contract,
      honeypot,
      buyTax: buyFraction === null ? null : buyFraction * 100,
      sellTax: sellFraction === null ? null : sellFraction * 100,
    },
  };
}

function parseHoneypot(payload: unknown, address: string): SourceResult<TradingSignals & { riskLevel: number | null }> {
  const response = objectValue(payload);
  if (!response) return { status: "error", data: null };
  const reportedAddress = objectValue(response.token)?.address;
  const reportedChain = objectValue(response.chain)?.id;
  if (typeof reportedAddress === "string" && reportedAddress.toLowerCase() !== address) {
    return { status: "no_data", data: null };
  }
  if (reportedChain != null && numericValue(reportedChain) !== BASE_CHAIN_ID) {
    return { status: "no_data", data: null };
  }

  const result = objectValue(response.honeypotResult)?.isHoneypot;
  const honeypot = typeof result === "boolean" ? result : null;
  const simulation = response.simulationSuccess === true ? objectValue(response.simulationResult) : null;
  const buyTax = numericValue(simulation?.buyTax, 100);
  const sellTax = numericValue(simulation?.sellTax, 100);
  const riskLevel = numericValue(objectValue(response.summary)?.riskLevel, 100);
  if (honeypot === null && buyTax === null && sellTax === null && riskLevel === null) {
    return { status: "no_data", data: null };
  }
  const identified = typeof reportedAddress === "string" && reportedChain != null;
  return {
    status: !identified || honeypot === null || buyTax === null || sellTax === null ? "partial" : "ok",
    data: { honeypot, buyTax, sellTax, riskLevel },
  };
}

function parseDexScreener(payload: unknown, address: string): SourceResult<number> {
  if (!Array.isArray(payload)) return { status: "error", data: null };
  if (payload.length === 0) return { status: "ok", data: 0 };

  const knownPools = new Map<string, number>();
  const poolsMissingLiquidity = new Set<string>();
  let unidentifiedPool = false;
  for (const item of payload) {
    const pool = objectValue(item);
    if (!pool || pool.chainId !== "base") continue;
    const base = objectValue(pool.baseToken)?.address;
    const quote = objectValue(pool.quoteToken)?.address;
    if (!(typeof base === "string" && base.toLowerCase() === address)
        && !(typeof quote === "string" && quote.toLowerCase() === address)) continue;

    if (typeof pool.pairAddress !== "string" || !pool.pairAddress) {
      unidentifiedPool = true;
      continue;
    }
    const poolId = pool.pairAddress.toLowerCase();
    const liquidity = numericValue(objectValue(pool.liquidity)?.usd);
    if (liquidity === null) {
      if (!knownPools.has(poolId)) poolsMissingLiquidity.add(poolId);
      continue;
    }
    poolsMissingLiquidity.delete(poolId);
    const previous = knownPools.get(poolId);
    knownPools.set(poolId, previous === undefined ? liquidity : Math.min(previous, liquidity));
  }

  if (knownPools.size === 0) return { status: "no_data", data: null };
  const liquidity = [...knownPools.values()].reduce((total, value) => total + value, 0);
  if (!Number.isFinite(liquidity)) return { status: "error", data: null };
  return {
    status: unidentifiedPool || poolsMissingLiquidity.size > 0 ? "partial" : "ok",
    data: liquidity,
  };
}

async function readSource<Data>(
  fetcher: typeof fetch,
  url: URL,
  parse: (payload: unknown) => SourceResult<Data>,
): Promise<SourceResult<Data>> {
  try {
    return await withDeadline<SourceResult<Data>>(SOURCE_TIMEOUT_MS, async signal => {
      const response = await fetcher(url, { signal, headers: { Accept: "application/json" }, redirect: "error" });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return { status: response.status === 404 ? "no_data" : "error", data: null };
      }
      return parse(await readJson(response, MAX_SOURCE_BYTES, signal));
    });
  } catch (error) {
    return { status: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "error", data: null };
  }
}

function maximumTax(first: number | null | undefined, second: number | null | undefined): number | null {
  if (first == null && second == null) return null;
  return Number(Math.max(first ?? 0, second ?? 0).toFixed(2));
}

export async function checkTokenRisk(address: string, fetcher: typeof fetch = fetch): Promise<RiskResult> {
  const token = address.toLowerCase();
  const goPlusUrl = new URL(`https://api.gopluslabs.io/api/v1/token_security/${BASE_CHAIN_ID}`);
  goPlusUrl.searchParams.set("contract_addresses", token);
  const honeypotUrl = new URL("https://api.honeypot.is/v2/IsHoneypot");
  honeypotUrl.searchParams.set("address", token);
  honeypotUrl.searchParams.set("chainID", String(BASE_CHAIN_ID));
  const dexUrl = new URL(`https://api.dexscreener.com/token-pairs/v1/base/${encodeURIComponent(token)}`);

  const [goPlus, honeypot, dexScreener] = await Promise.all([
    readSource(fetcher, goPlusUrl, payload => parseGoPlus(payload, token)),
    readSource(fetcher, honeypotUrl, payload => parseHoneypot(payload, token)),
    readSource(fetcher, dexUrl, payload => parseDexScreener(payload, token)),
  ]);

  const sources_status = {
    goplus: goPlus.status,
    honeypot_is: honeypot.status,
    dexscreener: dexScreener.status,
  };
  const red_flags: string[] = [];
  let score = 0;
  const addRisk = (flag: string, points: number) => {
    red_flags.push(flag);
    score += points;
  };

  const honeypotSignals = [goPlus.data?.honeypot, honeypot.data?.honeypot];
  const is_honeypot = honeypotSignals.includes(true) ? true : honeypotSignals.includes(false) ? false : null;
  if (is_honeypot) addRisk("HONEYPOT_DETECTED", 100);
  if (honeypotSignals.includes(true) && honeypotSignals.includes(false)) red_flags.push("HONEYPOT_SOURCES_DISAGREE");
  if (is_honeypot === null) red_flags.push("HONEYPOT_STATUS_UNKNOWN");

  for (const rule of contractRiskRules) {
    if (goPlusBoolean(goPlus.data?.contract[rule.field]) === rule.value) addRisk(rule.flag, rule.points);
  }
  const honeypotRiskLevel = honeypot.data?.riskLevel ?? 0;
  if (!is_honeypot && honeypotRiskLevel >= 60) {
    const points = honeypotRiskLevel >= 90 ? 70 : honeypotRiskLevel >= 80 ? 40 : 25;
    addRisk("HONEYPOT_IS_HIGH_RISK_RATING", points);
  } else if (honeypotRiskLevel >= 20 && honeypotRiskLevel < 60) {
    addRisk("HONEYPOT_IS_MEDIUM_RISK_RATING", 25);
  }

  const buy_tax = maximumTax(goPlus.data?.buyTax, honeypot.data?.buyTax);
  const sell_tax = maximumTax(goPlus.data?.sellTax, honeypot.data?.sellTax);
  for (const [kind, tax] of [["BUY", buy_tax], ["SELL", sell_tax]] as const) {
    if (tax === null) red_flags.push(`${kind}_TAX_UNKNOWN`);
    else if (tax >= 90) addRisk(`EXTREME_${kind}_TAX`, 70);
    else if (tax >= 25) addRisk(`HIGH_${kind}_TAX`, 35);
    else if (tax >= 10) addRisk(`ELEVATED_${kind}_TAX`, 25);
  }

  const liquidity_usd = dexScreener.data;
  if (liquidity_usd === null) red_flags.push("LIQUIDITY_UNKNOWN");
  else if (liquidity_usd === 0) addRisk("NO_INDEXED_LIQUIDITY", 50);
  else if (liquidity_usd < 1_000) addRisk("VERY_LOW_LIQUIDITY", 45);
  else if (liquidity_usd < 10_000) addRisk("LOW_LIQUIDITY", 25);

  if (Object.values(sources_status).some(status => status !== "ok")) {
    red_flags.push("SOURCE_DATA_INCOMPLETE");
    score = Math.max(score, CAUTION_SCORE);
  }

  const risk_score = Math.min(score, 100);
  const verdict = risk_score >= DANGER_SCORE ? "DANGER" : risk_score >= CAUTION_SCORE ? "CAUTION" : "SAFE";
  return {
    verdict,
    risk_score,
    red_flags,
    liquidity_usd: liquidity_usd === null ? null : Number(liquidity_usd.toFixed(2)),
    is_honeypot,
    buy_tax,
    sell_tax,
    sources_status,
  };
}
