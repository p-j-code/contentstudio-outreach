/**
 * Shared SSRF guard helpers for all outbound HTTP fetchers in the enrichment layer.
 *
 * Both web-research-provider and channel-validator import from here so the guard
 * logic lives in exactly one place with zero copy-paste divergence.
 */

import { lookup as nodeDnsLookup, resolveMx as nodeResolveMx } from 'node:dns/promises';
import { createLogger } from '../utils/logger.js';

const log = createLogger('enrichment:url-guard');

/**
 * Returns true if the hostname should be blocked from outbound HTTP fetch.
 * Covers: loopback, RFC1918, CGNAT, link-local/IMDS, IPv4-mapped IPv6 (::ffff:),
 * IPv6 ULA + link-local, and common internal TLD suffixes.
 *
 * Operates on LITERAL addresses/hostnames only — call checkHostnameSafe() first
 * to resolve and validate public hostnames via DNS before fetching.
 *
 * Threat model layers:
 *   1. isBlockedHost — blocks literal private IPs and internal TLDs (synchronous)
 *   2. checkHostnameSafe — resolves public hostnames, rejects if any A-record is private
 *   3. redirect:'manual' on all fetches — blocks HTTP redirect chains to private targets
 *      (e.g., a 301 → http://192.168.1.1/). Does NOT mitigate direct A-record SSRF —
 *      that is layer 2's job.
 */
export function isBlockedHost(hostname: string): boolean {
  // Strip IPv6 brackets: [::1] → ::1
  const h = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1).toLowerCase()
    : hostname.toLowerCase();

  // ---- Blocked hostnames ----
  if (h === 'localhost') return true;
  if (h.endsWith('.localhost')) return true;
  if (h.endsWith('.local')) return true;       // mDNS / LAN hostnames
  if (h.endsWith('.internal')) return true;    // common internal TLD
  if (h.endsWith('.corp')) return true;        // common internal TLD

  // ---- IPv6 ----
  if (h === '::1') return true;                                // loopback
  if (h === '0:0:0:0:0:0:0:1') return true;                   // long-form loopback
  // fe80::/10 — link-local (fe80:: through febf::)
  // First two hex digits are 'fe', next digit is 8,9,a,b (bits 8-9 are '10')
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  // fc00::/7 — Unique Local (covers fc00:: through fdff::)
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;

  // IPv4-mapped IPv6: ::ffff:<dotted-decimal> e.g. ::ffff:127.0.0.1
  // or ::ffff:<hex16>:<hex16> e.g. ::ffff:7f00:1
  // Node's WHATWG URL parser emits the compressed form; handle both.
  const mappedMixed = h.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mappedMixed) {
    // Recurse with the IPv4 portion — reuses all existing IPv4 range checks.
    return isBlockedHost(mappedMixed[1]!);
  }
  const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    const ipv4 = `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    return isBlockedHost(ipv4);
  }

  // ---- IPv4: parse as dotted-decimal if it matches the pattern ----
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const aStr = ipv4Match[1]!, bStr = ipv4Match[2]!, cStr = ipv4Match[3]!, dStr = ipv4Match[4]!;
    const a = Number(aStr), b = Number(bStr), c = Number(cStr), d = Number(dStr);

    // Validate each octet is 0-255 (reject padding like 010, 0300)
    if (a > 255 || b > 255 || c > 255 || d > 255) return true; // malformed → block
    // Any octet with leading zero is ambiguous (octal in some parsers) → block
    if (aStr.length > 1 && aStr.startsWith('0')) return true;
    if (bStr.length > 1 && bStr.startsWith('0')) return true;
    if (cStr.length > 1 && cStr.startsWith('0')) return true;
    if (dStr.length > 1 && dStr.startsWith('0')) return true;

    if (a === 0) return true;                             // 0.0.0.0/8
    if (a === 10) return true;                            // 10.0.0.0/8 (RFC1918)
    if (a === 127) return true;                           // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true;              // 169.254.0.0/16 (IMDS + link-local)
    if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 168) return true;              // 192.168.0.0/16 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 (CGNAT / shared address)
    if (a === 198 && b === 18) return true;               // 198.18.0.0/15 (benchmarking — treated as internal)
    if (a === 198 && b === 19) return true;               // 198.18.0.0/15 continued
    if (a === 192 && b === 0 && c === 0) return true;    // 192.0.0.0/24 (IETF protocol)
    if (a === 192 && b === 0 && c === 2) return true;    // 192.0.2.0/24 (TEST-NET-1)
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true;  // 203.0.113.0/24 (TEST-NET-3)
    if (a === 240) return true;                           // 240.0.0.0/4 (reserved)
    if (a === 255 && b === 255 && c === 255 && d === 255) return true; // broadcast
  }

  return false;
}

export function normalizeUrl(raw: string): string | null {
  if (!raw || typeof raw !== 'string') return null;

  // Detect explicit scheme before applying the https:// prefix.
  // Without this, 'file:///etc/passwd' would get prefixed to 'https://file:///...'
  // and trick the URL parser into reporting scheme as 'https'.
  const colonSlashSlash = raw.indexOf('://');
  if (colonSlashSlash !== -1) {
    const scheme = raw.slice(0, colonSlashSlash).toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      log.warn({ url: raw, protocol: `${scheme}:` }, 'SSRF guard: blocked non-http(s) scheme');
      return null;
    }
  }

  try {
    const u = new URL(raw.startsWith('http') ? raw : `https://${raw}`);

    // Only permit http and https (belt-and-suspenders after the pre-check above)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      log.warn({ url: raw, protocol: u.protocol }, 'SSRF guard: blocked non-http(s) scheme');
      return null;
    }

    // Block private/internal/loopback hosts
    if (isBlockedHost(u.hostname)) {
      log.warn({ url: raw, hostname: u.hostname }, 'SSRF guard: blocked private/internal host');
      return null;
    }

    // Sanity: hostname must be non-empty and not just a dot
    if (!u.hostname || u.hostname === '.') return null;

    return u.origin + u.pathname.replace(/\/$/, '');
  } catch {
    return null;
  }
}

