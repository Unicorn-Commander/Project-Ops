import { z } from "zod";

export const createInvoiceAmount = z
  .number()
  .min(0, "Amount cannot be negative")
  .optional()
  .nullable();

export const createFlatFeeAmount = z
  .number()
  .min(0, "Flat fee cannot be negative")
  .optional()
  .nullable();

// A cleared number input is blank, not NaN: it means "no amount".
export function moneyInputValue(value: unknown): number | null {
  return value === "" || value == null ? null : Number(value);
}

export function createInvoiceFields(data: {
  invoiceNumber?: string;
  billingAmount?: number | null;
  flatFeeAmount?: number | null;
  billingDate?: string;
  billingNotes?: string;
}) {
  return {
    invoiceNumber: data.invoiceNumber || undefined,
    billingAmount: data.billingAmount ?? undefined,
    flatFeeAmount: data.flatFeeAmount ?? undefined,
    billingDate: data.billingDate || undefined,
    billingNotes: data.billingNotes || undefined,
  };
}
