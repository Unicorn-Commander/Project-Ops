import 'reflect-metadata';
import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { BillingController } from './billing.controller';

describe('BillingController reconcile routes (MONEY-A r3 P3-B)', () => {
  const proto = BillingController.prototype as any;

  it.each(['stuckClaims', 'resolveStuckClaim'])('%s is ADMIN only (MANAGER refused)', (name) => {
    const roles: UserRole[] = Reflect.getMetadata(ROLES_KEY, proto[name]);
    expect(roles).toEqual([UserRole.ADMIN]);
    expect(roles).not.toContain(UserRole.MANAGER);
  });

  it('the class default still admits MANAGER for drafts', () => {
    expect(Reflect.getMetadata(ROLES_KEY, BillingController)).toEqual([
      UserRole.ADMIN,
      UserRole.MANAGER,
    ]);
  });
});
