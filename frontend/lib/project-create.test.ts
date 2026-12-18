import { equal, throws } from "node:assert/strict";
import { test } from "node:test";
import { createInvoiceAmount, createInvoiceFields } from "./project-create.ts";

test("the project form accepts a zero invoice total and rejects negatives", () => {
  equal(createInvoiceAmount.parse(0), 0);
  throws(() => createInvoiceAmount.parse(-1));
});

test("only a blank invoice total is omitted from project creation", () => {
  equal(createInvoiceFields({ billingAmount: 0 }).billingAmount, 0);
  equal(createInvoiceFields({ billingAmount: 12.34 }).billingAmount, 12.34);
  equal(createInvoiceFields({ billingAmount: null }).billingAmount, undefined);
  equal(createInvoiceFields({}).billingAmount, undefined);
});
