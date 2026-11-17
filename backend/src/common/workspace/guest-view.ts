import {
  CLIENT_MASKED_PROJECT_FIELDS,
  CLIENT_MASKED_TASK_FIELDS,
} from '../serializers/client-metadata';

/**
 * What a workspace GUEST must never receive on a project-scoped response,
 * dropped at ANY depth of the payload (decision C of task ed38db55: a guest
 * may see the NAMES of the other people on their project, never an address).
 *
 * A recursive blocklist, like the CLIENT task-metadata mask: an allowlist per
 * route would silently drop every field added later, while this stays correct
 * for the fields it exists to protect wherever they appear (a nested
 * `createdBy`, a comment author, a project contact).
 */
const GUEST_BLOCKED_KEYS = new Set<string>([
  // Identity beyond a name.
  'username',
  'keycloakId',
  'password',
  // Money and commercial terms (the guest deny list includes billing).
  ...CLIENT_MASKED_PROJECT_FIELDS,
  ...CLIENT_MASKED_TASK_FIELDS,
  'invoiceNumber',
  'billingAmount',
  'amountPaid',
  'paymentStatus',
  'billingDate',
  'paymentDueDate',
  'paymentReceivedDate',
  'budgetSummary',
  'quote',
  'billRate',
  // Customer-Ops foreign ids inside metadata.
  'customer_ops_quote_id',
  'customer_ops_line_id',
  'schedule_ids',
]);

/** Any key that names an e-mail address or a phone number. */
const GUEST_BLOCKED_KEY_PATTERN = /e-?mail|phone/i;

export function isGuestBlockedKey(key: string): boolean {
  return GUEST_BLOCKED_KEYS.has(key) || GUEST_BLOCKED_KEY_PATTERN.test(key);
}

/**
 * A copy of `value` without the guest-blocked keys. Arrays and plain objects
 * are walked; everything else (Date, Decimal, Buffer, primitives) is returned
 * as is.
 */
export function redactForGuest<T>(value: T): T {
  if (Array.isArray(value)) return value.map(redactForGuest) as unknown as T;
  if (!value || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isGuestBlockedKey(key)) continue;
    out[key] = redactForGuest(item);
  }
  return out as T;
}

/** The MCP stream carries JSON text blocks; redact inside them too. */
export function redactMcpResultForGuest(result: any): any {
  if (!result || !Array.isArray(result.content)) return redactForGuest(result);
  return {
    ...result,
    content: result.content.map((block: any) => {
      if (block?.type !== 'text' || typeof block.text !== 'string') return block;
      try {
        return { ...block, text: JSON.stringify(redactForGuest(JSON.parse(block.text))) };
      } catch {
        return block;
      }
    }),
  };
}
