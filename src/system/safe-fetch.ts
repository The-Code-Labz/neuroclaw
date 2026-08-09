/**
 * SSRF-resistant fetch wrapper for unauthenticated URL ingestion.
 *
 * Step 5a: D1 scheme allowlist + D2 resolve-and-validate + D3 manual redirect loop.
 * Step 5b: D4 undici connect-time IP pinning, closing the DNS-rebinding TOCTOU
 *          between validate-time resolution and fetch-time re-resolution.
 */
import dns from 'node:dns';
import { isIP } from 'node:net';
import { Agent, buildConnector } from 'undici';

export const SAFE_FETCH_GENERIC_ERROR = 'url rejected: host not permitted';

const SSRF_GUARD_ENABLED = process.env.NOTEBOOK_URL_SSRF_GUARD !== 'false';
const MAX_REDIRECTS = (() => {
  const raw = process.env.NOTEBOOK_URL_MAX_REDIRECTS;
  if (raw === undefined || raw === '') return 3;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
})();

export class SafeFetchError extends Error {
  constructor(message: string = SAFE_FETCH_GENERIC_ERROR) {
    super(message);
    this.name = 'SafeFetchError';
  }
}

function parseIPv4(ip: string): number | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return null;
  if (parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return null;
  return (parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3];
}

function ipv4NumberToString(addr: number): string {
  return `${(addr >>> 24) & 0xff}.${(addr >>> 16) & 0xff}.${(addr >>> 8) & 0xff}.${addr & 0xff}`;
}

function isIPv4Blocked(ip: string): boolean {
  const addr = parseIPv4(ip);
  // Fail CLOSED: an address we cannot positively parse is treated as blocked.
  if (addr === null) return true;
  const u = addr >>> 0;

  // [network address, mask]
  const blocks: Array<[number, number]> = [
    [0x00000000, 0xff000000], // 0.0.0.0/8
    [0x0a000000, 0xff000000], // 10.0.0.0/8
    [0x64400000, 0xffc00000], // 100.64.0.0/10 (CGNAT / NetBird mesh)
    [0x7f000000, 0xff000000], // 127.0.0.0/8
    [0xa9fe0000, 0xffff0000], // 169.254.0.0/16
    [0xac100000, 0xfff00000], // 172.16.0.0/12
    [0xc0000000, 0xffffff00], // 192.0.0.0/24
    [0xc0586300, 0xffffff00], // 192.88.99.0/24 (6to4 relay anycast)
    [0xc0a80000, 0xffff0000], // 192.168.0.0/16
    [0xc6120000, 0xfffe0000], // 198.18.0.0/15
    [0xe0000000, 0xf0000000], // 224.0.0.0/4 (multicast)
    [0xf0000000, 0xf0000000], // 240.0.0.0/4 (reserved / future use)
  ];

  for (const [network, mask] of blocks) {
    if (((u & mask) >>> 0) === (network >>> 0)) return true;
  }
  return false;
}

function parseIPv6(ip: string): bigint | null {
  const lower = ip.toLowerCase();

  // IPv4-mapped: ::ffff:127.0.0.1
  if (lower.startsWith('::ffff:')) {
    const v4 = lower.slice(7);
    if (isIP(v4) === 4) {
      const parsed = parseIPv4(v4);
      if (parsed === null) return null;
      return BigInt(parsed >>> 0) | (0xffffn << 32n);
    }
  }

  // IPv4-compatible (deprecated): ::127.0.0.1
  if (lower.startsWith('::') && lower.includes('.')) {
    const v4 = lower.slice(2);
    if (isIP(v4) === 4) {
      const parsed = parseIPv4(v4);
      if (parsed === null) return null;
      return BigInt(parsed >>> 0);
    }
  }

  // Expand :: contraction
  let expanded = lower;
  if (expanded.includes('::')) {
    if ((expanded.match(/::/g) ?? []).length > 1) return null;
    const [left, right] = expanded.split('::');
    const leftParts = left ? left.split(':') : [];
    const rightParts = right ? right.split(':') : [];
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 0) return null;
    expanded = [...leftParts, ...Array(missing).fill('0'), ...rightParts].join(':');
  }

  const parts = expanded.split(':');
  if (parts.length !== 8) return null;
  let result = 0n;
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    result = (result << 16n) | BigInt(parseInt(part, 16));
  }
  return result;
}

