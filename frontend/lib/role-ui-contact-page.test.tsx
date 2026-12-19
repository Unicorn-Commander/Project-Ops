import { after, before, beforeEach, test } from "node:test";
import { equal, ok } from "node:assert/strict";
import type { ComponentType } from "react";
import { enableRenderStubs, bodyText,
  byAriaLabel,
  byText,
  clearKitTimers,
  click,
  flush,
  installDom,
  render,
  resetDomState,
  type RenderHandle,
} from "./test-kit/render.ts";
import { httpError, signIn, signOut } from "./test-kit/roles.ts";
import { setTestWorkspace } from "./test-kit/stubs/workspace-provider.ts";
import { apiStub } from "./test-kit/stubs/api.ts";

// PO-ROLE-UI-1 R5 as BEHAVIOR (P3-b send-back): DELETE /contacts/:id is
// ADMIN/MANAGER (contacts.controller.ts). An effective STAFF used to see a
// row Delete that answered with a raw "Forbidden" toast. Render the real
// <ContactsPage> (+ the real <Toaster>) per caller state: STAFF sees no
// Delete; MANAGER who still hits a 403 (role drift) reads a sentence.

// Route @/lib/api and the two providers to the test-kit stubs (see
// test-kit/hooks.mjs); called BEFORE any component import.
enableRenderStubs();
installDom();

type PageModule = { default: ComponentType };
type ToasterModule = { Toaster: ComponentType };
let ContactsPage: PageModule["default"];
let Toaster: ToasterModule["Toaster"];
let handle: RenderHandle | null = null;

before(async () => {
  ContactsPage = (await import("@/app/dashboard/contacts/page.tsx") as PageModule).default;
  Toaster = (await import("@/components/ui/toaster") as ToasterModule).Toaster;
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

function seedContacts(deleteFate?: () => never | Promise<unknown>) {
  apiStub.handler = async (method: string, url: string) => {
    if (method === "DELETE" && url.startsWith("/contacts/")) {
      if (deleteFate) return deleteFate() as never;
      return { data: { ok: true } };
    }
    if (url.startsWith("/contacts/stats")) {
      return { data: { total: 1, active: 1 } };
    }
    if (url.startsWith("/contacts")) {
      return {
        data: {
          data: [
            {
              id: "ct-1",
              firstName: "Grace",
              lastName: "Hopper",
              email: "grace@example.com",
              company: "Acme Books LLC",
              isActive: true,
              createdAt: "2026-01-10T00:00:00.000Z",
              updatedAt: "2026-01-10T00:00:00.000Z",
            },
          ],
          total: 1,
        },
      };
    }
    return { data: null };
  };
}

async function openContacts(globalRole: "STAFF" | "ADMIN", workspaceRole: string) {
  signIn(globalRole);
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: workspaceRole });
  handle = await render(
    <>
      <ContactsPage />
      <Toaster />
    </>,
  );
  await flush();
  return handle.container;
}

test("effective STAFF sees no row Delete", async () => {
  seedContacts();
  const container = await openContacts("STAFF", "MEMBER");
  ok(bodyText().includes("Grace Hopper"), "the list itself is visible");
  equal(byAriaLabel(container, "Delete Grace Hopper"), null);
});

test("effective MANAGER sees Delete, and a 403 reads as a sentence, never Forbidden", async () => {
  seedContacts(() => {
    throw httpError(403, "Forbidden");
  });
  const container = await openContacts("STAFF", "MANAGER");
  const deleteButton = byAriaLabel(container, "Delete Grace Hopper");
  ok(deleteButton, "MANAGER gets Delete");
  await click(deleteButton, "row Delete");
  // The confirm dialog is portal-rendered into document.body.
  const confirmButton = byText(document.body, "Delete");
  ok(confirmButton, "the delete confirmation dialog opened");
  await click(confirmButton, "confirm Delete");
  await flush();
  ok(
    bodyText().includes("Only managers and admins can do this."),
    "the toast carries the role sentence",
  );
  ok(!bodyText().includes("Forbidden"), "never the raw Forbidden");
});
