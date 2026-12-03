import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { clientRequestParams, resolveClientParam } from "./client-filter.ts";

// PO-CLIENT-PICK-1 (B4): the client pick rides the URL as ?client=<id>; the
// page helpers must surface it as the organizationId query param — and never
// send it when the pick is cleared. The param name is the contract shared by
// ClientProvider (URL) and every fetch helper (server).

test("a picked client becomes the organizationId param", () => {
  const q = resolveClientParam("client=550e8400-e29b-41d4-a716-446655440000&other=1");
  ok(q, "a client param resolves to an organizationId");
  equal(q.organizationId, "550e8400-e29b-41d4-a716-446655440000");
});

test("a missing or blank pick yields no organizationId param", () => {
  equal(resolveClientParam("other=1"), undefined);
  equal(resolveClientParam(""), undefined);
});

test("the provider's storage key is per workspace", async () => {
  const { clientStorageKey } = await import("./client-filter.ts");
  ok(clientStorageKey("ws-a").endsWith("ws-a"));
  ok(clientStorageKey("ws-a") !== clientStorageKey("ws-b"));
});

// r2 F13: the switcher value must reach the request params. The pages (time,
// utilization, projects, reports) all fold the provider's pick into the outgoing
// query via clientRequestParams, so asserting it here asserts the pick on the
// outgoing params of every client-filtered request.
test("a picked client reaches the outgoing organizationId param", () => {
  const params = clientRequestParams("page=2&scope=mine", "org-123");
  equal(params.get("organizationId"), "org-123");
  equal(params.get("page"), "2");
  equal(params.get("scope"), "mine");
});

test("a cleared pick drops the organizationId param", () => {
  const params = clientRequestParams("organizationId=org-old&page=1", null);
  equal(params.get("organizationId"), null);
  equal(params.get("page"), "1");
});
