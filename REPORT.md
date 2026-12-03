# PO-FENCE-2 + PO-FENCE-3 (task 42163ae2)

## PO-FENCE-2 (fixed, commit bc37f5b)

resolveTimeEntryId resolved a short id prefix with NO visibility clause, so a
staff tool could probe whether a time-entry id exists outside the caller's
projects. Mirrors resolveTaskId: the prefix findMany now ANDs the caller's
project-visibility clause in without clobbering the id key (mcp.tools.ts:627),
and an invisible match is reported the same as no match.

New tests (mcp.tools.spec.ts): a prefix matching only an entry on an
invisible project -> same error as not found, with the findMany where carrying
the visibility clause; plus one positive case (unique visible prefix).

## PO-FENCE-3 (findings, no code change)

- resolveOrganizationId (~:643): prefix AND full-id paths both lack a
  workspace clause; get_organization has no manager gate, and the resolver
  receives no workspaceId to build a clause from.
- resolveTriageProposalId (~:667): prefix AND full-id paths lack the clause;
  manager-gated. resolveAutomationId (~:683): same; ADMIN/MANAGER-gated. All
  three run in runScoped, where RLS fences the workspace.
- findByProjectNumber kept: grep -rn findByProjectNumber backend/src
  frontend/src -> projects.service.ts:280 (comment), :1336 (definition).

## Verification (from backend/)

1. npx tsc --noEmit -> clean.
2. npx eslint src/mcp/mcp.tools.ts src/mcp/mcp.tools.spec.ts --max-warnings 0 -> clean.
3. node --experimental-vm-modules ./node_modules/jest/bin/jest.js src/mcp src/projects
   --runInBand -> Test Suites: 14 passed, 14 total; Tests: 511 passed, 511 total.
4. New tests on origin/main (branch spec over main code): the invisible-prefix
   test FAILS (findMany where is { id: { in: [HIDDEN] } }, no project clause)
   and the positive case FAILS too; both pass on this branch.
5. git diff origin/main --stat: mcp.tools.spec.ts +82, mcp.tools.ts +4/-2
   (plus this report).

## Left / Aaron must decide

The PO-FENCE-3 resolvers take no workspaceId, so an in-query workspace clause
needs one threaded through resolveDelegatedId/runScoped. RLS fences these
manager-gated paths today; decide if an explicit clause is still wanted.
