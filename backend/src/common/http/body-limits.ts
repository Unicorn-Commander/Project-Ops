import express from 'express';
import type { RequestHandler } from 'express';

/**
 * PO-UP-2: request body size limits.
 *
 * The global JSON/urlencoded limit used to be 100mb for EVERY route, which let
 * any authenticated caller force the process to buffer 100mb per request. The
 * default is now 1mb; only the routes that genuinely carry a large body keep a
 * larger limit. These are the ONLY JSON routes that can legitimately exceed 1mb
 * today (verified against main):
 *
 *   - POST /api/v1/mcp  (MCP streamable endpoint, all methods)
 *       upload_document sends base64 bytes capped at 25 MB decoded
 *       (mcp/mcp.tools.ts MAX_BYTES = 25 * 1024 * 1024).
 *   - POST /api/v1/federation/quotes/accepted
 *       pdf.base64 is capped at 25 MB decoded
 *       (quotes/quote-federation.util.ts QUOTE_PDF_MAX_BYTES = 25 * 1024 * 1024).
 *
 * Multipart document upload (POST /api/v1/documents/upload) is NOT affected: it
 * is parsed by Multer with its own fileSize limit, not by express.json.
 *
 * 40mb comfortably holds a 25 MB binary as base64 (~33.4 MB) plus JSON framing.
 */
export const DEFAULT_BODY_LIMIT = '1mb';
export const LARGE_BODY_LIMIT = '40mb';

/** Paths (including the global API prefix) that keep the larger body limit. */
export function largeBodyPaths(apiPrefix: string): Set<string> {
  const prefix = apiPrefix.startsWith('/') ? apiPrefix : `/${apiPrefix}`;
  return new Set([
    `${prefix}/mcp`,
    `${prefix}/federation/quotes/accepted`,
    // The MCP endpoint is also reachable without the prefix for RFC 9728
    // metadata; those are bodyless GETs, but match the bare path too so a
    // non-default prefix never silently drops the large limit.
    '/mcp',
    '/federation/quotes/accepted',
  ]);
}

/**
 * F6: normalise a request path before the exact-path match so a trailing slash
 * or a different case still hits the large-body set (e.g. `/api/v1/mcp/` gets
 * the same limit as `/api/v1/mcp`). Lowercase and strip ONE trailing slash
 * (never the root).
 */
function normalizePath(raw: string): string {
  let p = (raw || '').split('?')[0].toLowerCase();
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * Build the body-parsing middleware. Large-body routes are parsed with the
 * larger limit; everything else falls back to the 1mb default. The first
 * matching parser consumes the stream, so the smaller parser no-ops on the
 * large routes (body-parser skips an already-parsed request).
 */
export function createBodyParserMiddleware(apiPrefix: string): RequestHandler {
  const large = new Set([...largeBodyPaths(apiPrefix)].map(normalizePath));
  const largeJson = express.json({ limit: LARGE_BODY_LIMIT });
  const largeForm = express.urlencoded({ limit: LARGE_BODY_LIMIT, extended: true });
  const smallJson = express.json({ limit: DEFAULT_BODY_LIMIT });
  const smallForm = express.urlencoded({ limit: DEFAULT_BODY_LIMIT, extended: true });

  return function bodyLimits(req, res, next) {
    const path = normalizePath(req.path || '');
    if (large.has(path)) {
      return largeForm(req, res, () => largeJson(req, res, next));
    }
    return smallForm(req, res, () => smallJson(req, res, next));
  };
}
