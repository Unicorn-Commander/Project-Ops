import { z } from "zod";

export const createInvoiceAmount = z
  .number()
  .min(0, "Amount cannot be negative")
  .optional()
  .nullable();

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
    flatFeeAmount: data.flatFeeAmount || undefined,
    billingDate: data.billingDate || undefined,
    billingNotes: data.billingNotes || undefined,
  };
}
