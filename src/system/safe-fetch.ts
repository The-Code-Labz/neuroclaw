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

/**
 * Ceiling on how long we WAIT for a DNS resolution (MED-2). Read per-call rather
 * than captured at module load so the value stays tunable at runtime.
 */
function dnsTimeoutMs(): number {
  const raw = process.env.NOTEBOOK_URL_DNS_TIMEOUT;
  if (raw === undefined || raw === '') return 5000;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 5000;
}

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
// Bounded so a caller cannot grow it without limit by ingesting URLs with
// distinct hostnames (MED-1). This is NOT an SSRF bypass surface — every stored
// address already passed validation — but 5c made it reachable from an ingest
// path, which turns unbounded growth into a memory-exhaustion vector.
//
// A bounded map is deliberately chosen over delete-on-completion: deleting would
// race concurrent fetches to the SAME host (A finishes and removes the entry
// while B is still mid-connect), and the connector fails closed on a missing
// pin, so that race would surface as spurious request failures. Eviction can
// only ever fail closed too, but requires PIN_REGISTRY_MAX distinct in-flight
// hosts to trigger rather than two.
const PIN_REGISTRY_MAX = 1024;
const pinRegistry = new Map<string, string>();

/** Test-only introspection for the MED-1 bound. Not used in production paths. */
export function __pinRegistryStats(): { size: number; max: number } {
  return { size: pinRegistry.size, max: PIN_REGISTRY_MAX };
}

/** Insert a pin, evicting the oldest entry once the ceiling is reached (FIFO). */
function setPin(host: string, address: string): void {
  // Re-inserting must refresh recency, otherwise a long-lived host can be
  // evicted while still in flight.
  if (pinRegistry.has(host)) pinRegistry.delete(host);
  pinRegistry.set(host, address);
  while (pinRegistry.size > PIN_REGISTRY_MAX) {
    const oldest = pinRegistry.keys().next();
    if (oldest.done) break;
    pinRegistry.delete(oldest.value);
  }
}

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
/**
 * `dns.promises.lookup()` accepts no AbortSignal, so it sits OUTSIDE the
 * caller's `AbortSignal.timeout` budget (MED-2). A black-holing nameserver
 * stalls getaddrinfo for ~40s per hop, uninterruptibly, which can overrun a
 * 20s ingest budget to minutes.
 *
 * Honest limitation: the underlying getaddrinfo call cannot be cancelled and
 * still occupies its libuv threadpool slot until the OS resolver gives up. This
 * bounds how long we WAIT on it, which is what restores the caller's budget.
 */
async function lookupWithBudget(
  host: string,
  signal?: AbortSignal | null,
): Promise<Array<{ address: string; family: number }>> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const budget = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new SafeFetchError()), dnsTimeoutMs());
    // Deliberately NOT unref'd. During a DNS stall no socket exists yet, so an
    // unref'd timer can be skipped entirely when nothing else holds the loop
    // open — which is exactly the case this budget has to cover. It is always
    // cleared in the finally below, so it can hold the loop for at most
    // DNS_TIMEOUT_MS.
    if (signal) {
      if (signal.aborted) { reject(new SafeFetchError()); return; }
      onAbort = () => reject(new SafeFetchError());
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([dns.promises.lookup(host, { all: true }), budget]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function validateUrl(url: URL, signal?: AbortSignal | null): Promise<string | null> {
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
    records = await lookupWithBudget(host, signal);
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
  // The caller's signal is threaded in so DNS shares the same abort budget.
  const pinned = await validateUrl(url, init?.signal as AbortSignal | undefined);
  if (pinned) setPin(stripBrackets(url.hostname), pinned);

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

/**
 * Fetch remote bytes with the full SSRF + resource-exhaustion guard set applied.
 *
 * Step 6: three sibling ingestion sinks (media-store, archive-store, the OpenArt
 * image-edit reference fetch) each took a caller-supplied URL straight to a bare
 * `fetch()`. They share the same trust boundary as notebook ingestion, so they
 * share one guarded path rather than three hand-rolled copies that can drift.
 *
 * Composition only — this adds no validation of its own; safeFetch() enforces the
 * blocked-range table + connect-time IP pin, readCapped() enforces the ceiling.
 *
 * @throws {SafeFetchError} when the URL (or any redirect hop) targets a blocked host.
 */
export async function fetchRemoteBytes(
  url: string,
  opts: { timeoutMs: number; maxBytes: number; method?: string; label?: string; defaultMime?: string },
): Promise<{ buf: Buffer; mime: string }> {
  const label = opts.label ?? 'remote source';
  const res = await safeFetch(url, {
    method: opts.method ?? 'GET',
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) throw new Error(`fetch ${label} failed: HTTP ${res.status}`);
  // Streaming cap: arrayBuffer() would materialise the whole body before any size
  // check could run, leaving an unbounded memory sink on an unauthenticated path.
  //
  // NOTE (Wing, unit 6 gate): readCapped accumulates chunks then Buffer.concat()s,
  // allocating a SECOND full-size buffer while the first is still live — so peak
  // memory is ~2x maxBytes per concurrent fetch. Size ceilings must be chosen with
  // that doubling (and request concurrency) in mind.
  const buf = await readCapped(res, opts.maxBytes);
  if (buf === null) throw new Error(`${label} too large (limit ${opts.maxBytes} bytes)`);
  // defaultMime matters when the caller has a meaningful fallback: a bare
  // 'application/octet-stream' sentinel is truthy, so it would silently defeat a
  // downstream `mime || 'image/png'` and poison filename/extension derivation.
  const mime = res.headers.get('content-type')?.split(';')[0]?.trim()
    || opts.defaultMime
    || 'application/octet-stream';
  return { buf, mime };
}

/**
 * Bounded integer env reader, shared by the guarded-ingest call sites.
 *
 * Lives here rather than in each store: unit 6 originally shipped two
 * byte-identical private copies, which is the same drift hazard as the duplicate
 * DURABLE_SESSIONS set found in ACL unit 2. One definition, no divergence.
 */
export function parseBoundedEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const v = parseInt(raw, 10);
  if (Number.isNaN(v) || v < min || v > max) return fallback;
  return v;
}
