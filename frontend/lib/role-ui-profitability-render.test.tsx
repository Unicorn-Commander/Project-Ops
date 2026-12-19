import { after, before, beforeEach, test } from "node:test";
import { equal, ok } from "node:assert/strict";
import type { ComponentType } from "react";
import {
  clearKitTimers,
  enableRenderStubs,
  flush,
  installDom,
  render,
  resetDomState,
  text,
  type RenderHandle,
} from "./test-kit/render.ts";
import { httpError, signIn, signOut } from "./test-kit/roles.ts";
import { setTestWorkspace } from "./test-kit/stubs/workspace-provider.ts";
import { apiStub } from "./test-kit/stubs/api.ts";

// PO-ROLE-UI-1 R6 as BEHAVIOR (P3-b send-back): GET /reporting/profitability
// is ADMIN/MANAGER. An effective STAFF used to get "Couldn't load
// profitability ... Check your connection" for a certain 403. Render the
// real <ProfitabilitySection> per caller state and outcome.

// Route @/lib/api and the two providers to the test-kit stubs (see
// test-kit/hooks.mjs); called BEFORE any component import.
enableRenderStubs();
installDom();

type SectionModule = { ProfitabilitySection: ComponentType };
let ProfitabilitySection: SectionModule["ProfitabilitySection"];
let handle: RenderHandle | null = null;

before(async () => {
  ProfitabilitySection = (
    await import("@/components/reporting/profitability-section.tsx") as SectionModule
  ).ProfitabilitySection;
});

beforeEach(() => {
  if (handle) {
    void handle.unmount();
    handle = null;
  }
  resetDomState();
  apiStub.reset();
  signOut();
  setTestWorkspace(null);
});

after(() => {
  if (handle) void handle.unmount();
  clearKitTimers();
});

function reportFixture() {
  return {
    data: {
      period: { from: "2026-01-01", to: "2026-12-31" },
      totals: {
        billableHours: 120,
        billableAmount: 24000,
        billedAmount: 20000,
        costBasis: 12000,
        margin: 8000,
        marginPct: 40,
        realization: 83,
      },
      projects: [
        {
          projectId: "pr-1",
          title: "Beacon Paper Co audit",
          billableHours: 120,
          billableAmount: 24000,
          billedAmount: 20000,
          costBasis: 12000,
          margin: 8000,
          marginPct: 40,
          realization: 83,
        },
      ],
    },
  };
}

async function openSection(
  handler: (method: string, url: string) => Promise<{ data: unknown }>,
  workspaceRole = "ADMIN",
) {
  apiStub.handler = handler;
  signIn("STAFF");
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: workspaceRole });
  handle = await render(<ProfitabilitySection />);
  await flush();
  return handle.container;
}

test("effective STAFF gets the designed Lock state, not the connection error, and no request is sent", async () => {
  const container = await openSection(async () => reportFixture(), "MEMBER");
  const body = text(container);
  ok(body.includes("No financial visibility"), "the designed Lock state");
  ok(!body.includes("Couldn\u2019t load profitability"), "no connection-error shout");
  ok(!body.includes("Check your connection"), "no retry-the-impossible prompt");
  equal(
    apiStub.calls.filter((c) => c.url.includes("/reporting/profitability")).length,
    0,
    "a refusal the role is certain to lose is never sent",
  );
});

test("effective ADMIN (buyer: global STAFF, workspace OWNER) sees the report", async () => {
  const container = await openSection(async () => reportFixture(), "OWNER");
  const body = text(container);
  ok(body.includes("Beacon Paper Co audit"), "the project row renders");
  ok(!body.includes("No financial visibility"));
  ok(!body.includes("Couldn\u2019t load profitability"));
  ok(
    apiStub.calls.some((c) => c.url.includes("/reporting/profitability")),
    "the manager/admin path still fetches",
  );
});

test("a late 403 (role drift) also lands in the Lock state, not the retry card", async () => {
  const container = await openSection(async () => {
    throw httpError(403, "Forbidden");
  }, "OWNER");
  const body = text(container);
  ok(body.includes("No financial visibility"));
  ok(!body.includes("Couldn\u2019t load profitability"));
});

test("a real connection failure keeps the retry card for a manager", async () => {
  const container = await openSection(async () => {
    throw new Error("Network Error");
  }, "OWNER");
  const body = text(container);
  ok(body.includes("Couldn\u2019t load profitability"));
  ok(!body.includes("No financial visibility"), "a hiccup is not dressed up as a refusal");
});
