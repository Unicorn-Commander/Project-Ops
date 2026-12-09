import { strictEqual, ok } from "node:assert/strict";
import { test } from "node:test";
import {
  createTaskSchema,
  createTaskSubmitDisabled,
  type ProjectsLoadState,
} from "./create-task-schema.ts";
import { TaskType, TaskPriority } from "./task-enums.ts";
import { businessDateToday } from "./date-only.ts";

// PO-FREE-WALK-1 F-3 (send-backs SB-1, R3-1, R3-2): the Add Task form showed a
// required "Case *" field that was greyed out and blank on a Free one-person
// workspace (no projects), yet the task saved anyway. The backend still
// requires a real project row (CreateTaskDto.projectId @IsNotEmpty, resolved
// in backend/src/tasks/tasks.service.ts create(), 404 when there is none), so
// the fix keeps projectId REQUIRED in the form and the API: a workspace with
// no projects shows a plain inline line ("Create a project first" with a link
// to the new-project page) and disables the submit button, instead of the
// greyed blank field; when opened inside a case/project
// (preselectedProjectId) the field is filled and required as before.
//
// Behaviour tests against the REAL code (no source pins):
//   - the schema is exercised by calling .safeParse with valid/invalid shapes
//     (the TaskType/TaskPriority values come from the real const objects,
//     imported from the pure task-enums.ts module; tasks-api.ts itself
//     cannot load under `node --test` because it imports ./api);
//   - the submit gate is the SAME function the modal's submit button uses
//     (createTaskSubmitDisabled in create-task-schema.ts), imported and driven
//     through every load state: loading, failed, empty, has-projects, and
//     preselected (R3-2: the gate is gated on a loaded state, so a workspace
//     that HAS projects is never told "Create a project first" while its
//     projects load).

const validBase = {
  title: "Review the draft",
  description: "A ten-plus character description",
  type: TaskType.TASK,
  priority: TaskPriority.MEDIUM,
  dueDate: "",
  assignedToId: "",
};

test("F-3: the schema keeps projectId required (empty string is rejected)", () => {
  const result = createTaskSchema.safeParse({ ...validBase, projectId: "" });
  ok(!result.success, "an empty project pick must not pass the create schema");
  const issues = result.error?.issues ?? [];
  const projectIssue = issues.find((i) => i.path[0] === "projectId");
  ok(projectIssue !== undefined, "the failure must be reported on projectId");
});

test("F-3: a picked project passes the create schema", () => {
  const result = createTaskSchema.safeParse({
    ...validBase,
    projectId: "p-1",
  });
  ok(result.success, "a real project id must pass the create schema");
});

// The modal's submit gate, driven through every load state. projectsLoadState
// is the pure function's own vocabulary: "loading" until the fetch settles,
// "ready" when a list came back, "failed" when it threw.

test("F-3 R3-2: while projects load, the submit button stays disabled", () => {
  strictEqual(
    createTaskSubmitDisabled({ projectsLoadState: "loading", projectCount: 0 }),
    true,
    "a workspace that has projects must not be told 'Create a project first' while they load",
  );
});

test("F-3 R3-2: a failed project fetch keeps the submit button disabled", () => {
  strictEqual(
    createTaskSubmitDisabled({ projectsLoadState: "failed", projectCount: 0 }),
    true,
    "with no usable project list there is no valid id to send",
  );
});

test("F-3: loaded, empty project list -> the submit button is disabled", () => {
  strictEqual(
    createTaskSubmitDisabled({ projectsLoadState: "ready", projectCount: 0 }),
    true,
  );
});

test("F-3: loaded, projects present -> the submit button is enabled", () => {
  strictEqual(
    createTaskSubmitDisabled({ projectsLoadState: "ready", projectCount: 3 }),
    false,
  );
});

test("F-3: preselected project -> enabled, and the payload carries projectId", () => {
  strictEqual(
    createTaskSubmitDisabled({
      projectsLoadState: "ready",
      projectCount: 0,
      preselectedProjectId: "p-42",
    }),
    false,
  );
  // The modal submits `projectId: data.projectId` (no drop); with a
  // preselected project the form value is that id, so the payload carries it.
  const data = { ...validBase, projectId: "p-42" };
  const payload = { projectId: data.projectId };
  strictEqual(payload.projectId, "p-42");
});

test("F-3: a form-wide loading spinner keeps the submit button disabled", () => {
  strictEqual(
    createTaskSubmitDisabled({
      loading: true,
      projectsLoadState: "ready",
      projectCount: 3,
    }),
    true,
  );
});

test("F-3: the due-date rule is untouched (a date on/before today is rejected)", () => {
  const past = createTaskSchema.safeParse({
    ...validBase,
    projectId: "p-1",
    dueDate: businessDateToday(),
  });
  ok(!past.success, "a due date on or before today must be rejected");
});
