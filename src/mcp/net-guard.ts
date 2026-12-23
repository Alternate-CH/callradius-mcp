import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";

/**
 * SSRF guard.
 * - Blocks private, loopback, link-local, CGNAT, multicast and reserved ranges (IPv4 + IPv6).
 * - Validates the address inside the socket's own DNS lookup, so the checked IP
 *   is the IP that gets connected to (no second resolution = no DNS rebinding).
 * - Re-validates every redirect hop.
 */

const blocked = new BlockList();

const V4_RANGES: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const V6_RANGES: Array<[string, number]> = [
  ["::", 96],
  ["64:ff9b::", 96], // NAT64 well-known prefix (RFC 6052)
  ["64:ff9b:1::", 48], // NAT64 local-use prefix (RFC 8215)
  ["100::", 64],
  ["2001::", 32], // Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
];

for (const [net, prefix] of V4_RANGES) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of V6_RANGES) blocked.addSubnet(net, prefix, "ipv6");

/** Expand an IPv6 string to 8 16-bit groups (handles "::" and an embedded dotted IPv4 tail). */
function expandIPv6(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail?.[1]) {
    const o = tail[1].split(".").map(Number);
    if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    text = text.slice(0, -tail[1].length) +
      (((o[0]! << 8) | o[1]!).toString(16)) + ":" + (((o[2]! << 8) | o[3]!).toString(16));
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest].map((g) =>
    parseInt(g, 16)
  );
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** If `ip` is an IPv4-mapped IPv6 address (::ffff:a.b.c.d), return the embedded IPv4. */
function mappedIPv4(ip: string): string | null {
  const g = expandIPv6(ip);
  if (!g) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  }
  return null;
}

export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, "ipv4");
  if (family === 6) {
    const embedded = mappedIPv4(ip);
    if (embedded) return blocked.check(embedded, "ipv4");
    if (expandIPv6(ip) === null) return true; // unparseable: fail closed
    return blocked.check(ip, "ipv6");
  }
  return true; // not a valid IP: fail closed
}

export function assertPublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked non-HTTP(S) protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Blocked URL with embedded credentials");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error(`Blocked private/local hostname: ${host}`);
  }
  if (isIP(host) && isBlockedAddress(host)) {
    throw new Error(`Blocked private/reserved IP: ${host}`);
  }
  return parsed;
}

/** DNS lookup used by the socket itself: resolve once, validate, connect to that result. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true }, (err, addresses) => {
    if (err) {
      (callback as (e: NodeJS.ErrnoException | null, a?: unknown, f?: number) => void)(err);
      return;
    }
    const bad = addresses.find((a) => isBlockedAddress(a.address));
    if (addresses.length === 0 || bad) {
      const blockedErr = new Error(
        `Blocked private/reserved DNS target for ${hostname}`
      ) as NodeJS.ErrnoException;
      blockedErr.code = "EBLOCKED";
      (callback as (e: NodeJS.ErrnoException | null) => void)(blockedErr);
      return;
    }
    const cb = callback as (e: null, a: unknown, f?: number) => void;
    if ((options as { all?: boolean }).all) {
      cb(null, addresses);
    } else {
      const first = addresses[0]!;
      cb(null, first.address, first.family);
    }
  });
};

export interface GuardedResponse {
  status: number;
  contentType: string;
  body: Buffer;
  finalUrl: string;
}

export interface GuardedFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function requestOnce(
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      url,
      {
        method: "GET",
        headers,
        lookup: guardedLookup,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
          return;
        }
        const declared = Number(res.headers["content-length"] ?? 0);
        if (declared > maxBytes) {
          res.destroy();
          reject(new Error(`Response too large (${declared} bytes > ${maxBytes})`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error(`Response too large (> ${maxBytes} bytes)`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

export async function guardedFetch(
  rawUrl: string,
  options: GuardedFetchOptions = {}
): Promise<GuardedResponse> {
  const maxBytes = options.maxBytes ?? 1_048_576;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRedirects = options.maxRedirects ?? 4;
  const headers = {
    "User-Agent": "callradius-mcp",
    "Accept-Encoding": "identity",
    ...options.headers,
  };

  const signal = AbortSignal.timeout(timeoutMs);
  let current = assertPublicUrl(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await requestOnce(current, headers, signal, maxBytes);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.location;
      if (!location) throw new Error(`Redirect (${res.status}) missing Location header`);
      current = assertPublicUrl(new URL(location, current).toString());
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status} fetching ${current.toString()}`);
    }
    return {
      status: res.status,
      contentType: String(res.headers["content-type"] ?? ""),
      body: res.body,
      finalUrl: current.toString(),
    };
  }
  throw new Error(`Too many redirects (> ${maxRedirects})`);
}
