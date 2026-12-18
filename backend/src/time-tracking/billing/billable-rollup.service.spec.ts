import { NotFoundException } from '@nestjs/common';
import { PaymentStatus, UserRole } from '@prisma/client';
import { BillableRollupService, newInvoicePayment } from './billable-rollup.service';
import { HttpAccountingOpsClient } from './http-accounting-ops.client';
import { ObjectStorageNotConfiguredException } from '../../documents/object-storage.exception';
import { BillableDraftAssembler } from './billable-draft.assembler';
import { assertSyncNotDenied, BillingController } from './billing.controller';
import { BillableGroupBy } from '../dto/create-billable-draft.dto';
import { isClaimRef, isCompleteClaimRef } from './claim-ref';

const user = { id: 'u1', email: 'manager@example.com', role: UserRole.ADMIN } as any;

function makeService(options: {
  createResult: any;
  issueResult?: any;
  entries?: any[];
  projects?: any[];
  tasks?: any[];
  contact?: any;
  aoOverride?: any;
}) {
  const entryProject = {
    id: 'p1',
    projectNumber: 'P-1',
    title: 'Project One',
    clientName: 'Client One',
    clientEmail: 'client@example.com',
    contactId: null,
    contact: null,
  };
  const project = {
    id: 'p1',
    projectNumber: 'P-1',
    title: 'Project One',
    flatFeeAmount: null,
    flatFeeInvoicedAt: null,
    customerOpsCustomerId: null,
    contactOpsContactId: null,
    clientName: 'Client One',
    clientEmail: 'client@example.com',
    contactId: null,
    contact: null,
  };
  const entry = {
    id: 'entry-1',
    startedAt: new Date('2026-10-01T10:00:00Z'),
    description: 'Implementation',
    roundingAppliedSeconds: 3600,
    durationSeconds: 3600,
    billRateApplied: '100.00',
    billableAmount: '100.00',
    currency: 'USD',
    taskId: null,
    userId: 'u1',
    task: null,
    user: { role: UserRole.STAFF },
    project: entryProject,
  };
  const tx = {
    timeEntry: {
      findMany: jest.fn(async () => options.entries ?? [entry]),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    project: {
      findMany: jest.fn(async () => options.projects ?? [project]),
      update: jest.fn(async (args: any) => args),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    task: {
      findMany: jest.fn(async () => options.tasks ?? []),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    contact: {
      findUnique: jest.fn(async () => options.contact ?? null),
      findFirst: jest.fn(async () => options.contact ?? null),
    },
    auditLog: {
      create: jest.fn(async () => ({ id: 'audit-claim' })),
      findMany: jest.fn(async () => []),
    },
  };
  const workspaceContext = {
    runForUser: jest.fn(async (_user: any, fn: (scopedTx: any) => any) => fn(tx)),
  };
  const ao =
    options.aoOverride ??
    ({
      isLive: jest.fn(() => true),
      createInvoiceFromDraft: jest.fn(async () => options.createResult),
      issueInvoice: jest.fn(async () => options.issueResult),
      getInvoice: jest.fn(),
    } as any);
  const audit = { log: jest.fn(async () => ({ id: 'audit-row' })) };
  const events = { emit: jest.fn() };
  const config = { get: jest.fn((_key: string, fallback: string) => fallback) };
  const pdf = {
    renderAndStore: jest.fn(async () => ({ previewUrl: 'https://files/preview.pdf' })),
  };
  const svc = new BillableRollupService(
    {} as any,
    audit as any,
    events as any,
    config as any,
    new BillableDraftAssembler(),
    pdf as any,
    ao as any,
    workspaceContext as any,
  );
  return { svc, tx, ao, audit, events, pdf };
}

const draftInvoice = {
  ok: true,
  invoice: {
    id: 'ao-invoice-1',
    invoiceNumber: 'INV-1',
    status: 'draft',
    total: '100.00',
  },
};

describe('BillableRollupService storage-off refusal (PO-SEAT-3)', () => {
  it('preview without object storage is a plain 503 with the stable code', async () => {
    const { svc } = makeService({ createResult: draftInvoice });
    (svc as any).pdf.renderAndStore = async () => {
      throw new ObjectStorageNotConfiguredException();
    };

    let ex: any;
    try {
      await svc.createBillableDraft('ws-1', user, { projectId: 'p1' } as any, {
        bearerToken: 'token',
      });
    } catch (e) {
      ex = e;
    }
    expect(ex).toBeInstanceOf(ObjectStorageNotConfiguredException);
    expect(ex.status).toBe(503);
    expect(ex.getResponse()).toMatchObject({
      code: 'OBJECT_STORAGE_NOT_CONFIGURED',
      message: 'Document storage is not configured on this instance.',
    });
  });
});

describe('BillableRollupService flat-fee issue boundary', () => {
  it('previews without issuing or stamping', async () => {
    const { svc, ao, tx } = makeService({ createResult: draftInvoice });

    const result = await svc.createBillableDraft(
      'ws-1',
      user,
      { projectId: 'p1', groupBy: BillableGroupBy.TASK } as any,
      { bearerToken: 'token' },
    );

    expect(result.status).toBe('DRAFT');
    expect(ao.issueInvoice).not.toHaveBeenCalled();
    // claim then release: nothing stays billed after a preview
    expect(tx.timeEntry.updateMany).toHaveBeenCalledTimes(2);
    expect((tx.timeEntry.updateMany.mock.calls as any[])[1][0].data).toMatchObject({
      billed: false,
    });
    expect(tx.project.update).not.toHaveBeenCalled();
  });

  it('issues first, then stamps and preserves the AO decimal string', async () => {
    const { svc, ao, tx } = makeService({
      createResult: {
        ok: true,
        invoice: { ...draftInvoice.invoice, total: '12345678.90' },
      },
      issueResult: {
        ok: true,
        invoice: {
          ...draftInvoice.invoice,
          status: 'issued',
          total: '12345678.90',
        },
      },
    });

    const result = await svc.createBillableDraft(
      'ws-1',
      user,
      { projectId: 'p1', issue: true } as any,
      { bearerToken: 'token' },
    );

    expect(result.status).toBe('INVOICED');
    expect(ao.issueInvoice).toHaveBeenCalledWith('ao-invoice-1', { bearerToken: 'token' });
    expect(tx.timeEntry.updateMany).toHaveBeenCalled();
    expect(tx.project.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ billingAmount: '12345678.90' }) }),
    );
  });

  it('MA4-1: a new invoice replaces the previous payment state in the same mirror update', async () => {
    // The project had $75 recorded against a $100 invoice; the next invoice is $50.
    const { svc, tx } = makeService({
      createResult: { ok: true, invoice: { ...draftInvoice.invoice, total: '50.00' } },
      issueResult: {
        ok: true,
        invoice: { ...draftInvoice.invoice, status: 'issued', total: '50.00', balanceDue: '50.00' },
      },
    });

    await svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
      bearerToken: 'token',
    });

    const mirror = (tx.project.update.mock.calls as any[]).find(
      (c) => c[0].data.invoiceNumber === 'INV-1',
    );
    expect(mirror[0].data).toMatchObject({
      billingAmount: '50.00',
      paymentStatus: 'UNPAID',
      paymentDueDate: null,
      paymentReceivedDate: null,
    });
    expect(mirror[0].data.amountPaid.toFixed(2)).toBe('0.00');
  });

  it('does not stamp when Accounting-Ops rejects the issue', async () => {
    const { svc, tx } = makeService({
      createResult: draftInvoice,
      issueResult: {
        ok: false,
        reason: 'UNREACHABLE',
        message: 'Accounting-Ops is unreachable right now.',
      },
    });

    const result = await svc.createBillableDraft(
      'ws-1',
      user,
      { projectId: 'p1', issue: true } as any,
      { bearerToken: 'token' },
    );

    expect(result.status).toBe('DRAFT');
    // claim then release; never marked billed with an invoice id
    expect(tx.timeEntry.updateMany).toHaveBeenCalledTimes(2);
    expect((tx.timeEntry.updateMany.mock.calls as any[])[1][0].data).toMatchObject({
      billed: false,
    });
    expect(tx.project.update).not.toHaveBeenCalled();
  });

  it('does not issue an invoice AO already reports as posted', async () => {
    const { svc, ao, tx } = makeService({
      createResult: {
        ok: true,
        invoice: { ...draftInvoice.invoice, status: 'issued' },
      },
    });

    const result = await svc.createBillableDraft(
      'ws-1',
      user,
      { projectId: 'p1', issue: true } as any,
      { bearerToken: 'token' },
    );

    expect(result.status).toBe('INVOICED');
    expect(ao.issueInvoice).not.toHaveBeenCalled();
    expect(tx.timeEntry.updateMany).toHaveBeenCalledTimes(2); // claim + mark billed
  });
});

