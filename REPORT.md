# Task 9e977c9f: PO-154-P3b re-validate recurrence instance assignee

Branch agent/corporal-qwen/9e977c9f (base main). One commit. No migration, no
change to who can see or edit tasks, no cross-tenant surface.

## What changed
- tasks-recurrence.service.ts: a recurrence instance copied
  template.assignedToId with no check, so a user who left the workspace was
  still assigned (dangling Task->User FK; the create would 500 the whole
  workspace pass). New private resolveInstanceAssignee re-validates the
  template's assignee against the instance's workspace by reusing the SHARED
  helper common/workspace/assignee-membership.ts assertAssigneeInWorkspace
  (the same rule the task create/update path uses; no new rule), with enforce
  = tenancyEnabled, inside the same runInWorkspace tx the create uses. Still a
  member -> assignee kept; not a member / user gone -> instance created
  UNASSIGNED (assignedToId null) plus one warn line with the template id (no
  user email). Only the expected 404 is absorbed; a real DB error still
  propagates and fails the workspace pass as before. The template row is never
  touched. ConfigService added to the ctor (it is @Global).
- tasks-recurrence.service.spec.ts: makeService gains env + user/membership
  stubs (default: assignee exists and is ACTIVE) and the 3-arg ctor. New tests:
  (a) active member -> assignee kept (asserts user + membership lookups ran);
  (b) membership gone -> unassigned; (c) REVOKED membership -> unassigned.

## Verification (host, node 22.23.3)
- npm ci; npx prisma generate. Then: npx tsc --noEmit -> TSC_EXIT=0.
- npx eslint <both changed files> --max-warnings 0 -> ESLINT_EXIT=0 (CI lints
  each changed file in full). npm run build -> BUILD_EXIT=0.
- npm test -- --ci --runInBand --runTestsByPath
  src/tasks/tasks-recurrence.service.spec.ts -> PASS, 12 passed, 12 total
  (9 original + 3 new).

## REVERT PROOF
- Reverted the create to `assignedToId: template.assignedToId` (fix off): all
  3 new tests FAILED; test (b) detail `expect(assignedToId).toBeNull()`
  Received: "u-assignee" (stale copy). Restored the fix: all 12 pass again.

## Left / decisions for Aaron
- None. Scope held to the fence; no DB, container, or live host touched.
