import { BadRequestException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { ReportsService, MAX_EXPORT_ROWS } from './reports.service';

/** PO-DOS-1c: the CSV export is row-capped. CSV-PO-1 (F121): csvCell. */
const user = { id: 'u1', role: UserRole.ADMIN } as any;
const clientUser = { id: 'u1', role: UserRole.CLIENT, email: 'c@x.co' } as any;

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

describe('ReportsService.exportCsv cap', () => {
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

/** CSV-PO-1 (F121): csvCell must neutralize formula-injection prefixes. */
describe('ReportsService.csvCell (CSV-PO-1)', () => {
  function csvCell(svc: ReportsService, value: string | number | null) {
    return (svc as any).csvCell(value);
  }

  it('prefixes formula-like cells with a single quote before any quoting', () => {
    const { svc } = make(0);
    // Quote rules run on the prefixed value: '=HYPERLINK("...") starts with a
    // single quote (satisfies the task's '"'=' or '= prefix check) and the
    // original double quotes force quoting + doubling.
    const out = csvCell(svc, '=HYPERLINK("http://x")');
    expect(out.startsWith(`"'=`)).toBe(true);
    expect(out).toBe(`"'=HYPERLINK(""http://x"")"`);
    // A formula with no double quotes keeps the bare ' prefix, no quoting.
    expect(csvCell(svc, '=A1+B1')).toBe(`'=A1+B1`);
  });

  it('quotes cells containing a carriage return', () => {
    const { svc } = make(0);
    expect(csvCell(svc, 'a\rb')).toBe('"a\rb"');
  });

  it('leaves plain cells unchanged', () => {
    const { svc } = make(0);
    expect(csvCell(svc, 'plain')).toBe('plain');
  });

  // CSV-PO-3 (F121): numbers must stay numbers in the CSV — credits and
  // hour totals (-12.5) must not be exported as prefixed text, which would
  // break spreadsheet sums. Only strings get the formula prefix.
  it('exports a negative number as a number (no prefix)', () => {
    const { svc } = make(0);
    expect(csvCell(svc, -5)).toBe('-5');
    expect(csvCell(svc, -12.5)).toBe('-12.5');
    expect(csvCell(svc, 1000)).toBe('1000');
  });

  it('still prefixes a STRING with a leading minus (formula guard)', () => {
    const { svc } = make(0);
    expect(csvCell(svc, '-5')).toBe(`'-5`);
    expect(csvCell(svc, '=1+1')).toBe(`'=1+1`);
  });
});

/** MONEY-A r2 F1: a claimed entry is pending, never billed. */
describe('ReportsService claim handling (MONEY-A r2 F1)', () => {
  const claimed = {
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
    billed: true,
    invoiceRef: 'claim:abc',
  };

  it('CSV shows Billed=pending and never prints the claim token', async () => {
    const findMany = jest.fn().mockResolvedValue([claimed, { ...claimed, invoiceRef: 'inv-9' }]);
    const ctx = { runForUser: (_u: any, cb: any) => cb({ timeEntry: { findMany } }) } as any;
    const csv = await new ReportsService({} as any, ctx).exportCsv('ws-1', user, {});
    const [, pending, invoiced] = csv.split('\n');
    expect(pending).toContain('pending');
    expect(pending).not.toContain('claim:');
    expect(invoiced).toContain('yes');
    expect(invoiced).toContain('inv-9');
  });

  describe('organizationId (PO-CLIENT-PICK-1 B2/B3, r2 F2/F3)', () => {
    const ORG = '550e8400-e29b-41d4-a716-446655440000';
    const CONTACT_FENCE = {
      project: { OR: [{ contactId: 'u1' }, { contact: { userId: 'u1' } }] },
    };
    const makeReportCtx = (orgRow: any = { id: ORG }) => {
      const aggregate = jest.fn().mockResolvedValue({ _sum: { durationSeconds: 0 } });
      const groupBy = jest.fn().mockResolvedValue([]);
      const tx = {
        timeEntry: { aggregate, groupBy, findMany: jest.fn() },
        user: { findMany: jest.fn(async () => []) },
        project: { findMany: jest.fn(async () => []) },
        organization: { findFirst: jest.fn(async () => orgRow) },
      };
      return {
        svc: new ReportsService({} as any, { runForUser: (_u: any, cb: any) => cb(tx) } as any),
        tx,
      };
    };

    it('utilization ANDs the client filter into the query', async () => {
      const { svc, tx } = makeReportCtx();
      await svc.getUtilization('ws-1', user, { organizationId: ORG });
      // r2 F2: the pick is ANDed in (under `where.AND`), never assigned to
      // `where.project`.
      const where = (tx.timeEntry.groupBy.mock.calls[0] as any[])[0].where;
      expect(where.project).toBeUndefined();
      expect(where.AND).toContainEqual({ project: { organizationId: ORG } });
      expect(tx.organization.findFirst).toHaveBeenCalledWith({
        where: { id: ORG, workspaceId: 'ws-1' },
        select: { id: true },
      });
    });

    it('utilization 404s on a client that is not in the active workspace', async () => {
      const { svc } = makeReportCtx(null);
      await expect(
        svc.getUtilization('ws-1', user, { organizationId: 'org-foreign' }),
      ).rejects.toMatchObject({
        status: 404,
        message: 'Organization not found',
      });
    });

    it('wip ANDs the client filter into the query', async () => {
      const { svc, tx } = makeReportCtx();
      await svc.getWip('ws-1', user, ORG).catch(() => undefined);
      const where = (tx.timeEntry.groupBy.mock.calls[0] as any[])[0].where;
      expect(where.project).toBeUndefined();
      expect(where.AND).toContainEqual({ project: { organizationId: ORG } });
    });

    it('r2 F2: a CLIENT keeps the contact fence ANDed with the client filter', async () => {
      const { svc, tx } = makeReportCtx();
      await svc.getUtilization('ws-1', clientUser, { organizationId: ORG });
      const where = (tx.timeEntry.groupBy.mock.calls[0] as any[])[0].where;
      // The pick is ANDed in, never assigned to `where.project` (which would
      // drop the CLIENT fence); the fence must survive the client filter.
      expect(where.project).toBeUndefined();
      expect(where.AND).toContainEqual({ workspaceId: 'ws-1', ...CONTACT_FENCE });
      expect(where.AND).toContainEqual({ project: { organizationId: ORG } });
    });

    it('r2 F3: wip keeps the CLIENT contact fence ANDed with the client filter', async () => {
      const { svc, tx } = makeReportCtx();
      await svc.getWip('ws-1', clientUser, ORG).catch(() => undefined);
      const where = (tx.timeEntry.groupBy.mock.calls[0] as any[])[0].where;
      expect(where.project).toBeUndefined();
      expect(where.AND).toContainEqual({ workspaceId: 'ws-1', ...CONTACT_FENCE });
      expect(where.AND).toContainEqual({ project: { organizationId: ORG } });
    });

    it('r2 F6: utilization 404s on a foreign id before any entry row is read', async () => {
      const { svc, tx } = makeReportCtx(null);
      await expect(
        svc.getUtilization('ws-1', clientUser, { organizationId: 'org-foreign' }),
      ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
      expect(tx.timeEntry.groupBy).not.toHaveBeenCalled();
      expect(tx.timeEntry.aggregate).not.toHaveBeenCalled();
    });
  });

  it('realization numerator excludes claims; WIP keeps them', async () => {
    const aggregate = jest.fn().mockResolvedValue({ _sum: { billableAmount: 0 } });
    const groupBy = jest.fn().mockResolvedValue([]);
    const ctx = {
      runForUser: (_u: any, cb: any) =>
        cb({ timeEntry: { aggregate, groupBy, findMany: jest.fn() } }),
    } as any;
    const svc = new ReportsService({} as any, ctx);
    await svc.getRealization('ws-1', user, {});
    const billedWhere = aggregate.mock.calls[1][0].where;
    expect(JSON.stringify(billedWhere)).toContain('"startsWith":"claim:"');
    expect(billedWhere.billed).toBeUndefined();
    await svc.getWip('ws-1', user).catch(() => undefined);
    const wipWhere = groupBy.mock.calls[0][0].where;
    expect(wipWhere.billed).toBeUndefined();
    expect(JSON.stringify(wipWhere.AND)).toContain('"billed":false');
    expect(JSON.stringify(wipWhere.AND)).toContain('claim:');
  });
});

describe('ReportsService.getRealization billed slice (r4 N1)', () => {
  it('ANDs the period where in whole, so a where that carries AND keeps it', async () => {
    // Realization takes no client pick today; this guards the shape: when
    // periodWhere carries its own AND (a picked client), the billed slice must
    // not replace it with a sibling `AND:` key.
    const aggregate = jest.fn().mockResolvedValue({ _sum: { billableAmount: 0 } });
    const ctx = { runForUser: (_u: any, cb: any) => cb({ timeEntry: { aggregate } }) } as any;
    const svc = new ReportsService({} as any, ctx);
    await svc.getRealization('ws-1', clientUser, { organizationId: 'org-1' } as any);
    const billedWhere = aggregate.mock.calls[1][0].where;
    const conjuncts = (w: any): any[] => [w, ...(w?.AND ?? []).flatMap(conjuncts)];
    const parts = conjuncts(billedWhere);
    expect(parts.some((p) => p.workspaceId === 'ws-1' && p.project?.OR)).toBe(true);
    expect(parts.some((p) => p.project?.organizationId === 'org-1')).toBe(true);
    expect(JSON.stringify(billedWhere)).toContain('"startsWith":"claim:"');
  });
});
