import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-1 (S2): task-details-modal.tsx fetched comments, subtasks,
// dependencies and project tasks with catches that only console.error'd (and
// reset to []), so a failed read rendered as the empty state: "No comments
// yet", "Nothing yet", "No other tasks in this project to link to yet". The
// fix keeps the empty fallback but flags each failure and the section shows a
// plain sentence instead of the misleading empty state.
// No network and no DOM: we read the source, like the other lib tests.

const source = readFileSync(
  fileURLToPath(
    new URL("../components/modals/task-details-modal.tsx", import.meta.url),
  ),
  "utf8",
);

function fnBody(name: string): string {
  const start = source.indexOf(`const ${name} = async`);
  ok(start !== -1, `expected ${name} in the modal`);
  const end = source.indexOf("\n  };", start);
  ok(end !== -1, `unterminated ${name}`);
  return source.slice(start, end);
}

const rows = [
  ["fetchComments", "setCommentsFailed"],
  ["fetchSubtasks", "setSubtasksFailed"],
  ["fetchDependencies", "setDependenciesFailed"],
  ["fetchProjectTasks", "setProjectTasksFailed"],
] as const;

for (const [fn, setter] of rows) {
  test(`${fn} marks its section failed instead of failing silently`, () => {
    const body = fnBody(fn);
    const catchAt = body.indexOf("catch (error)");
    ok(catchAt !== -1, `${fn} must keep its catch (widget isolation)`);
    ok(
      body.slice(catchAt).includes(`${setter}(true)`),
      `the ${fn} catch must set ${setter}(true) (PO-SILENT-1 S2)`,
    );
    ok(
      body.slice(0, catchAt).includes(`${setter}(false)`),
      `a successful ${fn} must clear ${setter}`,
    );
  });
}

const sections = [
  ["commentsFailed", "Could not load comments", "No comments yet"],
  ["subtasksFailed", "Could not load subtasks", null],
  ["dependenciesFailed", "Could not load dependencies", "Nothing yet"],
  [
    "projectTasksFailed",
    "Could not load project tasks",
    "No other tasks in this project",
  ],
] as const;

for (const [flag, errorText, emptyText] of sections) {
  test(`the section renders "${errorText}" instead of the empty state`, () => {
    if (emptyText === null) {
      ok(
        new RegExp(
          `\\{${flag} && \\([\\s\\S]{0,200}?${errorText}`,
        ).test(source),
        `"${errorText}" must render from the ${flag} flag`,
      );
      return;
    }
    ok(
      new RegExp(
        `${flag} \\?[\\s\\S]{0,300}?${errorText}[\\s\\S]{0,300}?:[\\s\\S]{0,300}?${emptyText}`,
      ).test(source),
      `the ${flag} branch must show "${errorText}" ahead of the ` +
        `"${emptyText}" empty state (PO-SILENT-1 S2)`,
    );
  });
}
