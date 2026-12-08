import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-1 (S5): the create/edit modals loaded their pickers (clients,
// users, projects, organizations, parent organizations) with catches that
// only console.error'd (or said nothing at all), so a failed read left an
// empty picker with no hint, indistinguishable from "nothing to pick". The
// fix keeps the pickers optional — submit still works — but shows a small
// muted hint under the picker naming what failed.
// No network and no DOM: we read the source, like the other lib tests.

function sourceOf(rel: string): string {
  return readFileSync(new URL(rel, import.meta.url), "utf8");
}

const rows = [
  {
    file: "../components/modals/create-project-modal.tsx",
    setter: "setClientsFailed",
    hint: "Could not load clients",
  },
  {
    file: "../components/modals/create-task-modal.tsx",
    setter: "setUsersFailed",
    hint: "Could not load users",
  },
  {
    file: "../components/modals/create-task-modal.tsx",
    setter: "setProjectsFailed",
    hint: "Could not load projects",
  },
  {
    file: "../components/modals/edit-task-modal.tsx",
    setter: "setUsersFailed",
    hint: "Could not load users",
  },
  {
    file: "../components/modals/create-contact-modal.tsx",
    setter: "setOrganizationsFailed",
    hint: "Could not load organizations",
  },
  {
    file: "../components/modals/edit-contact-modal.tsx",
    setter: "setOrganizationsFailed",
    hint: "Could not load organizations",
  },
  {
    file: "../components/modals/create-organization-modal.tsx",
    setter: "setParentOrgsFailed",
    hint: "Could not load parent organizations",
  },
  {
    file: "../components/modals/edit-organization-modal.tsx",
    setter: "setParentOrgsFailed",
    hint: "Could not load parent organizations",
  },
] as const;

for (const { file, setter, hint } of rows) {
  const name = `${file.split("/").pop()}:${setter}`;
  test(`${name} marks the failed read and hints under the picker`, () => {
    const source = sourceOf(file);
    const flag =
      setter.slice(3, 4).toLowerCase() + setter.slice(4);
    const catchMark = new RegExp(
      `catch \\(error\\)[\\s\\S]{0,300}?${setter}\\(true\\)`,
    );
    ok(catchMark.test(source), `${setter}(true) must run in the picker catch (PO-SILENT-1 S5)`);
    ok(
      source.includes(`${setter}(false)`),
      `a successful picker read must clear ${setter}`,
    );
    const hintAt = source.indexOf(hint);
    ok(hintAt !== -1, `expected the hint "${hint}" in the render`);
    const around = source.slice(Math.max(0, hintAt - 200), hintAt);
    ok(
      around.includes(flag),
      `the hint must render from the ${flag} flag`,
    );
  });
}

test("the failed pickers stay optional: submit is not gated on them", () => {
  const gates: Array<[string, string]> = [
    ["../components/modals/create-project-modal.tsx", "clientsFailed"],
    ["../components/modals/create-task-modal.tsx", "usersFailed"],
    ["../components/modals/create-task-modal.tsx", "projectsFailed"],
    ["../components/modals/edit-task-modal.tsx", "usersFailed"],
    ["../components/modals/create-contact-modal.tsx", "organizationsFailed"],
    ["../components/modals/edit-contact-modal.tsx", "organizationsFailed"],
    ["../components/modals/create-organization-modal.tsx", "parentOrgsFailed"],
    ["../components/modals/edit-organization-modal.tsx", "parentOrgsFailed"],
  ];
  for (const [file, flag] of gates) {
    const source = sourceOf(file);
    const onSubmitAt = source.indexOf("onSubmit");
    ok(onSubmitAt !== -1, `${file} must keep its submit handler`);
    const submitAndButtons = source.slice(onSubmitAt);
    ok(
      !new RegExp(`disabled=\\{[^}]*${flag}`).test(submitAndButtons),
      `${file}: the submit button must not be disabled by ${flag} ` +
        "(optional reads stay optional, PO-SILENT-1 S5)",
    );
    ok(
      !new RegExp(`if \\(${flag}\\) return`).test(submitAndButtons),
      `${file}: submit must not bail out on ${flag}`,
    );
  }
});
