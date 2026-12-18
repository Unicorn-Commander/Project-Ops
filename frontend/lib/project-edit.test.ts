import { deepEqual } from "node:assert/strict";
import { test } from "node:test";
import { invoiceForm, projectChanges, projectContactId } from "./project-edit.ts";

test("project edits leave the invoice mirror untouched unless deliberately edited", () => {
  const project = { billingAmount: "0.00", invoiceNumber: "INV-1", billingDate: "2026-01-01T00:00:00Z" };
  const form = { ...invoiceForm(project), title: "Launch" };
  deepEqual(projectChanges(project, form, true), { title: "Launch" });
  const edit = { ...form, billingAmount: 10, billingDate: "" };
  deepEqual(projectChanges(project, edit, false), { title: "Launch" });
  deepEqual(projectChanges(project, edit, true), { title: "Launch", billingAmount: 10, billingDate: null });
});

test("the project editor restores a linked contact from the project response", () => {
  deepEqual(projectContactId({ contactId: "c1" }), "c1");
  deepEqual(projectContactId({ contact: { id: "c2" } }), "c2");
  deepEqual(projectContactId({ contactId: null, contact: null }), "");
});