function isIPv6Blocked(ip: string): boolean {
  const addr = parseIPv6(ip);
  // Fail CLOSED: an address we cannot positively parse is treated as blocked.
  // (isIP() accepts a zone id like `fe80::1%eth0`, which parseIPv6 rejects —
  //  returning "not blocked" there let link-local escape the fe80::/10 check.)
  if (addr === null) return true;

  if (addr === 0n) return true; // ::
  if (addr === 1n) return true; // ::1
  // fc00::/7
  if ((addr & (0xfe00n << 112n)) === (0xfc00n << 112n)) return true;
  // fe80::/10
  if ((addr & (0xffc0n << 112n)) === (0xfe80n << 112n)) return true;

  // IPv4-mapped / IPv4-compatible: check the embedded IPv4 address
  const high96 = addr >> 32n;
  if (high96 === 0xffffn || high96 === 0n) {
    const v4 = Number(addr & 0xffffffffn);
    if (isIPv4Blocked(ipv4NumberToString(v4))) return true;
  }

  // NAT64 (64:ff9b::/96) — embeds IPv4 in the low 32 bits. On a DNS64/NAT64
  // network these decode to loopback / RFC1918.
  if (high96 === 0x0064ff9b0000000000000000n) {
    const v4 = Number(addr & 0xffffffffn);
    if (isIPv4Blocked(ipv4NumberToString(v4))) return true;
  }

  // 6to4 (2002::/16) — embeds IPv4 in bits 16..48.
  if (addr >> 112n === 0x2002n) {
    const v4 = Number((addr >> 80n) & 0xffffffffn);
    if (isIPv4Blocked(ipv4NumberToString(v4))) return true;
  }

  return false;
}

/**
 * Single fail-closed gate for every address we might connect to.
 *
 * Anything not positively recognised as a permitted IPv4/IPv6 address is
 * BLOCKED. On an unauthenticated ingest path, "unrecognised => allow" is the
 * wrong default.
 */
function isAddressBlocked(address: string): boolean {
  // Zone ids (`fe80::1%eth0`) are accepted by isIP() but are scoped addresses
  // we never want to reach. Reject outright rather than try to parse them.
  if (address.includes('%')) return true;

  const version = isIP(address);
  if (version === 4) return isIPv4Blocked(address);
  if (version === 6) return isIPv6Blocked(address);
  return true; // not an IP at all
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

/**
 * D4 — DNS-rebinding defence.
 *
 * validateUrl() resolves a hostname and checks every returned address, but Node's
 * fetch() then re-resolves independently. An attacker controlling a low-TTL record
 * can answer public at validate-time and loopback at connect-time. We close that
 * window by pinning the connection to an address that already passed validation.
 *
 * Invariant: we only ever *connect* to an address that passed isIPv4Blocked /
 * isIPv6Blocked. The registry is written immediately before each fetch, so a
 * concurrent overwrite can only ever substitute another validated address for the
 * same hostname — never an unvalidated one.
 */
const pinRegistry = new Map<string, string>();

const baseConnector = buildConnector({});

const pinningAgent = new Agent({
  connect: (opts: Parameters<typeof baseConnector>[0], cb: Parameters<typeof baseConnector>[1]) => {
    const host = stripBrackets(String(opts.hostname ?? ''));
    const pinned = pinRegistry.get(host);
    // Fail CLOSED. Today this is unreachable (the dispatcher is only attached
    // when a pin exists), but pinningAgent is module-global — the day anyone
    // reuses it, falling through to ordinary DNS would silently void the guard.
    if (!pinned) return cb(new SafeFetchError(), null);
    // Connect to the validated IP, but keep SNI/cert validation on the real
    // hostname — otherwise every https ingest breaks on certificate mismatch.
    return baseConnector({ ...opts, hostname: pinned, servername: opts.servername || host }, cb);
  },
});

/**
 * Validate a URL for SSRF safety.
 *
 * @returns the address to pin the connection to, or null when the host is
 *          already an IP literal (nothing to rebind).
 */
async function validateUrl(url: URL): Promise<string | null> {
  // D1: scheme allowlist
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeFetchError();
  }

  // D2: resolve and validate all addresses
  const host = stripBrackets(url.hostname);

  if (isIP(host) !== 0) {
    // Literal IP: nothing to rebind, so no pin is needed.
    if (isAddressBlocked(host)) throw new SafeFetchError();
    return null;
  }

  // Hostname: DNS lookup and validate every returned address
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new SafeFetchError();
  }

  if (records.length === 0) throw new SafeFetchError();

  for (const { address } of records) {
    if (isAddressBlocked(address)) throw new SafeFetchError();
  }

  // Every address passed — pin to the first one.
  return records[0].address;
}

