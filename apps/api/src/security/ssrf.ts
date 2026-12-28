import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError } from '../errors/app-error.js';

const BLOCKED_METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

export type DnsLookupFn = (
  hostname: string,
  options: { readonly all: true; readonly order: 'verbatim' },
) => Promise<readonly { readonly address: string; readonly family: number }[]>;

export interface SsrfGuardOptions {
  readonly allowLoopback?: boolean;
  readonly dnsLookup?: DnsLookupFn;
}

export function resolveAllowLocalEgress(env: {
  readonly NODE_ENV: 'development' | 'test' | 'production';
  readonly ALLOW_LOCAL_EGRESS?: boolean | undefined;
}): boolean {
  if (env.ALLOW_LOCAL_EGRESS !== undefined) {
    return env.ALLOW_LOCAL_EGRESS;
  }
  return env.NODE_ENV !== 'production';
}

function normalizeHostname(rawHostname: string): string {
  const unbracketed =
    rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;
  return unbracketed.toLowerCase().replace(/\.+$/, '');
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) {
      return null;
    }
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function isIpv4InCidr(ipUint32: number, networkIp: string, prefixLen: number): boolean {
  const base = parseIpv4ToUint32(networkIp);
  if (base === null) {
    return false;
  }
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipUint32 & mask) === (base & mask);
}

