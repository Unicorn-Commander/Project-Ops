# REPORT PO-FREE-WALK-1 (task 294c2337) — send-back round 3

Branch `agent/corporal-qwen/294c2337`, PR #259. Round 3 commits on top of
9a6c5ac9 (SB-1 and SB-2 logic kept, as instructed):

- 29eed68 R3-1 move Case schema and stats normalizer into pure modules
- fd95292 R3-2 gate the no-projects state on a loaded state
- 12b4db9 R3-3 no em dash in the no-projects line
- 9310f58 R3-4 attach the 390px project-detail screenshot

## R3-1 (BLOCKER): tests now run under the project's own runner
- Created pure modules with no import of `tasks-api` or `api`:
  - `frontend/lib/task-enums.ts` — the three task enums as const objects
    (strip-only mode rejects `export enum`), union type per object.
  - `frontend/lib/create-task-schema.ts` — `createTaskSchema` /
    `updateTaskSchema` / `taskCommentSchema` + the submit gate (see R3-2).
  - `frontend/lib/organization-stats.ts` — `OrganizationStats` +
    `normalizeOrganizationStats`.
- Old files re-export: `tasks-api.ts:15-17` re-exports the enums (values and
  types) so all 18 existing importers are unchanged; `task-validation.ts` and
  `organizations-api.ts` re-export from the pure modules. Tests import the
  pure modules directly.
- CI's exact command: `npm test` = `node --experimental-strip-types --test
  lib/*.test.ts lib/*.test.mjs`. Result on the host (Node v22.23.3), after
  `npm run build` (the 390px header test resolves classes in the compiled
  `.next` CSS, and CI builds before it tests): **244 of 244 pass**.

## R3-2 (MEDIUM): no-projects state gated on a loaded state
- Modal (`components/modals/create-task-modal.tsx`): new `projectsLoaded`
  state; `projectsLoadState` is `ready` only after a successful fetch (or
  when opened with a preselected project, which skips the fetch), `failed`
  after a thrown fetch, `loading` until then. The "Create a project first."
  line and the disabled select render only when `ready && (projects ||
  preselected)`; the submit button's `disabled` is parenthesized via the real
  pure gate `createTaskSubmitDisabled` (exported from
  `create-task-schema.ts`, used by the modal and by the test, not a copy):
  loading -> disabled; failed -> disabled; ready+empty -> disabled;
  ready+has-projects -> enabled; preselected -> enabled. A failed fetch shows
  only the existing "Could not load projects" line.
- Behaviour tests drive that function through all five states
  (`lib/create-task-case-optional.test.ts`).

## R3-3 (LOW): em dash removed
- User-facing line is now "Create a project first. New project" (no em or en
  dash).

## R3-4 (MEDIUM): 390 px screenshot
- `$RUN_DIR/screenshots/project-detail-390.png` (390x844), captured with
  headless Chrome (`--no-sandbox`, `--window-size=390,844`) against
  `npm run build` + `npm run start`.
- Plain caveat: without a signed-in backend the page's client-side fetches
  fail, so it renders its LOADING SKELETONS (back-bar, title bars, action
  placeholders). That is what the capture shows. I do not claim a
  data-populated render; a signed-in H3 capture would show the real header
  (the layout fix itself is covered by the compiled-CSS behaviour tests in
  `lib/project-detail-header-390.test.ts`).

## R3-5 (MEDIUM): F-4, with file:line
- The new-project type list is decided at
  `frontend/components/modals/create-project-modal.tsx:40`
  (`const PROJECT_TYPES = [...]`, 6 hard-coded values: General Project,
  Business Project, Amended Project, Planning, External Notice Response,
  Audit Representation). Rendered at line 573. It is static frontend code:
  the backend stores `projectType` as a free-form optional string
  (`backend/src/projects/dto/create-project.dto.ts:161`), folded into
  `metadata` (`backend/src/projects/projects.service.ts:470-479`). Nothing in
  the backend, no entitlement, and no workspace setting filters it.
- The missing name field: the backend DOES accept a project name
  (`CreateProjectDto.title`, `@IsNotEmpty`,
  `create-project.dto.ts:18-21`), but the form never shows a title input.
  Instead it auto-generates one:
  `create-project-modal.tsx:312-316`
  (`title = ${projectTypeLabel} - ${data.clientName}`). The only required
  input is Client Name (`create-project-modal.tsx:498-506`), so the name
  comes from the client name + the chosen type, by design. No code change
  (per the brief: no redesign).
- Where the tax-firm types and the greyed "Case" field come from: NEITHER is
  seeded by the test org's history. A brand-new workspace gets only a row +
  an OWNER membership: `backend/src/workspaces/workspaces.service.ts:164`
  (`create()`, `tx.workspace.create` at :205, `tx.membership.create` at
  :213); `prisma/seed.ts` is a 12-line no-op. No code path writes projects,
  organizations, or projectType values at workspace creation, so every new
  Free workspace starts with zero projects and zero orgs. Therefore:
  - the tax-firm type list is what EVERY new Free workspace gets (hard-coded
    in the frontend at create-project-modal.tsx:40; a NorthbridgeTax-CPA-fork
    cosmetic relic that the backend never validates);
  - the greyed "Case" field was what EVERY new Free workspace sees in the
    Add Task form, because the workspace has no projects to fill it
    (workspace seed, workspaces.service.ts:164), and the backend requires a
    real project (`backend/src/tasks/dto/create-task.dto.ts:18`
    `@IsNotEmpty`; 404 at `tasks.service.ts:392-396`). No test-org data is
    involved. (F-3 is fixed: the form now says "Create a project first. New
    project" and disables Save until a project exists.)

## What is left / for Aaron
- F-2: the 390px capture shows skeletons (no signed-in backend in this lane).
  If a data-populated phone capture is required, it needs H3 credentials —
  out of fence for me.
- F-4: the tax-firm PROJECT_TYPES list is static frontend; deciding whether
  to make it workspace-aware (or drop it) is a product call, not a crash fix.

## Verification (host, uc1)
- `npm ci` (fresh), `npm run lint`: 0 errors (64 pre-existing warnings).
- `npm run build`: exit 0. `npx tsc --noEmit`: clean.
- `npm test` (CI's exact command, Node v22.23.3): 244/244 pass.
- Screenshot: `google-chrome --headless=new --no-sandbox
  --window-size=390,844 --screenshot=... http://localhost:3199/dashboard/projects/<uuid>`.
