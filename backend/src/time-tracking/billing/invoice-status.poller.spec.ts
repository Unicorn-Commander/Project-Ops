import { InvoiceStatusPoller } from './invoice-status.poller';
import { BillableRollupService } from './billable-rollup.service';

function make(opts: { token?: string; denied?: boolean; synced?: number; failed?: number }) {
  const rollup = {
    syncInvoiceStatuses: jest.fn(async () =>
      opts.denied
        ? { synced: 0, denied: { status: 401 } }
        : { synced: opts.synced ?? 1, failed: opts.failed ?? 0 },
    ),
  };
  const config = { get: jest.fn(() => opts.token) };
  const prisma = {
    workspace: { findMany: jest.fn(async () => [{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }]) },
  };
  const ao = { isLive: () => true };
  const poller = new InvoiceStatusPoller(rollup as any, config as any, prisma as any, ao as any);
  const logger = (poller as any).logger;
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  return { poller, rollup, warn, error, log };
}

describe('InvoiceStatusPoller (PO-SILENT-3)', () => {
  it('warns once per process when the service token is missing, and does not sync', async () => {
    const { poller, rollup, warn } = make({ token: undefined });
    await poller.poll();
    await poller.poll();
    await poller.poll();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('ACCOUNTING_OPS_SERVICE_TOKEN');
    expect(rollup.syncInvoiceStatuses).not.toHaveBeenCalled();
  });

  it('logs ONE error per run naming the count of refused workspaces', async () => {
    const { poller, error } = make({ token: 'svc', denied: true });
    await poller.poll();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('3 of 3 workspace(s)');
    expect(error.mock.calls[0][0]).not.toContain('svc');
  });
});

describe('PO-MSD2-3 the poller keeps its service identity (real rollup service)', () => {
  it('syncs with the service token and never hits the no-bearer 401', async () => {
    const tx = {
      timeEntry: {
        findMany: jest.fn(async (args: any) =>
          args.distinct?.[0] === 'invoiceRef' ? [{ invoiceRef: 'inv-1' }] : [{ projectId: 'p1' }],
        ),
      },
      project: { update: jest.fn(async (args: any) => args) },
    };
    const prisma = {
      workspace: { findMany: jest.fn(async () => [{ id: 'w1' }]) },
      withWorkspace: jest.fn(async (_ws: string, _u: string, fn: (t: any) => any) => fn(tx)),
    };
    const ao = {
      isLive: () => true,
      getInvoice: jest.fn(async (id: string) => ({
        id,
        status: 'paid',
        total: '100.00',
        balanceDue: '0.00',
      })),
    };
    const config = { get: jest.fn(() => 'svc-token') };
    const rollup = new BillableRollupService(
      prisma as any,
      {} as any,
      { emit: jest.fn() } as any,
      config as any,
      {} as any,
      {} as any,
      ao as any,
      {} as any,
    );
    const sync = jest.spyOn(rollup, 'syncInvoiceStatuses');
    const poller = new InvoiceStatusPoller(rollup, config as any, prisma as any, ao as any);
    const logger = (poller as any).logger;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn((rollup as any).logger, 'log').mockImplementation(() => undefined);

    await poller.poll();

    expect(sync).toHaveBeenCalledWith('svc-token', { workspaceId: 'w1' });
    await expect(sync.mock.results[0].value).resolves.toEqual({ synced: 1, failed: 0 });
    expect(ao.getInvoice).toHaveBeenCalledWith('inv-1', { bearerToken: 'svc-token' });
    expect(tx.project.update).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toContain('mirrored 1 invoice(s)');
  });
});

describe('PO-MSD2-FOLLOWUP-1 F-2 the poller surfaces failed mirrors', () => {
  it('sums failed per run, names the count in the poll log and WARNs when failed > 0', async () => {
    const { poller, warn, log } = make({ token: 'svc', synced: 1, failed: 1 });
    await poller.poll();
    // one failed invoice per workspace across 3 workspaces
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('3');
    expect(warn.mock.calls[0][0]).not.toContain('svc');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('mirrored 3 invoice(s)');
    expect(log.mock.calls[0][0]).toContain('3 failed');
  });

  it('a clean run names 0 failed and raises no WARN', async () => {
    const { poller, warn, log } = make({ token: 'svc' });
    await poller.poll();
    expect(warn).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toContain('0 failed');
  });
});
