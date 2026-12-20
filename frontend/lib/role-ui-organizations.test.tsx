import { after, before, beforeEach, test } from "node:test";
import type { ComponentType } from "react";
import { equal, ok } from "node:assert/strict";
import {
  enableRenderStubs,
  click,
  flush,
  installDom,
  render,
  resetDomState,
  setState,
  bodyText,
  text,
  typeText,
  byAriaLabel,
  byAriaLabelPrefix,
  alerts,
  type RenderHandle,
} from "./test-kit/render.ts";
import { httpError, signIn, signOut } from "./test-kit/roles.ts";
import { setTestWorkspace } from "./test-kit/stubs/workspace-provider.ts";
import { apiStub, type ApiCall } from "./test-kit/stubs/api.ts";

// PO-ROLE-UI-1 P1-b (send-back): the Organizations load must be decided by
// the RESOLVED role, not the first render's (user null -> canSeeStats
// false). A hard load keeps the skeleton until the role is known, then:
// effective ADMIN / MANAGER / buyer request GET /organizations/stats AND
// GET /organizations and see the stats cards; effective STAFF gets the
// list only, never a stats request, and no blank page.

// Route @/lib/api and the two providers to the test-kit stubs (see
// test-kit/hooks.mjs); called BEFORE any component import.
enableRenderStubs();
installDom();

type PageModule = { default: ComponentType };
let OrganizationsPage: PageModule["default"];
let handle: RenderHandle | null = null;

before(async () => {
  OrganizationsPage = (
    await import("@/app/dashboard/organizations/page.tsx") as PageModule
  ).default;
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
  apiStub.handler = async (method: string, url: string) => {
    if (url.startsWith("/organizations/stats")) {
      return {
        data: {
          total: 5,
          active: 4,
          byType: { agency: 2, business: 2, individual: 1 },
        },
      };
    }
    if (url.startsWith("/organizations")) {
      return {
        data: [
          {
            id: "org-acme",
            name: "Acme Books LLC",
            type: "BUSINESS",
            industry: "Publishing",
            isActive: true,
            createdAt: "2026-01-02T00:00:00.000Z",
            updatedAt: "2026-01-02T00:00:00.000Z",
            _count: { contacts: 3, projects: 2 },
          },
        ],
      };
    }
    return { data: null };
  };
});

after(() => {
  if (handle) void handle.unmount();
});

function calls(method: string, urlPrefix: string): ApiCall[] {
  return apiStub.calls.filter(
    (c) => c.method === method && c.url.startsWith(urlPrefix),
  );
}

async function openPageResolvingRoleTo(
  globalRole: "ADMIN" | "STAFF",
  workspaceRole: string,
  isOperator = false,
) {
  // Hard load: nothing is known at first paint.
  handle = await render(<OrganizationsPage />);
  await flush();
  equal(calls("GET", "/organizations").length, 0, "no request while the role is unknown");
  // The role lands after the first render.
  await setState(() => {
    setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: workspaceRole, isOperator });
    signIn(globalRole);
  });
  await flush();
}

test("role resolves after first render: a global ADMIN requests stats and sees the cards", async () => {
  await openPageResolvingRoleTo("ADMIN", "ADMIN", true);
  const container = handle!.container;
  ok(calls("GET", "/organizations/stats").length >= 1, "stats requested for ADMIN");
  ok(calls("GET", "/organizations").length >= 1, "list requested too");
  ok(text(container).includes("Total Organizations"));
  ok(text(container).includes("Acme Books LLC"), "the list renders");
});

test("role resolves after first render: a buyer (global STAFF, workspace OWNER) requests stats", async () => {
  await openPageResolvingRoleTo("STAFF", "OWNER");
  const container = handle!.container;
  ok(calls("GET", "/organizations/stats").length >= 1, "effective ADMIN");
  ok(text(container).includes("Total Organizations"));
});

test("role resolves after first render: an effective MANAGER requests stats", async () => {
  await openPageResolvingRoleTo("STAFF", "MANAGER");
  ok(calls("GET", "/organizations/stats").length >= 1);
  ok(text(handle!.container).includes("Total Organizations"));
});

test("role resolves after first render: an effective STAFF never requests stats and still sees the list", async () => {
  await openPageResolvingRoleTo("STAFF", "MEMBER");
  const container = handle!.container;
  equal(calls("GET", "/organizations/stats").length, 0, "stats is ADMIN/MANAGER only");
  ok(calls("GET", "/organizations").length >= 1, "GET /organizations allows STAFF");
  ok(text(container).includes("Acme Books LLC"), "no blank page for STAFF");
  ok(!text(container).includes("Total Organizations"), "no stats cards for STAFF");
});

// PO-ROLE-UI-1 P2 (send-back): DELETE /organizations/:id is ADMIN only, so
// a 403 on row Delete must read "Only admins can do this." - not the
// managers-and-admins sentence (which sends a MANAGER to someone who cannot
// help) and never the raw "Forbidden". A genuine failure keeps the retry
// sentence.

