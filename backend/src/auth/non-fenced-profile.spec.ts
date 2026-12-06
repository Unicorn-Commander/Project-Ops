import { classifyAuthenticatedRequest, requestContext } from './web-app-session';
import { CapacityService } from '../capacity/capacity.service';
import { NotificationsService } from '../notifications/notifications.service';

const config = { get: () => undefined } as any;
const user = { id: 'u' } as any;

describe('FENCE0-PO r2 3 open profile changes', () => {
  it('leaves member capacity and own notification preferences open to non-H1', async () => {
    const req = { verifiedJwt: { alg: 'HS256', payload: { sub: 'u' } } } as any;
    await requestContext.run({ request: req }, async () => {
      expect(classifyAuthenticatedRequest(req, config)).toBe('M');
      const capacityWrite = jest.fn(async () => ({
        id: 'u',
        email: 'member@example.com',
        firstName: 'Member',
        lastName: '',
        weeklyCapacityHours: 32,
      }));
      const capacity = {
        findActiveMember: async () => ({ userId: 'u' }),
        prisma: { user: { update: capacityWrite } },
        logger: { log: () => {} },
      };
      await expect(
        CapacityService.prototype.setUserCapacity.call(capacity as any, 'w', 'u', 32),
      ).resolves.toMatchObject({ weeklyCapacityHours: 32 });
      expect(capacityWrite).toHaveBeenCalledTimes(1);
      const preferencesWrite = jest.fn(async () => ({}));
      const notifications = {
        getPreferences: async () => ({ email: true, events: {} }),
        prisma: { user: { update: preferencesWrite } },
        logger: { log: () => {} },
      };
      await expect(
        NotificationsService.prototype.updatePreferences.call(notifications as any, user, {
          email: false,
        }),
      ).resolves.toMatchObject({ email: false });
      expect(preferencesWrite).toHaveBeenCalledTimes(1);
    });
  });
});
