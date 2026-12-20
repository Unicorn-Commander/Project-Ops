import { after, before, beforeEach, test } from "node:test";
import { equal, ok } from "node:assert/strict";
import type { ComponentType } from "react";
import {
  enableRenderStubs,
  byAriaLabel,
  installDom,
  render,
  resetDomState,
  text,
  type RenderHandle,
} from "./test-kit/render.ts";
import { signIn, signOut } from "./test-kit/roles.ts";
import { setTestWorkspace } from "./test-kit/stubs/workspace-provider.ts";
import { apiStub } from "./test-kit/stubs/api.ts";

// PO-ROLE-UI-1 R1 as BEHAVIOR (P3-b send-back): the project document
// controls used to read the GLOBAL role from localStorage, so a buyer
// (global STAFF, workspace OWNER -> effective ADMIN) lost upload and
// delete that the backend grants. Render the real <DocumentList> per
// caller state and assert which buttons show.

// Route @/lib/api and the two providers to the test-kit stubs (see
// test-kit/hooks.mjs); called BEFORE any component import.
enableRenderStubs();
installDom();

type ListModule = { DocumentList: ComponentType<{ projectId: string }> };
let DocumentList: ListModule["DocumentList"];
let handle: RenderHandle | null = null;

before(async () => {
  DocumentList = (await import("@/components/documents/document-list") as ListModule)
    .DocumentList;
});

beforeEach(() => {
  if (handle) {
    void handle.unmount();
    handle = null;
  }
  resetDomState();
  signOut();
  setTestWorkspace(null);
  apiStub.reset();
  apiStub.handler = async () => ({
    data: [
      {
        id: "doc-1",
        fileName: "engagement-letter.pdf",
        fileSize: 20480,
        mimeType: "application/pdf",
        storagePath: "uploads/doc-1",
        uploadedById: "u-role-ui-1",
        uploadedAt: "2026-02-01T00:00:00.000Z",
      },
    ],
  });
});

after(() => {
  if (handle) void handle.unmount();
});

test("a buyer (global STAFF, workspace OWNER = effective ADMIN) sees Upload and Delete", async () => {
  signIn("STAFF");
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: "OWNER" });
  handle = await render(<DocumentList projectId="p-1" />);
  const container = handle.container;
  ok(text(container).includes("Upload Documents"));
  ok(
    byAriaLabel(container, "Delete engagement-letter.pdf"),
    "effective ADMIN gets Delete",
  );
});

test("effective STAFF keeps Upload but has no Delete", async () => {
  signIn("STAFF");
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: "MEMBER" });
  handle = await render(<DocumentList projectId="p-1" />);
  const container = handle.container;
  ok(text(container).includes("Upload Documents"), "the backend allows STAFF uploads");
  equal(byAriaLabel(container, "Delete engagement-letter.pdf"), null);
  ok(text(container).includes("engagement-letter.pdf"), "the list itself is visible");
});

test("an effective MANAGER sees Delete", async () => {
  signIn("STAFF");
  setTestWorkspace({ id: "ws-1", name: "Acme Books LLC", role: "MANAGER" });
  handle = await render(<DocumentList projectId="p-1" />);
  ok(byAriaLabel(handle.container, "Delete engagement-letter.pdf"));
});
