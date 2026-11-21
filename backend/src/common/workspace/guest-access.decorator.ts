import { SetMetadata } from '@nestjs/common';

/** Metadata key read by GuestAccessGuard, WorkspaceMembershipGuard and GuestViewInterceptor. */
export const GUEST_ACCESS_KEY = 'guestAccess';

/**
 * Where a guest-reachable route names the thing it reads or writes. The guard
 * resolves it to a project id inside the workspace transaction and requires a
 * `project_members` row for the guest on that project before the handler runs
 * (any role for a read; contributor or manager for a write).
 */
export interface GuestTarget {
  /** What the id identifies. */
  kind: 'project' | 'task' | 'taskComment' | 'comment' | 'document';
  /** Which part of the request carries the id. */
  from: 'param' | 'body';
  /** The param or body key. */
  key: string;
  /**
   * Reads of this target may name it by an 8+ hex id prefix: the guard
   * resolves it with the shared task-id prefix resolver UNDER THE GUEST'S OWN
   * FENCE (never wider than the exact-id check) before its role checks.
   * Writes always stay exact-id. Only the REST `GET /tasks/:id` route sets
   * this today, to match the service and the MCP `get_task` tool (task
   * e2b85cd2, follow-up of PR #135).
   */
  idPrefix?: boolean;
}

/**
 *  - `project`: a project-scoped route. The response is redacted for a guest.
 *    With a `target`, the guard checks the guest is on that project (404 if
 *    not). Without one the route is a LIST and the service fences the result.
 *    A method other than GET/HEAD/OPTIONS is refused unless `write` is true,
 *    and then needs a `target` and a contributor or manager role on it.
 *  - `project-manager`: like `project`, but a write needs PROJECT_MANAGER.
 *  - `self`: a personal route (own tokens, own password). No project check and
 *    no redaction.
 *  - `tools`: the handler does its own per-operation guest gating (the MCP
 *    endpoint, which allow-lists tools).
 */
export type GuestAccessScope = 'project' | 'project-manager' | 'self' | 'tools';

export interface GuestAccessMeta {
  scope: GuestAccessScope;
  target?: GuestTarget;
  write?: boolean;
}

/**
 * Mark a route as reachable by a workspace GUEST. Every route WITHOUT this
 * decorator answers 403 to a guest (default deny), so a new controller is
 * closed to guests until someone decides otherwise.
 */
export const GuestAccess = (
  scope: GuestAccessScope,
  options: { target?: GuestTarget; write?: boolean } = {},
) => SetMetadata(GUEST_ACCESS_KEY, { scope, ...options } satisfies GuestAccessMeta);

/** Shorthands for the common targets. */
export const guestTarget = {
  projectParam: (key = 'id'): GuestTarget => ({ kind: 'project', from: 'param', key }),
  projectBody: (key = 'projectId'): GuestTarget => ({ kind: 'project', from: 'body', key }),
  taskParam: (key = 'id'): GuestTarget => ({ kind: 'task', from: 'param', key }),
  taskParamWithPrefix: (key = 'id'): GuestTarget => ({
    kind: 'task',
    from: 'param',
    key,
    idPrefix: true,
  }),
  taskCommentParam: (key = 'commentId'): GuestTarget => ({
    kind: 'taskComment',
    from: 'param',
    key,
  }),
  commentParam: (key = 'id'): GuestTarget => ({ kind: 'comment', from: 'param', key }),
  documentParam: (key = 'id'): GuestTarget => ({ kind: 'document', from: 'param', key }),
};
