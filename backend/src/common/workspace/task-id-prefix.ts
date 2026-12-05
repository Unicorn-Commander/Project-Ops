import { Prisma } from '@prisma/client';
import { WorkspaceTxClient } from '../../prisma/prisma.service';

/**
 * Shared id-prefix resolution for UUID columns (task/project/document/comment
 * ids). Extracted verbatim from the MCP tools (mcp.tools.ts) so the REST
 * `GET /tasks/:id` route resolves an 8-char prefix exactly like the MCP
 * `get_task` tool — one implementation, no copy.
 *
 * Contract (unchanged from the MCP):
 *  - a full dashed UUID passes through unchanged (no prefix query);
 *  - 8–31 hex characters (dashes ignored) match ONLY rows the caller can
 *    already see: the caller's visibility filter is applied to the Prisma
 *    follow-up, and the raw LIKE runs on the workspace RLS transaction;
 *  - exactly one visible match → that id; zero → null (caller's not-found);
 *    two or more → AmbiguousIdPrefixError, never a silent pick;
 *  - shorter than 8 hex, non-hex, or longer than 31 → not a prefix: the
 *    original value passes through so existing exact-id paths keep working.
 */

/** Canonical dashed UUID (8-4-4-4-12). Full ids pass through unchanged. */
const MCP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Prefix candidates: hex + optional dashes, validated before any SQL. */
const MCP_PREFIX_CHAR_RE = /^[0-9a-f-]+$/;

export const MCP_ID_PREFIX_HINT =
  'Accepts the full UUID or an unambiguous prefix of 8+ characters.';

export type McpIdClass =
  | { kind: 'empty' }
  | { kind: 'uuid'; value: string }
  | { kind: 'prefix'; hex: string; display: string }
  | { kind: 'other'; value: string };

/**
 * Classify a task/project/document/comment id from an MCP tool argument.
 * Dashes are allowed and ignored when counting hex characters.
 */
export function classifyMcpId(raw: unknown): McpIdClass {
  const value = String(raw ?? '').trim();
  if (!value) return { kind: 'empty' };
  if (MCP_UUID_RE.test(value)) return { kind: 'uuid', value };
  const lower = value.toLowerCase();
  if (!MCP_PREFIX_CHAR_RE.test(lower)) return { kind: 'other', value };
  const hex = lower.replace(/-/g, '');
  if (hex.length >= 8 && hex.length <= 31) {
    return { kind: 'prefix', hex, display: value };
  }
  return { kind: 'other', value };
}

/** Thrown when a prefix matches two or more rows the caller can see. */
export class AmbiguousIdPrefixError extends Error {}

export function ambiguousIdPrefixError(prefix: string, n: number): Error {
  return new AmbiguousIdPrefixError(
    `ambiguous id prefix "${prefix}": ${n} matches, give more characters`,
  );
}

export type PrefixTable =
  | 'tasks'
  | 'projects'
  | 'documents'
  | 'task_comments'
  | 'task_dependencies'
  | 'time_entries'
  | 'organizations'
  | 'triage_proposals'
  | 'automation_rules';

/**
 * Prefix lookup for UUID columns. Parameterized LIKE only — the hex prefix is
 * validated to [0-9a-f] before interpolation as a bound value, never
 * concatenated into the SQL string. Runs on the workspace tx so RLS applies.
 * Visibility fencing happens in the Prisma follow-up (same filter as exact-id).
 */
export async function lookupPrefixIds(
  tx: WorkspaceTxClient,
  table: PrefixTable,
  hex: string,
): Promise<string[]> {
  if (typeof tx.$queryRaw !== 'function') return [];
  const like = `${hex}%`;
  let rows: Array<{ id: string }> = [];
  switch (table) {
    case 'tasks':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM tasks WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'projects':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM projects WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'documents':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM documents WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'task_comments':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM task_comments WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'task_dependencies':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM task_dependencies WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'time_entries':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM time_entries WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'organizations':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM organizations WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'triage_proposals':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM triage_proposals WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
    case 'automation_rules':
      rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM automation_rules WHERE REPLACE(id::text, '-', '') LIKE ${like} LIMIT 50`;
      break;
  }
  return (rows ?? []).map((row) => row.id).filter((id): id is string => !!id);
}

export async function pickUniquePrefixMatch(
  display: string,
  visible: Array<{ id: string }>,
): Promise<string | null> {
  if (visible.length === 0) return null;
  if (visible.length > 1) throw ambiguousIdPrefixError(display, visible.length);
  return visible[0].id;
}

/**
 * Full UUID → returned unchanged (no prefix query), or — when the caller
 * passes `verifyExact` (PO-CDX30-C2-R2-W2) — only after that check confirms
 * the row exists in the caller's scope; a failed check is a not-found (null),
 * the same answer a zero-match prefix gives. 8–31 hex (dashes ignored)
 * → unique visible row. Anything else → original value so existing exact-id
 * / projectNumber paths keep working. Zero prefix matches → null (caller's
 * not-found). Multiple visible matches → ambiguous error.
 */
export async function resolveClassifiedId(
  value: string,
  lookupPrefix: (classified: Extract<McpIdClass, { kind: 'prefix' }>) => Promise<string | null>,
  verifyExact?: (id: string) => Promise<boolean>,
): Promise<string | null> {
  const classified = classifyMcpId(value);
  if (classified.kind === 'empty') return null;
  if (classified.kind === 'uuid') {
    if (!verifyExact) return classified.value;
    return (await verifyExact(classified.value)) ? classified.value : null;
  }
  if (classified.kind === 'other') return classified.value;
  return lookupPrefix(classified);
}

/**
 * THE task-id resolver, shared by MCP `get_task` (via ProjectOpsTools) and the
 * REST `GET /tasks/:id` route. `visibility` is the caller's own filter — the
 * MCP passes its project visibility filter, REST passes the guest fence (or
 * nothing, since the workspace RLS tx already fences the workspace) — so a
 * prefix can only ever resolve to a task the caller could already fetch by
 * full id. Never wider than the exact-id path.
 */
export async function resolveTaskIdByPrefix(
  tx: WorkspaceTxClient,
  value: string,
  visibility: Prisma.TaskWhereInput,
): Promise<string | null> {
  return resolveClassifiedId(value, async (classified) => {
    const ids = await lookupPrefixIds(tx, 'tasks', classified.hex);
    if (ids.length === 0) return null;
    const visible = await tx.task.findMany({
      where: { id: { in: ids }, ...visibility },
      select: { id: true },
    });
    return pickUniquePrefixMatch(classified.display, visible);
  });
}