describe('PO-IDOR-B createBillableDraft clientId must be in-workspace', () => {
  it('404s and issues nothing when clientId is foreign', async () => {
    const { svc, ao } = makeService({ createResult: draftInvoice, contact: null });
    await expect(
      svc.createBillableDraft('ws-1', user, { clientId: 'c-foreign' } as any, {} as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ao.createInvoiceFromDraft).not.toHaveBeenCalled();
  });

  it('proceeds when clientId is in this workspace', async () => {
    const { svc, ao } = makeService({
      createResult: draftInvoice,
      contact: {
        id: 'c1',
        firstName: 'Ada',
        lastName: 'L',
        email: 'ada@example.com',
        company: null,
      },
    });
    await svc.createBillableDraft('ws-1', user, { clientId: 'c1' } as any, {} as any);
    expect(ao.createInvoiceFromDraft).toHaveBeenCalled();
  });
});

describe('PO-RACE-1 claim before invoicing', () => {
  function statefulStore(svcParts: ReturnType<typeof makeService>, ids: string[]) {
    const rows = new Map(ids.map((id) => [id, { billed: false, invoiceRef: null as any }]));
    const base = svcParts.tx.timeEntry.findMany;
    const all = base.getMockImplementation() as any;
    svcParts.tx.timeEntry.findMany = jest.fn(async () => {
      const list: any[] = await all();
      return list.filter((e) => rows.get(e.id)?.billed === false);
    }) as any;
    svcParts.tx.timeEntry.updateMany = jest.fn(async (args: any) => {
      let count = 0;
      for (const [id, r] of rows) {
        const inIds = !args.where.id || args.where.id.in.includes(id);
        const billedOk = args.where.billed === undefined || args.where.billed === r.billed;
        const refOk = args.where.invoiceRef === undefined || args.where.invoiceRef === r.invoiceRef;
        if (inIds && billedOk && refOk) {
          Object.assign(r, args.data);
          count += 1;
        }
      }
      return { count };
    }) as any;
    return rows;
  }
  const mkEntry = (id: string) => ({
    id,
    startedAt: new Date('2026-10-01T10:00:00Z'),
    description: id,
    roundingAppliedSeconds: 3600,
    durationSeconds: 3600,
    billRateApplied: '100.00',
    billableAmount: '100.00',
    currency: 'USD',
    taskId: null,
    userId: 'u1',
    task: null,
    user: { role: UserRole.STAFF },
    project: {
      id: 'p1',
      projectNumber: 'P-1',
      title: 'P',
      clientName: 'C',
      clientEmail: null,
      contactId: null,
      contact: null,
    },
  });
  const dto = { projectId: 'p1', issue: true } as any;

  it('two concurrent drafts over the same entries invoice each entry at most once', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: { ok: true, invoice: { ...draftInvoice.invoice, status: 'issued' } },
      entries: [mkEntry('e1'), mkEntry('e2')],
    });
    statefulStore(parts, ['e1', 'e2']);
    const results = await Promise.allSettled([
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ]);
    const invoiced = parts.ao.createInvoiceFromDraft.mock.calls as any[];
    const refs = invoiced.flatMap((c) => c[0].lineItems.map((li: any) => li.sourceRef));
    expect(new Set(refs).size).toBe(refs.length);
    expect(invoiced).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('a definite AO failure releases the claimed entries', async () => {
    const parts = makeService({
      createResult: { ok: false, reason: 'UNREACHABLE', message: 'down' },
      entries: [mkEntry('e1')],
    });
    const rows = statefulStore(parts, ['e1']);
    const r = await parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' });
    expect(r.status).toBe('DRAFT_ONLY');
    expect(rows.get('e1')).toEqual({ billed: false, invoiceRef: null });
  });

  it('PO-SILENT-2: an unreadable 2xx keeps the entries claimed and is not retried', async () => {
    const parts = makeService({
      createResult: { ok: false, reason: 'INVALID_RESPONSE', message: 'empty body' },
      entries: [mkEntry('e1')],
    });
    const rows = statefulStore(parts, ['e1']);
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toThrow(/may exist/);
    expect(rows.get('e1')!.billed).toBe(true);
    expect(rows.get('e1')!.invoiceRef).toMatch(/^claim:/);
    expect(parts.ao.createInvoiceFromDraft).toHaveBeenCalledTimes(1);
    expect(parts.ao.issueInvoice).not.toHaveBeenCalled();
  });
});

describe('PO-CDX30-B1 flat-fee sources are claimed before the AO call', () => {
  const flatProject = {
    id: 'p1',
    projectNumber: 'P-1',
    title: 'Project One',
    flatFeeAmount: '500.00',
    flatFeeInvoicedAt: null as Date | null,
    customerOpsCustomerId: null,
    contactOpsContactId: null,
    clientName: 'Client One',
    clientEmail: 'client@example.com',
    contactId: null,
    contact: null,
  };
  const issued = { ok: true, invoice: { ...draftInvoice.invoice, status: 'issued' } };
  const dto = { projectId: 'p1', issue: true } as any;

  function projectStore(parts: ReturnType<typeof makeService>) {
    const rows = new Map([['p1', { flatFeeInvoicedAt: null as Date | null }]]);
    parts.tx.project.findMany = jest.fn(async () => [
      { ...flatProject, flatFeeInvoicedAt: rows.get('p1')!.flatFeeInvoicedAt },
    ]) as any;
    parts.tx.project.updateMany = jest.fn(async (args: any) => {
      let count = 0;
      for (const [id, r] of rows) {
        if (args.where.id && !args.where.id.in.includes(id)) continue;
        if (
          'flatFeeInvoicedAt' in args.where &&
          args.where.flatFeeInvoicedAt !== r.flatFeeInvoicedAt
        )
          continue;
        r.flatFeeInvoicedAt = args.data.flatFeeInvoicedAt ?? null;
        count += 1;
      }
      return { count };
    }) as any;
    return rows;
  }

  it('two rollups over the same flat fee: the second sees it claimed, only one AO create', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [flatProject],
    });
    projectStore(parts);
    const results = await Promise.allSettled([
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ]);
    expect(parts.ao.createInvoiceFromDraft).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('a flat-fee stamp that updates fewer rows than claimed is a lost claim (502, no mirror)', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [flatProject],
    });
    jest.spyOn((parts.svc as any).logger, 'error').mockImplementation(() => undefined);
    parts.tx.project.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 0 }); // mark-billed stamp finds nothing
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toMatchObject({ status: 502 });
    expect(parts.tx.project.update).not.toHaveBeenCalled();
    expect(parts.events.emit).not.toHaveBeenCalled();
  });

  it('PO-CDX30-B-R2-C5: a task fee whose amount or project changed after pricing is a 409 before AO', async () => {
    for (const change of [
      { fixedAmount: '999.00' },
      { projectId: 'p-other' },
      { invoicedAt: new Date('2026-12-01T00:00:00Z') },
    ]) {
      const parts = makeService({
        createResult: draftInvoice,
        issueResult: issued,
        entries: [],
        projects: [{ ...flatProject, flatFeeAmount: null }],
        tasks: [
          {
            id: 't1',
            projectId: 'p1',
            title: 'Fixed work',
            description: null,
            fixedAmount: '250.00',
            invoicedAt: null,
          },
        ],
      });
      let reads = 0;
      parts.tx.task.findMany = jest.fn(async () => {
        reads += 1;
        return [
          {
            id: 't1',
            projectId: 'p1',
            title: 'Fixed work',
            description: null,
            fixedAmount: '250.00',
            invoicedAt: null,
            ...(reads > 1 ? change : {}),
          },
        ];
      }) as any;
      await expect(
        parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
      ).rejects.toMatchObject({ status: 409 });
      expect(parts.ao.createInvoiceFromDraft).not.toHaveBeenCalled();
    }
  });

  it('PO-CDX30-B-R2-C5: a project fee whose amount changed after pricing is a 409 before AO', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [flatProject],
    });
    let reads = 0;
    parts.tx.project.findMany = jest.fn(async () => {
      reads += 1;
      return [{ ...flatProject, flatFeeAmount: reads > 1 ? '77.00' : '500.00' }];
    }) as any;
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(parts.ao.createInvoiceFromDraft).not.toHaveBeenCalled();
  });

  it('PO-CDX30-B-R2-C3: ANY settlement error after the AO id leaves the AO id on the claimed fee (fee-only claim)', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [{ ...flatProject, flatFeeAmount: null }],
      tasks: [
        {
          id: 't1',
          projectId: 'p1',
          title: 'Fixed work',
          description: null,
          fixedAmount: '250.00',
          invoicedAt: null,
        },
      ],
    });
    jest.spyOn((parts.svc as any).logger, 'error').mockImplementation(() => undefined);
    const rows = new Map([
      ['t1', { invoicedAt: null as Date | null, invoiceExternalRef: null as any }],
    ]);
    parts.tx.task.findMany = jest.fn(async () => [
      {
        id: 't1',
        projectId: 'p1',
        title: 'Fixed work',
        description: null,
        fixedAmount: '250.00',
        invoicedAt: rows.get('t1')!.invoicedAt,
      },
    ]) as any;
    let taskWrites = 0;
    parts.tx.task.updateMany = jest.fn(async (args: any) => {
      taskWrites += 1;
      if (taskWrites === 2) throw new Error('db down'); // mark-billed stamp dies
      let count = 0;
      for (const [id, r] of rows) {
        if (args.where.id && !args.where.id.in.includes(id)) continue;
        if ('invoicedAt' in args.where && args.where.invoicedAt !== r.invoicedAt) continue;
        if (
          'invoiceExternalRef' in args.where &&
          args.where.invoiceExternalRef !== r.invoiceExternalRef
        )
          continue;
        Object.assign(r, args.data);
        count += 1;
      }
      return { count };
    }) as any;
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toThrow(/db down/);
    // The AO invoice exists: the claimed fee must carry its id so reconcile can attach it.
    expect(rows.get('t1')!.invoiceExternalRef).toMatch(/^claim:.*:ao:ao-invoice-1$/);
  });

  it('a task fee is claimed with the token in invoiceExternalRef, then stamped with the AO id', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [{ ...flatProject, flatFeeAmount: null }],
      tasks: [
        {
          id: 't1',
          projectId: 'p1',
          title: 'Fixed work',
          description: null,
          fixedAmount: '250.00',
          invoicedAt: null,
        },
      ],
    });
    const rows = new Map([
      ['t1', { invoicedAt: null as Date | null, invoiceExternalRef: null as any }],
    ]);
    parts.tx.task.findMany = jest.fn(async () => [
      {
        id: 't1',
        projectId: 'p1',
        title: 'Fixed work',
        description: null,
        fixedAmount: '250.00',
        invoicedAt: rows.get('t1')!.invoicedAt,
      },
    ]) as any;
    parts.tx.task.updateMany = jest.fn(async (args: any) => {
      let count = 0;
      for (const [id, r] of rows) {
        if (args.where.id && !args.where.id.in.includes(id)) continue;
        if ('invoicedAt' in args.where && args.where.invoicedAt !== r.invoicedAt) continue;
        if (
          'invoiceExternalRef' in args.where &&
          args.where.invoiceExternalRef !== r.invoiceExternalRef
        )
          continue;
        Object.assign(r, args.data);
        count += 1;
      }
      return { count };
    }) as any;
    const out = await parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' });
    expect(out.status).toBe('INVOICED');
    const claim = (parts.tx.task.updateMany.mock.calls as any[])[0][0];
    expect(claim.data.invoiceExternalRef).toMatch(/^claim:/);
    expect(rows.get('t1')!.invoiceExternalRef).toBe('ao-invoice-1');
    expect(rows.get('t1')!.invoicedAt).toBeTruthy();
  });
});

