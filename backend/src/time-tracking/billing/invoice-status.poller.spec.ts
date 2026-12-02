import { InvoiceStatusPoller } from './invoice-status.poller';

function make(opts: { token?: string; denied?: boolean }) {
  const rollup = {
    syncInvoiceStatuses: jest.fn(async () =>
      opts.denied ? { synced: 0, denied: { status: 401 } } : { synced: 1 },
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
  jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  return { poller, rollup, warn, error };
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
