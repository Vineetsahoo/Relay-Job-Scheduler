import dns from 'dns';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';
import { NonRetryableError } from '../jobs/handlers';

/**
 * The SSRF guard: a job's target can never be reached at an internal address (spec S2, S3).
 *
 * Two layers. assertUrlAllowed vets the URL before any I/O: http/https only, no
 * userinfo, no `localhost` names, and IP-literal hosts (the WHATWG URL parser has
 * already normalised decimal, octal and hex forms) must classify as public.
 * createGuardedDispatcher vets DNS: its connect.lookup resolves every address,
 * rejects if ANY is blocked, and hands the socket only the first one it checked,
 * so the IP that was validated is the IP that is dialled and a rebind between
 * check and connect cannot happen. Only `unicast` ranges are public, which also
 * covers IPv4-mapped IPv6 via ipaddr.process(). Hosts in allowedHosts (exact,
 * case-insensitive, trailing dot ignored) lift the address checks; allowPrivate lifts
 * them except link-local/metadata. Neither lifts the scheme or userinfo checks. Redirects are re-checked by callers.
 */

export interface GuardOptions {
  allowedHosts: string[];
  allowPrivate: boolean;
}

export class SsrfBlockedError extends NonRetryableError {
  constructor(message: string) {
    super(message, { reason: 'ssrf_blocked' });
    this.name = 'SsrfBlockedError';
  }
}

const cidr = (c: string) => ipaddr.parseCIDR(c);
// Cloud metadata endpoints: 169.254.169.254 (AWS/GCP/Azure IMDS) and the Azure wireserver.
const METADATA_V4 = [cidr('169.254.169.254/32'), cidr('168.63.129.16/32')];
const ZERO_NET_V4 = cidr('0.0.0.0/8');
const IPV4_COMPATIBLE_V6 = cidr('::/96'); // deprecated `::a.b.c.d`, incl. hex forms like ::7f00:1

// ipaddr.js (2.5) parses the dotted form `::1.2.3.4` as IPv4-mapped, so ::/96 must be spotted textually.
const DOTTED_COMPAT = /^::\d{1,3}(\.\d{1,3}){3}$/;

function parseStrict(ip: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  try {
    // Strict forms only: ipaddr would also accept legacy `127.1` / `0x7f.1` spellings.
    if (!ip.includes(':') && !ipaddr.IPv4.isValidFourPartDecimal(ip)) return null;
    return ipaddr.process(ip);
  } catch {
    return null;
  }
}

const inV4 = (a: ipaddr.IPv4, nets: [ipaddr.IPv4 | ipaddr.IPv6, number][]) =>
  nets.some((n) => a.match(n as [ipaddr.IPv4, number]));

export function classifyAddress(ip: string): 'public' | 'blocked' {
  if (DOTTED_COMPAT.test(ip)) return 'blocked';
  const addr = parseStrict(ip);
  if (!addr) return 'blocked'; // unparseable: fail closed
  if (addr.range() !== 'unicast') return 'blocked';
  if (addr.kind() === 'ipv4' && inV4(addr as ipaddr.IPv4, [...METADATA_V4, ZERO_NET_V4])) return 'blocked';
  // ::/96 is never a real destination; ipaddr calls most of it `unicast`.
  if (addr.kind() === 'ipv6' && (addr as ipaddr.IPv6).match(IPV4_COMPATIBLE_V6 as [ipaddr.IPv6, number])) {
    return 'blocked';
  }
  return 'public';
}

/**
 * Addresses that stay blocked even under RELAY_ALLOW_PRIVATE_TARGETS: link-local
 * (169.254.0.0/16, fe80::/10; where cloud metadata lives), the Azure wireserver
 * and IPv4-compatible IPv6. Only an explicit RELAY_ALLOWED_HOSTS entry unblocks them.
 */
function isMetadataLike(ip: string): boolean {
  if (DOTTED_COMPAT.test(ip)) return true;
  const addr = parseStrict(ip);
  if (!addr) return true;
  if (addr.kind() === 'ipv4') return addr.range() === 'linkLocal' || inV4(addr as ipaddr.IPv4, METADATA_V4);
  if (addr.range() === 'linkLocal') return true;
  const v6 = addr as ipaddr.IPv6;
  return (
    v6.match(IPV4_COMPATIBLE_V6 as [ipaddr.IPv6, number]) && v6.range() !== 'loopback' && v6.range() !== 'unspecified'
  );
}

/** Lowercase, drop IPv6 brackets and any trailing dots (`localhost.` is `localhost`). */
function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isExplicitlyAllowed(host: string, opts: GuardOptions): boolean {
  return opts.allowedHosts.some((h) => normalizeHost(h) === host);
}

function addressBlocked(ip: string, opts: GuardOptions): boolean {
  return opts.allowPrivate ? isMetadataLike(ip) : classifyAddress(ip) === 'blocked';
}

export function assertUrlAllowed(url: URL, opts: GuardOptions): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfBlockedError(`URL scheme ${url.protocol} is not allowed`);
  }
  if (url.username || url.password) {
    throw new SsrfBlockedError('URLs with embedded credentials are not allowed');
  }
  const host = normalizeHost(url.hostname);
  if (!host) throw new SsrfBlockedError('URL has no host');
  if (isExplicitlyAllowed(host, opts)) return;
  if (!opts.allowPrivate && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw new SsrfBlockedError(`Target host ${host} is not allowed`);
  }
  if (ipaddr.isValid(host) && addressBlocked(host, opts)) {
    throw new SsrfBlockedError(`Target address ${host} is not allowed`);
  }
}

type Resolver = (
  hostname: string,
  options: dns.LookupAllOptions,
  cb: (err: Error | null, addresses?: dns.LookupAddress[]) => void,
) => void;

/** The `lookup` for net.connect. `resolve` is injectable so tests need no real DNS. */
export function guardedLookup(opts: GuardOptions, resolve: Resolver = dns.lookup as Resolver) {
  return (
    hostname: string,
    options: dns.LookupOptions,
    callback: (err: Error | null, address?: string | dns.LookupAddress[], family?: number) => void,
  ): void => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const host = normalizeHost(hostname);
      if (!addresses || addresses.length === 0) {
        return callback(new SsrfBlockedError(`Host ${host} did not resolve to any address`));
      }
      if (!isExplicitlyAllowed(host, opts)) {
        const bad = addresses.find((a) => addressBlocked(a.address, opts));
        if (bad) return callback(new SsrfBlockedError(`Host ${host} resolves to a blocked address`));
      }
      const pinned = addresses[0];
      if (options.all) return callback(null, [{ address: pinned.address, family: pinned.family }]);
      callback(null, pinned.address, pinned.family);
    });
  };
}

let warnedPrivate = false;

export function createGuardedDispatcher(opts: GuardOptions): Agent {
  if (opts.allowPrivate && !warnedPrivate) {
    warnedPrivate = true;
    console.warn(
      '[ssrf] RELAY_ALLOW_PRIVATE_TARGETS is on: private addresses are reachable (link-local stays blocked)',
    );
  }
  return new Agent({ connect: { lookup: guardedLookup(opts) as never } });
}
