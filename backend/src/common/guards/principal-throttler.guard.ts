import { Injectable } from '@nestjs/common';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  ThrottlerModuleOptions,
  ThrottlerStorage,
} from '@nestjs/throttler';
import { Reflector } from '@nestjs/core';
import { isIP } from 'node:net';

const DEFAULT_TRUSTED_PROXY_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '127.0.0.0/8',
  '::1/128',
  'fc00::/7',
];

/**
 * Throttling tracker for the real caller rather than the last reverse proxy.
 *
 * This guard is intentionally installed after JwtAuthGuard in AppModule. That
 * means req.user and req.pat are only used after the normal signature/PAT
 * verification path has completed. No bearer token is decoded here: a public
 * request, rejected credential, or otherwise unverifiable token is keyed by a
 * trusted forwarded address or the socket address instead.
 */
@Injectable()
export class PrincipalThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
  ) {
    super(options, storageService, reflector);
  }

  protected async getTracker(req: Record<string, any>): Promise<string> {
    const patId = readString(req.pat?.id);
    if (patId) return `pat:${patId}`;

    const user = req.user;
    const principalId =
      readString(user?.__ucUid) || readString(user?.keycloakId) || readString(user?.id);
    if (principalId) return `user:${principalId}`;

    return `ip:${clientBucket(resolveClientIp(req))}`;
  }
}

/**
 * PO-157-P3s: the throttling bucket for an address. An IPv6 subscriber is
 * keyed on its /64 (the first four hextets of the fully expanded address,
 * e.g. "2001:db8:0:1::/64"), because a single customer rotates freely inside
 * its assigned /64 and would otherwise get a fresh counter per address.
 * Everything else (IPv4, 'unknown') is returned unchanged.
 */
export function clientBucket(ip: string): string {
  const value = String(ip ?? '').trim();
  if (isIP(value) !== 6) return value;
  const halves = value.toLowerCase().split('::');
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const fill = Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array(fill).fill('0'), ...right].slice(0, 4);
  return `${groups.map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The caller's address for throttling and the per-account sign-in limit.
 *
 * Forwarded headers count only when the socket peer is a proxy in
 * TRUSTED_PROXY_CIDRS. Our ingress (Traefik) APPENDS the address it saw to
 * X-Forwarded-For and keeps whatever the client sent on the left, so the
 * leftmost hop is client-chosen. We walk the chain right to left, skip hops
 * that are our own proxies, and take the first one that is not: that is the
 * address the outermost trusted proxy actually saw (PO157-R3-P2-1).
 *
 * CF-Connecting-IP is honoured only when TRUST_CF_CONNECTING_IP=true, for a
 * deployment where Cloudflare is the only way in. Traefik does not strip a
 * client-sent copy, so by default it is ignored.
 */
export function resolveClientIp(req: Record<string, any>): string {
  const peer = normalizeIp(req.socket?.remoteAddress || req.connection?.remoteAddress);
  if (!peer || !isTrustedProxy(peer)) return peer || normalizeIp(req.ip) || 'unknown';

  if (trustCfConnectingIp()) {
    const cf = firstValidIp(req.headers?.['cf-connecting-ip']);
    if (cf) return cf;
  }

  const raw = req.headers?.['x-forwarded-for'];
  const joined = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : '';
  const hops = joined.split(',');
  let nearest = peer;
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = normalizeIp(hops[index]);
    // A hop we cannot parse was not written by our proxy chain; nothing to
    // its left can be trusted, so stop at the last trusted hop we saw.
    if (!hop) break;
    if (!isTrustedProxy(hop)) return hop;
    nearest = hop;
  }
  return nearest;
}

function trustCfConnectingIp(): boolean {
  // Same truthy spellings env.validation's toBool accepts; default off.
  const value = (process.env.TRUST_CF_CONNECTING_IP ?? '').trim().toLowerCase();
  return ['true', '1', 'yes', 'on'].includes(value);
}

function firstValidIp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const candidate = normalizeIp(value.split(',')[0]);
  return candidate && isIP(candidate) ? candidate : null;
}

/**
 * PO-157-P3s: one address out of a header hop or a socket address, or null
 * when there is none. Accepts a bare IPv4 or IPv6, the bracketed IPv6 form
 * (with or without a trailing :port, as some proxies write X-Forwarded-For
 * hops), a bare IPv4 with a trailing :port, and the IPv4 part of a mapped
 * IPv6 address ("::ffff:1.2.3.4") only when that part really is IPv4.
 */
function normalizeIp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let candidate = value.trim();
  if (!candidate) return null;
  const bracketed = /^\[([^\]]+)\](?::\d*)?$/.exec(candidate);
  if (bracketed) candidate = bracketed[1];
  if (candidate.startsWith('::ffff:')) {
    const rest = candidate.slice('::ffff:'.length);
    return isIP(rest) === 4 ? rest : null;
  }
  if (isIP(candidate)) return candidate;
  const colon = candidate.lastIndexOf(':');
  if (
    colon > 0 &&
    /^\d+$/.test(candidate.slice(colon + 1)) &&
    isIP(candidate.slice(0, colon)) === 4
  ) {
    return candidate.slice(0, colon);
  }
  return null;
}

function isTrustedProxy(ip: string): boolean {
  const configured = process.env.TRUSTED_PROXY_CIDRS;
  const cidrs =
    configured === undefined
      ? DEFAULT_TRUSTED_PROXY_CIDRS
      : configured
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);
  return cidrs.some((cidr) => ipInCidr(ip, cidr));
}

function ipInCidr(ip: string, cidr: string): boolean {
  const [network, prefixText] = cidr.split('/', 2);
  const networkIp = normalizeIp(network);
  const bits = isIP(ip);
  const networkBits = networkIp ? isIP(networkIp) : 0;
  if (!bits || bits !== networkBits) return false;

  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits * 8) return false;

  const ipBytes = ipToBytes(ip);
  const networkBytes = ipToBytes(networkIp!);
  let remaining = prefix;
  for (let index = 0; index < ipBytes.length; index += 1) {
    const comparedBits = Math.min(remaining, 8);
    if (comparedBits > 0) {
      const mask = (0xff << (8 - comparedBits)) & 0xff;
      if ((ipBytes[index] & mask) !== (networkBytes[index] & mask)) return false;
    }
    remaining -= comparedBits;
  }
  return true;
}

function ipToBytes(ip: string): number[] {
  if (isIP(ip) === 4) return ip.split('.').map(Number);

  const halves = ip.split('::');
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  return groups.flatMap((group) => {
    const value = parseInt(group || '0', 16);
    return [(value >> 8) & 0xff, value & 0xff];
  });
}
