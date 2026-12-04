import { equal, ok, strictEqual } from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

// The app's lib modules import each other extension-less; teach Node's
// built-in TS stripping about that so the REAL module chain loads here.
register(new URL("./ts-ext-resolve.mjs", import.meta.url));

const { api } = await import("./api.ts");
const { fetchPagedCollection } = await import("./time-tracking-api.ts");

interface SentRequest {
  url: string;
  page: number;
  limit: number;
  role?: string;
}

const sent: SentRequest[] = [];

// Mock the HTTP transport only: answer each paged request with a slice of a
// 250-row population at the requested limit, plus the meta the server sends.
function mockPages(total: number, pageSize: number) {
  sent.length = 0;
  const population = Array.from({ length: total }, (_, i) => ({ id: `row-${i}` }));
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
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
      status: 200,
      statusText: "OK",
      headers: {},
      config,
    });
  };
}

test("PO-DOS-L2: fetchPagedCollection pages through the cap and stays under it", async () => {
  mockPages(250, 100);
  const items = await fetchPagedCollection<{ id: string }>("/users", 100, {
    role: "ADMIN,MANAGER,STAFF",
  });

  // 250 rows at a 100 cap = 3 pages, every request at the cap.
  equal(items.length, 250, "all rows are returned across pages");
  equal(sent.length, 3, "three pages were fetched");
  for (const req of sent) {
    strictEqual(req.limit, 100, "every request stays at the 100 cap");
    strictEqual(req.role, "ADMIN,MANAGER,STAFF", "extra params are passed on each page");
  }
  strictEqual(sent[0].page, 1);
  strictEqual(sent[1].page, 2);
  strictEqual(sent[2].page, 3);
  strictEqual(sent[0].url, "/users");
  // Rows are concatenated in order, no duplicates, no gaps.
  strictEqual(items[0].id, "row-0");
  strictEqual(items[99].id, "row-99");
  strictEqual(items[100].id, "row-100");
  strictEqual(items[249].id, "row-249");
});

test("PO-DOS-L2: a single page (total <= cap) makes exactly one request", async () => {
  mockPages(60, 100);
  const items = await fetchPagedCollection<{ id: string }>("/users", 100);
  equal(items.length, 60);
  equal(sent.length, 1, "no extra page request when one page holds the set");
  strictEqual(sent[0].limit, 100);
});

test("PO-DOS-L2: a bare-array response is returned as-is (no paging)", async () => {
  sent.length = 0;
  api.defaults.adapter = (config) => {
    sent.push({ url: config.url ?? "", page: 1, limit: 100 });
    return Promise.resolve({
      data: [{ id: "a" }, { id: "b" }],
      status: 200,
      statusText: "OK",
      headers: {},
      config,
    });
  };
  const items = await fetchPagedCollection<{ id: string }>("/things", 100);
  equal(items.length, 2);
  equal(sent.length, 1, "a bare array is not treated as paged");
});

test("PO-DOS-L2: an empty result makes one request and returns []", async () => {
  mockPages(0, 100);
  const items = await fetchPagedCollection<{ id: string }>("/users", 100);
  equal(items.length, 0);
  equal(sent.length, 1, "one request even for an empty set");
  ok(sent[0].limit <= 100, "the request never exceeds the cap");
});
