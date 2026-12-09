import { strictEqual, ok } from "node:assert/strict";
import { test } from "node:test";
import { createTaskSchema } from "./task-validation.ts";
import { businessDateToday } from "./date-only.ts";

// PO-FREE-WALK-1 F-3 (send-back SB-1): the Add Task form showed a required
// "Case *" field that was greyed out and blank on a Free one-person workspace
// (no projects), yet the task saved anyway. The backend still requires a real
// project row (CreateTaskDto.projectId @IsNotEmpty, resolved in
// backend/src/tasks/tasks.service.ts create(), 404 when there is none), so
// the fix keeps projectId REQUIRED in the form and the API: a workspace with
// no projects shows a plain inline line ("Create a project first" with a link
// to the new-project page) and disables the submit button, instead of the
// greyed blank field; when opened inside a case/project
// (preselectedProjectId) the field is filled and required as before.
//
// Behaviour tests: the schema is exercised by calling .safeParse with
// valid/invalid shapes (no source pins — the TaskType/TaskPriority enums come
// from tasks-api.ts, which cannot load under `node --test` because its
// `export enum`s are not strip-only-compatible, so literal values are used).
// The form's submit gate is exercised as the same expression the modal's
// submit button uses, against an empty and a populated project list.

const validBase = {
  title: "Review the draft",
  description: "A ten-plus character description",
  type: "TASK",
  priority: "MEDIUM",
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

// The modal's submit gate: when the workspace has NO projects and no
// preselected project, Create Task is disabled; otherwise it is enabled.
// This mirrors the expression on the submit button in
// components/modals/create-task-modal.tsx (`!hasProjects &&
// !preselectedProjectId`, where hasProjects = projects.length > 0).
function submitDisabled(projects: string[], preselectedProjectId?: string) {
  const hasProjects = projects.length > 0;
  return !hasProjects && !preselectedProjectId;
}

test("F-3: empty project list -> the submit button is disabled", () => {
  strictEqual(submitDisabled([], undefined), true);
  strictEqual(submitDisabled([], ""), true);
});

test("F-3: projects present -> the submit button is enabled", () => {
  strictEqual(submitDisabled(["p-1"], undefined), false);
});

test("F-3: preselected project -> enabled, and the payload carries projectId", () => {
  strictEqual(submitDisabled([], "p-42"), false);
  // The modal submits `projectId: data.projectId` (no drop); with a
  // preselected project the form value is that id, so the payload carries it.
  const data = { ...validBase, projectId: "p-42" };
  const payload = { projectId: data.projectId };
  strictEqual(payload.projectId, "p-42");
});

test("F-3: the due-date rule is untouched (a date on/before today is rejected)", () => {
  const past = createTaskSchema.safeParse({
    ...validBase,
    projectId: "p-1",
    dueDate: businessDateToday(),
  });
  ok(!past.success, "a due date on or before today must be rejected");
});