describe('PO-CDX30-B2 ambiguous AO answers keep the claim (real HTTP client)', () => {
  const entry = {
    id: 'e1',
    startedAt: new Date('2026-10-01T10:00:00Z'),
    description: 'w',
    roundingAppliedSeconds: 3600,
    durationSeconds: 3600,
    billRateApplied: '100.00',
    billableAmount: '100.00',
    currency: 'USD',
    taskId: null,
    userId: 'u1',
    task: null,
    user: { role: UserRole.STAFF },
    project: {
      id: 'p1',
      projectNumber: 'P-1',
      title: 'P',
      clientName: 'C',
      clientEmail: null,
      contactId: null,
      contact: null,
    },
  };
  const dto = { projectId: 'p1', issue: true } as any;

  function liveParts(fetchImpl: any) {
    const cfg: Record<string, string> = {
      ACCOUNTING_OPS_BASE_URL: 'https://ao.example.com',
      ACCOUNTING_OPS_WORKSPACE_ID: 'ws-ao',
      ACCOUNTING_OPS_ENTITY_ID: 'ent',
      BILLABLE_ROLLUP_LIVE: 'true',
    };
    const liveClient = new HttpAccountingOpsClient({ get: (k: string) => cfg[k] } as any);
    jest.spyOn((liveClient as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn((liveClient as any).logger, 'error').mockImplementation(() => undefined);
    const parts = makeService({ createResult: null, entries: [entry], aoOverride: liveClient });
    jest.spyOn((parts.svc as any).logger, 'error').mockImplementation(() => undefined);
    const rows = new Map([['e1', { billed: false, invoiceRef: null as any }]]);
    parts.tx.timeEntry.findMany = jest.fn(async () =>
      rows.get('e1')!.billed ? [] : [entry],
    ) as any;
    parts.tx.timeEntry.updateMany = jest.fn(async (args: any) => {
      const r = rows.get('e1')!;
      const inIds = !args.where.id || args.where.id.in.includes('e1');
      const billedOk = args.where.billed === undefined || args.where.billed === r.billed;
      const refOk = args.where.invoiceRef === undefined || args.where.invoiceRef === r.invoiceRef;
      if (inIds && billedOk && refOk) {
        Object.assign(r, args.data);
        return { count: 1 };
      }
      return { count: 0 };
    }) as any;
    (global as any).fetch = fetchImpl;
    return { parts, rows };
  }

  afterEach(() => {
    delete (global as any).fetch;
    jest.restoreAllMocks();
  });

  it('a 400 is definite: the claim is released (as today)', async () => {
    const { parts, rows } = liveParts(async () => new Response('{"error":"no"}', { status: 400 }));
    const r = await parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' });
    expect(r.status).toBe('DRAFT_ONLY');
    expect(rows.get('e1')).toEqual({ billed: false, invoiceRef: null });
  });

  it('a 502 keeps the claim: no release call', async () => {
    const { parts, rows } = liveParts(async () => new Response('bad gateway', { status: 502 }));
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toThrow(/may exist/);
    expect(rows.get('e1')!.billed).toBe(true);
    expect(rows.get('e1')!.invoiceRef).toMatch(/^claim:/);
    const calls = parts.tx.timeEntry.updateMany.mock.calls as any[];
    expect(calls.find((c) => c[0].data.billed === false)).toBeUndefined();
  });

  it('a connection reset after send keeps the claim: no release call', async () => {
    const { parts, rows } = liveParts(async () => {
      const e: any = new Error('socket hang up');
      e.code = 'ECONNRESET';
      throw e;
    });
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toThrow(/may exist/);
    expect(rows.get('e1')!.billed).toBe(true);
    const calls = parts.tx.timeEntry.updateMany.mock.calls as any[];
    expect(calls.find((c) => c[0].data.billed === false)).toBeUndefined();
  });
});

describe('PO-SILENT-3 status sync with a refused token', () => {
  it('stops on a 401/403 and reports it (the poller logs the single ERROR)', async () => {
    const { svc, ao, tx } = makeService({ createResult: draftInvoice });
    tx.timeEntry.findMany.mockImplementation((async () => [
      { invoiceRef: 'inv-1' },
      { invoiceRef: 'inv-2' },
    ]) as any);
    ao.getInvoice.mockResolvedValue({ denied: true, status: 401 } as any);
    const out = await svc.syncInvoiceStatuses('tok', { workspaceId: 'ws-1', user });
    expect(out.synced).toBe(0);
    expect(out.denied).toEqual({ status: 401 });
    expect(ao.getInvoice).toHaveBeenCalledTimes(1);
  });
});

describe('PO-MSD2-3 a status sync without a bearer is an error, not synced:0', () => {
  it.each([null, undefined, ''])(
    'bearer %p: 401 with the fixed message, nothing read',
    async (tok) => {
      const { svc, ao, tx } = makeService({ createResult: draftInvoice });
      await expect(
        svc.syncInvoiceStatuses(tok as any, { workspaceId: 'ws-1', user }),
      ).rejects.toMatchObject({
        status: 401,
        message: 'Invoice status sync needs a bearer token; invoice statuses were not updated',
      });
      expect(tx.timeEntry.findMany).not.toHaveBeenCalled();
      expect(ao.getInvoice).not.toHaveBeenCalled();
    },
  );

  it('the REST route answers 401 when no Authorization bearer reaches it', async () => {
    const { svc } = makeService({ createResult: draftInvoice });
    const ctrl = new BillingController(svc);
    await expect(ctrl.syncStatus('ws-1', user, undefined)).rejects.toMatchObject({ status: 401 });
    await expect(ctrl.syncStatus('ws-1', user, 'Basic abc')).rejects.toMatchObject({
      status: 401,
    });
  });
});

describe('PO-MSD2-2 status sync never mirrors NaN or 0 from an unparseable AO amount', () => {
  it.each([
    ['total', { total: 'abc', balanceDue: '10.00' }],
    ['balance', { total: '100.00', balanceDue: 'NaN' }],
    ['blank total', { total: '', balanceDue: '0' }],
  ])(
    'an unparseable %s skips that invoice, counts it failed, WARNs its id',
    async (_n, amounts) => {
      const { svc, ao, tx, events } = makeService({ createResult: draftInvoice });
      tx.timeEntry.findMany.mockImplementation((async (args: any) =>
        args.distinct?.[0] === 'invoiceRef'
          ? [{ invoiceRef: 'inv-bad' }, { invoiceRef: 'inv-good' }]
          : [{ projectId: args.where.invoiceRef === 'inv-bad' ? 'p-bad' : 'p-good' }]) as any);
      ao.getInvoice.mockImplementation((async (id: string) =>
        id === 'inv-bad'
          ? { id, status: 'paid', ...amounts }
          : { id, status: 'partial', total: '100.00', balanceDue: '40.10' }) as any);
      const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);

      const out = await svc.syncInvoiceStatuses('tok', { workspaceId: 'ws-1', user });

      expect(out).toEqual({ synced: 1, failed: 1 });
      const updates = (tx.project.update.mock.calls as any[]).map((c) => c[0]);
      expect(updates.map((u) => u.where.id)).toEqual(['p-good']);
      expect(String(updates[0].data.amountPaid)).toBe('59.9');
      for (const u of updates) expect(Number.isNaN(Number(u.data.amountPaid))).toBe(false);
      expect(warn.mock.calls.map((c) => String(c[0])).join(' ')).toContain('inv-bad');
      expect(events.emit).not.toHaveBeenCalledWith(
        'project.status-changed',
        expect.objectContaining({ projectId: 'p-bad' }),
      );
    },
  );

  it('a missing total or balance still mirrors the status but writes no amountPaid', async () => {
    const { svc, ao, tx } = makeService({ createResult: draftInvoice });
    tx.timeEntry.findMany.mockImplementation((async (args: any) =>
      args.distinct?.[0] === 'invoiceRef'
        ? [{ invoiceRef: 'inv-1' }]
        : [{ projectId: 'p1' }]) as any);
    ao.getInvoice.mockResolvedValue({ id: 'inv-1', status: 'sent', total: null } as any);
    const out = await svc.syncInvoiceStatuses('tok', { workspaceId: 'ws-1', user });
    expect(out).toEqual({ synced: 1, failed: 0 });
    const data = (tx.project.update.mock.calls[0] as any[])[0].data;
    expect(data).not.toHaveProperty('amountPaid');
  });

  it('PO-MSD2-FOLLOWUP-1 F-1: a numeric AO total/balance mirrors the parsed difference without throwing', async () => {
    // moneyOrNull also accepts finite numbers, so a numeric AO body passes the
    // validity gate; the mirror must then use the parsed values, not .trim().
    const { svc, ao, tx } = makeService({ createResult: draftInvoice });
    tx.timeEntry.findMany.mockImplementation((async (args: any) =>
      args.distinct?.[0] === 'invoiceRef'
        ? [{ invoiceRef: 'inv-1' }]
        : [{ projectId: 'p1' }]) as any);
    ao.getInvoice.mockResolvedValue({
      id: 'inv-1',
      status: 'partial',
      total: 100,
      balanceDue: 40.1,
    } as any);

    const out = await svc.syncInvoiceStatuses('tok', { workspaceId: 'ws-1', user });

    expect(out).toEqual({ synced: 1, failed: 0 });
    const data = (tx.project.update.mock.calls[0] as any[])[0].data;
    expect(String(data.amountPaid)).toBe('59.9');
  });
});

describe('MONEY-A r2 issue INVALID_RESPONSE, claim sync, reconcile', () => {
  const entry = {
    id: 'e1',
    startedAt: new Date('2026-10-01T10:00:00Z'),
    description: 'w',
    roundingAppliedSeconds: 3600,
    durationSeconds: 3600,
    billRateApplied: '100.00',
    billableAmount: '100.00',
    currency: 'USD',
    taskId: null,
    userId: 'u1',
    task: null,
    user: { role: UserRole.STAFF },
    project: {
      id: 'p1',
      projectNumber: 'P-1',
      title: 'P',
      clientName: 'C',
      clientEmail: null,
      contactId: null,
      contact: null,
    },
  };

  it('F2+F4: issue INVALID_RESPONSE keeps the claim, 502s, records the AO id on the claim', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: { ok: false, reason: 'INVALID_RESPONSE', message: 'AO_BODY_SECRET' },
      entries: [entry],
    });
    const errSpy = jest
      .spyOn((parts.svc as any).logger, 'error')
      .mockImplementation(() => undefined);
    await expect(
      parts.svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
        bearerToken: 't',
      }),
    ).rejects.toThrow(/may exist/);
    const calls = parts.tx.timeEntry.updateMany.mock.calls as any[];
    const release = calls.find((c) => c[0].data.billed === false);
    expect(release).toBeUndefined();
    const record = calls.find((c) => /^claim:.*:ao:ao-invoice-1$/.test(c[0].data.invoiceRef ?? ''));
    expect(record).toBeDefined();
    expect(errSpy).toHaveBeenCalled();
    expect(errSpy.mock.calls.map((call) => call.join(' ')).join(' ')).not.toMatch(
      /AO_BODY_SECRET|claim:|ao-invoice-1/,
    );
  });

  it('F3: status sync never asks AO about a claim ref', async () => {
    const { svc, ao, tx } = makeService({ createResult: draftInvoice });
    tx.timeEntry.findMany.mockImplementation((async () => [
      { invoiceRef: 'claim:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      { invoiceRef: 'claim:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:ao:x' },
      { invoiceRef: 'inv-1' },
    ]) as any);
    ao.getInvoice.mockResolvedValue(null);
    await svc.syncInvoiceStatuses('tok', { workspaceId: 'ws-1', user });
    expect((tx.timeEntry.findMany.mock.calls[0] as any[])[0].where.NOT).toEqual({
      invoiceRef: { startsWith: 'claim:' },
    });
    expect(ao.getInvoice.mock.calls.map((c: any[]) => c[0])).toEqual(['inv-1']);
  });

  it('F8: a denied token is reported to the caller', async () => {
    const { svc, ao, tx } = makeService({ createResult: draftInvoice });
    tx.timeEntry.findMany.mockImplementation((async () => [{ invoiceRef: 'inv-1' }]) as any);
    ao.getInvoice.mockResolvedValue({ denied: true, status: 403 } as any);
    const out = await svc.syncInvoiceStatuses('tok', { workspaceId: 'ws-1', user });
    expect(out.denied).toEqual({ status: 403 });
    expect(() => assertSyncNotDenied(out)).toThrow(/refused the token \(403\)/);
  });

  describe('stuck-claim reconcile', () => {
    const staffUser = { id: 'u2', email: 's@example.com', role: UserRole.STAFF } as any;
    const manager = { id: 'u3', email: 'm@example.com', role: UserRole.MANAGER } as any;

    it('non-admin is refused (403) and nothing is touched', async () => {
      const { svc, tx } = makeService({ createResult: draftInvoice });
      await expect(svc.listStuckClaims('ws-1', staffUser)).rejects.toThrow(/Only ADMIN/);
      await expect(
        svc.resolveStuckClaim('ws-1', manager, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'release',
        }),
      ).rejects.toThrow(/Only ADMIN/);
      expect(tx.timeEntry.updateMany).not.toHaveBeenCalled();
      expect(tx.timeEntry.findMany).not.toHaveBeenCalled();
    });

    it('release is scoped to the caller workspace and claims older than 15 minutes, audit-logged', async () => {
      const { svc, tx, audit } = makeService({ createResult: draftInvoice });
      tx.auditLog.findMany.mockResolvedValue([
        {
          details: {
            action: 'billing_claim',
            claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            entryIds: ['entry-1'],
          },
        },
      ] as any);
      tx.timeEntry.findMany.mockResolvedValue([
        {
          id: 'entry-1',
          invoiceRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          updatedAt: new Date(0),
        },
      ] as any);
      const out = await svc.resolveStuckClaim('ws-1', user, {
        claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        action: 'release',
      });
      const args = (tx.timeEntry.updateMany.mock.calls[0] as any[])[0];
      expect(args.where).toMatchObject({
        workspaceId: 'ws-1',
        billed: true,
        id: 'entry-1',
        invoiceRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      });
      expect(args.where.updatedAt.getTime()).toBeLessThanOrEqual(Date.now() - 15 * 60 * 1000);
      expect(args.data).toEqual({ billed: false, invoiceRef: null });
      expect(out.action).toBe('release');
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws-1',
          details: expect.objectContaining({
            action: 'reconcile_billing_claim',
            result: 'release',
          }),
        }),
      );
    });

    it('F1 rejects incomplete tokens and requires the exact claim audit record', async () => {
      expect(isClaimRef('claim:abc')).toBe(true); // read-side masking stays conservative
      expect(isCompleteClaimRef('claim:abc')).toBe(false);
      const { svc, tx } = makeService({ createResult: draftInvoice });
      await expect(
        svc.resolveStuckClaim('ws-1', user, { claimRef: 'claim:', action: 'release' }),
      ).rejects.toMatchObject({ status: 400 });
      tx.auditLog.findMany.mockResolvedValue([
        {
          details: {
            action: 'billing_claim',
            claimRef: 'claim:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          },
        },
      ] as any);
      await expect(
        svc.resolveStuckClaim('ws-1', user, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'release',
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(tx.task.updateMany).not.toHaveBeenCalled();
      expect(tx.timeEntry.updateMany).not.toHaveBeenCalled();
    });

    it('a legacy entry-only claim resolves by exact ref and an invisible one returns 409', async () => {
      const { svc, tx } = makeService({ createResult: draftInvoice });
      const old = new Date(0);
      tx.timeEntry.findMany.mockImplementation((async (args: any) =>
        args.where.invoiceRef === 'claim:iso2-a'
          ? [{ id: 'e1', invoiceRef: 'claim:iso2-a', updatedAt: old }]
          : []) as any);
      await expect(
        svc.resolveStuckClaim('ws-1', user, { claimRef: 'claim:iso2-b', action: 'release' }),
      ).rejects.toMatchObject({ status: 409 });
      expect(tx.timeEntry.updateMany).not.toHaveBeenCalled();
      const out = await svc.resolveStuckClaim('ws-1', user, {
        claimRef: 'claim:iso2-a',
        action: 'release',
      });
      expect(out.entryCount).toBe(1);
      expect((tx.timeEntry.updateMany.mock.calls as any[])[0][0].where).toMatchObject({
        id: 'e1',
        invoiceRef: 'claim:iso2-a',
        updatedAt: old,
      });
      expect(tx.task.updateMany).not.toHaveBeenCalled();
      expect(tx.project.updateMany).not.toHaveBeenCalled();
    });

    function attachSetup(
      claimRef = 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      invoice: any = {
        id: 'ao-77',
        invoiceNumber: 'INV-77',
        status: 'sent',
        total: '250.00',
        externalRef: 'po:ws-1:p-p1:abcd',
        raw: { external_source: 'project-ops' },
      },
    ) {
      const parts = makeService({ createResult: draftInvoice });
      parts.tx.timeEntry.findMany.mockResolvedValue([
        { id: 'e1', projectId: 'p1', invoiceRef: claimRef, updatedAt: new Date(0) },
      ] as any);
      parts.tx.auditLog.findMany.mockResolvedValue([
        {
          details: {
            action: 'billing_claim',
            claimRef: claimRef.split(':ao:')[0],
            entryIds: ['e1'],
          },
        },
      ] as any);
      (parts.tx.timeEntry as any).findFirst = jest.fn(async () => null);
      parts.ao.getInvoice.mockResolvedValue(invoice);
      return { ...parts, claimRef };
    }

    it('P1-A/P2-B: attach verifies the invoice live, then stamps entries and the project mirror', async () => {
      const { svc, tx, ao } = attachSetup();
      const out = await svc.resolveStuckClaim(
        'ws-1',
        user,
        {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'attach',
          aoInvoiceId: 'ao-77',
        },
        { bearerToken: 't' },
      );
      expect(ao.getInvoice).toHaveBeenCalledWith('ao-77', { bearerToken: 't' });
      expect(out.entryCount).toBe(1);
      const upd = (tx.timeEntry.updateMany.mock.calls as any[]).find(
        (c) => c[0].data.invoiceRef === 'ao-77',
      );
      expect(upd[0].where).toMatchObject({
        invoiceRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        billed: true,
      });
      expect(tx.project.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'p1' },
          data: expect.objectContaining({
            invoiceNumber: 'INV-77',
            billingAmount: '250.00',
            paymentStatus: 'UNPAID',
          }),
        }),
      );
    });

    it('P1-A: a claim that records its AO id refuses a different id and defaults to its own', async () => {
      const { svc, ao } = attachSetup();
      await expect(
        svc.resolveStuckClaim('ws-1', user, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:ao:ao-5',
          action: 'attach',
          aoInvoiceId: 'ao-other',
        }),
      ).rejects.toThrow(/different one is refused/);
      expect(ao.getInvoice).not.toHaveBeenCalled();
      ao.getInvoice.mockResolvedValue({
        id: 'ao-5',
        total: '10.00',
        externalRef: 'po:ws-1:p-p1:abcd',
        raw: { external_source: 'project-ops' },
      } as any);
      await svc.resolveStuckClaim('ws-1', user, {
        claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:ao:ao-5',
        action: 'attach',
      });
      expect(ao.getInvoice.mock.calls[0][0]).toBe('ao-5');
    });

    it('P1-A: an unknown, denied, foreign or claim-like invoice id is refused, nothing written', async () => {
      const { svc, tx, ao } = attachSetup();
      const run = (id: string) =>
        svc.resolveStuckClaim('ws-1', user, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'attach',
          aoInvoiceId: id,
        });
      ao.getInvoice.mockResolvedValue(null);
      await expect(run('nope')).rejects.toThrow(/no such invoice/);
      ao.getInvoice.mockResolvedValue({ denied: true, status: 403 } as any);
      await expect(run('x')).rejects.toThrow(/refused the token/);
      ao.getInvoice.mockResolvedValue({ id: 'x', raw: { external_source: 'other' } } as any);
      await expect(run('x')).rejects.toThrow(/cannot be verified/);
      await expect(run('claim:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).rejects.toThrow(/invoice id/);
      await expect(run('')).rejects.toThrow(/invoice id/);
      expect(tx.timeEntry.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', undefined],
      ['null', null],
      ['blank', '  '],
      ['unparseable', 'abc'],
      ['NaN', 'NaN'],
    ])(
      'PO-MSD2-1: an AO invoice with a %s total refuses the attach (422) and writes nothing',
      async (_n, total) => {
        const { svc, tx, audit } = attachSetup(undefined, {
          id: 'ao-77',
          invoiceNumber: 'INV-77',
          status: 'sent',
          total,
          externalRef: 'po:ws-1:p-p1:abcd',
          raw: { external_source: 'project-ops', total: 'AO_BODY_SECRET' },
        });
        const run = svc.resolveStuckClaim(
          'ws-1',
          user,
          {
            claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            action: 'attach',
            aoInvoiceId: 'ao-77',
          },
          { bearerToken: 't' },
        );
        await expect(run).rejects.toMatchObject({
          status: 422,
          message: 'Accounting-Ops invoice ao-77 has no usable total; nothing was attached',
        });
        expect(tx.timeEntry.updateMany).not.toHaveBeenCalled();
        expect(tx.task.updateMany).not.toHaveBeenCalled();
        expect(tx.project.update).not.toHaveBeenCalled();
        expect(tx.project.updateMany).not.toHaveBeenCalled();
        expect(audit.log).not.toHaveBeenCalled();
      },
    );

    it('P3-2: attach answers 404 for no such invoice but 502 for an AO outage', async () => {
      const { svc, ao } = attachSetup();
      const run = () =>
        svc.resolveStuckClaim('ws-1', user, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'attach',
          aoInvoiceId: 'ao-77',
        });
      ao.getInvoice.mockResolvedValue(null);
      await expect(run()).rejects.toMatchObject({ status: 404 });
      ao.getInvoice.mockResolvedValue({ unavailable: true } as any);
      await expect(run()).rejects.toMatchObject({ status: 502 });
      await expect(run()).rejects.toThrow(/unreachable, try again/);
    });

    it('P2-1: foreign-workspace or missing externalRef is refused; own workspace accepted', async () => {
      const base = { id: 'ao-77', total: '1', raw: { external_source: 'project-ops' } };
      const run = (svc: any) =>
        svc.resolveStuckClaim(
          'ws-1',
          user,
          {
            claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            action: 'attach',
            aoInvoiceId: 'ao-77',
          },
          { bearerToken: 't' },
        );
      const a = attachSetup('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        ...base,
        externalRef: 'po:ws-2:p-p1:abcd',
      });
      await expect(run(a.svc)).rejects.toThrow(/cannot be verified/);
      const b = attachSetup('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        ...base,
        externalRef: null,
      });
      await expect(run(b.svc)).rejects.toThrow(/cannot be verified/);
      const c = attachSetup('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        ...base,
        externalRef: 'po:ws-1:p-p1:abcd',
      });
      await expect(run(c.svc)).resolves.toMatchObject({ entryCount: 1 });
    });

    it('P1-A: an id already used by other entries is refused', async () => {
      const { svc, tx, ao } = attachSetup();
      (tx.timeEntry as any).findFirst.mockResolvedValue({ id: 'other' });
      await expect(
        svc.resolveStuckClaim('ws-1', user, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'attach',
          aoInvoiceId: 'ao-77',
        }),
      ).rejects.toThrow(/already attached/);
      expect(ao.getInvoice).not.toHaveBeenCalled();
      expect(tx.timeEntry.updateMany).not.toHaveBeenCalled();
    });

    it('P3-A: resolve that matches 0 entries is a 409 with no audit row', async () => {
      const { svc, tx, audit } = makeService({ createResult: draftInvoice });
      tx.timeEntry.updateMany.mockResolvedValue({ count: 0 } as any);
      tx.timeEntry.findMany.mockResolvedValue([] as any);
      await expect(
        svc.resolveStuckClaim('ws-1', user, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'release',
        }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        svc.resolveStuckClaim('ws-1', user, {
          claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          action: 'attach',
          aoInvoiceId: 'x',
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('P1-B: claim released mid-flight -> no INVOICED, no mirror or fee write, 502', async () => {
      const parts = makeService({
        createResult: draftInvoice,
        issueResult: { ok: true, invoice: { ...draftInvoice.invoice, status: 'sent' } },
        entries: [entry],
      });
      const errSpy = jest
        .spyOn((parts.svc as any).logger, 'error')
        .mockImplementation(() => undefined);
      // claim succeeds (count 1), the mark-billed update finds nothing (released meanwhile)
      parts.tx.timeEntry.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      await expect(
        parts.svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
          bearerToken: 't',
        }),
      ).rejects.toMatchObject({ status: 502 });
      expect(parts.tx.project.update).not.toHaveBeenCalled();
      expect(parts.tx.project.updateMany).not.toHaveBeenCalled();
      expect(parts.tx.task.updateMany).not.toHaveBeenCalled();
      expect(parts.events.emit).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/claim lost mid-flight/i));
      expect(errSpy.mock.calls.map((call) => call.join(' ')).join(' ')).not.toMatch(
        /claim:|ao-invoice-1/,
      );
    });

    it('P3-1: partial claim loss records the AO id on held entries and audits', async () => {
      const parts = makeService({
        createResult: draftInvoice,
        issueResult: { ok: true, invoice: { ...draftInvoice.invoice, status: 'sent' } },
        entries: [entry, { ...entry, id: 'e2' }],
      });
      jest.spyOn((parts.svc as any).logger, 'error').mockImplementation(() => undefined);
      parts.tx.timeEntry.updateMany
        .mockResolvedValueOnce({ count: 2 }) // claim
        .mockResolvedValueOnce({ count: 1 }) // mark billed: 1 of 2 held
        .mockResolvedValue({ count: 1 });
      await expect(
        parts.svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
          bearerToken: 't',
        }),
      ).rejects.toMatchObject({ status: 502 });
      const rec = (parts.tx.timeEntry.updateMany.mock.calls as any[]).find((c) =>
        /:ao:ao-invoice-1$/.test(c[0].data.invoiceRef ?? ''),
      );
      expect(rec).toBeDefined();
      expect(parts.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({
            action: 'billing_claim_lost',
            aoInvoiceId: 'ao-invoice-1',
          }),
        }),
      );
    });

    it('list is workspace-scoped and groups by claim', async () => {
      const { svc, tx } = makeService({ createResult: draftInvoice });
      tx.timeEntry.findMany.mockImplementation((async () => [
        {
          id: 'a',
          projectId: 'p',
          invoiceRef: 'claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd:ao:ao-5',
          updatedAt: new Date(0),
        },
        {
          id: 'b',
          projectId: 'p',
          invoiceRef: 'claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd:ao:ao-5',
          updatedAt: new Date(0),
        },
      ]) as any);
      const out = await svc.listStuckClaims('ws-1', user);
      expect((tx.timeEntry.findMany.mock.calls[0] as any[])[0].where.workspaceId).toBe('ws-1');
      expect(out.claims).toHaveLength(1);
      expect(out.claims[0]).toMatchObject({ knownAoInvoiceId: 'ao-5', entryIds: ['a', 'b'] });
    });
  });
});

