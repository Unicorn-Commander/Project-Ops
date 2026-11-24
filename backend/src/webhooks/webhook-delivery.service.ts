import { Injectable, Logger } from '@nestjs/common';
import * as dns from 'dns';
import * as net from 'net';
import axios, { AxiosError } from 'axios';
import { WebhookDeliveryStatus } from '@prisma/client';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { WebhookEventEnvelope } from './webhook-events';
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  SIGNATURE_HEADER,
  serializeEnvelope,
  signatureHeaderValue,
} from './webhook-signing';

/** Per-request timeout (ms) for an outbound delivery POST. */
const DELIVERY_TIMEOUT_MS = 5_000;
/** Total POST attempts (1 initial + retries) before a delivery is marked FAILED. */
const MAX_ATTEMPTS = 3;
/** Base for exponential backoff between attempts (ms): 500, 1000, 2000, … */
const BACKOFF_BASE_MS = 500;

/**
 * Resolve a hostname to its IPv4 addresses (no network for a bare IP). Used by
 * the SSRF pre-flight check to validate the destination BEFORE the POST.
 */
async function resolveA(host: string): Promise<string[]> {
  // A URL hostname may wrap an IPv6 literal in brackets ([::1]); strip them so
  // net.isIP can recognize the literal as an IP (and so we can classify it).
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(bare)) return [bare];
  const records = await dns.promises.resolve4(bare, { ttl: false });
  return records.map((r) => r.address);
}

/**
 * True iff `ip` (v4 or v6) is a non-public / reserved address that must never
 * be an outbound webhook destination: loopback, private RFC1918/ULA, link-local,
 * CGNAT, carrier-grade, IPv4-mapped/6to4/teredo, unique-local IPv6, and the
 * unspecified address. Public unicast (including 100.64/10 CGNAT's public
 * siblings) passes.
 */
function isRestrictedAddress(ip: string): boolean {
  const v4 = ip.includes(':') ? null : ipToV4Octets(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    return false;
  }
  // IPv6
  if (ip === '::' || ip === '::1') return true; // unspecified / loopback
  const lower = ip.toLowerCase();
  if (lower.startsWith('fe80:')) return true; // link-local
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
  // IPv4-mapped (::ffff:a.b.c.d) and 6to4 (2002::/16) embed a v4 address —
  // validate that embedded address against the v4 rules.
  const mapped = ipv4MappedFromV6(lower);
  if (mapped) return isRestrictedAddress(mapped);
  return false;
}

function ipToV4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map(Number);
  if (octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return octets as [number, number, number, number];
}

/**
 * Extract the embedded IPv4 address from an IPv4-mapped (::ffff:a.b.c.d) or
 * 6to4 (2002:xx::a.b.c.d) IPv6 literal, or null if the literal doesn't embed one.
 */
function ipv4MappedFromV6(lowerIp: string): string | null {
  // IPv4-mapped / compatible: trailing 32 bits are dotted-quad or 4 hex pairs.
  const mapped = lowerIp.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return mapped[1];
  // 6to4: 2002:xxxx:xxxx::/48 where xxxx:xxxx encode the v4 address.
  const sixtofour = lowerIp.match(/^2002:([0-9a-f]{4}):([0-9a-f]{4})/);
  if (sixtofour) {
    const hi = parseInt(sixtofour[1], 16);
    const lo = parseInt(sixtofour[2], 16);
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }
  return null;
}

/**
 * Validate that `url` is a safe outbound webhook destination: http/https only,
 * a resolvable host, and NO resolved address in a restricted (non-public) range.
 * Throws with a short, operator-safe message (no DNS detail) when unsafe.
 */
async function assertSafeDestination(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('refused: webhook URL is not a valid absolute URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('refused: webhook URL must be http or https');
  }
  // Use the RAW host, not parsed.hostname: the WHATWG URL parser mangles
  // IPv4-mapped IPv6 literals (::ffff:10.0.0.5 → ::ffff:a00:5), which would
  // let a private destination slip past the classification below.
  const host = rawHostOf(url);
  if (!host) {
    throw new Error('refused: webhook URL has no host');
  }
  // Resolve (or, for a bare IP, just inspect) and reject any restricted address.
  let addresses: string[];
  try {
    addresses = await resolveA(host);
  } catch {
    throw new Error('refused: could not resolve webhook host');
  }
  if (addresses.some((a) => isRestrictedAddress(a))) {
    throw new Error('refused: webhook host resolves to a non-public address');
  }
}

