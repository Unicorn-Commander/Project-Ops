# PO-TWICE-F4: workspace create deduplicated per creator

Branch agent/corporal-qwen/8f92195b (base main 838141f). A retried or
double-clicked POST /workspaces by one person made two tenants: create()
minted a fresh uuid every call and never looked at what it had just made.

## Fix (backend/src/workspaces/workspaces.service.ts)

Inside the SAME prisma.$transaction in create(), before creating:
1. Per-creator advisory lock, parameterized tagged template (never
   string-built SQL):
   `await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`po-ws-create:${userKey}`}))``
   Held to commit, so two concurrent creates by one userKey serialize.
2. Dedupe lookup: tx.workspace.findFirst for a workspace with the same
   trimmed displayName, createdAt within the window, and an ACTIVE OWNER
   membership for this userKey. Window constant
   WORKSPACE_CREATE_DEDUPE_SECONDS = 60 (workspaces.service.ts:39); the
   window reads the Workspace model's created-at column `createdAt`
   (schema.prisma:204, DateTime @default(now())).
If found: log INFO "workspace create deduplicated: <id>" (id only), return
THAT workspace in the same switcher shape, and skip the create, the
uc-registry call AND the audit CREATE (nothing was created). Otherwise
create exactly as before. Different name, different user, or the same name
after 60 s still create (a person may own two same-named workspaces).

## Frontend

No change needed: the create button already disables while the request is
pending — frontend/app/dashboard/settings/workspaces-card.tsx:609
(`<Button onClick={handleSubmit} disabled={submitting}>`, submitting set at
:552 before await createWorkspace).

## Tests (backend/src/workspaces/workspaces.service.spec.ts)

make()'s prisma mock is now stateful for this path: workspace.create and
membership.create append to tables, workspace.findFirst answers the dedupe
where-clause (name + createdAt window + ACTIVE OWNER membership).
- (a) two creates, one user, same name, in window -> workspace.create once,
  same id. FAILS on main (verified: service file stashed to main state,
  1 failed / 54 skipped).
- (b) lock runs inside the transaction before the lookup: $transaction is
  given a distinct tx mock; asserts tx.$executeRaw (pg_advisory_xact_lock +
  hashtext, value 'po-ws-create:kc-owner') call-order < findFirst < create.
- (c) same name after the window (row aged 61 s) -> second workspace.
- (d) different user, same name -> second workspace.
- (e) deduplicated create does not call the registry.

## Verification (host, node 22.22.1; npm ci + npx prisma generate)

- workspaces specs: 2 suites, 66/66 pass
- (a) on main: 1 failed (proof the test fails without the fix)
- FULL unit suite (CI command `npm test -- --ci --runInBand`):
  "Tests: 3343 passed, 3343 total"
- npx eslint "src/workspaces/**/*.ts" --max-warnings 0: OK
- npm run build (nest build): OK

Left / for Aaron: nothing. No schema change, no migration. The 60 s window
is a policy choice (matches the task); trivial to tune.
