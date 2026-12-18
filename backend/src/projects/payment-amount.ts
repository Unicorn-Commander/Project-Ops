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

// Hold the row through the write so invoice refreshes cannot change the cap
// between validation and persistence. Always read in the caller's workspace tx.
export async function lockProjectAmounts(tx: WorkspaceTxClient, id: string, workspaceId: string) {
  const [project] = await tx.$queryRaw<{ billingAmount: Decimal | null }[]>`
    SELECT "billingAmount" FROM "projects"
    WHERE "id" = ${id} AND "workspaceId" = ${workspaceId}
    FOR UPDATE
  `;
  return project;
}
