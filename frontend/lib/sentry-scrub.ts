/**
 * PO157-R3-P3-3: the browser Sentry SDK records page URLs (event.request.url,
 * navigation breadcrumbs) and can do so before the signup page has cleared
 * the invitation token from the address bar. These helpers replace a token
 * in any URL-like string before an event or breadcrumb leaves the browser:
 * a "token=" fragment or query parameter, and the token segment of the old
 * /auth/client-signup/<token> and /auth/contact-signup/<token> links.
 *
 * PO-LOGLEAK-1 (PO-LL-1): presigned MinIO/S3 upload URLs reach breadcrumbs
 * (upload-service.ts posts to upload.uploadUrl), so every X-Amz-* query value
 * (X-Amz-Credential, X-Amz-Signature, X-Amz-Security-Token, ...) and any
 * signature= / sig= value is masked to the same marker. Parameter NAMES are
 * kept so the log line still says which signer was on the URL.
 */

export const SCRUBBED = "[Filtered]";

// PO-157-G-1 r2: also match a `token=` at the START of a string, so a span's
// url.query / http.query / http.fragment (which hold the raw query string with
// no leading `?`/`#`/`&`) is scrubbed the same way a full URL is. The whole
// separator+`token=` is captured so the replacement keeps it (names kept).
const TOKEN_PARAM = /((?:^|[#?&])token=)[^&#\s"']*/gi;
const TOKEN_PATH = /(\/auth\/(?:client|contact)-signup\/)[^/?#\s"']+/gi;
const SIGNED_QUERY_PARAM = /([?&](?:x-amz-[\w.-]+|signature|sig)=)[^&#\s"']*/gi;

/** The string with any invitation token replaced; other values unchanged. */
export function scrubTokenUrl<T>(value: T): T {
  if (typeof value !== "string") return value;
  return value
    .replace(TOKEN_PARAM, `$1${SCRUBBED}`)
    .replace(TOKEN_PATH, `$1${SCRUBBED}`)
    .replace(SIGNED_QUERY_PARAM, `$1${SCRUBBED}`) as T;
}

type Bag = Record<string, unknown>;

function scrubFields(bag: Bag | undefined | null, fields: string[]): void {
  if (!bag || typeof bag !== "object") return;
  for (const field of fields) {
    if (field in bag) bag[field] = scrubTokenUrl(bag[field]);
  }
}

/** PO-157-G-1 r2: scrub EVERY string value in a bag (span.data, trace data). */
function scrubAllStrings(bag: Bag | undefined | null): void {
  if (!bag || typeof bag !== "object") return;
  for (const key of Object.keys(bag)) {
    if (typeof bag[key] === "string") bag[key] = scrubTokenUrl(bag[key]);
  }
}

type BreadcrumbLike = { message?: string; data?: Bag | null };

/** Sentry beforeBreadcrumb: navigation from/to, fetch/xhr url, message. */
export function scrubBreadcrumb<B extends BreadcrumbLike>(breadcrumb: B): B {
  scrubFields(breadcrumb as unknown as Bag, ["message"]);
  scrubFields(breadcrumb.data, ["from", "to", "url"]);
  return breadcrumb;
}

type EventLike = {
  message?: string;
  transaction?: string;
  request?: { url?: string; query_string?: unknown; headers?: Bag } | null;
  breadcrumbs?: BreadcrumbLike[] | null;
  contexts?: Record<string, Bag | undefined> | null;
  tags?: Bag | null;
  spans?: Array<{ data?: Bag | null; description?: string } | null> | null;
};

/** Sentry beforeSend / beforeSendTransaction: every place a page URL lands. */
export function scrubEvent<E extends EventLike>(event: E): E {
  scrubFields(event as unknown as Bag, ["message", "transaction"]);
  if (event.request) {
    scrubFields(event.request as Bag, ["url", "query_string"]);
    scrubFields(event.request.headers, ["Referer", "referer"]);
  }
  for (const breadcrumb of event.breadcrumbs ?? []) scrubBreadcrumb(breadcrumb);
  // PO-157-G-1: a trace/span carries the page URL in data (http.url, url,
  // http.target, url.full, url.query, http.query, http.fragment, ...) and in
  // description. PO-157-G-1 r2: scrub EVERY string value in span.data and the
  // trace data (not an allow-list of four keys) plus the description, so a
  // token in an old /auth/client-signup/<token> link never leaves through a
  // span under whatever key the SDK used, not just the request/breadcrumb
  // fields.
  scrubAllStrings(event.contexts?.trace?.data as Bag | undefined);
  scrubFields(event.tags, ["url", "http.url", "http.target"]);
  for (const span of event.spans ?? []) {
    if (!span) continue;
    scrubAllStrings(span.data);
    span.description = scrubTokenUrl(span.description);
  }
  return event;
}

/**
 * PO157-R4-P3-1: the three hooks, spread into every runtime's Sentry.init
 * (instrumentation-client.ts, sentry.server.config.ts,
 * sentry.edge.config.ts). An old /auth/client-signup/<token> link that
 * reaches the Next server lands in event.request.url there too.
 */
export const sentryScrubHooks = {
  beforeBreadcrumb: <B extends BreadcrumbLike>(breadcrumb: B): B => scrubBreadcrumb(breadcrumb),
  beforeSend: <E extends EventLike>(event: E): E => scrubEvent(event),
  beforeSendTransaction: <E extends EventLike>(event: E): E => scrubEvent(event),
};