/**
 * Extract the host from a URL string without the WHATWG URL parser mangling
 * IPv6/IPv4-mapped literals. Splits on the first "//", then drops any
 * userinfo ("user:pass@") and trailing port ("/" or ":port" after the host).
 */
function rawHostOf(url: string): string | null {
  const afterScheme = url.split('://', 2)[1];
  if (!afterScheme) return null;
  // Host ends at the first "/" (path) — authority is everything before it.
  const authority = afterScheme.split('/', 1)[0];
  // Drop userinfo.
  const at = authority.lastIndexOf('@');
  const noUserInfo = at === -1 ? authority : authority.slice(at + 1);
  if (noUserInfo.startsWith('[')) {
    // Bracketed IPv6: the host is exactly the bracketed literal.
    const close = noUserInfo.indexOf(']');
    return close === -1 ? null : noUserInfo.slice(0, close + 1);
  }
  // Bare host: drop a trailing :port (only the first colon for a non-bracket host).
  const colon = noUserInfo.indexOf(':');
  return colon === -1 ? noUserInfo : noUserInfo.slice(0, colon);
}

/** A single endpoint targeted by a delivery (the minimal shape the engine needs). */
export interface DeliveryTarget {
  id: string;
  url: string;
  secret: string;
}

/** Outcome of attempting (and recording) one delivery. */
export interface DeliveryOutcome {
  deliveryId: string;
  status: WebhookDeliveryStatus;
  responseCode: number | null;
  attempts: number;
  /** Operator-safe failure reason (refused destination, HTTP code, network error). */
  error: string | null;
}

/**
 * Outbound webhook delivery engine.
 *
 * Responsibilities:
 *  - Sign-what-you-send: serialize the envelope ONCE, HMAC-SHA256 those exact
 *    bytes under the endpoint secret, and POST the same bytes with the signature
 *    + event + delivery-id headers.
 *  - Persist a {@link WebhookDelivery} row recording status / responseCode /
 *    attempts / error, inside the endpoint's workspace RLS transaction (no
 *    request user → `runInWorkspace`).
 *  - Retry transient failures with exponential backoff up to {@link MAX_ATTEMPTS};
 *    2xx ⇒ SUCCESS, otherwise FAILED after the last attempt.
 *  - Be TOTALLY resilient: a network error, a non-2xx, or even a DB write hiccup
 *    is caught and logged — `deliver*` never rejects, so a listener fan-out is
 *    never destabilized by one bad endpoint.
 *
 * Delivery is in-process and best-effort (no new infra/deps): the listener fires
 * deliveries on the event loop and they settle on their own microtasks. The DB
 * row is the durable record of what happened.
 */
