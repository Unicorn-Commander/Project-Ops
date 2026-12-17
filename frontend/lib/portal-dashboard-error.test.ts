import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  PORTAL_DASHBOARD_NOT_FOUND,
  PORTAL_DASHBOARD_RETRY,
  portalDashboardLoadErrorCopy,
} from "./portal-dashboard-error.ts";

// PO-FIRST-SEEN-BATCH-1: a client member using the portal must never see the
// API's raw `message` (e.g. "Contact profile not found") in the dashboard
// toast. Known failures (404) get the contact-your-team copy; anything else
// is one plain retry sentence. The raw detail stays in the log only.

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

test("a 404 (missing contact profile) points the client at their team", () => {
  equal(
    portalDashboardLoadErrorCopy(axiosLike(404, "Contact profile not found")),
    PORTAL_DASHBOARD_NOT_FOUND,
  );
  ok(PORTAL_DASHBOARD_NOT_FOUND.includes("couldn't open your portal"));
  ok(PORTAL_DASHBOARD_NOT_FOUND.includes("contact your team"));
});

test("anything else is one plain retry sentence", () => {
  equal(portalDashboardLoadErrorCopy(axiosLike(500, "Internal Server Error")), PORTAL_DASHBOARD_RETRY);
  equal(portalDashboardLoadErrorCopy(axiosLike(403, "Forbidden")), PORTAL_DASHBOARD_RETRY);
  equal(
    portalDashboardLoadErrorCopy({ message: "Network Error" }),
    PORTAL_DASHBOARD_RETRY,
  );
  ok(PORTAL_DASHBOARD_RETRY.includes("try again"));
});

test("the raw API message never leaks into the copy", () => {
  const raw = "Contact profile not found";
  const copy = portalDashboardLoadErrorCopy(axiosLike(404, raw));
  ok(!copy.includes(raw));
  ok(!copy.toLowerCase().includes("contact profile"));
});

// The component must route its toast through the mapper and keep the raw
// detail in the log — source scan, like the other lib tests.
const page = readFileSync(
  fileURLToPath(
    new URL("../app/client-portal/dashboard/page.tsx", import.meta.url),
  ),
  "utf8",
);

test("the dashboard toast uses the mapper, not the raw API message", () => {
  ok(
    page.includes("description: portalDashboardLoadErrorCopy(error)"),
    "the toast description must come from portalDashboardLoadErrorCopy",
  );
  ok(
    !page.includes('description: error.response?.data?.message'),
    "the toast must not render error.response?.data?.message verbatim",
  );
});

test("the console log carries only logSafeError output, not the server text", () => {
  const catchAt = page.indexOf("catch (error: unknown)");
  ok(catchAt !== -1, "expected the loadDashboard catch block");
  const catchBlock = page.slice(catchAt, page.indexOf("} finally {", catchAt));
  ok(
    catchBlock.includes("logSafeError(error)"),
    "the catch must log the error through logSafeError (message + status only)",
  );
  ok(
    catchBlock.includes("logger.error("),
    "the failure must reach the console log",
  );
  ok(
    !catchBlock.includes("response?.data?.message"),
    "FS1-1: the log must not read response.data.message (the server's text)",
  );
  ok(
    !catchBlock.includes("server detail"),
    "FS1-1: the log must not append the server detail",
  );
});
