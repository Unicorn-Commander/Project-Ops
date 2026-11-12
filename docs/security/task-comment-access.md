# Task comment access rules

Who can read, write, edit and delete task comments in Project-Ops, as the code
enforces it. Source of truth: the comment routes in
`backend/src/tasks/tasks.controller.ts`, the service methods in
`backend/src/tasks/tasks.service.ts`, the guards they run through, the RLS
policies, and the integration suite
`backend/tests/integration/tasks/task-comments-rbac.integration.test.ts`
(merged in PR #83). All line references are on `main`.

## Routes

| Method + path | Handler | Route |
|---|---|---|
| `GET /api/v1/tasks/:id/comments` | list | tasks.controller.ts:235 |
| `POST /api/v1/tasks/:id/comments` | create | tasks.controller.ts:222 |
| `PATCH /api/v1/tasks/comments/:commentId` | update | tasks.controller.ts:247 |
| `DELETE /api/v1/tasks/:id/comments/:commentId` | delete | tasks.controller.ts:261 |

The delete path accepts `:id` only for REST parity; ownership and workspace
scoping are resolved from the comment row itself (tasks.controller.ts:269-275).

## Enforcement layers

1. Authentication. A global `JwtAuthGuard` (app.module.ts:138-139) rejects a
   missing or invalid bearer token with 401 before any comment logic runs.
2. App role. The controller requires the user's app-level `User.role` to be
   `ADMIN`, `MANAGER` or `STAFF` (tasks.controller.ts:38-40); `RolesGuard`
   returns 403 for anyone else, e.g. `CLIENT` (roles.guard.ts:32). No test in
   the PR #83 suite covers this layer.
3. Workspace membership. A global `WorkspaceMembershipGuard`
   (app.module.ts:146-147) resolves the target workspace and, with tenancy
   enabled, throws 403 when the caller has no active membership
   (membership.service.ts:205-210) or is not a member of the requested
   workspace (membership.service.ts:212-217).
4. Workspace write role. For every non-GET the guard additionally calls
   `assertCanWrite` (workspace-membership.guard.ts:119-136), which 403s unless
   the caller holds an ACTIVE workspace membership with role `MEMBER` or higher
   (membership.service.ts:245-268). A `VIEWER` member therefore reads but
   cannot write.
5. Row ownership in the service. Edit and delete check the comment's `authorId`
   against the caller plus the app-level role fallbacks described below.
6. Row-level security. `task_comments` is RLS-scoped: `ENABLE` + `FORCE` plus a
   `workspace_isolation` policy matching `workspaceId` to the
   `app.current_workspace` GUC (migration.sql:263-278 in
   `backend/prisma/migrations/20260603051046_suite_tenancy_rls_roles/`), set per
   transaction by `withWorkspace` (prisma.service.ts:129). A comment id from
   another tenant is invisible, so edit and delete report 404, not 403
   (tasks.service.ts:1282-1284, tasks.service.ts:1327-1329).

## Rules, status codes, and proving tests

All tests are in
`backend/tests/integration/tasks/task-comments-rbac.integration.test.ts` with
tenancy enabled (line 45). "403" is the HTTP status a refused caller receives.

| Rule | Enforced at | Refused status | Test |
|---|---|---|---|
| An active workspace member (role `MEMBER`) can list and post comments | tasks.service.ts:1149-1212, tasks.service.ts:1221-1261 | n/a (200 list, 201 post) | "allows an active workspace member to list and post comments", lines 211-227 |
| A non-member of the workspace is refused on list, post, edit and delete, with no write | workspace-membership.guard.ts:105 via membership.service.ts:212-217 | 403 | "rejects a non-member on list, post, edit, and delete without writing", lines 229-264 |
| A `VIEWER` workspace member cannot post | workspace-membership.guard.ts:135 via membership.service.ts:245-268 | 403 | "rejects a VIEWER workspace member from posting and leaves the count unchanged", lines 320-329 |
| The author can edit their own comment | tasks.service.ts:1286-1289 | n/a (200) | "enforces author ownership, ADMIN edit, and MANAGER delete rules", lines 274-278 |
| The author can delete their own comment | tasks.service.ts:1331-1339 | n/a (200) | same test, lines 280-283 |
| Another member who is not the author cannot edit | tasks.service.ts:1286-1289 | 403 | same test, lines 285-291 |
| Another member who is not the author cannot delete | tasks.service.ts:1331-1339 | 403 | same test, lines 292-295 |
| An app-level `ADMIN` can edit any comment in their workspace | tasks.service.ts:1286 | n/a (200) | same test, lines 297-301 |
| An app-level `MANAGER` cannot edit others' comments | tasks.service.ts:1286 | 403 | same test, lines 303-306 |
| An app-level `MANAGER` can delete any comment in their workspace | tasks.service.ts:1331-1334 | n/a (200) | same test, lines 308-317 |

Summary of the decision rules:

- Read: any authenticated user with an active membership in the comment's
  workspace, at any workspace role including `VIEWER`
  (tasks.service.ts:1221-1261; membership gate at
  workspace-membership.guard.ts:105).
- Write (create): any active member with workspace role `MEMBER` or higher
  (membership.service.ts:253-267); no per-task permission is checked, and a
  task outside the caller's workspace is 404 (tasks.service.ts:1160-1166).
- Edit: author or app-level `User.role === ADMIN` only (tasks.service.ts:1286);
  everyone else in the workspace gets 403 (tasks.service.ts:1287-1289).
- Delete: author, app-level `ADMIN`, or app-level `MANAGER`
  (tasks.service.ts:1331-1334); everyone else gets 403
  (tasks.service.ts:1335-1339).

Note that the edit and delete role fallbacks read the app-wide `User.role`
(`ADMIN` / `MANAGER`), not the per-workspace `WorkspaceRole`; the workspace
membership checks above still apply first, so an `ADMIN` who is not a member of
the workspace is still 403'd by the guard.

## Edge cases

- Empty or whitespace-only content on edit is 400 before any permission check
  (tasks.service.ts:1269-1272).
- A comment id that does not exist, or exists in another workspace (hidden by
  RLS), is 404 on edit and delete (tasks.service.ts:1282-1284,
  tasks.service.ts:1327-1329).
- Writes to a workspace that is suspended, archived or deleting are refused
  with a 403 problem document for all non-GET methods
  (workspace-membership.guard.ts:119-130, membership.service.ts:148-153).
- Not covered by the PR #83 suite: `VIEWER` read access, the app-role floor
  (`CLIENT` refusal), and cross-workspace id probing.