describe('PO-CDX30-B-R2-K1 stuck claims cover task and project fees', () => {
  const claimAudit = (
    ref: string,
    opts: {
      entryIds?: string[];
      taskFeeIds?: string[];
      projectFeeIds?: string[];
      stamp?: string;
    } = {},
  ) => ({
    details: {
      action: 'billing_claim',
      claimRef: ref,
      entryIds: opts.entryIds ?? [],
      taskFeeIds: opts.taskFeeIds ?? [],
      projectFeeIds: opts.projectFeeIds ?? [],
      claimStamp: opts.stamp ?? new Date(0).toISOString(),
    },
    timestamp: new Date(0),
  });
  const aoInvoice = {
    id: 'ao-77',
    invoiceNumber: 'INV-77',
    status: 'sent',
    total: '250.00',
    externalRef: 'po:ws-1:p-p1:abcd',
    raw: { external_source: 'project-ops' },
  };
  const issued = { ok: true, invoice: { ...draftInvoice.invoice, status: 'issued' } };
  const flatProject = {
    id: 'p1',
    projectNumber: 'P-1',
    title: 'Project One',
    flatFeeAmount: '500.00',
    flatFeeInvoicedAt: null as Date | null,
    customerOpsCustomerId: null,
    contactOpsContactId: null,
    clientName: 'Client One',
    clientEmail: 'client@example.com',
    contactId: null,
    contact: null,
  };

  it('release on a claim holding hourly + task fee + project fee releases all three', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.timeEntry.findMany.mockResolvedValue([
      {
        id: 'e1',
        invoiceRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        updatedAt: new Date(0),
      },
    ] as any);
    parts.tx.timeEntry.updateMany.mockResolvedValue({ count: 1 } as any);
    parts.tx.task.findMany.mockResolvedValue([{ id: 't1', projectId: 'p1' }] as any);
    parts.tx.task.updateMany.mockResolvedValue({ count: 1 } as any);
    parts.tx.auditLog.findMany.mockResolvedValue([
      claimAudit('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        entryIds: ['e1'],
        taskFeeIds: ['t1'],
        projectFeeIds: ['p9'],
      }),
    ] as any);
    parts.tx.project.updateMany.mockResolvedValue({ count: 1 } as any);
    const out = await parts.svc.resolveStuckClaim('ws-1', user, {
      claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      action: 'release',
    });
    expect(out.entryCount).toBe(3);
    const taskCall = (parts.tx.task.updateMany.mock.calls as any[]).find(
      (c) => c[0].data.invoicedAt === null,
    );
    expect(taskCall).toBeDefined();
    expect(taskCall[0].where).toMatchObject({
      id: { in: ['t1'] },
      OR: [
        { invoiceExternalRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        { invoiceExternalRef: { startsWith: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:ao:' } },
      ],
    });
    const projCall = (parts.tx.project.updateMany.mock.calls as any[]).find(
      (c) => c[0].data.flatFeeInvoicedAt === null,
    );
    expect(projCall).toBeDefined();
    expect(projCall[0].where.id.in).toEqual(['p9']);
    expect(projCall[0].where.flatFeeInvoicedAt).toEqual(new Date(0));
  });

  it('release on a fees-only claim (no time entries) succeeds instead of 409', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.timeEntry.updateMany.mockResolvedValue({ count: 0 } as any);
    parts.tx.task.findMany.mockResolvedValue([{ id: 't1', projectId: 'p1' }] as any);
    parts.tx.task.updateMany.mockResolvedValue({ count: 1 } as any);
    parts.tx.auditLog.findMany.mockResolvedValue([
      claimAudit('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        taskFeeIds: ['t1'],
        projectFeeIds: ['p9'],
      }),
    ] as any);
    parts.tx.project.updateMany.mockResolvedValue({ count: 1 } as any);
    const out = await parts.svc.resolveStuckClaim('ws-1', user, {
      claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      action: 'release',
    });
    expect(out.entryCount).toBe(2);
  });

  it('attach on a claim holding hourly + task fee + project fee stamps all three', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.timeEntry.findMany.mockResolvedValue([
      {
        id: 'e1',
        projectId: 'p1',
        invoiceRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        updatedAt: new Date(0),
      },
    ] as any);
    (parts.tx.timeEntry as any).findFirst = jest.fn(async () => null);
    parts.tx.task.findMany.mockResolvedValue([
      {
        id: 't1',
        projectId: 'p1',
        invoiceExternalRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        invoicedAt: new Date(0),
      },
    ] as any);
    parts.tx.task.updateMany.mockResolvedValue({ count: 1 } as any);
    parts.tx.auditLog.findMany.mockResolvedValue([
      claimAudit('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        entryIds: ['e1'],
        taskFeeIds: ['t1'],
        projectFeeIds: ['p9'],
      }),
    ] as any);
    parts.tx.project.updateMany.mockResolvedValue({ count: 1 } as any);
    parts.ao.getInvoice.mockResolvedValue(aoInvoice);
    const out = await parts.svc.resolveStuckClaim(
      'ws-1',
      user,
      {
        claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        action: 'attach',
        aoInvoiceId: 'ao-77',
      },
      { bearerToken: 't' },
    );
    expect(out.entryCount).toBe(3);
    const entryStamp = (parts.tx.timeEntry.updateMany.mock.calls as any[]).find(
      (c) => c[0].data.invoiceRef === 'ao-77',
    );
    expect(entryStamp).toBeDefined();
    const taskStamp = (parts.tx.task.updateMany.mock.calls as any[]).find(
      (c) => c[0].data.invoiceExternalRef === 'ao-77',
    );
    expect(taskStamp).toBeDefined();
    expect(taskStamp[0].where.invoiceExternalRef).toBe(
      'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    const projStamp = (parts.tx.project.updateMany.mock.calls as any[]).find(
      (c) =>
        c[0].data.flatFeeInvoicedAt instanceof Date && c[0].data.flatFeeInvoicedAt > new Date(0),
    );
    expect(projStamp).toBeDefined();
    expect(projStamp[0].where.id.in).toEqual(['p9']);
    expect(projStamp[0].where.flatFeeInvoicedAt).toEqual(new Date(0));
    // Two projects on this claim (p1 + p9): the mirror stamps each project
    // with the invoice ref, exactly like a multi-project settlement.
    const mirror = (parts.tx.project.updateMany.mock.calls as any[]).find(
      (c) => c[0].data.invoiceNumber === 'INV-77',
    );
    expect(mirror).toBeDefined();
    expect(mirror[0].where.id.in).toEqual(['p1', 'p9']);
  });

  it('attach settles base and AO-suffixed entries and fees in one transaction', async () => {
    const parts = makeService({ createResult: draftInvoice });
    const base = 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const suffix = `${base}:ao:ao-77`;
    const old = new Date(0);
    parts.tx.auditLog.findMany.mockResolvedValue([
      claimAudit(base, { entryIds: ['e-base', 'e-ao'], taskFeeIds: ['t-base', 't-ao'] }),
    ] as any);
    parts.tx.timeEntry.findMany.mockResolvedValue([
      { id: 'e-base', projectId: 'p1', invoiceRef: base, updatedAt: old },
      { id: 'e-ao', projectId: 'p1', invoiceRef: suffix, updatedAt: old },
    ] as any);
    parts.tx.task.findMany.mockResolvedValue([
      { id: 't-base', projectId: 'p1', invoiceExternalRef: base, invoicedAt: old },
      { id: 't-ao', projectId: 'p1', invoiceExternalRef: suffix, invoicedAt: old },
    ] as any);
    (parts.tx.timeEntry as any).findFirst = jest.fn(async () => null);
    parts.ao.getInvoice.mockResolvedValue(aoInvoice);
    const out = await parts.svc.resolveStuckClaim('ws-1', user, {
      claimRef: suffix,
      action: 'attach',
    });
    expect(out.entryCount).toBe(4);
    const entryUpdates = (parts.tx.timeEntry.updateMany.mock.calls as any[]).filter(
      (c) => c[0].data.invoiceRef === 'ao-77',
    );
    const taskUpdates = (parts.tx.task.updateMany.mock.calls as any[]).filter(
      (c) => c[0].data.invoiceExternalRef === 'ao-77',
    );
    expect(entryUpdates).toHaveLength(2);
    expect(taskUpdates).toHaveLength(2);
    expect(entryUpdates.map((c) => c[0].where.invoiceRef).sort()).toEqual([base, suffix]);
    expect(taskUpdates.map((c) => c[0].where.invoiceExternalRef).sort()).toEqual([base, suffix]);
    expect(parts.tx.project.update).toHaveBeenCalledTimes(1);
  });

  it('attach on a fees-only claim (no time entries) succeeds instead of 409', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.timeEntry.findMany.mockResolvedValue([] as any);
    (parts.tx.timeEntry as any).findFirst = jest.fn(async () => null);
    parts.tx.task.findMany.mockResolvedValue([
      {
        id: 't1',
        projectId: 'p1',
        invoiceExternalRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        invoicedAt: new Date(0),
      },
    ] as any);
    parts.tx.task.updateMany.mockResolvedValue({ count: 1 } as any);
    parts.tx.auditLog.findMany.mockResolvedValue([
      claimAudit('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        taskFeeIds: ['t1'],
        projectFeeIds: ['p9'],
      }),
    ] as any);
    parts.tx.project.updateMany.mockResolvedValue({ count: 1 } as any);
    parts.ao.getInvoice.mockResolvedValue(aoInvoice);
    const out = await parts.svc.resolveStuckClaim(
      'ws-1',
      user,
      {
        claimRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        action: 'attach',
        aoInvoiceId: 'ao-77',
      },
      { bearerToken: 't' },
    );
    expect(out.entryCount).toBe(2);
    const taskStamp = (parts.tx.task.updateMany.mock.calls as any[]).find(
      (c) => c[0].data.invoiceExternalRef === 'ao-77',
    );
    expect(taskStamp).toBeDefined();
  });

  it('list includes a fees-only claim and the task fees of a mixed claim', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.timeEntry.findMany.mockResolvedValue([] as any);
    parts.tx.task.findMany.mockResolvedValue([
      {
        id: 't1',
        projectId: 'p1',
        invoiceExternalRef: 'claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        invoicedAt: new Date(0),
      },
    ] as any);
    parts.tx.auditLog.findMany.mockResolvedValue([
      claimAudit('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { taskFeeIds: ['t1'] }),
      claimAudit('claim:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', { projectFeeIds: ['p9'] }),
    ] as any);
    parts.tx.project.findMany.mockResolvedValue([
      { id: 'p9', flatFeeInvoicedAt: new Date(0) },
    ] as any);
    const out = await parts.svc.listStuckClaims('ws-1', user);
    const byRef = new Map(out.claims.map((c: any) => [c.claimRef, c]));
    expect(byRef.get('claim:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')?.taskFeeIds).toEqual(['t1']);
    expect(byRef.get('claim:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')?.projectFeeIds).toEqual(['p9']);
  });

  it('the claim audit row records the fee ids and stamp at claim time', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [{ ...flatProject, flatFeeAmount: null }],
      tasks: [
        {
          id: 't1',
          projectId: 'p1',
          title: 'Fixed work',
          description: null,
          fixedAmount: '250.00',
          invoicedAt: null,
        },
      ],
    });
    await parts.svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
      bearerToken: 't',
    });
    const claimRow = (parts.audit.log.mock.calls as any[])
      .map((c) => c[0])
      .find((d) => d?.details?.action === 'billing_claim');
    expect(claimRow).toBeDefined();
    expect(claimRow.details.claimRef).toMatch(/^claim:/);
    expect(claimRow.details.taskFeeIds).toEqual(['t1']);
    expect(claimRow.details.projectFeeIds).toEqual([]);
    expect(new Date(claimRow.details.claimStamp).getTime()).toBeGreaterThan(0);
  });
});

