import { equal, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-TESTGAP-1b (F196): the assignee picker in task-details-modal.tsx must
// page /users through fetchPagedCollection at the 100-per-page server cap
// (PO-DOS-L2, PR #218). Before the fix fetchUsers sent one request with
// limit: 100, so user 101+ was never offered for assignment. There is no DOM
// test runner in this repo, so — like the other component tests in lib/ — we
// read the component source, but instead of only grepping it we EXTRACT the
// real fetchUsers body and run it against a mocked two-page /users endpoint,
// asserting a user from the second page lands in the picker's user state.
register(new URL("./ts-ext-resolve.mjs", import.meta.url));

const { api } = await import("./api.ts");
const { fetchPagedCollection } = await import("./time-tracking-api.ts");

const PAGE_CAP = 100;
const TOTAL = 150; // cap + 50: the second page only exists if we page

const population = Array.from({ length: TOTAL }, (_, i) => ({
  id: `user-${i}`,
  firstName: `User`,
  lastName: `${i}`,
  email: `user-${i}@example.com`,
  role: "STAFF",
}));

interface SentRequest {
  url: string;
  page: number;
  limit: number;
  role?: string;
}

const sent: SentRequest[] = [];

// Mock the HTTP transport only: answer each request with the slice the real
// /users endpoint returns for (page, limit), plus the meta it sends.
api.defaults.adapter = (config) => {
  const params = (config.params ?? {}) as Record<string, number | string>;
  const page = Number(params.page ?? 1);
  const limit = Number(params.limit ?? 0);
  sent.push({
    url: config.url ?? "",
    page,
    limit,
    role: typeof params.role === "string" ? params.role : undefined,
  });
  const start = (page - 1) * limit;
  const slice = population.slice(start, start + limit);
  return Promise.resolve({
    data: {
      data: slice,
      meta: { total: TOTAL, page, limit, totalPages: Math.ceil(TOTAL / limit) },
    },
    status: 200,
    statusText: "OK",
    headers: {},
    config,
  });
};

// Pull the real `const fetchUsers = async () => { ... }` out of the component.
function extractFetchUsers(): string {
  const source = readFileSync(
    fileURLToPath(new URL("../components/modals/task-details-modal.tsx", import.meta.url)),
    "utf8",
  );
  const start = source.indexOf("const fetchUsers = async () => {");
  ok(start !== -1, "expected a fetchUsers function in task-details-modal.tsx");
  const end = source.indexOf("\n  };", start);
  ok(end !== -1, "unterminated fetchUsers function");
  return source.slice(start, end + "\n  };".length);
}

// The extracted body is TypeScript; the only annotations it uses are `<any>`
// call generics and `: any` parameters, so strip those and run the REAL code
// with the component's hook state replaced by stubs.
function buildFetchUsers(setUsers: (users: unknown[]) => void): () => Promise<void> {
  const js = extractFetchUsers()
    .replace(/<any>/g, "")
    .replace(/: any\b/g, "");
  const silentConsole = { log: () => {}, error: () => {}, warn: () => {} };
  return new Function(
    "fetchPagedCollection",
    "setUsers",
    "toast",
    "logSafeError",
    "console",
    `${js}\nreturn fetchUsers;`,
  )(
    fetchPagedCollection,
    setUsers,
    () => {},
    (error: unknown) => String(error),
    silentConsole,
  ) as () => Promise<void>;
}

test("PO-TESTGAP-1b: the assignee picker offers users past the first 100", async () => {
  sent.length = 0;
  const offered: unknown[][] = [];
  const fetchUsers = buildFetchUsers((users) => offered.push(users));

  await fetchUsers();

  equal(offered.length, 1, "the picker's user state was set once");
  const users = offered[0] as { id: string }[];
  equal(users.length, TOTAL, "every eligible user is offered, not just page one");
  ok(
    users.some((u) => u.id === `user-${PAGE_CAP}`),
    "a user from the second page is offered in the assignee picker",
  );
  ok(
    users.some((u) => u.id === `user-${TOTAL - 1}`),
    "the last user on the second page is offered",
  );

  // Two requests, both at the 100 cap, role filter kept on every page.
  equal(sent.length, 2, "two pages were fetched");
  for (const req of sent) {
    strictEqual(req.url, "/users");
    strictEqual(req.limit, PAGE_CAP, "every request stays at the 100 cap");
    strictEqual(req.role, "ADMIN,MANAGER,STAFF", "role filter is sent on each page");
  }
  strictEqual(sent[0].page, 1);
  strictEqual(sent[1].page, 2);
});
