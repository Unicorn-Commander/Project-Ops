import { v4 as uuidv4 } from 'uuid';

/**
 * Object-key ownership for Document storage. All workspaces share one MinIO
 * bucket, so the object key is the only tenancy marker on a stored file. The
 * server owns every key: clients never choose one, and every read/delete path
 * checks the stored key against the REQUEST's workspace before touching
 * storage (isKeyInWorkspace).
 */

export const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB in bytes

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
