import { equal, throws } from "node:assert/strict";
import { test } from "node:test";
import {
  createFlatFeeAmount,
  createInvoiceAmount,
  createInvoiceFields,
  moneyInputValue,
} from "./project-create.ts";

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

test("MA4-3: a cleared money input is blank, never NaN", () => {
  equal(moneyInputValue(""), null);
  equal(moneyInputValue(undefined), null);
  equal(moneyInputValue("0"), 0);
  equal(moneyInputValue("12.50"), 12.5);
  equal(createFlatFeeAmount.parse(moneyInputValue("")), null);
});

test("MA4-3: the flat fee keeps an explicit zero like the invoice total", () => {
  equal(createFlatFeeAmount.parse(0), 0);
  throws(() => createFlatFeeAmount.parse(-1));
  equal(createInvoiceFields({ flatFeeAmount: 0 }).flatFeeAmount, 0);
  equal(createInvoiceFields({ flatFeeAmount: 2500 }).flatFeeAmount, 2500);
  equal(createInvoiceFields({ flatFeeAmount: null }).flatFeeAmount, undefined);
  equal(createInvoiceFields({}).flatFeeAmount, undefined);
});
