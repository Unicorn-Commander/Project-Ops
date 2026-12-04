import { equal, ok, strictEqual } from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

// PO-TESTGAP-1a (F196): getProjectOptions must page through /projects at the
// 1000-per-page server cap (PO-DOS-L2, PR #218). Before the fix it asked for
// one page (page: 1, limit: 1000), so a workspace with more than 1000
// projects silently lost every project past the first page. Mock two pages
// and require every project from BOTH pages back.
register(new URL("./ts-ext-resolve.mjs", import.meta.url));

const { api } = await import("./api.ts");
const { getProjectOptions } = await import("./time-tracking-api.ts");

const PAGE_CAP = 1000;
const TOTAL = 1200; // cap + 200: the second page only exists if we page

interface SentRequest {
  url: string;
  page: number;
  limit: number;
}

const sent: SentRequest[] = [];

const population = Array.from({ length: TOTAL }, (_, i) => ({
  id: `project-${i}`,
  projectNumber: `PO-${i}`,
  title: `Project ${i}`,
}));

// Mock the HTTP transport only: answer each request with the slice the real
// endpoint would return for (page, limit), plus the meta it sends.
api.defaults.adapter = (config) => {
  const params = (config.params ?? {}) as Record<string, number | string>;
  const page = Number(params.page ?? 1);
  const limit = Number(params.limit ?? 0);
  sent.push({ url: config.url ?? "", page, limit });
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

test("PO-TESTGAP-1a: getProjectOptions returns every project across both pages", async () => {
  const projects = await getProjectOptions();

  equal(projects.length, TOTAL, "projects from the second page are not dropped");
  strictEqual(projects[0].id, "project-0");
  strictEqual(projects[PAGE_CAP - 1].id, `project-${PAGE_CAP - 1}`);
  strictEqual(projects[PAGE_CAP].id, `project-${PAGE_CAP}`, "first row of page two");
  strictEqual(projects[TOTAL - 1].id, `project-${TOTAL - 1}`, "last row of page two");

  // Two requests, both at the 1000 cap, in page order, no duplicates or gaps.
  equal(sent.length, 2, "two pages were fetched");
  for (const req of sent) {
    strictEqual(req.url, "/projects");
    strictEqual(req.limit, PAGE_CAP, "every request stays at the 1000 cap");
  }
  strictEqual(sent[0].page, 1);
  strictEqual(sent[1].page, 2);
  const ids = new Set(projects.map((p) => p.id));
  strictEqual(ids.size, TOTAL, "no duplicates across pages");
  ok(ids.has(`project-${PAGE_CAP}`), "page-two project is offered to the picker");
});
