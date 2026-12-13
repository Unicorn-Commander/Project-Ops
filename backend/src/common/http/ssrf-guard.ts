import { lookup as dnsLookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';

/**
 * Outbound-request SSRF guard, shared by every server-side fetch whose target a
 * tenant or an operator can choose (webhooks, the quote PDF url, SMTP host).
 *
 * The rule is the same everywhere:
 *  1. the host comes from `new URL(url).hostname`, never from hand parsing
 *     (so `http://169.254.169.254#@example.com/` is seen as 169.254.169.254);
 *  2. the host is resolved ONCE, every A and AAAA answer is classified, and a
 *     single non-public answer refuses the whole host;
 *  3. the request is then PINNED to the vetted address (an Agent `lookup` that
 *     only ever returns it), so a second DNS answer cannot rebind it inward.
 */

/** One resolved address of a host. */
export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Resolver seam: defaults to the OS resolver; tests pass a fake (no network). */
export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemLookup: HostLookup = async (hostname) => {
  const answers = await dnsLookup(hostname, { all: true, verbatim: true });
  return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/** Why a target was refused. A fixed word: never the address or the raw error. */
export type SsrfRefusal = 'invalid_url' | 'scheme' | 'dns' | 'blocked';

export class SsrfBlockedError extends Error {
  constructor(readonly reason: SsrfRefusal) {
    super(`outbound target refused (${reason})`);
    this.name = 'SsrfBlockedError';
  }
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

/** Every range that is not a public unicast destination. */
const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT shared space
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // RFC 1918, docker bridges
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. 255.255.255.255
] as const) {
  NON_PUBLIC.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 96], // unspecified, ::1, deprecated v4-compatible
  ['::ffff:0:0:0', 96], // SIIT / IPv4-translatable (RFC 6052); NOT the v4-mapped
  // block above, so it does not catch plain IPv4, but it does catch the
  // ::ffff:0:<v4> spelling (e.g. ::ffff:0:a9fe:a9fe == 169.254.169.254).
  ['64:ff9b::', 96], // NAT64 (embeds a v4 address)
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments, incl. Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds a v4 address)
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
] as const) {
  NON_PUBLIC.addSubnet(net, prefix, 'ipv6');
}

/**
 * The v4-mapped block, kept OUT of NON_PUBLIC: BlockList matches a plain IPv4
 * address against a v4-mapped IPv6 rule, so listing it there would refuse
 * every IPv4 address. It is consulted for IPv6 literals only.
 */
const V4_MAPPED = new BlockList();
V4_MAPPED.addSubnet('::ffff:0:0', 96, 'ipv6');