describe('PO-CDX30-B-R3-K1-R3 the stuck scan is driven by stuck project fees', () => {
  const claimAudit = (ref: string, stamp: string, projectFeeIds: string[] = []) => ({
    details: {
      action: 'billing_claim',
      claimRef: ref,
      entryIds: [] as string[],
      taskFeeIds: [] as string[],
      projectFeeIds,
      claimStamp: stamp,
    },
    timestamp: new Date(stamp),
  });

  it('a stuck fee-only project claim is listed even after 201 settled claims', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.timeEntry.findMany.mockResolvedValue([] as any);
    parts.tx.task.findMany.mockResolvedValue([] as any);
    const stuckStamp = new Date(Date.now() - 3600_000).toISOString();
    const rows = [
      ...Array.from({ length: 201 }, (_, i) =>
        claimAudit(
          `claim:${i.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`,
          new Date(i).toISOString(),
          ['p-old'],
        ),
      ),
      claimAudit('claim:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', stuckStamp, ['p9']),
    ];
    parts.tx.auditLog.findMany.mockImplementation((async (args: any) => {
      const or: any[] | undefined = args?.where?.OR;
      if (or) {
        return rows.filter((r) =>
          or.some(
            (o) =>
              o?.details?.path?.join('.') === 'claimStamp' &&
              o.details.equals === r.details.claimStamp,
          ),
        );
      }
      const sorted = [...rows].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      return typeof args?.take === 'number' ? sorted.slice(0, args.take) : sorted;
    }) as any);
    parts.tx.project.findMany.mockImplementation((async (args: any) => {
      const w = args?.where?.flatFeeInvoicedAt;
      if (w instanceof Date) {
        return w.toISOString() === stuckStamp ? [{ id: 'p9', flatFeeInvoicedAt: w }] : [];
      }
      if (w && typeof w === 'object' && w.lt) {
        return [{ id: 'p9', flatFeeInvoicedAt: new Date(stuckStamp) }];
      }
      return [];
    }) as any);
    const out = await parts.svc.listStuckClaims('ws-1', user);
    expect(out.claims.map((c: any) => c.claimRef)).toContain(
      'claim:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    );
  });
});

