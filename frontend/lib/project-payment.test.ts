import { deepEqual, throws } from "node:assert/strict";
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

test("validate only changed amounts, including for legacy overpayments", () => {
  const form = new FormData();
  const legacy = { ...project, billingAmount: 10 };
  form.set("amountPaid", "42");
  form.set("paymentStatus", "OVERDUE");
  deepEqual(paymentChanges(legacy, form), { paymentStatus: "OVERDUE" });
  for (const amount of ["10.01", "-1", "0.001", "100000000"]) {
    form.set("amountPaid", amount);
    throws(() => paymentChanges(legacy, form), RangeError);
  }
});

test("refreshing the open dialog keeps untouched fields out of a date edit", () => {
  const refreshed = {
    ...project,
    paymentStatus: "PARTIALLY_PAID",
    amountPaid: "10.00",
    billingAmount: "15.00",
    paymentDueDate: "2026-01-04",
  };
  const form = new FormData();
  form.set("amountPaid", "42");
  form.set("paymentStatus", "PAID");
  form.set("paymentDueDate", "2026-01-01");
  form.set("paymentReceivedDate", "2026-01-02");
  deepEqual(paymentChanges(refreshed, form, project), {
    paymentReceivedDate: "2026-01-02",
  });
  form.set("amountPaid", "20");
  throws(() => paymentChanges(refreshed, form, project), RangeError);
});