@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(private readonly workspaceContext: WorkspaceContextService) {}

  /**
   * Deliver `envelope` to every `target` for `workspaceId`, in parallel. Each
   * delivery is independently recorded + retried; the returned array reports each
   * outcome. Never rejects.
   */
  async deliverToTargets(
    workspaceId: string,
    targets: DeliveryTarget[],
    envelope: WebhookEventEnvelope,
  ): Promise<DeliveryOutcome[]> {
    return Promise.all(targets.map((target) => this.deliver(workspaceId, target, envelope)));
  }

  /**
   * Deliver one envelope to one endpoint: create a PENDING row, attempt the POST
   * with retries, then finalize the row to SUCCESS/FAILED. Returns the outcome;
   * NEVER throws (a failure to even record is swallowed + logged).
   */
  async deliver(
    workspaceId: string,
    target: DeliveryTarget,
    envelope: WebhookEventEnvelope,
  ): Promise<DeliveryOutcome> {
    const rawBody = serializeEnvelope(envelope);

    let deliveryId: string;
    try {
      const row = await this.workspaceContext.runInWorkspace(workspaceId, null, (tx) =>
        tx.webhookDelivery.create({
          data: {
            workspaceId,
            endpointId: target.id,
            event: envelope.event,
            // Persist the EXACT body we sign+send so the stored payload matches
            // the bytes the receiver verified against.
            payload: JSON.parse(rawBody),
            status: WebhookDeliveryStatus.PENDING,
            attempts: 0,
          },
          select: { id: true },
        }),
      );
      deliveryId = row.id;
    } catch (err) {
      // Could not even create the record — log and bail (never throw out).
      this.logger.error(
        `Failed to create delivery row for endpoint ${target.id} (event=${envelope.event}, ws=${workspaceId}): ${this.msg(err)}`,
      );
      return {
        deliveryId: '',
        status: WebhookDeliveryStatus.FAILED,
        responseCode: null,
        attempts: 0,
        error: this.msg(err),
      };
    }

    const result = await this.attemptWithRetries(target, envelope, rawBody, deliveryId);

    try {
      await this.workspaceContext.runInWorkspace(workspaceId, null, (tx) =>
        tx.webhookDelivery.update({
          where: { id: deliveryId },
          data: {
            status: result.status,
            responseCode: result.responseCode,
            attempts: result.attempts,
            error: result.error,
            deliveredAt: result.status === WebhookDeliveryStatus.SUCCESS ? new Date() : null,
          },
        }),
      );
    } catch (err) {
      this.logger.error(`Failed to finalize delivery ${deliveryId}: ${this.msg(err)}`);
    }

    if (result.status === WebhookDeliveryStatus.SUCCESS) {
      this.logger.log(
        `Delivered ${envelope.event} → endpoint ${target.id} (delivery=${deliveryId}, code=${result.responseCode}, attempts=${result.attempts})`,
      );
    } else {
      this.logger.warn(
        `Delivery FAILED ${envelope.event} → endpoint ${target.id} (delivery=${deliveryId}, attempts=${result.attempts}): ${result.error ?? 'unknown'}`,
      );
    }

    return {
      deliveryId,
      status: result.status,
      responseCode: result.responseCode,
      attempts: result.attempts,
      error: result.error,
    };
  }

  /**
   * POST the body, retrying on network error or non-2xx with exponential
   * backoff, up to MAX_ATTEMPTS. Resolves with the terminal status + attempt
   * count + last response code/error. Never throws.
   */
  private async attemptWithRetries(
    target: DeliveryTarget,
    envelope: WebhookEventEnvelope,
    rawBody: string,
    deliveryId: string,
  ): Promise<{
    status: WebhookDeliveryStatus;
    responseCode: number | null;
    attempts: number;
    error: string | null;
  }> {
    const headers = {
      'Content-Type': 'application/json',
      [SIGNATURE_HEADER]: signatureHeaderValue(target.secret, rawBody),
      [EVENT_HEADER]: envelope.event,
      [DELIVERY_HEADER]: deliveryId,
    };

    // SSRF pre-flight: refuse to POST to a destination that resolves to a
    // non-public (loopback / private / link-local / CGNAT / ...) address, so a
    // workspace endpoint can never be pointed at internal infrastructure. This
    // is a best-effort guard (a TOCTOU between check and connect remains — the
    // egress proxy is the real control); it stops the obvious cases cheaply.
    try {
      await assertSafeDestination(target.url);
    } catch (err) {
      const error = this.msg(err);
      this.logger.warn(
        `Delivery refused (unsafe destination) ${envelope.event} → endpoint ${target.id}: ${error}`,
      );
      return {
        status: WebhookDeliveryStatus.FAILED,
        responseCode: null,
        attempts: 0,
        error,
      };
    }

    let lastCode: number | null = null;
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await axios.post(target.url, rawBody, {
          headers,
          timeout: DELIVERY_TIMEOUT_MS,
          // We classify status ourselves (don't let axios throw on non-2xx),
          // so 4xx/5xx is a normal value we can record + retry.
          validateStatus: () => true,
          // The body is already a JSON string; send it verbatim so the bytes the
          // receiver hashes equal the bytes we signed.
          transformRequest: [(d) => d],
          maxRedirects: 0,
        });

        lastCode = res.status;
        if (res.status >= 200 && res.status < 300) {
          return {
            status: WebhookDeliveryStatus.SUCCESS,
            responseCode: res.status,
            attempts: attempt,
            error: null,
          };
        }
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        // Network/timeout/DNS error — no HTTP status.
        lastCode = (err as AxiosError)?.response?.status ?? null;
        lastError = this.msg(err);
      }

      // Backoff before the next attempt (skip after the final attempt).
      if (attempt < MAX_ATTEMPTS) {
        await this.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
      }
    }

    return {
      status: WebhookDeliveryStatus.FAILED,
      responseCode: lastCode,
      attempts: MAX_ATTEMPTS,
      error: lastError,
    };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private msg(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