describe('PO-CDX30-B-R3-C3 the AO id survives a failed settlement of a fee-only claim', () => {
  const flatProject = {
    id: 'p1',
    projectNumber: 'P-1',
    title: 'Project One',
    flatFeeAmount: '500.00',
    flatFeeInvoicedAt: null as Date | null,
    customerOpsCustomerId: null,
    contactOpsContactId: null,
    clientName: 'Client One',
    clientEmail: 'client@example.com',
    contactId: null,
    contact: null,
  };
  const issued = { ok: true, invoice: { ...draftInvoice.invoice, status: 'issued' } };

  it('a project-fee-only claim whose settlement throws records the AO id in its own audit row', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [flatProject],
    });
    jest.spyOn((parts.svc as any).logger, 'error').mockImplementation(() => undefined);
    parts.tx.project.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim stamp
      .mockRejectedValueOnce(new Error('db down')); // settlement stamp dies
    await expect(
      parts.svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
        bearerToken: 't',
      }),
    ).rejects.toThrow(/db down/);
    // A project fee carries no token column: the AO id must live in its own
    // audit row, or the invoice exists with no recoverable id.
    const row = (parts.audit.log.mock.calls as any[])
      .map((c) => c[0])
      .find((d) => d?.details?.action === 'billing_claim_ao_id');
    expect(row).toBeDefined();
    expect(row.details.aoInvoiceId).toBe('ao-invoice-1');
    expect(row.details.claimRef).toMatch(/^claim:/);
    expect(new Date(row.details.claimStamp).getTime()).toBeGreaterThan(0);
  });

  it('F5 persists a recovery row when the AO-id audit call returns null', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [flatProject],
    });
    jest.spyOn((parts.svc as any).logger, 'error').mockImplementation(() => undefined);
    parts.tx.project.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error('settlement failed'));
    parts.audit.log.mockImplementation((async (dto: any) =>
      dto.details?.action === 'billing_claim_ao_id' ? null : { id: 'audit-row' }) as any);
    await expect(
      parts.svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
        bearerToken: 't',
      }),
    ).rejects.toThrow(/settlement failed/);
    expect(parts.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: 'ws-1',
        details: expect.objectContaining({
          action: 'billing_claim_ao_id',
          aoInvoiceId: 'ao-invoice-1',
        }),
      }),
    });
  });

  it('F5 surfaces a failed AO-id recovery write without logging claim details', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [flatProject],
    });
    const errorLog = jest
      .spyOn((parts.svc as any).logger, 'error')
      .mockImplementation(() => undefined);
    parts.tx.project.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error('settlement failed'));
    parts.audit.log.mockImplementation((async (dto: any) =>
      dto.details?.action === 'billing_claim_ao_id' ? null : { id: 'audit-row' }) as any);
    parts.tx.auditLog.create.mockRejectedValue(new Error('database unavailable'));
    await expect(
      parts.svc.createBillableDraft('ws-1', user, { projectId: 'p1', issue: true } as any, {
        bearerToken: 't',
      }),
    ).rejects.toMatchObject({ status: 502 });
    expect(errorLog.mock.calls.map((call) => call.join(' ')).join(' ')).not.toMatch(
      /claim:|ao-invoice-1|database unavailable/,
    );
  });

  it('listStuckClaims returns the recorded AO id for a stuck fee-only project claim', async () => {
    const parts = makeService({ createResult: draftInvoice });
    const stamp = new Date(Date.now() - 3600_000);
    parts.tx.timeEntry.findMany.mockResolvedValue([] as any);
    parts.tx.task.findMany.mockResolvedValue([] as any);
    parts.tx.project.findMany.mockResolvedValue([{ id: 'p9', flatFeeInvoicedAt: stamp }] as any);
    parts.tx.auditLog.findMany.mockResolvedValue([
      {
        details: {
          action: 'billing_claim',
          claimRef: 'claim:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          entryIds: [],
          taskFeeIds: [],
          projectFeeIds: ['p9'],
          claimStamp: stamp.toISOString(),
        },
        timestamp: stamp,
      },
      {
        details: {
          action: 'billing_claim_ao_id',
          claimRef: 'claim:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          claimStamp: stamp.toISOString(),
          aoInvoiceId: 'ao-9',
        },
        timestamp: stamp,
      },
    ] as any);
    const out = await parts.svc.listStuckClaims('ws-1', user);
    const claim = out.claims.find(
      (c: any) => c.claimRef === 'claim:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    );
    expect(claim).toBeDefined();
    expect(claim.knownAoInvoiceId).toBe('ao-9');
  });
});

