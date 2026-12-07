/**
 * Single redaction helper for error text that may be logged (and, for the
 * public health/documents surfaces, must NEVER be returned verbatim).
 *
 * Connection / storage errors routinely embed secrets in their message:
 *  - a Prisma connection failure quotes the DATABASE_URL, whose userinfo
 *    (`user:password@host`) carries the database password;
 *  - a MinIO / S3 failure quotes a presigned URL whose query string carries
 *    `X-Amz-Credential` (the access key id) and `X-Amz-Signature`.
 *
 * `redactError` turns any thrown value into a log-safe string that:
 *  1. replaces the userinfo (`user[:password]@`) of any URL with the marker
 *    `[REDACTED]@` — the userinfo region is bounded to the URL authority (it
 *    stops at whitespace, quotes, commas and braces) and runs through the LAST
 *    `@` inside it so passwords containing `@`, `/`, `#` are still covered, and
 *  2. drops secret params by NAME (anything containing password / passwd /
 *     pwd / secret / token / key / credential / signature, case-insensitive),
 *    in URL query form (`?password=..&`), libpq keyword form (`password=..`
 *    separated by spaces, as in a conninfo string), and quoted form
 *    (`password=".."`, `password: ".."`, `"password":".."`), where the value
 *    (spaces included) is replaced by the `[REDACTED]` marker.
 *
 * It is intentionally conservative: it never invents content, and on anything
 * it cannot describe it returns a fixed, non-throwing fallback.
 */

// A URL scheme followed by `://`, then the userinfo region up to the LAST `@`
// of the URL authority. The region is bounded to the authority: it stops at
// whitespace, quotes, angle brackets, commas and `}` so a JSON log line such as
// {"url":"postgres://u:REMOVED@h/db","owner":"a@b.com"} cannot run past the closing
// quote into a later `@`. Real passwords legitimately contain `@`, `/` and
// `#`, so the region may contain them; the match ends at the last `@` inside
// the authority and the URL remainder (host, path, query) is kept. A bare
// `name@host` email never matches because there is no `scheme://` before it.
// The redaction marker `[REDACTED]@` replaces the credential part.
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s"'<>,}]*@/gi;
const URL_USERINFO_MARKER = '$1[REDACTED]@';

