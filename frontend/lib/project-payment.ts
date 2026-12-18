import { dateOnlyValue } from "./date-only.ts";

export interface ProjectPayment {
  id: string;
  billingAmount?: number | string | null;
  amountPaid?: number | string | null;
  paymentStatus?: string | null;
  paymentDueDate?: string | null;
  paymentReceivedDate?: string | null;
}

// Only send deliberate edits. A date change must not overwrite a payment
// recorded by invoice sync while the dialog was open.
// Compare with the defaults at open, but enforce the latest invoice cap.
export function paymentChanges(
  project: ProjectPayment,
  form: FormData,
  initial: ProjectPayment = project,
) {
  const patch: Partial<Omit<ProjectPayment, "id" | "billingAmount">> = {};
  const amount = form.get("amountPaid");
  if (typeof amount === "string") {
    const value = amount === "" ? null : Number(amount);
    const previous = initial.amountPaid == null ? null : Number(initial.amountPaid);
    if (value !== previous) {
      if (
        value !== null &&
        (!Number.isFinite(value) ||
          value < 0 ||
          value > 99_999_999.99 ||
          Number(value.toFixed(2)) !== value ||
          (project.billingAmount != null && value > Number(project.billingAmount)))
      ) {
        throw new RangeError(
          "Enter an amount from 0 to 99,999,999.99 with up to two decimal places, within the invoice total.",
        );
      }
      patch.amountPaid = value;
    }
  }
  const status = form.get("paymentStatus");
  if (typeof status === "string" && status && status !== initial.paymentStatus) {
    patch.paymentStatus = status;
  }
  for (const field of ["paymentDueDate", "paymentReceivedDate"] as const) {
    const value = form.get(field);
    if (typeof value === "string" && value !== (dateOnlyValue(initial[field]) ?? "")) {
      patch[field] = value || null;
    }
  }
  return patch;
}
