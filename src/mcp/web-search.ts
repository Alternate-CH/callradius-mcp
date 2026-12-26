import { guardedFetch } from "./net-guard.js";
import { VERSION } from "../version.js";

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

// Entities are written as code points / escapes on purpose, so no tool can silently
// "decode" this source file again (the previous version had no-op replacements).
const NAMED_ENTITIES: Record<string, string> = {
  amp: "\u0026",
  lt: "\u003c",
  gt: "\u003e",
  quot: "\u0022",
  apos: "\u0027",
  nbsp: " ",
};

function fromCodePointSafe(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "";
  return String.fromCodePoint(n);
}

/** Decode HTML entities in a single pass (no double decoding). */
export function decodeEntities(text: string): string {
  return text.replace(/\u0026(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) return fromCodePointSafe(parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return fromCodePointSafe(parseInt(body.slice(1), 10));
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function decodeHtml(text: string): string {
  return decodeEntities(text.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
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
    { headers: { "User-Agent": `callradius-mcp/${VERSION}`, Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8_000) }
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
  // Operator-configured endpoint (may legitimately be localhost); still require http(s).
  const base = new URL(searxUrl);
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("SEARXNG_URL must be an http(s) URL.");
  }
  const res = await fetch(`${base.origin}${base.pathname.replace(/\/$/, "")}/search?q=${encodeURIComponent(query)}&format=json`, {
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
  limitArg = 5,
  engine: SearchEngine = (process.env.SEARCH_ENGINE as SearchEngine) ?? "auto"
): Promise<WebSearchResult[]> {
  const limit = Math.min(20, Math.max(1, Math.trunc(limitArg)));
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

const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml\+xml|.*\+json|.*\+xml))/i;

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

/** SSRF-guarded page fetch. Output is untrusted: the MCP layer wraps it with a warning marker. */
export async function fetchWebPage(url: string, maxChars = 4000): Promise<string> {
  const res = await guardedFetch(url, {
    maxBytes: 1_048_576,
    timeoutMs: 10_000,
    maxRedirects: 4,
    headers: { "User-Agent": `callradius-mcp/${VERSION}`, Accept: BROWSER_HEADERS.Accept },
  });

  if (res.contentType && !TEXT_TYPES.test(res.contentType)) {
    throw new Error(`Unsupported content type: ${res.contentType.split(";")[0]}`);
  }

  const raw = res.body.toString("utf8");
  const looksHtml = /html/i.test(res.contentType) || /<html|<body|<!doctype/i.test(raw.slice(0, 1000));
  const text = looksHtml ? htmlToText(raw) : raw.replace(/\s+/g, " ").trim();

  return text.length > maxChars ? `${text.slice(0, maxChars)}\n\n[Truncated at ${maxChars} chars]` : text;
}
