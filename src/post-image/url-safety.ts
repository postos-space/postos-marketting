import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * The browser only visits public web pages. A user-supplied link is fetched
 * from inside our network, so a link (or a redirect, or a subresource) that
 * resolves to a private, loopback or link-local address is refused: otherwise
 * a chat message could make us screenshot an internal service or the cloud
 * metadata endpoint.
 */

export class UnsafeUrlError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'UnsafeUrlError';
  }
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

/** True for an address that is not on the public internet. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateV4(address);
  if (family === 6) {
    const lower = address.toLowerCase();
    // IPv4-mapped (::ffff:10.0.0.1) is judged as the IPv4 address.
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateV4(mapped[1]);
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      /^fe[89ab]/.test(lower) ||
      lower.startsWith('ff') ||
      lower.startsWith('64:ff9b:') ||
      lower.startsWith('2001:db8')
    );
  }
  return true;
}

function isPrivateV4(address: string): boolean {
  const [a, b] = address.split('.').map(Number) as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Parses a user link: http(s) only, no credentials, standard ports, a public-looking host. */
export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UnsafeUrlError('not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('only http and https links can be opened');
  }
  if (url.username || url.password) throw new UnsafeUrlError('links with credentials are refused');
  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new UnsafeUrlError('only the standard web ports are allowed');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new UnsafeUrlError('that host is not on the public internet');
  }
  if (isIP(host) && isPrivateAddress(host)) {
    throw new UnsafeUrlError('that address is not on the public internet');
  }
  if (!isIP(host) && !host.includes('.')) {
    throw new UnsafeUrlError('that host is not on the public internet');
  }
  return url;
}

export type Resolver = (hostname: string) => Promise<string[]>;

export const dnsResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * Answers "may the browser load this host?", caching per host for one
 * capture. Every address the name resolves to must be public.
 */
export class HostGuard {
  private readonly verdicts = new Map<string, Promise<boolean>>();

  constructor(private readonly resolve: Resolver = dnsResolver) {}

  allows(hostname: string): Promise<boolean> {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    let verdict = this.verdicts.get(host);
    if (!verdict) {
      verdict = this.judge(host);
      this.verdicts.set(host, verdict);
    }
    return verdict;
  }

  private async judge(host: string): Promise<boolean> {
    if (host === 'localhost' || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
    if (isIP(host)) return !isPrivateAddress(host);
    try {
      const addresses = await this.resolve(host);
      return addresses.length > 0 && addresses.every((address) => !isPrivateAddress(address));
    } catch {
      return false;
    }
  }
}
