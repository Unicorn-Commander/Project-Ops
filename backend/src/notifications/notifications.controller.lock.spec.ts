import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ProblemDocumentException } from '../common/http/problem-document';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { MembershipService } from '../common/workspace/membership.service';
import { NotificationsController } from './notifications.controller';

/**
 * The read routes act on workspace data (they write `readAt` and return the
 * Notification row), so a suspended workspace must refuse them. They must not
 * carry the `personal` exemption that keeps account actions open. This runs
 * the real guard against the real controller route metadata.
 */
describe('NotificationsController read routes under a suspended workspace', () => {
  const WS = 'ws-suspended';

  const guardFor = () => {
    const membership = {
      resolveAndAuthorize: jest.fn().mockResolvedValue(WS),
      assertWorkspaceOpen: jest.fn().mockRejectedValue(
        new ProblemDocumentException({
          type: 'https://example.com/problems/workspace-suspended',
          title: 'Workspace is suspended',
          status: 403,
          detail: 'suspended',
          code: 'workspace_suspended',
          workspace_id: WS,
          workspace_status: 'suspended',
        }),
      ),
      assertCanWrite: jest.fn().mockResolvedValue(undefined),
    };
    return new WorkspaceMembershipGuard(
      membership as unknown as MembershipService,
      new Reflector(),
    );
  };

  const ctxFor = (handler: unknown, method: string): ExecutionContext =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => ({ method, user: { id: 'u1' }, params: { id: 'n1' }, headers: {} }),
        getResponse: () => ({}),
      }),
      getHandler: () => handler,
      getClass: () => NotificationsController,
    }) as unknown as ExecutionContext;

  it('refuses PATCH /notifications/:id/read with 403 workspace_suspended', async () => {
    const handler = NotificationsController.prototype.markRead;
    await expect(guardFor().canActivate(ctxFor(handler, 'PATCH'))).rejects.toMatchObject({
      status: 403,
      response: { code: 'workspace_suspended' },
    });
  });

  it('refuses POST /notifications/read-all with 403 workspace_suspended', async () => {
    const handler = NotificationsController.prototype.markAllRead;
    await expect(guardFor().canActivate(ctxFor(handler, 'POST'))).rejects.toMatchObject({
      status: 403,
      response: { code: 'workspace_suspended' },
    });
  });
});