test("row Delete refused with 403 alerts the admin-only sentence, no retry prompt (effective ADMIN)", async () => {
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: "ADMIN", isOperator: true });
  signIn("ADMIN");
  apiStub.handler = async (method: string, url: string) => {
    if (method === "DELETE") throw httpError(403, "Forbidden");
    if (url.startsWith("/organizations/stats")) {
      return { data: { total: 1, active: 1, byType: { agency: 0, business: 1, individual: 0 } } };
    }
    return {
      data: [
        {
          id: "org-acme",
          name: "Acme Books LLC",
          type: "BUSINESS",
          isActive: true,
          createdAt: "2026-01-02T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          _count: { contacts: 0, projects: 0 },
        },
      ],
    };
  };
  handle = await render(<OrganizationsPage />);
  await flush();
  await click(byAriaLabel(handle.container, "Delete Acme Books LLC"), "row Delete");
  ok(alerts.length >= 1, "the refusal was surfaced to the user");
  equal(alerts[alerts.length - 1], "Only admins can do this.");
  ok(!alerts[alerts.length - 1].includes("Forbidden"), "never the raw Forbidden");
  ok(!alerts[alerts.length - 1].toLowerCase().includes("try again"));
});

test("row Delete with a genuine network failure keeps the retry sentence (effective ADMIN)", async () => {
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: "ADMIN", isOperator: true });
  signIn("ADMIN");
  apiStub.handler = async (method: string, url: string) => {
    if (method === "DELETE") throw new Error("Network Error");
    if (url.startsWith("/organizations/stats")) {
      return { data: { total: 1, active: 1, byType: { agency: 0, business: 1, individual: 0 } } };
    }
    return {
      data: [
        {
          id: "org-acme",
          name: "Acme Books LLC",
          type: "BUSINESS",
          isActive: true,
          createdAt: "2026-01-02T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          _count: { contacts: 0, projects: 0 },
        },
      ],
    };
  };
  handle = await render(<OrganizationsPage />);
  await flush();
  await click(byAriaLabel(handle.container, "Delete Acme Books LLC"), "row Delete");
  equal(
    alerts[alerts.length - 1],
    "Failed to delete organization. Please try again.",
  );
});

// PO-ROLE-UI-1 P3-a (send-back): effective STAFF has no bulk action on
// this page at all (Activate/Deactivate need MANAGER, Delete needs ADMIN),
// so the selection column and the bulk bar must be hidden, not left as an
// empty ritual.

test("effective STAFF: no select-all, no row checkboxes, no bulk bar", async () => {
  await openPageResolvingRoleTo("STAFF", "MEMBER");
  const container = handle!.container;
  ok(text(container).includes("Acme Books LLC"), "the list itself is visible");
  equal(byAriaLabel(container, "Select all visible"), null, "no select-all box");
  equal(
    byAriaLabelPrefix(container, "Select organization").length,
    0,
    "no row checkboxes",
  );
});

test("effective MANAGER: selection works and selecting shows the bulk bar", async () => {
  await openPageResolvingRoleTo("STAFF", "MANAGER");
  const container = handle!.container;
  ok(byAriaLabel(container, "Select all visible"), "select-all is for MANAGER+");
  await click(byAriaLabel(container, "Select all visible"), "select all");
  ok(text(container).includes("selected"), "bulk bar appears once a row is picked");
});

// PO-ROLE-UI-1 R3/R4 as BEHAVIOR (P3-b send-back): the row buttons and the
// New Organization button follow the effective role, and a 403 inside the
// create modal reads as the manager/admin sentence, never "Forbidden".

test("row actions by role: STAFF none, MANAGER Edit only, buyer (effective ADMIN) Edit + Delete", async () => {
  const cases = [
    { role: "MEMBER", global: "STAFF" as const, edit: false, del: false, create: false },
    { role: "MANAGER", global: "STAFF" as const, edit: true, del: false, create: true },
    { role: "OWNER", global: "STAFF" as const, edit: true, del: true, create: true },
  ];
  for (const c of cases) {
    if (handle) {
      await handle.unmount();
      handle = null;
    }
    resetDomState();
    setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: c.role });
    signIn(c.global);
    handle = await render(<OrganizationsPage />);
    await flush();
    const container = handle.container;
    equal(
      byAriaLabel(container, "Edit Acme Books LLC") !== null,
      c.edit,
      `Edit for ${c.role}`,
    );
    equal(
      byAriaLabel(container, "Delete Acme Books LLC") !== null,
      c.del,
      `Delete for ${c.role}`,
    );
    equal(text(container).includes("New Organization"), c.create, `New Organization for ${c.role}`);
  }
});

test("create modal: a 403 from POST /organizations reads as the role sentence, not Forbidden", async () => {
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: "MANAGER" });
  signIn("STAFF");
  apiStub.handler = async (method: string, url: string) => {
    if (method === "POST" && url.startsWith("/organizations")) {
      throw httpError(403, "Forbidden");
    }
    if (url.startsWith("/organizations/stats")) {
      return { data: { total: 0, active: 0, byType: { agency: 0, business: 0, individual: 0 } } };
    }
    return { data: [] };
  };
  handle = await render(<OrganizationsPage />);
  await flush();
  const button = Array.from(handle.container.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("New Organization"),
  );
  await click(button, "New Organization");
  const nameInput = document.querySelector('input[placeholder*="Acme"]');
  await typeText(nameInput, "Beacon Paper Co", "organization name");
  const submit = document.querySelector("button[type='submit']");
  await click(submit, "Create Organization submit");
  await flush();
  ok(bodyText().includes("Only managers and admins can do this."), "modal shows the sentence");
  ok(!bodyText().includes("Forbidden"), "never the raw Forbidden");
});
