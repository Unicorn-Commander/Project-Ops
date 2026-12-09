# REPORT PO-FREE-WALK-1 (task 294c2337) - send-back round 4

Branch agent/corporal-qwen/294c2337, PR #259. Two commits on 99ca0de (R3-1/R3-3/R3-5 untouched).

## R4-1 (R3-2): the "Case" field message, one pure function
- lib/create-task-schema.ts: new exported `caseFieldMessage(state, count, preselected)`, re-exported from lib/task-validation.ts.
- create-task-modal.tsx ~477-519: select renders when the fn returns null, else one line. "Create a project first." + link ONLY when ready && count===0 && !preselected; loading -> "Loading projects..."; failed -> ONLY "Could not load projects" (old projectsFailed block removed).
- Tests (create-task-case-optional.test.ts) drive the SAME fn the modal uses through all five cases. Red-check: a temp harness copied the PRE-R4-1 else-branch condition (`state==="ready" && (count>0 || preselected)`) and ran the same five inputs through both; the old branch prints the create-a-project line for loading/failed where the fn returns the other lines, so restoring it turns the loading, failed and ready+projects assertions red. Harness deleted after use.

## R4-2 (R3-4): screenshot dropped
- No 390 px screenshot: the page needs a signed-in backend the lane does not have; the 390 layout is covered by project-detail-header-390.test.ts.
- The project-detail-390.png claim is removed from the test comment and this report; nothing references it.

## F-4 (unchanged from round 3, per SB-4)
- Type list: create-project-modal.tsx:40 (const PROJECT_TYPES, 6 hard-coded tax-firm values), rendered at :573; static frontend, backend stores projectType free-form (create-project.dto.ts:161).
- Name: backend accepts CreateProjectDto.title @IsNotEmpty (create-project.dto.ts:18-21); form auto-generates it (create-project-modal.tsx:312-316). No change (no redesign).
- Origin: neither is test-org history. A new workspace seeds only a row + OWNER membership (workspaces.service.ts:164; prisma/seed.ts a no-op), so every new Free workspace starts with zero projects: the type list is static frontend for all; the greyed Case was the form meeting an empty list (F-3).

## Left / for Aaron
- modal-picker-read-errors.test.ts (setProjectsFailed hint) fails on this head - and already on parent 99ca0de before any R4 edit (verified on the parent): a legacy source-pin broken by the R3-2 restructure, outside this round's two commits; needs its own step.
- Making PROJECT_TYPES workspace-aware is a product call.

## Verification (host uc1, Node v22.23.3, never on a Mac)
- npm ci; npm run lint: 0 errors (64 pre-existing warnings).
- npm run build: exit 0; npx tsc --noEmit: clean.
- npm test (CI's exact command): 248 of 249 pass; the one failure is the pre-existing pin above. Touched tests run individually post-build: 26 of 27.
