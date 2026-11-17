import 'reflect-metadata';
import { HttpException, HttpStatus } from '@nestjs/common';
import { TriageController } from './triage/triage.controller';
import { QuotesFederationController } from './quotes/quotes-federation.controller';
import { FederationStatusFilter } from './quotes/federation-status.filter';
import { workspaceUnavailableProblem } from './common/http/problem-document';

/**
 * The two machine-to-machine federation INGEST routes skip the global
 * WorkspaceMembershipGuard (@SkipWorkspaceMembership), so the #126 workspace
 * lock never ran for them and a suspended or archived workspace kept accepting
 * writes. Both controllers must now call assertWorkspaceOpen before writing
 * and refuse with 403 `workspace_suspended` / `workspace_archived`. The
 * operator workspace stays exempt, exactly as #126 does.
 */

const OPERATOR_WS = 'ws-operator';

/** Mirrors MembershipService.assertWorkspaceOpen (the #126 check) in memory. */
function fakeWorkspaceContext(status: string | null) {
  return {
    assertWorkspaceOpen: jest.fn(async (workspaceId: string) => {
      if (workspaceId === OPERATOR_WS) return;
      if (status === 'suspended' || status === 'archived' || status === 'deleting') {
        throw workspaceUnavailableProblem(workspaceId, status);
      }
    }),
  };
}

async function captureError(run: () => unknown): Promise<HttpException> {
  try {
    await run();
  } catch (e) {
    return e as HttpException;
  }
  throw new Error('expected the route to throw, but it resolved');
}

describe('TriageController.ingest - federation write respects the workspace lock', () => {
  const user = { id: 'federation:meeting-ops', __isFederationActor: true } as any;
  const body = { items: [{ text: 'Book the venue', sourceType: 'meeting' }] };

  function make(status: string | null) {
    const triage = {
      ingestCandidates: jest.fn(async () => ({ accepted: 1, proposalIds: ['tp-1'] })),
    };
    const workspace = fakeWorkspaceContext(status);
    const ctrl = new TriageController(triage as any, workspace as any);
    return { ctrl, triage, workspace };
  }

  it.each(['suspended', 'archived'] as const)(
    'a %s workspace refuses with 403 and writes no row',
    async (status) => {
      const { ctrl, triage } = make(status);
      const err = await captureError(() =>
        ctrl.ingest('ws-1', user, { federationActor: 'meeting-ops' }, body),
      );
      expect(err.getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect(err.getResponse()).toMatchObject({
        status: 403,
        code: status === 'suspended' ? 'workspace_suspended' : 'workspace_archived',
      });
      expect(triage.ingestCandidates).not.toHaveBeenCalled();
    },
  );

  it('an active workspace ingests exactly as before', async () => {
    const { ctrl, triage, workspace } = make('active');
    const out = await ctrl.ingest('ws-1', user, { federationActor: 'meeting-ops' }, body);
    expect(workspace.assertWorkspaceOpen).toHaveBeenCalledWith('ws-1');
    expect(triage.ingestCandidates).toHaveBeenCalledWith('ws-1', user, body.items, {
      federationActor: 'meeting-ops',
    });
    expect(out).toEqual({ accepted: 1, proposalIds: ['tp-1'] });
  });

  it('the operator workspace stays exempt even while suspended', async () => {
    const { ctrl, triage } = make('suspended');
    const out = await ctrl.ingest(OPERATOR_WS, user, { federationActor: 'meeting-ops' }, body);
    expect(triage.ingestCandidates).toHaveBeenCalled();
    expect(out).toEqual({ accepted: 1, proposalIds: ['tp-1'] });
  });
});

describe('QuotesFederationController.quoteAccepted - federation write respects the workspace lock', () => {
  const user = { id: 'federation:customer-ops', __isFederationActor: true } as any;
  const dto = { customer_ops_quote_id: 'q-0001', number: 'Q-2026-0001', version: 1 } as any;
  const result = {
    status: 'done',
    created: true,
    project_id: 'p1',
    project_number: 'PROJ-2026-000001',
    task_ids: ['t1'],
    document_id: 'd1',
    contact_linked: true,
    schedule_ids: [],
    quote: { customer_ops_quote_id: 'q-0001', number: 'Q-2026-0001', version: 1 },
  };

  function make(status: string | null) {
    const quotes = { acceptQuote: jest.fn(async () => result) };
    const workspace = fakeWorkspaceContext(status);
    const res = { status: jest.fn() };
    const ctrl = new QuotesFederationController(quotes as any, workspace as any);
    return { ctrl, quotes, workspace, res };
  }

  it.each(['suspended', 'archived'] as const)(
    'a %s workspace refuses with 403, the A7 envelope carries the lock code, and no row is written',
    async (status) => {
      const { ctrl, quotes, res } = make(status);
      const err = await captureError(() =>
        ctrl.quoteAccepted(
          user,
          { federationActor: 'customer-ops', workspaceId: 'ws-1' },
          dto,
          res as any,
        ),
      );
      expect(err.getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect(err.getResponse()).toMatchObject({
        status: 'failed',
        code: status === 'suspended' ? 'workspace_suspended' : 'workspace_archived',
      });
      // What Customer-Ops actually receives through FederationStatusFilter.
      expect(FederationStatusFilter.classify(err)).toMatchObject({
        httpStatus: 403,
        code: status === 'suspended' ? 'workspace_suspended' : 'workspace_archived',
      });
      expect(quotes.acceptQuote).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    },
  );

  it('an active workspace federates exactly as before (201 on create)', async () => {
    const { ctrl, quotes, workspace, res } = make('active');
    const out = await ctrl.quoteAccepted(
      user,
      { federationActor: 'customer-ops', workspaceId: 'ws-1' },
      dto,
      res as any,
    );
    expect(workspace.assertWorkspaceOpen).toHaveBeenCalledWith('ws-1');
    expect(quotes.acceptQuote).toHaveBeenCalledWith('ws-1', user, dto, {
      federationActor: 'customer-ops',
    });
    expect(res.status).toHaveBeenCalledWith(HttpStatus.CREATED);
    expect(out).toEqual(result);
  });

  it('the operator workspace stays exempt even while suspended', async () => {
    const { ctrl, quotes, res } = make('suspended');
    const out = await ctrl.quoteAccepted(
      user,
      { federationActor: 'customer-ops', workspaceId: OPERATOR_WS },
      dto,
      res as any,
    );
    expect(quotes.acceptQuote).toHaveBeenCalled();
    expect(out).toEqual(result);
  });
});
