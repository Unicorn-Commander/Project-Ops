# Task 9e977c9f: PO-154-P3b re-validate recurrence instance assignee

Branch agent/corporal-qwen/9e977c9f (base main). Two commits (fix + r2). No
migration, no change to who can see or edit tasks, no cross-tenant surface.

## What changed
- ae8258f tasks-recurrence.service.ts: a recurrence instance copied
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
- ae8258f tasks-recurrence.service.spec.ts: makeService gains env +
  user/membership stubs (default: assignee exists and is ACTIVE) and the 3-arg
  ctor. New tests: (a) active member -> assignee kept (asserts the user +
  membership lookups ran); (b) membership gone -> unassigned; (c) REVOKED
  membership -> unassigned.
- 88296b2 (SEND-BACK r2) f92-precheck.spec.ts: it still built the service with
  two args, so resolveInstanceAssignee would call configService.get on
  undefined (TypeError) and ts-jest rejected the 2-arg ctor call. Passed a
  ConfigService stub (same shape as the recurrence spec) and gave the prisma
  mock the user + ACTIVE membership lookups assertAssigneeInWorkspace needs,
  so the spec keeps proving the F92 anchor behavior. grep backend/src for
  "new TasksRecurrenceService(" confirms this was the only other site.

## Verification (host, node 22.23.3)
- npm ci; npx prisma generate. Then: npx tsc --noEmit -> TSC_EXIT=0.
- npx eslint src/tasks/f92-precheck.spec.ts --max-warnings 0 -> ESLINT_EXIT=0
  (CI lints each changed file in full).
- npm test -- --ci --runInBand src/tasks (ALL task specs):
  PASS src/tasks/tasks.service.spec.ts
  PASS src/tasks/task-backlog.spec.ts
  PASS src/tasks/tasks-recurrence.service.spec.ts
  PASS src/tasks/f92-precheck.spec.ts
  PASS src/tasks/recurrence.util.spec.ts
  Test Suites: 5 passed, 5 total; Tests: 130 passed, 130 total.

## REVERT PROOF
- r1: reverted the create to `assignedToId: template.assignedToId` (fix off):
  all 3 new tests FAILED; test (b) detail `expect(assignedToId).toBeNull()`
  Received: "u-assignee" (stale copy). Restored the fix: all 12 pass again.
- r2: the f92 spec was the failing site before its fix (2-arg ctor + missing
  configService); after the stubs, it passes standalone (1 passed, 1 total)
  and inside the full run above.

## Left / decisions for Aaron
- None. Scope held to the fence; no DB, container, or live host touched.