/** The dotted v4 address inside a v4-mapped v6 literal (dotted or hex), else null. */
function mappedV4(address: string): string | null {
  const lower = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){2,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && isIP(dotted[1]) === 4) return dotted[1];
  const hex = /^(?:0{0,4}:){2,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** Strip the scope id (`fe80::1%eth0`) and URL brackets from an address literal. */
function bareAddress(address: string): string {
  return address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
}

/** True when `address` is loopback (127.0.0.0/8, ::1, or their v4-mapped form). */
export function isLoopbackAddress(address: string): boolean {
  const bare = bareAddress(address);
  const v4 = mappedV4(bare);
  if (v4) return LOOPBACK.check(v4, 'ipv4');
  const family = isIP(bare);
  if (family === 0) return false;
  return LOOPBACK.check(bare, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * True when `address` is anything but a public unicast IP: loopback, RFC 1918,
 * link-local, CGNAT, benchmarking, multicast, reserved, and every IPv6 form of
 * those (v4-mapped in dotted or hex spelling, NAT64, 6to4, Teredo, ULA).
 * A string that is not an IP literal at all is non-public (fail closed).
 */
export function isNonPublicAddress(address: string): boolean {
  const bare = bareAddress(address);
  const v4 = mappedV4(bare);
  if (v4) return NON_PUBLIC.check(v4, 'ipv4');
  const family = isIP(bare);
  if (family === 0) return true;
  if (family === 4) return NON_PUBLIC.check(bare, 'ipv4');
  // A v4-mapped spelling mappedV4 could not read fails closed.
  return V4_MAPPED.check(bare, 'ipv6') || NON_PUBLIC.check(bare, 'ipv6');
}

/**
 * The ONLY way to open loopback targets (webhooks, SMTP, PDF fetches): an
 * explicit `PO_ALLOW_LOOPBACK_TARGETS=1` in the environment. Never a NODE_ENV
 * value: a production container booted with NODE_ENV=test must keep the
 * inward block. Test setup and CI set the flag; anything else stays closed.
 */
export function allowLoopbackTargetsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PO_ALLOW_LOOPBACK_TARGETS === '1';
}

export interface VetOptions {
  lookup?: HostLookup;
  /** Accept a host whose every answer is loopback; flag-gated, see above. */
  allowLoopback?: boolean;
}

/**
 * Resolve `hostname` once and return its addresses, or throw SsrfBlockedError
 * when it does not resolve or ANY answer (A or AAAA) is non-public. An IP
 * literal is classified without a lookup.
 */
export async function vetHost(hostname: string, opts: VetOptions = {}): Promise<ResolvedAddress[]> {
  const host = bareAddress(String(hostname ?? '').trim());
  if (!host) throw new SsrfBlockedError('invalid_url');

  let answers: ResolvedAddress[];
  const literal = isIP(host);
  if (literal) {
    answers = [{ address: host, family: literal === 6 ? 6 : 4 }];
  } else {
    try {
      answers = await (opts.lookup ?? systemLookup)(host);
    } catch {
      throw new SsrfBlockedError('dns');
    }
    if (!answers.length) throw new SsrfBlockedError('dns');
  }

  const allLoopback = answers.every((a) => isLoopbackAddress(a.address));
  if (allLoopback) {
    if (opts.allowLoopback) return answers;
    throw new SsrfBlockedError('blocked');
  }
  if (answers.some((a) => isNonPublicAddress(a.address))) throw new SsrfBlockedError('blocked');
  return answers;
}

/** A URL that passed the guard, with the address the request must be pinned to. */
export interface VettedTarget {
  url: URL;
  hostname: string;
  address: ResolvedAddress;
  loopback: boolean;
}

/**
 * Vet an http(s) URL: https only (plain http only to a loopback host, and only
 * with `allowLoopback`), then {@link vetHost}. Throws SsrfBlockedError.
 */
export async function vetUrl(raw: string, opts: VetOptions = {}): Promise<VettedTarget> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfBlockedError('invalid_url');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SsrfBlockedError('scheme');

  const hostname = bareAddress(url.hostname);
  const answers = await vetHost(hostname, opts);
  const loopback = isLoopbackAddress(answers[0].address);
  if (url.protocol === 'http:' && !loopback) throw new SsrfBlockedError('scheme');
  return { url, hostname, address: answers[0], loopback };
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | ResolvedAddress[],
  family?: number,
) => void;

/**
 * A `lookup` for an http(s) Agent that answers every name with the one vetted
 * address, so the socket can only ever connect there (no second resolution).
 */
export function pinnedLookup(address: ResolvedAddress) {
  return (_hostname: string, options: unknown, callback?: LookupCallback): void => {
    const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
    const all = typeof options === 'object' && options !== null && (options as any).all === true;
    if (all) cb(null, [{ address: address.address, family: address.family }]);
    else cb(null, address.address, address.family);
  };
}

/**
 * Agents whose sockets connect only to the vetted address. The URL keeps its
 * hostname, so the Host header, SNI and certificate check are unchanged.
 */
export function pinnedAgents(address: ResolvedAddress): {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
} {
  const lookup = pinnedLookup(address) as any;
  return {
    httpAgent: new http.Agent({ lookup, keepAlive: false }),
    httpsAgent: new https.Agent({ lookup, keepAlive: false }),
  };
}
