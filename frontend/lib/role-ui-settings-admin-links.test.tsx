import { after, before, beforeEach, test } from "node:test";
import { equal, ok } from "node:assert/strict";
import type { ComponentType } from "react";
import { enableRenderStubs, installDom, render, text, resetDomState, type RenderHandle } from "./test-kit/render.ts";
import { signIn, signOut } from "./test-kit/roles.ts";
import { apiStub } from "./test-kit/stubs/api.ts";
import { setTestWorkspace, type TestWorkspace } from "./test-kit/stubs/workspace-provider.ts";
import { NOTIFICATION_EVENT_KEYS } from "@/lib/notifications-prefs-api";

// PO-ROLE-UI-1 P1-a (send-back): the Settings admin card is gated on the
// EFFECTIVE role (R1), but /dashboard/settings/email is INSTANCE email
// config: InstanceOperatorGuard on the controller
// (backend/src/email/email.controller.ts:36-37) and the global role on the
// page itself. So "Email configuration" must go to a global ADMIN acting in
// the operator workspace ONLY - a buyer (global STAFF, workspace OWNER,
// effective ADMIN) gets no link; Custom fields and Webhooks stay on the
// effective role. Real <SettingsPage />, rendered in jsdom with the caller's
// user + workspace; the links queried are the anchors the card renders.

// Route @/lib/api and the two providers to the test-kit stubs (see
// test-kit/hooks.mjs); called BEFORE any component import.
enableRenderStubs();
installDom();

type SettingsModule = { default: ComponentType };
let SettingsPage: SettingsModule["default"];
let handle: RenderHandle | null = null;

before(async () => {
  SettingsPage = (await import("@/app/dashboard/settings/page.tsx") as SettingsModule)
    .default;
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
  const events = Object.fromEntries(
    NOTIFICATION_EVENT_KEYS.map((key) => [key, false]),
  );
  apiStub.handler = async (method: string, url: string) => {
    if (url.startsWith("/notifications/preferences")) {
      return { data: { email: false, events } };
    }
    return { data: [] };
  };
});

after(() => {
  if (handle) void handle.unmount();
});

const OPERATOR_WS: TestWorkspace = {
  id: "ws-operator",
  name: "Unicorn Commander (operator)",
  role: "ADMIN",
  isOperator: true,
};
const TENANT_WS: TestWorkspace = {
  id: "ws-tenant",
  name: "Acme Books LLC",
  role: "OWNER",
  isOperator: false,
};

async function renderSettings() {
  handle = await render(<SettingsPage />);
  return handle.container;
}

test("a buyer (global STAFF, effective ADMIN) sees Custom fields + Webhooks but NO Email configuration link", async () => {
  signIn("STAFF");
  setTestWorkspace(TENANT_WS); // OWNER -> effective ADMIN
  const container = await renderSettings();
  const body = text(container);
  ok(body.includes("Admin settings"), "the admin card itself follows the effective role");
  ok(
    container.querySelector('a[href="/dashboard/settings/custom-fields"]'),
    "Custom fields stays on the effective role",
  );
  ok(
    container.querySelector('a[href="/dashboard/settings/webhooks"]'),
    "Webhooks stays on the effective role",
  );
  equal(
    container.querySelector('a[href="/dashboard/settings/email"]'),
    null,
    "Email configuration is instance-operator surface; a buyer must not get it",
  );
});

test("a real global ADMIN in the operator workspace sees the Email configuration link", async () => {
  signIn("ADMIN");
  setTestWorkspace(OPERATOR_WS);
  const container = await renderSettings();
  ok(
    container.querySelector('a[href="/dashboard/settings/email"]'),
    "the operator surface is exactly this caller",
  );
});

test("a global ADMIN outside the operator workspace does not see the Email configuration link", async () => {
  signIn("ADMIN");
  setTestWorkspace({ ...TENANT_WS, role: "ADMIN" });
  const container = await renderSettings();
  equal(container.querySelector('a[href="/dashboard/settings/email"]'), null);
  ok(container.querySelector('a[href="/dashboard/settings/custom-fields"]'));
});

test("an effective STAFF sees no admin card at all", async () => {
  signIn("STAFF");
  setTestWorkspace({ id: "ws-plain", name: "Acme Books LLC", role: "MEMBER" });
  const container = await renderSettings();
  const body = text(container);
  ok(!body.includes("Admin settings"));
  ok(!body.includes("Email configuration"));
  ok(!body.includes("Custom fields"));
  ok(!body.includes("Webhooks"));
});
