import { v4 as uuidv4 } from 'uuid';

/**
 * Object-key ownership for Document storage. All workspaces share one MinIO
 * bucket, so the object key is the only tenancy marker on a stored file. The
 * server owns every key: clients never choose one, and every read/delete path
 * checks the stored key against the REQUEST's workspace before touching
 * storage (isKeyInWorkspace).
 */

export const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB in bytes

/** Lifetime of a signed upload (the POST policy expiry), in seconds. */
export const UPLOAD_URL_TTL_SECONDS = 3600;

/**
 * Extra time a PENDING upload row is kept after its signed upload expired
 * before the sweeper removes it and its object: an upload that started just
 * inside the window may still be finishing and about to be confirmed.
 */
export const PENDING_UPLOAD_GRACE_SECONDS = 3600;

/**
 * Hard byte cap for MCP get_document_content text extraction: the tool pulls
 * the object whole into memory to extract text, so it must never buffer more
 * than a small document. Larger objects are refused (the download URL is the
 * way to get them).
 */
export const MCP_CONTENT_EXTRACT_LIMIT = 10 * 1024 * 1024; // 10MB in bytes

const SAFE_EXTENSION = /^[a-z0-9]{1,10}$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** Lower-cased extension of a client file name, or 'bin' if not [a-z0-9]{1,10}. */
export function safeExtension(fileName: string | undefined | null): string {
  const name = String(fileName ?? '');
  if (!name.includes('.')) return 'bin';
  const ext = name.split('.').pop()!.toLowerCase();
  return SAFE_EXTENSION.test(ext) ? ext : 'bin';
}

/** The prefix every new document object of a workspace lives under. */
export function documentKeyPrefix(workspaceId: string): string {
  return `documents/${workspaceId}/`;
}

/** A fresh, server-chosen key for a new document object in `workspaceId`. */
export function newDocumentKey(workspaceId: string, fileName: string): string {
  return `${documentKeyPrefix(workspaceId)}${uuidv4()}.${safeExtension(fileName)}`;
}

/** True when `key` has exactly the shape newDocumentKey issues for `workspaceId`. */
export function isIssuedKeyFor(key: unknown, workspaceId: string): boolean {
  if (typeof key !== 'string' || !workspaceId) return false;
  const prefix = documentKeyPrefix(workspaceId);
  return (
    key.startsWith(prefix) &&
    new RegExp(`^${UUID}\\.[a-z0-9]{1,10}$`).test(key.slice(prefix.length))
  );
}

export interface KeyedDocument {
  s3Key: string;
  workspaceId: string;
}

/**
 * Whether a document row's stored key belongs to the request's workspace by
 * shape alone. The row must be in that workspace, and its key must be:
 *  - `documents/<ws>/...`   current server-issued keys;
 *  - `quotes/<ws>/...`      accepted-quote PDFs (quote-federation.util.ts);
 *  - `unassigned/<uuid>.<ext>`, the legacy no-project shape (no owner in the key).
 * The other legacy shape, `projects/<projectId>/<uuid>.<ext>`, needs a DB
 * check that the project is in the workspace: see legacyProjectIdOf.
 */
export function isKeyInWorkspace(doc: KeyedDocument, workspaceId: string): boolean {
  const key = doc?.s3Key;
  if (!isPlainKey(key) || !workspaceId || doc.workspaceId !== workspaceId) return false;
  if (key.startsWith(documentKeyPrefix(workspaceId))) return true;
  if (key.startsWith(`quotes/${encodeURIComponent(workspaceId).replace(/%/g, '_')}/`)) return true;
  return new RegExp(`^unassigned/${UUID}\\.[^/]+$`).test(key);
}

/** The project id in a legacy `projects/<projectId>/<uuid>.<ext>` key, else null. */
export function legacyProjectIdOf(key: unknown): string | null {
  if (!isPlainKey(key)) return null;
  const m = new RegExp(`^projects/([^/]+)/${UUID}\\.[^/]+$`).exec(key);
  return m ? m[1] : null;
}

function isPlainKey(key: unknown): key is string {
  return (
    typeof key === 'string' && !key.includes('..') && !key.includes('//') && !key.includes('\\')
  );
}

