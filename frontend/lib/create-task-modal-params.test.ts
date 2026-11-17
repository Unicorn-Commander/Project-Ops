import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The New Task modal (components/modals/create-task-modal.tsx) loads its
// Case and Assign-To pickers by calling GET /projects and GET /users. The
// backend list DTOs accept `limit` (and `page`), never `take`, and the global
// ValidationPipe runs with forbidNonWhitelisted, so a stray `take` makes
// /projects answer 400 "property take should not exist" and the picker comes
// back empty (KIT-43-91, F8). These tests pin the query params the modal
// sends so the regression cannot come back. No network: we read the source.

const modalPath = fileURLToPath(
  new URL("../components/modals/create-task-modal.tsx", import.meta.url),
);
const source = readFileSync(modalPath, "utf8");

// Pull the params object out of a given api.get("<path>", { params: {...} })
// call. Returns the raw text between the params braces, or null if absent.
function paramsFor(path: string): string | null {
  const re = new RegExp(
    `api\\.get\\(\\s*"${path}"\\s*,\\s*\\{[\\s\\S]*?params:\\s*\\{([\\s\\S]*?)\\}`,
  );
  const m = source.match(re);
  return m ? m[1] : null;
}

test("modal requests /projects with limit, never take", () => {
  const params = paramsFor("/projects");
  ok(params !== null, "expected an api.get('/projects', { params }) call");
  ok(/\blimit\s*:/.test(params as string), "must send limit");
  ok(!/\btake\s*:/.test(params as string), "must not send take");
  // The project list clamps limit to a max of 1000; 100 is within range.
  const limit = Number((params as string).match(/limit\s*:\s*(\d+)/)?.[1]);
  equal(limit, 100);
});

test("modal requests /users with limit, never take", () => {
  const params = paramsFor("/users");
  ok(params !== null, "expected an api.get('/users', { params }) call");
  ok(/\blimit\s*:/.test(params as string), "must send limit");
  ok(!/\btake\s*:/.test(params as string), "must not send take");
});