/** Headers that must never survive a cross-origin redirect. */
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

/**
 * Return a copy of `init` with credential-bearing headers removed. Handles the
 * three shapes `HeadersInit` can take (Headers, array of pairs, plain object).
 */
function stripCredentialHeaders(init: RequestInit | undefined): RequestInit | undefined {
  if (!init?.headers) return init;
  const out = new Headers(init.headers as HeadersInit);
  for (const name of CREDENTIAL_HEADERS) out.delete(name);
  return { ...init, headers: out };
}

/**
 * Read a response body with a hard byte ceiling, aborting as soon as the cap is
 * exceeded. `res.arrayBuffer()` buffers the entire body into memory *before* any
 * length check can run, so a declared-small / actually-huge response is an
 * unauthenticated memory-exhaustion sink. Streaming is the only way to bound it.
 *
 * @returns the body, or `null` if it exceeded `maxBytes`.
 */
export async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const reader = res.body?.getReader();
  // No stream (e.g. an empty or already-consumed body) — fall back, but still
  // enforce the ceiling on the materialised buffer.
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > maxBytes ? null : buf;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* best-effort */ }
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* best-effort */ }
  }
  return Buffer.concat(chunks, total);
}

async function safeFetchRecursive(
  url: URL,
  init: RequestInit | undefined,
  remainingRedirects: number,
): Promise<Response> {
  // D4: a fresh pin is taken on every hop — never reused across redirects.
  const pinned = await validateUrl(url);
  if (pinned) pinRegistry.set(stripBrackets(url.hostname), pinned);

  const res = await fetch(url.toString(), {
    ...init,
    redirect: 'manual',
    ...(pinned ? { dispatcher: pinningAgent } : {}),
  } as RequestInit);

  if (isRedirectStatus(res.status)) {
    if (remainingRedirects <= 0) throw new SafeFetchError();

    const location = res.headers.get('location');
    if (!location) throw new SafeFetchError();

    // Release the socket for the hop we are abandoning.
    try {
      await res.body?.cancel();
    } catch {
      /* best-effort */
    }

    // A malformed Location must surface as our generic error, not a raw
    // TypeError that echoes the attacker-controlled URL back to the caller.
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, url.toString());
    } catch {
      throw new SafeFetchError();
    }
    // Credentials must not follow a redirect to a different origin. Without
    // this, an attacker-controlled 302 turns any authenticated request into a
    // credential-exfiltration primitive against a host of their choosing.
    const nextInit = nextUrl.origin === url.origin ? init : stripCredentialHeaders(init);
    return safeFetchRecursive(nextUrl, nextInit, remainingRedirects - 1);
  }

  return res;
}

/**
 * Fetch a URL with SSRF protections applied.
 *
 * @throws {SafeFetchError} when the URL (or any redirect hop) targets a blocked host.
 */
export async function safeFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  if (!SSRF_GUARD_ENABLED) {
    return fetch(url, init);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Includes IPv6 zone-id literals (`http://[fe80::1%25eth0]/`), which the
    // URL parser rejects outright. Normalise to the generic error.
    throw new SafeFetchError();
  }
  return safeFetchRecursive(parsed, init, MAX_REDIRECTS);
}