/** The slice of a workspace tx the legacy-key check needs. */
export interface ProjectLookup {
  project: {
    findFirst(args: {
      where: { id: string; workspaceId: string };
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
}

/**
 * Full ownership check for a stored key, run inside the request's workspace
 * tx: isKeyInWorkspace, or a legacy `projects/<id>/...` key whose project is
 * in that workspace (RLS hides other workspaces' projects as well).
 */
export async function storageKeyOwned(
  tx: ProjectLookup,
  doc: KeyedDocument,
  workspaceId: string,
): Promise<boolean> {
  if (!doc || doc.workspaceId !== workspaceId) return false;
  if (isKeyInWorkspace(doc, workspaceId)) return true;
  const legacyProjectId = legacyProjectIdOf(doc.s3Key);
  if (!legacyProjectId) return false;
  const project = await tx.project.findFirst({
    where: { id: legacyProjectId, workspaceId },
    select: { id: true },
  });
  return !!project;
}

/**
 * Content types the app origin may render inline, chosen by the server from
 * the file's extension (never the client-supplied mime type). Anything else
 * is served as an attachment.
 */
const INLINE_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  txt: 'text/plain; charset=utf-8',
};

/** Inline content type for a file name, or null when it must be an attachment. */
export function inlineContentType(fileName: string): string | null {
  return INLINE_TYPES[safeExtension(fileName)] ?? null;
}

/**
 * PO-147-F2: whether a content type is one the app may serve inline (a value
 * in INLINE_TYPES) or the octet-stream fallback. The presign GET helper uses
 * this to refuse a caller-supplied type that would let a stored object render
 * as something other than an attachment or an allowlisted inline type.
 */
export function isInlineType(contentType: string): boolean {
  return (
    contentType === 'application/octet-stream' || Object.values(INLINE_TYPES).includes(contentType)
  );
}

/** A file name safe inside a quoted Content-Disposition filename parameter. */
export function dispositionFileName(fileName: string): string {
  return String(fileName ?? '').replace(/[^\x20-\x7e]|["\\]/g, '_') || 'download';
}

/**
 * Mime types a browser renders as a document that can run script. Storage is
 * a different origin but the SAME SITE as the app, so an uploaded HTML/SVG
 * page could read the site's cookies and call the app's APIs: these types
 * never reach a stored object, at upload (presign + confirm + proxy + MCP).
 *
 * PO-147-F3 (decided by Aaron, PWR-84 1d): the list is HTML and SVG only.
 * XML and script/code types are allowed: every download is forced to an
 * attachment with a server-derived Content-Type (application/octet-stream for
 * them), so they are saved, never rendered or run from storage.
 */
const DANGEROUS_MIME = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml']);

/** Lower-cased, no-parameter mime type. */
function mimeBase(mime: string | null | undefined): string {
  return String(mime ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

/** True when the mime type must never be served renderable from same-site storage. */
export function isDangerousMime(mime: string | null | undefined): boolean {
  return DANGEROUS_MIME.has(mimeBase(mime));
}

/**
 * Extensions a browser renders as a script-capable document (the same set as
 * the mime types above). The claimed mime type is optional and never stored,
 * so the file NAME is checked against this denylist at presign, confirm, proxy
 * upload and MCP upload: a caller who names an upload x.html with a harmless
 * claimed type is still refused.
 *
 * PO-147-F3 (decided by Aaron, PWR-84 1d): html, htm, svg, xhtml, shtml only.
 * Code files (js, mjs, jsx, ts, vue, ...) and xml are allowed.
 */
const DANGEROUS_EXTENSIONS = new Set(['html', 'htm', 'svg', 'xhtml', 'shtml']);

/** True when the file name's extension must never reach the shared bucket. */
export function isDangerousExtension(ext: string): boolean {
  return DANGEROUS_EXTENSIONS.has(ext.toLowerCase());
}

/**
 * A Content-Type the server stamps on every presigned download, derived from
 * the file's extension — never the client-chosen stored mime type (the same
 * rule /view uses; everything else falls back to application/octet-stream so
 * the browser can only save the file, never render it).
 */
export function safeDownloadType(fileName: string): string {
  return inlineContentType(fileName) ?? 'application/octet-stream';
}

/** Leading bytes each inline type must start with (txt is served as text/plain + nosniff). */
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  pdf: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  png: (b) =>
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  jpeg: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  gif: (b) => /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1')),
  webp: (b) =>
    b.subarray(0, 4).toString('latin1') === 'RIFF' &&
    b.subarray(8, 12).toString('latin1') === 'WEBP',
  txt: () => true,
};

/** Whether the file's first bytes match what its (allowlisted) extension claims. */
export function magicMatches(fileName: string, head: Buffer): boolean {
  const check = MAGIC[safeExtension(fileName)];
  return !!check && check(head);
}
