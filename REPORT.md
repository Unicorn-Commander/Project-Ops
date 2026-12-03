# PO-FENCE-1: subtask visibility leak via cross-project move (task c3c903e7)

A guest (or any caller scoped to a subset of visible projects) could see
subtasks that had been moved into a project the caller cannot see, through the
MCP `listTaskSubtasks` tool. Root cause is two-fold:

1. `listTaskSubtasks` fenced the **parent** read to the caller's visible
   projects (`project: this.projectWhere(user)`) but returned **children**
   with `findMany({ where: { parentTaskId: parent.id } })` and no visibility
   clause.
2. A task can be moved to another project (`updateTask` / REST `update`)
   WITHOUT its `parentTaskId` being cleared. Subtasks are only ever created
   inside the parent's project, so after a cross-project move the child's
   `parentTaskId` dangles back to a project the caller may not see — and the
   unfenced children query (fix #1) then returns it.

Both halves are fixed: the read is fenced (PO-FENCE-1) and the write clears
the dangling link on a cross-project move (PO-FENCE-1b), in both the MCP and
the REST update paths.

## Fix 1 — fence the children query (commit 5fc1e26)

`backend/src/mcp/mcp.tools.ts` (`listTaskSubtasks`): the children query now
carries the same project-visibility clause the parent read uses, ANDed in so
the existing `parentTaskId` where key is never overwritten:

```ts
const subtasks = await tx.task.findMany({
  where: {
    parentTaskId: parent.id,
    AND: [{ project: this.projectWhere(user) }],
  },
  ...
});
```

This mirrors REST `TasksService.getSubtasks`, which fences its children with
the guest scope.

## Fix 2 — clear `parentTaskId` on a cross-project move (PO-FENCE-1b)

A subtask does not cross projects: `createInTx` enforces a same-project
parent. So when a task is MOVED to a different project, its `parentTaskId`
must be dropped unless the parent already sits in the destination project
(a move that stays inside the task's current project never clears it).

`backend/src/mcp/mcp.tools.ts` (`updateTask`): `parentTaskId` is added to the
task select. After the target project is resolved, if `target.id !==
found.projectId`, the stored parent is looked up; if it is not in the target
project, the update sets `parentTaskId = null`. (Prisma puts `parentTaskId` on
the unchecked update input, so the field is written on a `TaskUncheckedUpdateInput`
cast while the `project`/`assignedTo` relation keys stay on the mixed `data`.)

`backend/src/tasks/tasks.service.ts` (`update`): `UpdateTaskDto` intentionally
does not expose `parentTaskId` (re-parenting is not an input). So the cross-
project branch (which already validates the destination project is in this
workspace) stashes `parentClear = { parentTaskId: null }` when the task's
parent is not in the destination project, and that is folded into the Prisma
`data` object — never into the DTO.

## Files changed (vs main)

- backend/src/mcp/mcp.tools.ts            (fix 1 + fix 2)
- backend/src/tasks/tasks.service.ts      (fix 2, REST path)
- backend/src/mcp/mcp.tools.spec.ts       (tests)
- backend/src/tasks/tasks.service.spec.ts (tests)

## Tests

`backend/src/mcp/mcp.tools.spec.ts`:
- `listTaskSubtasks` returns only children the caller can see (fenced), and the
  children query carries the `AND: [{ project: ... }]` visibility clause.
- `updateTask` clears `parentTaskId` when a task moves to another project
  (parent in the source project) and does NOT clear it when the parent is in
  the destination project.

`backend/src/tasks/tasks.service.spec.ts`:
- REST `update` clears `parentTaskId` on a cross-project move and leaves it
  intact when the parent is in the destination project.

All four failed on `main` before the fix (proof of bug) and pass after.

## Verification (from backend/)

1. `npx tsc --noEmit` -> clean.
2. `npx eslint src/mcp/mcp.tools.ts src/tasks/tasks.service.ts \
     src/mcp/mcp.tools.spec.ts src/tasks/tasks.service.spec.ts` -> clean.
3. `node --experimental-vm-modules ./node_modules/jest/bin/jest.js \
     src/mcp src/tasks --runInBand`
   -> Test Suites: 13 passed, 13 total
      Tests: 510 passed, 510 total

## What is left

Nothing. Both halves of PO-FENCE-1 are fixed (read fence + write clear), in
both the MCP and REST update paths, with tests proving the leak on `main` and
the fix on this branch.
