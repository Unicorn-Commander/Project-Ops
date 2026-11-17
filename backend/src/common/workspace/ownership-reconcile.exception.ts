import { ForbiddenException } from '@nestjs/common';

export const OWNERSHIP_RECONCILE_RESPONSE = {
  error: 'ownership_reconcile_failed',
  message: 'Your workspace role could not be verified. Try again.',
} as const;

/**
 * 403 at sign-in: the caller holds an OWNER membership that the fresh
 * Ops-Center answer no longer supports, and the demotion could not be made
 * (the fresh lookup was indeterminate, or the role write failed). The login
 * is refused rather than continued as OWNER; nothing was changed, and the
 * next sign-in retries.
 */
export class OwnershipReconcileException extends ForbiddenException {
  constructor() {
    super(OWNERSHIP_RECONCILE_RESPONSE);
  }
}