// Name fragments that mark a param as carrying a credential. Matched as
// substrings, case-insensitively, so accessKey / secretKey / X-Amz-Signature /
// X-Amz-Credential / X-Amz-Security-Token / password / passwd / pwd are all
// caught.
const SECRET_NAME_CORE = 'password|passwd|pwd|secret|token|key|credential|signature';
// Match every query name so percent escapes can be decoded before deciding
// whether it carries a secret. Leave a trailing & for the next match.
// Name class keeps a literal space and a literal tab (a tab, like a space, may
// sit between the '?'/'&' and the name) but drops a stray ? so a name never
// spans a new query separator, and drops CR/LF (the only whitespace that is a
// boundary a name may not cross) so prose is not over-deleted (PO-F215-1
// NEW-1 / NEW-1b).
const QUERY_PARAM = /([?&])([^&#?="\n\v\f\r"'<>,;)}]+)(=[^&#\s"'<>,;)}]*)?/g;
const SECRET_QUERY_CORE = new RegExp(`${SECRET_NAME_CORE}|auth|session|jwt|bearer|cookie`, 'i');
const SECRET_QUERY_EXACT = new Set(['code', 'invite', 'ticket', 'sig']);

function hasSecretQueryName(name: string): boolean {
  // Core terms are substrings. Short ambiguous terms must be complete words.
  // A query name can be separated from the surrounding text by a '?' or '&'
  // that the scanner did not consume (PO-F215-1 NEW-1: "failed? ...?code=x"
  // used to fail OPEN because the exact word was read as "failed?code"), or by
  // a space or tab between the separator and the name (PO-F215-1 NEW-1b:
  // "x?\tcode=x" used to fail OPEN), so the name is split on ANY non-name
  // character: '+' (a form-encoded space), a raw space or tab, and the
  // punctuation that separates prose from the query; '\tcode' resolves to the
  // word 'code'.
  const words = name.split(/[^A-Za-z0-9_-]+/).filter(Boolean);
  return (
    SECRET_QUERY_CORE.test(name) || words.some((word) => SECRET_QUERY_EXACT.has(word.toLowerCase()))
  );
}

function isSecretQueryName(rawName: string, includeXAmz: boolean): boolean {
  let name = rawName;
  try {
    for (let round = 0; round < 5 && name.includes('%'); round++) {
      const decoded = decodeURIComponent(name);
      if (decoded === name) break;
      name = decoded;
    }
  } catch {
    // A malformed escape prevents reliable classification: fail closed.
    return true;
  }
  // More than five encoding layers (or a literal %) cannot be classified safely.
  return (
    name.includes('%') || hasSecretQueryName(name) || (includeXAmz && /^X-Amz[-+\s]/i.test(name))
  );
}

function stripSecretQueryParams(input: string, includeXAmz = false): string {
  // Build the output in ONE pass (PO-F215-1 NEW-2): the previous version
  // re-sliced the whole string on every removal, which is quadratic (640 KB
  // took ~18 s; redactText runs on exception.message/stack from sentry.filter).
  // Here we scan the ORIGINAL string once, record the [start, end) range of
  // each secret param to drop, then emit the kept gaps and join once. The
  // output is byte-identical to the re-slicing version: a trailing param
  // keeps its leading separator (? or &) and drops name + value + the
  // following '&'; a non-trailing (last) param drops its separator too.
  const parts: string[] = [];
  let cursor = 0;
  QUERY_PARAM.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUERY_PARAM.exec(input)) !== null) {
    const end = match.index + match[0].length;
    const after = input[end];
    // A query name is only a param if it carries a value or is followed by
    // '&'. A bare name in prose ("What happened? The session expired ...")
    // has neither and must be left untouched (PO-F215-1 NEW-1).
    if (match[3] === undefined && after !== '&') continue;
    if (!isSecretQueryName(match[2], includeXAmz)) continue;

    // Drop the param. A trailing param keeps its separator (it opens the next
    // kept param) and also consumes the '&' that followed it; a last param
    // drops its separator as well.
    const dropStart = after === '&' ? match.index + 1 : match.index;
    const dropEnd = after === '&' ? end + 1 : end;
    if (dropStart > cursor) parts.push(input.slice(cursor, dropStart));
    cursor = dropEnd;
    // Continue scanning after the removed span, not from the start, so a long
    // query is scanned only once.
    QUERY_PARAM.lastIndex = end;
  }
  parts.push(input.slice(cursor));
  return parts.join('');
}
// Quoted-value keyword forms: password="a b", password: "a b", "password":"a b",
// the single-quoted forms password='a b', and the backslash-escaped forms that
// appear inside a JSON string value (JSON-in-JSON: password=\"a b\"). A run of
// up to THREE backslashes may precede each quote — of the KEY as well as of the
// VALUE (PO146-R5-1: an escaped key like \"password\" leaked completely); the
// run is captured and re-emitted so the enclosing JSON stays parseable. The run
// is BOUNDED at 3 (PO146-R6-1): an unbounded `\\*` backtracks quadratically on
// long backslash runs (ReDoS — error text can carry user input), and depth-2
// nesting (the deepest shape pinned in the specs) needs at most 3. The
// unescaped branches consume escape pairs (`(\\.|[^"\\])*`) so an escaped
// quote inside the value does not end it early; the escaped branches consume
// `\\` pairs and stop at the closing `\"` / `\'`. The value (spaces included)
// is replaced by the `[REDACTED]` marker, keeping the surrounding JSON
// parseable.
// NAME ANCHOR (PO146-R7-1, ReDoS): the name group is preceded by `(?<!\w)` so
// a name can only start at a word boundary, and its lead/trail word runs are
// bounded to `\w{0,64}`; an unanchored `\w*…\w*` backtracked super-linearly
// on long word runs (100 KB of "a" took ~9 s — error text can carry user
// input). Real credential names sit at word boundaries, and the specs show
// the redaction output is byte-identical to the unbounded form.
// DEPTH LIMIT (PO146-R5-2, out of scope): the value grammar understands ONE
// level of JSON-in-JSON escaping. Deeper nesting (e.g. `password=\\\"a b\\\"`
// from two levels of JSON.stringify) is NOT guaranteed to be handled cleanly
// and must not be chased; the spec named for PO146-R5-2 pins today's behaviour.
const SECRET_QUOTED = new RegExp(
  `(\\\\{0,3})(["']?)(?<!\\w)(\\w{0,64}(?:${SECRET_NAME_CORE})\\w{0,64})(\\\\{0,3})\\2(\\s*[:=]\\s*)` +
    `(?:` +
    `"((?:\\\\.|[^"\\\\])*)"|` +
    `(\\\\{0,3})"((?:\\\\\\\\|[^"\\\\])*)\\7"|` +
    `'((?:\\\\.|[^'\\\\])*)'|` +
    `(\\\\{0,3})'((?:\\\\\\\\|[^'\\\\])*)\\10'` +
    `)`,
  'gi',
);
// The libpq / conninfo keyword form: `name=value` pairs separated by spaces
// (e.g. `host=db user=app password=s3cret dbname=x`). Requires a word boundary
// at the start of the token so URL params (`?password=`) are left to
// SECRET_PARAM and never double-processed. A value that is already the
// `[REDACTED]` marker (optionally quote- or escape-quoted) is left in place so
// the keyword pass never eats the marker the quoted pass just wrote. The name
// word runs are bounded to `\w{0,64}` (PO146-R7-1, same ReDoS class as
// SECRET_QUOTED): unbounded `\w*` after the core scanned to end-of-string at
// every keyword offset (`'password'.repeat(5000)` took ~110 ms).
const SECRET_KEYWORD = new RegExp(
  `(?:^|\\s)(\\w{0,64}(?:${SECRET_NAME_CORE})\\w{0,64})=(?!\\\\?["']?\\[REDACTED\\])\\S+`,
  'gi',
);

