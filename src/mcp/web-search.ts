import dns from "node:dns";
import { lookup } from "node:dns/promises";
import net from "node:net";

dns.setDefaultResultOrder("ipv4first");

export type SearchEngine = "auto" | "github" | "wikipedia" | "duckduckgo" | "searxng";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

function decodeHtml(text: string): string {
  return text
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">")
    .replace(/"/g, '"')
    .replace(/'/g, "'")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractDdgUrl(rawHref: string): string {
  try {
    const parsed = new URL(rawHref, "https://duckduckgo.com");
    return parsed.searchParams.get("uddg") ?? rawHref;
  } catch {
    return rawHref;
  }
}

async function searchGitHub(query: string, limit: number): Promise<WebSearchResult[]> {
  const res = await fetch(
    `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${limit}`,
    { headers: { "User-Agent": "callradius-mcp/0.1", Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8_000) }
  );
  if (!res.ok) throw new Error(`GitHub search failed: ${res.status}`);
  const data = (await res.json()) as {
    items?: Array<{ full_name: string; html_url: string; description: string | null; stargazers_count: number }>;
  };
  return (data.items ?? []).slice(0, limit).map((repo) => ({
    title: `[GitHub] ${repo.full_name} (★ ${repo.stargazers_count})`,
    url: repo.html_url,
    snippet: repo.description ?? "No description",
  }));
}

async function searchWikipedia(query: string, limit: number): Promise<WebSearchResult[]> {
  const res = await fetch(
    `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${limit}&format=json`,
    { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(8_000) }
  );
  if (!res.ok) throw new Error(`Wikipedia search failed: ${res.status}`);
  const data = (await res.json()) as {
    query?: { search?: Array<{ title: string; snippet: string; pageid: number }> };
  };
  return (data.query?.search ?? []).slice(0, limit).map((item) => ({
    title: `[Wikipedia] ${item.title}`,
    url: `https://en.wikipedia.org/?curid=${item.pageid}`,
    snippet: decodeHtml(item.snippet),
  }));
}

async function searchDuckDuckGo(query: string, limit: number): Promise<WebSearchResult[]> {
  const res = await fetch("https://lite.duckduckgo.com/lite/", {
    method: "POST",
    headers: { ...BROWSER_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
    body: `q=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`DuckDuckGo failed: ${res.status}`);
  const html = await res.text();
  const linkRegex = /<a[^>]*class=['"]result-link['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/g;
  const snippetRegex = /<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g;

  const links: Array<{ url: string; title: string }> = [];
  for (const m of html.matchAll(linkRegex)) {
    if (m[1] && m[2]) links.push({ url: extractDdgUrl(m[1]), title: decodeHtml(m[2]) });
  }
  const snippets: string[] = [];
  for (const m of html.matchAll(snippetRegex)) {
    if (m[1]) snippets.push(decodeHtml(m[1]));
  }
  return links.slice(0, limit).map((item, i) => ({
    title: item.title,
    url: item.url,
    snippet: snippets[i] ?? "",
  }));
}

async function searchSearxng(query: string, limit: number): Promise<WebSearchResult[]> {
  const searxUrl = process.env.SEARXNG_URL;
  if (!searxUrl) throw new Error("SEARXNG_URL environment variable is not set.");
  const res = await fetch(`${searxUrl}/search?q=${encodeURIComponent(query)}&format=json`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`SearXNG failed: ${res.status}`);
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? []).slice(0, limit).map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: r.content ?? "",
  }));
}

export async function searchWeb(
  query: string,
  limit = 5,
  engine: SearchEngine = (process.env.SEARCH_ENGINE as SearchEngine) ?? "auto"
): Promise<WebSearchResult[]> {
  if (engine === "github") return searchGitHub(query, limit);
  if (engine === "wikipedia") return searchWikipedia(query, limit);
  if (engine === "duckduckgo") return searchDuckDuckGo(query, limit);
  if (engine === "searxng") return searchSearxng(query, limit);

  const [gh, wiki] = await Promise.allSettled([
    searchGitHub(query, limit),
    searchWikipedia(query, limit),
  ]);
  const combined: WebSearchResult[] = [
    ...(gh.status === "fulfilled" ? gh.value : []),
    ...(wiki.status === "fulfilled" ? wiki.value : []),
  ];
  if (combined.length === 0) throw new Error("All search providers returned no results.");
  return combined.slice(0, limit);
}
function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map(Number);
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const lower = normalized.toLowerCase();
  return (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80:")
  );
}

async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked non-HTTP(S) protocol: ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".local")) {
    throw new Error(`Blocked private/local hostname: ${hostname}`);
  }
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error(`Blocked private/reserved IP: ${hostname}`);
    }
    return parsed;
  }
  const records = await lookup(hostname, { all: true });
  if (records.length === 0 || records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new Error(`Blocked private/reserved DNS target for ${hostname}`);
  }
  return parsed;
}

export async function fetchWebPage(url: string, maxChars = 4000): Promise<string> {
  const MAX_BYTES = 1_048_576;
  let currentUrl = await assertPublicHttpUrl(url);
  let res: Response | undefined;

  for (let hop = 0; hop < 4; hop++) {
    res = await fetch(currentUrl.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: { "User-Agent": "callradius-mcp/0.1" },
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`Redirect (${res.status}) missing Location header`);
      currentUrl = await assertPublicHttpUrl(new URL(location, currentUrl).toString());
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw new Error(`HTTP ${res?.status ?? "error"} fetching ${currentUrl.toString()}`);
  }

  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (contentLength > MAX_BYTES) {
    throw new Error(`Response too large (${contentLength} bytes > ${MAX_BYTES})`);
  }

  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BYTES) {
          await reader.cancel();
          throw new Error(`Response too large (> ${MAX_BYTES} bytes)`);
        }
        chunks.push(value);
      }
    }
  }
  const html = Buffer.concat(chunks).toString("utf8");
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return text.length > maxChars ? `${text.slice(0, maxChars)}\n\n[Truncated at ${maxChars} chars]` : text;
}