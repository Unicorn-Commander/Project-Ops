import { deepEqual } from "node:assert/strict";
import { test } from "node:test";
import { paymentChanges } from "./project-payment.ts";

const project = {
  id: "p1",
  paymentStatus: "PAID",
  amountPaid: "42.00",
  paymentDueDate: "2026-01-01T00:00:00Z",
};

test("a date edit leaves synced payment values and unrelated columns alone", () => {
  const form = new FormData();
  form.set("amountPaid", "42");
  form.set("paymentStatus", "PAID");
  form.set("paymentDueDate", "2026-01-01");
  form.set("paymentReceivedDate", "2026-01-02");
  form.set("organizationId", "foreign");
  deepEqual(paymentChanges(project, form), {
    paymentReceivedDate: "2026-01-02",
  });
});

test("an explicit zero or cleared date survives the billing patch", () => {
  const form = new FormData();
  form.set("amountPaid", "0");
  form.set("paymentStatus", "UNPAID");
  form.set("paymentDueDate", "");
  deepEqual(paymentChanges(project, form), {
    amountPaid: 0,
    paymentStatus: "UNPAID",
    paymentDueDate: null,
  });
});