function expandIpv6ToHextets(rawIp: string): number[] | null {
  const zoneIndex = rawIp.indexOf('%');
  const ip = (zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp).toLowerCase();

  // Convert trailing dotted-quad IPv4 suffix (e.g. ::ffff:169.254.169.254) into two hextets.
  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4ToUint32(ip.slice(lastColon + 1));
    if (v4 === null) {
      return null;
    }
    const hi = (v4 >>> 16) & 0xffff;
    const lo = v4 & 0xffff;
    normalized = `${ip.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }

  const left = (halves[0] ?? '').split(':').filter((p) => p.length > 0);
  const right = halves.length === 2 ? (halves[1] ?? '').split(':').filter((p) => p.length > 0) : [];

  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) {
    return null;
  }
  if (halves.length === 2 && missing < 0) {
    return null;
  }

  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) {
    return null;
  }

  const hextets: number[] = [];
  for (const seg of full) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) {
      return null;
    }
    hextets.push(Number.parseInt(seg, 16));
  }
  return hextets;
}

function isBlockedIpv4(ip: string, allowLoopback: boolean): boolean {
  const num = parseIpv4ToUint32(ip);
  if (num === null) {
    return true;
  }
  // Always block metadata/link-local, unspecified, RFC1918, CGNAT, multicast, reserved.
  const alwaysBlockedCidrs: readonly (readonly [string, number])[] = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  for (const [netIp, prefix] of alwaysBlockedCidrs) {
    if (isIpv4InCidr(num, netIp, prefix)) {
      return true;
    }
  }
  if (!allowLoopback && isIpv4InCidr(num, '127.0.0.0', 8)) {
    return true;
  }
  return false;
}

export function isBlockedIpAddress(rawIp: string, allowLoopback: boolean): boolean {
  const zoneIndex = rawIp.indexOf('%');
  const cleaned = zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp;
  const family = net.isIP(cleaned);
  if (family === 4) {
    return isBlockedIpv4(cleaned, allowLoopback);
  }
  if (family !== 6) {
    return true;
  }

  const hextets = expandIpv6ToHextets(cleaned);
  if (hextets === null) {
    return true;
  }

  const h0 = hextets[0] ?? 0;
  const h1 = hextets[1] ?? 0;
  const h2 = hextets[2] ?? 0;
  const h3 = hextets[3] ?? 0;
  const h4 = hextets[4] ?? 0;
  const h5 = hextets[5] ?? 0;
  const h6 = hextets[6] ?? 0;
  const h7 = hextets[7] ?? 0;

  // Unspecified ::
  if (hextets.every((h) => h === 0)) {
    return true;
  }

  // Loopback ::1
  if (
    !allowLoopback &&
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 1
  ) {
    return true;
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96 (also catches hex form ::ffff:a9fe:a9fe and ::ffff:7f00:1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const a = (h6 >>> 8) & 0xff;
    const b = h6 & 0xff;
    const c = (h7 >>> 8) & 0xff;
    const d = h7 & 0xff;
    return isBlockedIpv4(`${String(a)}.${String(b)}.${String(c)}.${String(d)}`, allowLoopback);
  }

  // IPv4-compatible IPv6 ::/96 (deprecated, block as defense-in-depth)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    const a = (h6 >>> 8) & 0xff;
    const b = h6 & 0xff;
    const c = (h7 >>> 8) & 0xff;
    const d = h7 & 0xff;
    return isBlockedIpv4(`${String(a)}.${String(b)}.${String(c)}.${String(d)}`, allowLoopback);
  }

  // ULA fc00::/7 (includes AWS IPv6 metadata fd00:ec2::254)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // Link-local fe80::/10
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

/**
 * Synchronous literal URL/IP SSRF guard suitable for schema validation and sync call sites.
 * Rejects non-HTTP(S), embedded credentials, metadata hostnames, and blocked IP literals.
 */
export function assertSafeEgressUrlSync(
  rawUrl: string,
  options: Pick<SsrfGuardOptions, 'allowLoopback'> = {},
): URL {
  const allowLoopback = options.allowLoopback ?? false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw AppError.badRequest('Invalid egress URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw AppError.badRequest('Only http: and https: egress URLs are allowed');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw AppError.badRequest('Egress URLs must not contain embedded credentials');
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (hostname === '') {
    throw AppError.badRequest('Egress URL must include a valid hostname');
  }

  if (BLOCKED_METADATA_HOSTNAMES.has(hostname)) {
    throw AppError.badRequest(`Egress to cloud metadata host "${hostname}" is blocked`);
  }

  if (!allowLoopback && (hostname === 'localhost' || hostname.endsWith('.localhost'))) {
    throw AppError.badRequest('Egress to loopback host "localhost" is blocked');
  }

  const zoneIndex = hostname.indexOf('%');
  const bareHost = zoneIndex >= 0 ? hostname.slice(0, zoneIndex) : hostname;
  if (net.isIP(bareHost) !== 0 && isBlockedIpAddress(bareHost, allowLoopback)) {
    throw AppError.badRequest(`Egress to restricted IP address "${bareHost}" is blocked`);
  }

  return parsed;
}

/**
 * Full DNS-aware SSRF guard. Resolves hostnames via `dns.lookup(..., { all: true, verbatim: true })`
 * and rejects if ANY resolved record maps to a restricted/private/metadata (or loopback when disabled) IP.
 */
export async function assertSafeEgressUrl(
  rawUrl: string,
  options: SsrfGuardOptions = {},
): Promise<URL> {
  const allowLoopback = options.allowLoopback ?? false;
  const parsed = assertSafeEgressUrlSync(rawUrl, { allowLoopback });
  const hostname = normalizeHostname(parsed.hostname);
  const zoneIndex = hostname.indexOf('%');
  const bareHost = zoneIndex >= 0 ? hostname.slice(0, zoneIndex) : hostname;

  // Literal IPs were already verified synchronously.
  if (net.isIP(bareHost) !== 0) {
    return parsed;
  }

  const lookupFn: DnsLookupFn =
    options.dnsLookup ?? ((host, opts) => dns.lookup(host, { all: opts.all, order: opts.order }));

  let records: readonly { readonly address: string; readonly family: number }[];
  try {
    records = await lookupFn(bareHost, { all: true, order: 'verbatim' });
  } catch (error: unknown) {
    throw AppError.badRequest(
      `Unable to resolve egress hostname "${bareHost}" (${error instanceof Error ? error.message : 'DNS lookup failed'})`,
    );
  }

  if (records.length === 0) {
    throw AppError.badRequest(`Hostname "${bareHost}" did not resolve to any IP address`);
  }

  for (const record of records) {
    if (isBlockedIpAddress(record.address, allowLoopback)) {
      throw AppError.badRequest(
        `Egress hostname "${bareHost}" resolved to restricted IP address "${record.address}"`,
      );
    }
  }

  return parsed;
}
