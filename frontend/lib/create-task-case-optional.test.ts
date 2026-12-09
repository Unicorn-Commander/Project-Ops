import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-FREE-WALK-1 F-3: the Add Task form showed a required "Case *" field that
// was greyed out and blank on a Free one-person workspace (no projects), yet
// the task saved anyway. A project is NOT what the label claimed it was: the
// backend CreateTaskDto declares projectId, but the service resolves it as a
// required workspace-scoped row (backend/src/tasks/tasks.service.ts
// create()), so the form's red asterisk was a lie the UI never enforced and
// the API still answers on submit. Fix: drop the asterisk, rename the label
// to "Project", keep the field optional in the client schema. The import chain
// here (tasks-api.ts extensionless) cannot load under `node --test`, so both
// halves are pinned by exact source — same technique as
// create-task-modal-params.test.ts.

const validationPath = fileURLToPath(new URL("./task-validation.ts", import.meta.url));
const validationSource = readFileSync(validationPath, "utf8");

const modalPath = fileURLToPath(
  new URL("../components/modals/create-task-modal.tsx", import.meta.url),
);
const modalSource = readFileSync(modalPath, "utf8");

test("F-3: the client schema no longer requires a project on task create", () => {
  ok(
    !validationSource.includes("z.string().min(1, 'Case is required')"),
    "the 'Case is required' rule must be gone from createTaskSchema",
  );
  ok(
    /projectId: z\.string\(\)\.optional\(\)\.or\(z\.literal\(''\)\),/.test(
      validationSource,
    ),
    "projectId must be optional-or-empty in createTaskSchema",
  );
  // The update schema must be untouched (it never had a projectId rule).
  ok(
    !/updateTaskSchema[\s\S]*?projectId/.test(
      validationSource.slice(validationSource.indexOf("updateTaskSchema")),
    ),
    "updateTaskSchema must not gain a projectId rule",
  );
});

test("F-3: the modal no longer shows a required \"Case *\" label", () => {
  ok(
    !modalSource.includes('Case <span className="text-red-500">*</span>'),
    "the red-asterisk Case label must be gone",
  );
  ok(
    modalSource.includes(
      'Project{caseRequired && <span className="text-red-500">*</span>}',
    ),
    'the label must render "Project" with the asterisk gated on caseRequired',
  );
  ok(
    modalSource.includes("const caseRequired = false;"),
    "caseRequired must be pinned to false",
  );
});

test("F-3: the backend still resolves projectId (the field is optional in UI only)", () => {
  const serviceSource = readFileSync(
    fileURLToPath(
      new URL("../../backend/src/tasks/tasks.service.ts", import.meta.url),
    ),
    "utf8",
  );
  ok(
    serviceSource.includes("Project with ID ${createTaskDto.projectId} not found"),
    "the backend must keep 404ing a task whose project does not exist",
  );
});
