import ipaddr from "ipaddr.js";
import { readJson, readText, withDeadline } from "./http";

type Provider = "firecrawl" | "scrapingbee";
type ScraperConfig = { provider: Provider; key: string };
export type ScraperEnv = { SCRAPER_PROVIDER?: string; SCRAPER_API_KEY?: string };

export function getScraperConfig(env: ScraperEnv): ScraperConfig | null {
  const provider = (env.SCRAPER_PROVIDER ?? "firecrawl").trim().toLowerCase();
  const key = env.SCRAPER_API_KEY?.trim();
  if (!key || !/^[\x21-\x7e]+$/.test(key) || (provider !== "firecrawl" && provider !== "scrapingbee")) return null;
  return { provider, key };
}

function publicHostname(host: string) {
  return host.length <= 253 && host.includes(".") &&
    host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) &&
    !ipaddr.isValid(host) &&
    !/(^|\.)(localhost|local|internal|lan|intranet|localdomain|home|corp|test|invalid|onion|arpa|example|metadata\.google\.internal)$/i.test(host);
}

// The Worker never fetches this URL. Only the validated, canonical URL may be
// supplied as data to one of the two fixed provider APIs below.
export function parseTarget(input: unknown): URL | null {
  if (typeof input !== "string" || input.length > 2048 || /[\x00-\x20\x7f\\#]/.test(input) ||
      !/^https?:\/\/[^/@?#\\]+(?:[/?]|$)/i.test(input)) return null;
  try {
    const url = new URL(input);
    if (url.username || url.password || url.port || url.href.length > 2048 ||
        !publicHostname(url.hostname) || /\.(pdf|docx?|pptx?|xlsx?|zip)$/i.test(url.pathname)) return null;
    return url;
  } catch {
    return null;
  }
}

interface DnsReply { Status?: number; Answer?: { type: number; data: string }[] }

export async function resolvesPublicly(host: string) {
  return withDeadline(4_000, async signal => {
    const results = await Promise.all(["A", "AAAA"].map(async type => {
      const resolver = new URL("https://cloudflare-dns.com/dns-query");
      resolver.search = new URLSearchParams({ name: host, type }).toString();
      const response = await fetch(resolver, {
        signal, redirect: "error", headers: { Accept: "application/dns-json" },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error("DNS unavailable");
      }
      const dns = await readJson(response, 32_768, signal) as DnsReply;
      if (dns?.Status !== 0) throw new Error("DNS lookup failed");
      return dns.Answer ?? [];
    }));
    let found = false;
    for (const answer of results.flat()) {
      if (answer.type === 5 && !publicHostname(answer.data.replace(/\.$/, ""))) return false;
      if (answer.type !== 1 && answer.type !== 28) continue;
      const ip = ipaddr.parse(answer.data);
      if (ip.range() !== "unicast" || (ip.kind() === "ipv6" && (ip.toByteArray()[0] & 0xe0) !== 0x20)) return false;
      found = true;
    }
    return found;
  });
}

const MAX_BYTES = 2 * 1024 * 1024;
const PROVIDER_TIMEOUT_MS = 20_000;
interface FirecrawlResult {
  success?: boolean;
  data?: { markdown?: string; metadata?: { title?: string; url?: string; sourceURL?: string; statusCode?: number } };
}

async function render(target: URL, { provider, key }: ScraperConfig, signal: AbortSignal) {
  const headers = new Headers({ Authorization: "Bearer " + key });
  const options: RequestInit = { signal, headers, redirect: "error" };
  let endpoint: URL;
  if (provider === "firecrawl") {
    endpoint = new URL("https://api.firecrawl.dev/v2/scrape");
    options.method = "POST";
    headers.set("Content-Type", "application/json");
    options.body = JSON.stringify({
      url: target.href, formats: ["markdown"], onlyMainContent: true, parsers: [], timeout: PROVIDER_TIMEOUT_MS,
    });
  } else {
    endpoint = new URL("https://app.scrapingbee.com/api/v1");
    options.method = "GET";
    endpoint.search = new URLSearchParams({
      url: target.href, render_js: "true", return_page_markdown: "true",
      transparent_status_code: "true", timeout: String(PROVIDER_TIMEOUT_MS),
    }).toString();
  }
  const response = await fetch(endpoint, options);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Provider request failed");
  }
  if (provider === "scrapingbee") {
    return {
      markdown: await readText(response, MAX_BYTES, signal),
      resolved: response.headers.get("Spb-resolved-url"), title: null,
    };
  }
  const result = await readJson(response, MAX_BYTES, signal) as FirecrawlResult;
  const meta = result?.data?.metadata;
  if (result?.success !== true || (meta?.statusCode != null &&
      (!Number.isInteger(meta.statusCode) || meta.statusCode < 200 || meta.statusCode >= 300))) {
    throw new Error("Provider returned an unsuccessful page");
  }
  return { markdown: result.data?.markdown, resolved: meta?.url ?? meta?.sourceURL, title: meta?.title };
}

export async function scrapeMarkdown(target: URL, config: ScraperConfig) {
  const page = await withDeadline(25_000, signal => render(target, config, signal));
  const resolved = parseTarget(page.resolved ?? target.href);
  if (!resolved || (resolved.hostname !== target.hostname && !await resolvesPublicly(resolved.hostname))) {
    throw new Error("Invalid destination");
  }
  if (typeof page.markdown !== "string" || !page.markdown.trim()) throw new Error("Empty page");
  const markdown = page.markdown.replace(/\r\n?/g, "\n").trim();
  const title = typeof page.title === "string" ? page.title.trim().slice(0, 500) : null;
  // Never forward provider diagnostics, headers or unfiltered metadata.
  const metadata = { provider: config.provider, url: target.href, resolved_url: resolved.href, title };
  if (markdown.includes(config.key) || JSON.stringify(metadata).includes(config.key)) throw new Error("Unsafe output");
  return { markdown, metadata };
}
