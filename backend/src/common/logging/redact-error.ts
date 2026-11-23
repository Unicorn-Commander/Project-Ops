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
 *  1. strips the userinfo (`user[:password]@`) from any URL, and
 *  2. drops secret query params (accessKey / secretKey / signature, plus the
 *     SigV4 carriers credential / security-token that hold the same secrets).
 *
 * It is intentionally conservative: it never invents content, and on anything
 * it cannot describe it returns a fixed, non-throwing fallback.
 */

// A URL scheme followed by `://`, then an optional `user[:password]@` userinfo.
// The userinfo char class excludes `/ ? # @` so it can never run past the
// authority into the path/query, and never matches a bare `name@host` email
// (there is no `scheme://` before it).
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*(?::[^\s/?#@]*)?@/gi;

// Query-param names that carry credentials. Matched case-insensitively and
// tolerant of `-`/`_` so the SigV4 forms (X-Amz-Signature, X-Amz-Credential,
// X-Amz-Security-Token) are caught alongside the plain accessKey/secretKey.
const SECRET_PARAM_NAME =
  '[^&#=\\s]*(?:access[-_]?key|secret[-_]?key|signature|credential|security[-_]?token)[^&#=\\s]*';
// A whole query param: its leading `?`/`&`, its (secret) name, its `=value`,
// and an optional trailing `&` so consecutive secrets collapse cleanly.
const SECRET_PARAM = new RegExp(`([?&])(${SECRET_PARAM_NAME})(=[^&#\\s]*)?(&)?`, 'gi');

/** Strip URL userinfo and secret query params from a plain string. */
export function redactText(input: string): string {
  let out = input.replace(URL_USERINFO, '$1');

  // Loop: removing one secret param can leave the next one without its leading
  // delimiter (the previous match consumed it), so re-scan until stable.
  let prev: string;
  do {
    prev = out;
    out = out.replace(
      SECRET_PARAM,
      (_m, delim: string, _name: string, _val: string, trailing: string) => {
        // When a trailing `&` was consumed, keep the leading delimiter so the
        // remaining params stay attached; otherwise drop the param and its `?`/`&`.
        return trailing ? delim : '';
      },
    );
  } while (out !== prev);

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
