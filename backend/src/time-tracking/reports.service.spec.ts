import { BadRequestException } from '@nestjs/common';
import { ReportsService, MAX_EXPORT_ROWS } from './reports.service';

/** PO-DOS-1c: the CSV export is row-capped. */
describe('ReportsService.exportCsv cap', () => {
  const user = { id: 'u1', role: 'ADMIN' } as any;

  function make(rowCount: number) {
    const row = {
      startedAt: new Date('2026-01-02T00:00:00Z'),
      user: { firstName: 'Ada', lastName: 'Example', email: 'ada@example.com' },
      userId: 'u1',
      project: { projectNumber: 'P-1', title: 'T' },
      projectId: 'p1',
      task: null,
      description: 'work',
      roundingAppliedSeconds: 3600,
      durationSeconds: 3600,
      billable: true,
      billRateApplied: null,
      billableAmount: null,
      currency: 'USD',
      approvalStatus: 'APPROVED',
      billed: false,
      invoiceRef: null,
    };
    const findMany = jest.fn().mockResolvedValue(Array.from({ length: rowCount }, () => row));
    const ctx = { runForUser: (_u: any, cb: any) => cb({ timeEntry: { findMany } }) } as any;
    return { svc: new ReportsService({} as any, ctx), findMany };
  }

  it('queries with a bounded take and exports a normal result', async () => {
    const { svc, findMany } = make(2);
    const csv = await svc.exportCsv('ws-1', user, {});
    expect(findMany.mock.calls[0][0].take).toBe(MAX_EXPORT_ROWS + 1);
    expect(csv.split('\n')).toHaveLength(3);
  });

  it('refuses with a clear 400 when the result exceeds the cap', async () => {
    const { svc } = make(MAX_EXPORT_ROWS + 1);
    await expect(svc.exportCsv('ws-1', user, {})).rejects.toBeInstanceOf(BadRequestException);
  });
});