/** Strip URL userinfo and secret query params from a plain string. */
export function redactText(input: string): string {
  let out = input.replace(URL_USERINFO, URL_USERINFO_MARKER);

  // Quoted keyword values first, so the unquoted keyword pass below never
  // half-eats a quoted value at its first space.
  out = out.replace(
    SECRET_QUOTED,
    (
      _m,
      keyLead: string,
      quote: string,
      name: string,
      keyTrail: string,
      sep: string,
      dq: string,
      dqLead: string,
      dqe: string,
      sq: string,
      sqLead: string,
      _sqe: string,
    ) => {
      const head = `${keyLead}${quote}${name}${keyTrail}${quote}${sep}`;
      if (dq !== undefined) return `${head}"[REDACTED]"`;
      if (dqe !== undefined) return `${head}${dqLead}"[REDACTED]${dqLead}"`;
      if (sq !== undefined) return `${head}'[REDACTED]'`;
      return `${head}${sqLead}'[REDACTED]${sqLead}'`;
    },
  );

  out = stripSecretQueryParams(out);

  // libpq keyword form (space-separated `password=...` pairs).
  out = out.replace(SECRET_KEYWORD, '');

  return out;
}

/**
 * Describe a thrown value as a short, secret-free string. Errors keep their
 * name/message plus the non-secret diagnostic fields (code, statusCode, ...)
 * that make a MinIO/Prisma failure actionable; everything else is stringified
 * defensively so logging can never throw or leak an arbitrary object graph.
 */
function describe(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof Error) {
    const parts = [input.name, input.message].filter(Boolean);
    appendDiagnosticFields(parts, input);
    return parts.join(': ');
  }
  if (input === null) return 'null';
  if (input === undefined) return 'undefined';
  if (typeof input === 'object') {
    const parts: string[] = [];
    appendDiagnosticFields(parts, input);
    if (parts.length) return parts.join(': ');
    try {
      return JSON.stringify(input);
    } catch {
      return String(input);
    }
  }
  return String(input);
}

function appendDiagnosticFields(parts: string[], source: unknown): void {
  const obj = source as Record<string, unknown>;
  for (const key of ['code', 'statusCode', 'errno', 'syscall', 'hostname']) {
    const value = obj?.[key];
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(`${key}=${value}`);
    }
  }
}

/** Redacted, log-safe rendering of any thrown value. */
export function redactError(input: unknown): string {
  return redactText(describe(input));
}

/**
 * PO-SSO-2: redact the single-use invite token that rides in the PATH of
 * `POST /auth/client-signup/:token` (and its query, if ever echoed). The token
 * is a bearer credential: anyone who replays it joins the invited workspace as
 * the invited member, so it must never reach the logs or Sentry.
 *
 * This is deliberately route-specific rather than a generic "hide path
 * segments" rule: most path segments are safe to log, and over-broad masking
 * would hide the route from operators. It matches the exact segment
 * `client-signup/<token>` — the token is a single non-slash, non-empty path
 * segment — and replaces ONLY the token with the marker, leaving the route
 * prefix intact so the log line still names the endpoint. A trailing slash or
 * a query string on the same path is left for the rest of the redactor.
 */
const CLIENT_SIGNUP_TOKEN = /\/client-signup\/(?!\/)([^/?#\s]+)/gi;

export function redactRequestUrl(input: string): string {
  if (!input) return input;
  const pathRedacted = input.replace(CLIENT_SIGNUP_TOKEN, '/client-signup/[REDACTED]');
  const queryStart = pathRedacted.indexOf('?');
  if (queryStart === -1) return pathRedacted;
  // Request URLs also suppress every X-Amz-* query field, including fields
  // that redactText preserves in general diagnostic text.
  const query = stripSecretQueryParams(redactText(pathRedacted.slice(queryStart)), true);
  return pathRedacted.slice(0, queryStart) + query;
}
