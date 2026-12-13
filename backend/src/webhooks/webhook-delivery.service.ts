import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { WebhookDeliveryStatus } from '@prisma/client';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { redactError } from '../common/logging/redact-error';
import { WebhookEventEnvelope } from './webhook-events';
import { webhookErrorMetadata } from './webhook-error-metadata';
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  SIGNATURE_HEADER,
  serializeEnvelope,
  signatureHeaderValue,
} from './webhook-signing';
import {
  allowLoopbackTargetsEnabled,
  HostLookup,
  SsrfBlockedError,
  pinnedAgents,
  systemLookup,
  vetUrl,
} from '../common/http/ssrf-guard';

/** Per-request timeout (ms) for an outbound delivery POST. */
const DELIVERY_TIMEOUT_MS = 5_000;
/** Most response bytes read from a receiver; a webhook reply body is never used. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** Total delivery attempts (row creation + POST), including retries. */
const MAX_ATTEMPTS = 3;
/** Base for exponential backoff between attempts (ms): 500, 1000, 2000, … */
const BACKOFF_BASE_MS = 500;

/**
 * The only words ever stored in WebhookDelivery.error (and so returned by the
 * delivery log). The raw upstream text (errno, address, port, TLS detail, a
 * receiver's status line) goes to the server log with the delivery id as the
 * reference, never to the row.
 */
export type DeliveryErrorClass =
  | 'blocked'
  | 'timeout'
  | 'dns'
  | 'tls'
  | 'refused'
  | 'redirect'
  | 'http_4xx'
  | 'http_5xx'
  | 'http_other'
  | 'network';

const DELIVERY_ERROR_CLASSES: ReadonlySet<string> = new Set<DeliveryErrorClass>([
  'blocked',
  'timeout',
  'dns',
  'tls',
  'refused',
  'redirect',
  'http_4xx',
  'http_5xx',
  'http_other',
  'network',
]);

/**
 * What a stored error may be shown as: the class word itself, or `network` for
 * a row written before the classes existed (those hold raw upstream text).
 *
 * Old rows are handled by this READ-TIME MASK, not by a data migration
 * (PO156-R2-P3-2). The mask is an allow-list, so it covers every row no matter
 * when or by which build it was written (including rows a previous build
 * writes during a rolling deploy, after a migration would already have run),
 * it needs no write on a ring and nothing to roll back. The one API read of
 * these rows (WebhooksService.listDeliveries) goes through it. The old text
 * does stay at rest in `webhook_deliveries.error` until the rows age out.
 */
export function shownDeliveryError(stored: string | null): string | null {
  if (stored === null || stored === undefined) return null;
  return DELIVERY_ERROR_CLASSES.has(stored) ? stored : 'network';
}

/** Class of a non-2xx response status. */
export function httpErrorClass(status: number): DeliveryErrorClass {
  if (status >= 300 && status < 400) return 'redirect';
  if (status >= 400 && status < 500) return 'http_4xx';
  if (status >= 500 && status < 600) return 'http_5xx';
  return 'http_other';
}

const TLS_CODE =
  /^(CERT_|ERR_TLS|ERR_SSL|EPROTO$|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH)/;

/** Class of a thrown transport error, by its `code` (never by echoing text). */
export function transportErrorClass(err: unknown): DeliveryErrorClass {
  if (err instanceof SsrfBlockedError) return 'blocked';
  const own = String((err as { code?: unknown } | null)?.code ?? '');
  const cause = String((err as { cause?: { code?: unknown } } | null)?.cause?.code ?? '');
  for (const code of [own, cause]) {
    if (!code) continue;
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ERR_CANCELED')
      return 'timeout';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL') return 'dns';
    if (code === 'ECONNREFUSED') return 'refused';
    if (TLS_CODE.test(code)) return 'tls';
  }
  return 'network';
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
  /** HTTP POSTs issued; row creation and pre-send validation do not count. */
  attempts: number;
}

/**
 * Outbound webhook delivery engine.
 *
 * Responsibilities:
 *  - Sign-what-you-send: serialize the envelope ONCE, HMAC-SHA256 those exact
 *    bytes under the endpoint secret, and POST the same bytes with the signature
 *    + event + delivery-id headers.
 *  - Persist a {@link WebhookDelivery} row recording status / responseCode /
 *    attempts / error (a {@link DeliveryErrorClass} word, never upstream text), inside the endpoint's workspace RLS transaction (no
 *    request user → `runInWorkspace`).
 *  - Retry transient failures with exponential backoff up to {@link MAX_ATTEMPTS};
 *    2xx ⇒ SUCCESS, otherwise FAILED after the last attempt.
 *  - Record transport failures; retry row creation failures and surface them
 *    if no durable record can be created. The listener catches fan-out errors.
 *
 * Delivery is in-process and best-effort (no new infra/deps): the listener fires
 * deliveries on the event loop and they settle on their own microtasks. The DB
 * row is the durable record of what happened.
 */
