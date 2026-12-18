import { dateOnlyValue } from "./date-only.ts";

export function projectContactId(project: {
  contactId?: string | null;
  contact?: { id: string } | null;
}) {
  return project.contactId ?? project.contact?.id ?? "";
}

interface InvoiceFields {
  invoiceNumber?: string | null;
  billingAmount?: number | string | null;
  flatFeeAmount?: number | string | null;
  billingDate?: string | null;
  billingNotes?: string | null;
}

export function invoiceForm(project: InvoiceFields) {
  return {
    invoiceNumber: project.invoiceNumber ?? "",
    billingAmount: project.billingAmount == null ? null : Number(project.billingAmount),
    flatFeeAmount: project.flatFeeAmount == null ? null : Number(project.flatFeeAmount),
    billingDate: dateOnlyValue(project.billingDate) ?? "",
    billingNotes: project.billingNotes ?? "",
  };
}

// Invoice sync can change the mirror while the project editor is open.
export function projectChanges<T extends ReturnType<typeof invoiceForm>>(
  project: InvoiceFields,
  form: T,
  canBill: boolean,
) {
  const { invoiceNumber, billingAmount, flatFeeAmount, billingDate, billingNotes, ...fields } = form;
  const previous = invoiceForm(project);
  const invoice = { invoiceNumber, billingAmount, flatFeeAmount, billingDate, billingNotes };
  const changes = Object.entries(invoice).filter(
    ([key, value]) => canBill && value !== previous[key as keyof InvoiceFields],
  );
  return {
    ...fields,
    ...Object.fromEntries(changes.map(([key, value]) => [
      key, key === "billingDate" && !value ? null : value,
    ])),
  };
}
