import { dateOnlyValue } from "./date-only.ts";

export interface ProjectPayment {
  id: string;
  amountPaid?: number | string | null;
  paymentStatus?: string | null;
  paymentDueDate?: string | null;
  paymentReceivedDate?: string | null;
}

// Only send deliberate edits. A date change must not overwrite a payment
// recorded by invoice sync while the dialog was open.
export function paymentChanges(project: ProjectPayment, form: FormData) {
  const patch: Partial<Omit<ProjectPayment, "id">> = {};
  const amount = form.get("amountPaid");
  if (typeof amount === "string") {
    const value = amount === "" ? null : Number(amount);
    const previous =
      project.amountPaid == null ? null : Number(project.amountPaid);
    if (value !== previous) patch.amountPaid = value;
  }
  const status = form.get("paymentStatus");
  if (
    typeof status === "string" &&
    status &&
    status !== project.paymentStatus
  ) {
    patch.paymentStatus = status;
  }
  for (const field of ["paymentDueDate", "paymentReceivedDate"] as const) {
    const value = form.get(field);
    if (
      typeof value === "string" &&
      value !== (dateOnlyValue(project[field]) ?? "")
    ) {
      patch[field] = value || null;
    }
  }
  return patch;
}
