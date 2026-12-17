import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DRAFT_NOT_ISSUED_FALLBACK,
  draftInvoiceNotIssuedCopy,
} from "./draft-invoice-reason.ts";

// PO-FIRST-SEEN-BATCH-1: a draft saved but not issued (DRAFT_ONLY or DRAFT)
// used to show the raw Accounting-Ops diagnostic (e.g. "Accounting-Ops
// returned 503 (Service Unavailable): ..."). The UI maps the reason to plain
// help copy; the raw message stays in the server log
// (billable-rollup.service.ts) and the browser log carries only the reason
// code (FS1-2).

test("each DRAFT_ONLY/DRAFT reason maps to plain help copy", () => {
  const notEntitled = draftInvoiceNotIssuedCopy("NOT_ENTITLED");
  ok(notEntitled.includes("isn't set up to issue invoices"));

  const unreachable = draftInvoiceNotIssuedCopy("UNREACHABLE");
  ok(unreachable.includes("didn't answer"));
  ok(unreachable.includes("saved as a draft"));

  const disabled = draftInvoiceNotIssuedCopy("DISABLED");
  ok(disabled.includes("invoicing is off"));
  ok(disabled.includes("saved as a draft"));

  const error = draftInvoiceNotIssuedCopy("ERROR");
  ok(error.includes("Something went wrong"));
  ok(error.includes("saved as a draft"));
});

test("unknown or missing reasons get the fallback sentence", () => {
  equal(draftInvoiceNotIssuedCopy(undefined), DRAFT_NOT_ISSUED_FALLBACK);
  equal(draftInvoiceNotIssuedCopy("SOMETHING_ELSE"), DRAFT_NOT_ISSUED_FALLBACK);
  equal(draftInvoiceNotIssuedCopy(""), DRAFT_NOT_ISSUED_FALLBACK);
  ok(DRAFT_NOT_ISSUED_FALLBACK.includes("saved as a draft"));
});

test("no raw diagnostic text leaks into any copy", () => {
  const rawSnippets = [
    "503",
    "Accounting-Ops returned",
    "(Service Unavailable)",
    "Bearer",
    "token",
    "stack",
  ];
  for (const reason of [
    "NOT_ENTITLED",
    "UNREACHABLE",
    "DISABLED",
    "ERROR",
    undefined,
  ]) {
    const copy = draftInvoiceNotIssuedCopy(reason);
    for (const snippet of rawSnippets) {
      ok(
        !copy.toLowerCase().includes(snippet.toLowerCase()),
        `copy for ${String(reason)} must not contain "${snippet}"; got: ` + copy,
      );
    }
  }
});

// The render sites must use the mapper and keep the raw message in the log —
// source scan, like the other lib tests.
const modal = readFileSync(
  fileURLToPath(
    new URL("../components/time-tracking/create-draft-modal.tsx", import.meta.url),
  ),
  "utf8",
);
const billing = readFileSync(
  fileURLToPath(new URL("../app/dashboard/billing/page.tsx", import.meta.url)),
  "utf8",
);

test("the modal toasts and banner use the mapper, not the raw message", () => {
  ok(
    modal.includes("draftInvoiceNotIssuedCopy(res.reason)"),
    "the modal toasts must map the reason through draftInvoiceNotIssuedCopy",
  );
  ok(
    modal.includes("draftInvoiceNotIssuedCopy(result.reason)"),
    "the modal banner must map the reason through draftInvoiceNotIssuedCopy",
  );
  ok(
    !modal.includes("description: res.message"),
    "the modal must not toast res.message verbatim",
  );
  ok(
    !modal.includes("{result.message}"),
    "the modal banner must not render result.message verbatim",
  );
});

test("the modal log carries only the reason code, not the raw AO message", () => {
  ok(
    modal.includes("draft saved but not issued"),
    "the modal must log the not-issued outcome",
  );
  const logAt = modal.indexOf("draft saved but not issued");
  const logCall = modal.slice(logAt - 80, logAt + 200);
  ok(
    logCall.includes("res.reason"),
    "the log line must carry the safe reason code; got: " + logCall,
  );
  ok(
    logCall.includes("logger.warn("),
    "the not-issued outcome must reach the console log",
  );
  ok(
    !logCall.includes("res.message"),
    "FS1-2: the log line must not carry the raw res.message (AO diagnostic); got: " + logCall,
  );
});

test("the billing draft list uses the mapper and keeps the connect pointer", () => {
  ok(
    billing.includes("draftInvoiceNotIssuedCopy(result.reason)"),
    "the billing draft list must map the reason through draftInvoiceNotIssuedCopy",
  );
  ok(
    !billing.includes("{result.message}"),
    "the billing draft list must not render result.message verbatim",
  );
  ok(
    billing.includes("Accounting-Ops to issue this invoice"),
    "the connect Accounting-Ops pointer must be kept",
  );
});