type LookupResult = Array<{ address: string; family: number }>;

// Test seam: injectable DNS resolver so unit tests don't hit the real DNS stack.
let _dnsLookup: (hostname: string) => Promise<LookupResult> =
  (h) => nodeDnsLookup(h, { all: true }) as Promise<LookupResult>;

export function __setDnsLookup(fn: (hostname: string) => Promise<LookupResult>): void {
  _dnsLookup = fn;
}

/**
 * Resolves hostname → all IPs, checks every resolved address against the blocklist.
 * Returns true if the hostname is safe to fetch (all resolved IPs are public).
 * Returns false if any resolved IP is private/loopback/internal, or if DNS fails.
 *
 * Catches the primary SSRF vector: a public hostname whose A-record points at a
 * private IP. redirect:'manual' (used by all callers) covers the secondary vector
 * (HTTP redirect to private target). Together they block the overwhelming majority
 * of SSRF attempts on this deployment.
 *
 * Known gap: sub-millisecond DNS rebind between this check and TCP connect. Closing
 * this fully requires connection pinning (undici Dispatcher or custom Agent), which
 * is deferred — the server deployment context makes this attack impractical in practice.
 */
export async function checkHostnameSafe(hostname: string): Promise<boolean> {
  try {
    const addrs = await _dnsLookup(hostname);
    if (!addrs || addrs.length === 0) {
      log.warn({ hostname }, 'SSRF guard: DNS returned no addresses — refusing fetch');
      return false;
    }
    for (const { address } of addrs) {
      if (isBlockedHost(address)) {
        log.warn(
          { hostname, resolved_to: address },
          'SSRF guard: blocked — hostname resolves to private/loopback/internal IP',
        );
        return false;
      }
    }
    return true;
  } catch (err) {
    log.warn(
      { hostname, err: (err as Error).message },
      'SSRF guard: DNS resolution failed — refusing fetch',
    );
    return false;
  }
}

// Test seams — exported so tests/unit/ssrf-guard.test.mjs can import them from a stable location.
export function __isBlockedHost(hostname: string): boolean { return isBlockedHost(hostname); }
export function __normalizeUrl(raw: string): string | null { return normalizeUrl(raw); }
// checkHostnameSafe and __setDnsLookup are exported directly above.

type MxLookupResult = Array<{ exchange: string; priority: number }>;

// Test seam: injectable MX resolver, mirrors __setDnsLookup above.
let _mxLookup: (hostname: string) => Promise<MxLookupResult> =
  (h) => nodeResolveMx(h);

export function __setMxLookup(fn: (hostname: string) => Promise<MxLookupResult>): void {
  _mxLookup = fn;
}

/**
 * True if `domain` has at least one resolvable MX record. Used as a light
 * sanity check before persisting a website-sourced email address (
 *): a domain with no MX record can't receive mail at all, so a
 * "found" address is almost certainly a false positive (tracking pixel,
 * decorative markup, wrong domain) rather than a real contact channel.
 */
export async function hasMxRecord(domain: string): Promise<boolean> {
  try {
    const records = await _mxLookup(domain);
    return Array.isArray(records) && records.length > 0;
  } catch (err) {
    log.warn({ domain, err: (err as Error).message }, 'MX lookup failed — treating as no record');
    return false;
  }
}