@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  /** Resolver for the send-time url guard (class property so a test swaps it). */
  protected lookup: HostLookup = systemLookup;

  constructor(private readonly workspaceContext: WorkspaceContextService) {}

  /**
   * Deliver `envelope` to every `target` for `workspaceId`, in parallel. Each
   * delivery is independently recorded + retried; the returned array reports each
   * outcome. Rejects if a delivery cannot create its durable record after retries.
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
   * throws if row creation still fails after the retry budget is exhausted.
   */
  async deliver(
    workspaceId: string,
    target: DeliveryTarget,
    envelope: WebhookEventEnvelope,
  ): Promise<DeliveryOutcome> {
    const rawBody = serializeEnvelope(envelope);

    const result = await this.attemptWithRetries(workspaceId, target, envelope, rawBody);
    const { deliveryId } = result;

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
        `Delivery FAILED ${envelope.event} → endpoint ${target.id} (ref=${deliveryId}, attempts=${result.attempts}, class=${result.error ?? 'unknown'})`,
      );
    }

    return {
      deliveryId,
      status: result.status,
      responseCode: result.responseCode,
      attempts: result.attempts,
    };
  }

  /**
   * Create the record and POST the body using the same bounded backoff loop.
   * Once created, reuse the delivery id across transport retries. A persistent
   * create failure rejects because there is no durable row to report it in.
   */
  private async attemptWithRetries(
    workspaceId: string,
    target: DeliveryTarget,
    envelope: WebhookEventEnvelope,
    rawBody: string,
  ): Promise<{
    deliveryId: string;
    status: WebhookDeliveryStatus;
    responseCode: number | null;
    attempts: number;
    error: DeliveryErrorClass | null;
  }> {
    let deliveryId: string | undefined;
    const headers = {
      'Content-Type': 'application/json',
      [SIGNATURE_HEADER]: signatureHeaderValue(target.secret, rawBody),
      [EVENT_HEADER]: envelope.event,
    };

    let lastCode: number | null = null;
    let lastError: DeliveryErrorClass | null = null;
    let postAttempts = 0;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        if (!deliveryId) {
          const row = await this.workspaceContext.runInWorkspace(workspaceId, null, (tx) =>
            tx.webhookDelivery.create({
              data: {
                workspaceId,
                endpointId: target.id,
                event: envelope.event,
                // Persist the exact body signed and sent to the receiver.
                payload: JSON.parse(rawBody),
                status: WebhookDeliveryStatus.PENDING,
                attempts: 0,
              },
              select: { id: true },
            }),
          );
          deliveryId = row.id;
        }
        // Re-vet at EVERY send (the stored url was only checked when it was
        // saved): resolve once, refuse a private/loopback/link-local answer,
        // then pin the socket to the vetted address so a second DNS answer
        // cannot rebind the request inward.
        const vetted = await vetUrl(target.url, {
          lookup: this.lookup,
          allowLoopback: allowLoopbackTargetsEnabled(),
        });
        postAttempts++;
        const res = await axios.post(target.url, rawBody, {
          ...pinnedAgents(vetted.address),
          // An env proxy would connect for us and skip the pin.
          proxy: false,
          maxContentLength: MAX_RESPONSE_BYTES,
          headers: { ...headers, [DELIVERY_HEADER]: deliveryId },
          timeout: DELIVERY_TIMEOUT_MS,
          // We classify status ourselves (don't let axios throw on non-2xx),
          // so 4xx/5xx is a normal value we can record + retry.
          validateStatus: () => true,
          // The body is already a JSON string; send it verbatim so the bytes the
          // receiver hashes equal the bytes we signed.
          transformRequest: [(d) => d],
          // Never follow a redirect: a public receiver that 302s inward would
          // otherwise aim the signed POST at an internal address. A 3xx is a
          // plain failed attempt.
          maxRedirects: 0,
        });

        lastCode = res.status;
        if (res.status >= 200 && res.status < 300) {
          return {
            deliveryId,
            status: WebhookDeliveryStatus.SUCCESS,
            responseCode: res.status,
            attempts: postAttempts,
            error: null,
          };
        }
        lastError = httpErrorClass(res.status);
        this.logger.warn(
          `Delivery attempt ${attempt}/${MAX_ATTEMPTS} failed (ref=${deliveryId}, class=${lastError}): HTTP ${res.status}`,
        );
      } catch (err) {
        if (!deliveryId) {
          this.logger.error(
            `Failed to create delivery row for endpoint ${target.id} (event=${envelope.event}, attempt=${attempt}/${MAX_ATTEMPTS}, ${webhookErrorMetadata(err)})`,
          );
          // Without a row, returning FAILED would hide an unrecorded event.
          if (attempt === MAX_ATTEMPTS) throw err;
        } else {
          const errorClass = transportErrorClass(err);
          // The detail (errno, address, port) stays in the log, keyed by the
          // delivery id; the row and the API only ever get the class word.
          this.logger.warn(
            `Delivery attempt ${attempt}/${MAX_ATTEMPTS} failed (ref=${deliveryId}, class=${errorClass}): ${redactError(err)}`,
          );
          if (errorClass === 'blocked') {
            // A refused target is not transient: do not retry, never POST.
            return {
              deliveryId,
              status: WebhookDeliveryStatus.FAILED,
              responseCode: null,
              attempts: postAttempts,
              error: errorClass,
            };
          }
          // Network/timeout/DNS error: no HTTP status.
          lastCode = null;
          lastError = errorClass;
        }
      }

      // Backoff before the next attempt (skip after the final attempt).
      if (attempt < MAX_ATTEMPTS) {
        await this.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
      }
    }

    return {
      // Exhausting row creation throws above, so transport failures have an id.
      deliveryId: deliveryId!,
      status: WebhookDeliveryStatus.FAILED,
      responseCode: lastCode,
      attempts: postAttempts,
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
