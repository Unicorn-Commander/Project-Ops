import type { WorkspaceTxClient } from '../prisma/prisma.service';
import { Decimal } from '@prisma/client/runtime/library';

// Project.amountPaid is nullable Decimal(10,2). A missing invoice has no total to cap against.
export const MAX_PAYMENT = 99_999_999.99;

export function validPaymentAmount(amount: unknown, total?: Decimal | number | null): boolean {
  if (amount == null) return true;
  return (
    typeof amount === 'number' &&
    Number.isFinite(amount) &&
    amount >= 0 &&
    amount <= MAX_PAYMENT &&
    new Decimal(amount).decimalPlaces() <= 2 &&
    (total == null || new Decimal(amount).lte(total))
  );
}

// Hold the row through the write whenever one side of the comparison comes
// from storage. Status/date edits must remain possible on legacy overpayments.
export async function checkProjectAmounts(
  tx: WorkspaceTxClient,
  id: string,
  workspaceId: string,
  patch: { amountPaid?: number | null; billingAmount?: number | null },
): Promise<'ok' | 'missing' | 'invalid'> {
  const { amountPaid, billingAmount } = patch;
  if (amountPaid === null || (amountPaid === undefined && billingAmount == null)) return 'ok';
  if (amountPaid === undefined || billingAmount === undefined) {
    const [project] = await tx.$queryRaw<
      { billingAmount: Decimal | null; amountPaid: Decimal | null }[]
    >`
      SELECT "billingAmount", "amountPaid" FROM "projects"
      WHERE "id" = ${id} AND "workspaceId" = ${workspaceId}
      FOR UPDATE
    `;
    if (!project) return 'missing';
    if (amountPaid === undefined && billingAmount != null) {
      return project.amountPaid != null && new Decimal(project.amountPaid).gt(billingAmount)
        ? 'invalid'
        : 'ok';
    }
    return validPaymentAmount(amountPaid, project.billingAmount) ? 'ok' : 'invalid';
  }
  return validPaymentAmount(amountPaid, billingAmount) ? 'ok' : 'invalid';
}