describe('PO-CDX30-B-R3-C5 the claim update carries the priced snapshot', () => {
  const flatProject = {
    id: 'p1',
    projectNumber: 'P-1',
    title: 'Project One',
    flatFeeAmount: '500.00',
    flatFeeInvoicedAt: null as Date | null,
    customerOpsCustomerId: null,
    contactOpsContactId: null,
    clientName: 'Client One',
    clientEmail: 'client@example.com',
    contactId: null,
    contact: null,
  };
  const issued = { ok: true, invoice: { ...draftInvoice.invoice, status: 'issued' } };
  const dto = { projectId: 'p1', issue: true } as any;

  it('a task fee edited between the re-check read and the claim update is a 409 before AO', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [{ ...flatProject, flatFeeAmount: null }],
      tasks: [
        {
          id: 't1',
          projectId: 'p1',
          title: 'Fixed work',
          description: null,
          fixedAmount: '250.00',
          invoicedAt: null,
        },
      ],
    });
    // Every read still shows the priced snapshot; the row the UPDATE hits has
    // already moved to a different amount (the edit committed in between).
    parts.tx.task.findMany.mockImplementation((async () => [
      {
        id: 't1',
        projectId: 'p1',
        title: 'Fixed work',
        description: null,
        fixedAmount: '250.00',
        invoicedAt: null,
      },
    ]) as any);
    parts.tx.task.updateMany.mockImplementation((async (args: any) => {
      const db = { fixedAmount: '999.00', projectId: 'p1', invoicedAt: null as Date | null };
      if (args.where.id?.in && !args.where.id.in.includes('t1')) return { count: 0 };
      if ('invoicedAt' in args.where && args.where.invoicedAt !== db.invoicedAt)
        return { count: 0 };
      if ('fixedAmount' in args.where && String(args.where.fixedAmount) !== db.fixedAmount)
        return { count: 0 };
      if ('projectId' in args.where && args.where.projectId !== db.projectId) return { count: 0 };
      return { count: 1 };
    }) as any);
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(parts.ao.createInvoiceFromDraft).not.toHaveBeenCalled();
  });

  it('a project fee edited between the re-check read and the claim update is a 409 before AO', async () => {
    const parts = makeService({
      createResult: draftInvoice,
      issueResult: issued,
      entries: [],
      projects: [flatProject],
    });
    parts.tx.project.findMany.mockImplementation((async () => [{ ...flatProject }]) as any);
    parts.tx.project.updateMany.mockImplementation((async (args: any) => {
      const db = { flatFeeAmount: '77.00', flatFeeInvoicedAt: null as Date | null };
      if (args.where.id?.in && !args.where.id.in.includes('p1')) return { count: 0 };
      if (
        'flatFeeInvoicedAt' in args.where &&
        args.where.flatFeeInvoicedAt !== db.flatFeeInvoicedAt
      )
        return { count: 0 };
      if ('flatFeeAmount' in args.where && String(args.where.flatFeeAmount) !== db.flatFeeAmount)
        return { count: 0 };
      return { count: 1 };
    }) as any);
    await expect(
      parts.svc.createBillableDraft('ws-1', user, dto, { bearerToken: 't' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(parts.ao.createInvoiceFromDraft).not.toHaveBeenCalled();
  });
});

describe('PO-CDX30-B-R3-K1-R4 release uses one base-ref rule, all or nothing', () => {
  const oldStamp = new Date(0);

  function entryStore(initial: string | null) {
    const row = {
      id: 'e1',
      billed: true,
      invoiceRef: initial as string | null,
      updatedAt: oldStamp,
    };
    const updateMany = jest.fn(async (args: any) => {
      if (!row.invoiceRef) return { count: 0 };
      if (args.where.id?.in && !args.where.id.in.includes('e1')) return { count: 0 };
      if (args.where.billed !== undefined && args.where.billed !== row.billed) return { count: 0 };
      const ref = args.where.invoiceRef;
      const refOk =
        ref === undefined ||
        (typeof ref === 'string'
          ? ref === row.invoiceRef
          : row.invoiceRef.startsWith(ref.startsWith ?? ''));
      if (!refOk) return { count: 0 };
      Object.assign(row, args.data);
      return { count: 1 };
    });
    const findMany = jest.fn(async (args: any) => {
      if (!row.invoiceRef) return [];
      const starts = args?.where?.invoiceRef?.startsWith;
      if (starts && !row.invoiceRef.startsWith(starts)) return [];
      return [row];
    });
    return { row, updateMany, findMany };
  }

  it('release with divergent refs (entries claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd:ao:y, task fee claim:x) frees all of them', async () => {
    const parts = makeService({ createResult: draftInvoice });
    const store = entryStore('claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd:ao:y');
    parts.tx.timeEntry.findMany = store.findMany as any;
    parts.tx.timeEntry.updateMany = store.updateMany as any;
    const taskRow = {
      id: 't1',
      invoicedAt: oldStamp as Date | null,
      invoiceExternalRef: 'claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    };
    parts.tx.task.findMany.mockResolvedValue([{ id: 't1', projectId: 'p1' }] as any);
    parts.tx.task.updateMany.mockImplementation((async (args: any) => {
      if (taskRow.invoiceExternalRef === null) return { count: 0 };
      const starts = args.where.invoiceExternalRef?.startsWith;
      if (starts && !taskRow.invoiceExternalRef.startsWith(starts)) return { count: 0 };
      Object.assign(taskRow, args.data);
      return { count: 1 };
    }) as any);
    parts.tx.auditLog.findMany.mockResolvedValue([
      {
        details: {
          action: 'billing_claim',
          claimRef: 'claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          entryIds: ['e1'],
          taskFeeIds: ['t1'],
          projectFeeIds: [],
          claimStamp: oldStamp.toISOString(),
        },
        timestamp: oldStamp,
      },
    ] as any);
    const out = await parts.svc.resolveStuckClaim('ws-1', user, {
      claimRef: 'claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      action: 'release',
    });
    expect(store.row.invoiceRef).toBeNull();
    expect(store.row.billed).toBe(false);
    expect(taskRow.invoiceExternalRef).toBeNull();
    expect(out.entryCount).toBe(2);
  });

  it('a release that cannot free the claim task fees is refused and frees nothing', async () => {
    const parts = makeService({ createResult: draftInvoice });
    const store = entryStore('claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd');
    parts.tx.timeEntry.findMany = store.findMany as any;
    parts.tx.timeEntry.updateMany = store.updateMany as any;
    parts.tx.task.findMany.mockResolvedValue([{ id: 't1', projectId: 'p1' }] as any);
    parts.tx.task.updateMany.mockResolvedValue({ count: 0 } as any); // lost the race
    parts.tx.auditLog.findMany.mockResolvedValue([] as any);
    await expect(
      parts.svc.resolveStuckClaim('ws-1', user, {
        claimRef: 'claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        action: 'release',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(store.row.invoiceRef).toBe('claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd'); // nothing was freed
    expect(store.row.billed).toBe(true);
  });
});

describe('PO-CDX30-B r4 release concurrency', () => {
  const base = 'claim:dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const suffix = `${base}:ao:ao-5`;

  it('F2 rejects an AO-suffixed row whose invoice ref changes before the update', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.auditLog.findMany.mockResolvedValue([
      { details: { action: 'billing_claim', claimRef: base, entryIds: ['e1'] } },
    ] as any);
    parts.tx.timeEntry.findMany.mockResolvedValue([
      { id: 'e1', invoiceRef: suffix, updatedAt: new Date(0) },
    ] as any);
    parts.tx.timeEntry.updateMany.mockImplementation((async (args: any) => {
      if (args.where.invoiceRef === base) return { count: 0 };
      // A concurrent attach replaced the observed claim with an AO invoice.
      return { count: args.where.invoiceRef === suffix ? 0 : 1 };
    }) as any);
    await expect(
      parts.svc.resolveStuckClaim('ws-1', user, { claimRef: base, action: 'release' }),
    ).rejects.toMatchObject({ status: 409 });
    const release = (parts.tx.timeEntry.updateMany.mock.calls as any[]).find(
      (call) => call[0].where.id === 'e1',
    );
    expect(release[0].where).toMatchObject({ invoiceRef: suffix, billed: true });
    expect(parts.audit.log).not.toHaveBeenCalled();
  });

  it('F3 releases both base and AO-suffixed entries from a suffixed input', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.auditLog.findMany.mockResolvedValue([
      {
        details: { action: 'billing_claim', claimRef: base, entryIds: ['base-entry', 'ao-entry'] },
      },
    ] as any);
    parts.tx.timeEntry.findMany.mockResolvedValue([
      { id: 'base-entry', invoiceRef: base, updatedAt: new Date(0) },
      { id: 'ao-entry', invoiceRef: suffix, updatedAt: new Date(0) },
    ] as any);
    parts.tx.timeEntry.updateMany.mockImplementation((async (args: any) => ({
      count: args.where.invoiceRef === base || args.where.invoiceRef === suffix ? 1 : 0,
    })) as any);
    const result = await parts.svc.resolveStuckClaim('ws-1', user, {
      claimRef: suffix,
      action: 'release',
    });
    expect(result.entryCount).toBe(2);
    expect((parts.tx.timeEntry.updateMany.mock.calls[0] as any[])[0].where.invoiceRef).toBe(base);
  });

  it('F4 refuses a partial audit entry set before releasing fees or hours', async () => {
    const parts = makeService({ createResult: draftInvoice });
    parts.tx.auditLog.findMany.mockResolvedValue([
      { details: { action: 'billing_claim', claimRef: base, entryIds: ['e1', 'e2'] } },
    ] as any);
    parts.tx.timeEntry.findMany.mockResolvedValue([
      { id: 'e1', invoiceRef: base, updatedAt: new Date(0) },
    ] as any);
    await expect(
      parts.svc.resolveStuckClaim('ws-1', user, { claimRef: base, action: 'release' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(parts.tx.timeEntry.updateMany).not.toHaveBeenCalled();
    expect(parts.audit.log).not.toHaveBeenCalled();
  });
});

describe('newInvoicePayment (MA4-1)', () => {
  const day = new Date('2026-12-18T00:00:00Z');

  it('derives the paid amount from the invoice balance, within 0..total', () => {
    expect(newInvoicePayment('50.00', '20.00', PaymentStatus.PARTIALLY_PAID, day)).toMatchObject({
      paymentReceivedDate: null,
      paymentDueDate: null,
    });
    expect(
      newInvoicePayment('50.00', '20.00', PaymentStatus.PARTIALLY_PAID, day).amountPaid.toFixed(2),
    ).toBe('30.00');
    expect(
      newInvoicePayment('50.00', '80.00', PaymentStatus.UNPAID, day).amountPaid.toFixed(2),
    ).toBe('0.00');
    expect(newInvoicePayment('50.00', '-5.00', PaymentStatus.PAID, day).amountPaid.toFixed(2)).toBe(
      '50.00',
    );
  });

  it('without a balance only a PAID invoice is fully paid', () => {
    const paid = newInvoicePayment('50.00', undefined, PaymentStatus.PAID, day);
    expect(paid.amountPaid.toFixed(2)).toBe('50.00');
    expect(paid.paymentReceivedDate).toBe(day);
    expect(newInvoicePayment('50.00', null, PaymentStatus.UNPAID, day).amountPaid.toFixed(2)).toBe(
      '0.00',
    );
  });
});
