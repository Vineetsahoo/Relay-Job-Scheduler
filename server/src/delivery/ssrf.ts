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
 * case-insensitive, trailing dot ignored) and allowPrivate lift the address
 * checks, never the scheme or userinfo checks. Redirects are re-checked by callers.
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

const EXPLICIT_BLOCKS = ['169.254.169.254/32', '0.0.0.0/8'].map((c) => ipaddr.parseCIDR(c));

export function classifyAddress(ip: string): 'public' | 'blocked' {
  let addr: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    // Strict forms only: ipaddr would also accept legacy `127.1` / `0x7f.1` spellings.
    if (!ip.includes(':') && !ipaddr.IPv4.isValidFourPartDecimal(ip)) return 'blocked';
    addr = ipaddr.process(ip);
  } catch {
    return 'blocked'; // unparseable: fail closed
  }
  if (addr.range() !== 'unicast') return 'blocked';
  if (addr.kind() === 'ipv4' && EXPLICIT_BLOCKS.some((c) => (addr as ipaddr.IPv4).match(c as [ipaddr.IPv4, number]))) {
    return 'blocked';
  }
  return 'public';
}

/** Lowercase, drop IPv6 brackets and any trailing dots (`localhost.` is `localhost`). */
function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isAllowed(host: string, opts: GuardOptions): boolean {
  return opts.allowPrivate || opts.allowedHosts.some((h) => normalizeHost(h) === host);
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
  if (isAllowed(host, opts)) return;
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new SsrfBlockedError(`Target host ${host} is not allowed`);
  }
  if (ipaddr.isValid(host) && classifyAddress(host) === 'blocked') {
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
      if (!isAllowed(host, opts)) {
        const bad = addresses.find((a) => classifyAddress(a.address) === 'blocked');
        if (bad) return callback(new SsrfBlockedError(`Host ${host} resolves to a blocked address`));
      }
      const pinned = addresses[0];
      if (options.all) return callback(null, [{ address: pinned.address, family: pinned.family }]);
      callback(null, pinned.address, pinned.family);
    });
  };
}

export function createGuardedDispatcher(opts: GuardOptions): Agent {
  return new Agent({ connect: { lookup: guardedLookup(opts) as never } });
}
