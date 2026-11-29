import { PrismaService } from './prisma.service';

/**
 * withWorkspace is the GUC chokepoint (SUITE-IDENTITY §6). These tests pin the
 * contract without a live DB: it opens an interactive $transaction, sets BOTH
 * tenancy GUCs with is_local=true (SET LOCAL) via parameterized $executeRaw,
 * runs the handler on the transaction client, and fails closed on an empty
 * workspace id. The parameterization (tagged-template $executeRaw) is what
 * makes the GUC injection-safe.
 */
describe('PrismaService.withWorkspace', () => {
  function makeService() {
    const svc = Object.create(PrismaService.prototype) as PrismaService;

    // Capture every set_config call the method issues on the tx client.
    const executed: Array<{ strings: TemplateStringsArray; values: unknown[] }> = [];
    const tx = {
      $executeRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
        executed.push({ strings, values });
        return Promise.resolve(1);
      }),
      // a stand-in model the handler can call
      project: { findMany: jest.fn().mockResolvedValue([{ id: 'p1' }]) },
    };

    // $transaction(fn, options) -> invoke fn with our tx (interactive form).
    (svc as any).$transaction = jest.fn((fn: any) => fn(tx));

    return { svc, tx, executed };
  }

  it('opens a transaction, sets both GUCs (SET LOCAL), and runs fn on the tx', async () => {
    const { svc, tx, executed } = makeService();

    const result = await svc.withWorkspace('W-123', 'uc-uid-abc', (t: any) => t.project.findMany());

    expect((svc as any).$transaction).toHaveBeenCalledTimes(1);
    expect(result).toEqual([{ id: 'p1' }]);
    expect(tx.project.findMany).toHaveBeenCalledTimes(1);

    // Two set_config calls: app.current_workspace then app.uc_uid.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);

    const sql0 = executed[0].strings.join('?');
    const sql1 = executed[1].strings.join('?');
    expect(sql0).toContain("set_config('app.current_workspace'");
    expect(sql0).toContain('true'); // is_local = true => SET LOCAL
    expect(executed[0].values).toEqual(['W-123']); // parameterized, not interpolated

    expect(sql1).toContain("set_config('app.uc_uid'");
    expect(executed[1].values).toEqual(['uc-uid-abc']);
  });

  it('passes an empty string for a null ucUid (attribution optional)', async () => {
    const { svc, executed } = makeService();
    await svc.withWorkspace('W-123', null, async () => 'ok');
    expect(executed[1].values).toEqual(['']);
  });

  it('fails closed on an empty workspaceId (never silently scopes to NULL)', async () => {
    const { svc } = makeService();
    await expect(svc.withWorkspace('', 'uid', async () => 'x')).rejects.toThrow(
      /non-empty workspaceId/,
    );
    await expect(svc.withWorkspace('   ', 'uid', async () => 'x')).rejects.toThrow(
      /non-empty workspaceId/,
    );
    // $transaction must not even be entered when the id is empty.
    expect((svc as any).$transaction).not.toHaveBeenCalled();
  });
});

/**
 * PO-FO-1: cleanDatabase wipes every row of every model. The old guard blocked
 * only NODE_ENV==='production', so an unset NODE_ENV (a frequent staging/dev
 * accident) left it callable. It must fail closed unless NODE_ENV==='test'.
 */
describe('PrismaService.cleanDatabase', () => {
  const original = process.env.NODE_ENV;

  afterEach(() => {
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  });

  function makeService() {
    const svc = Object.create(PrismaService.prototype) as PrismaService;
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    (svc as any).project = { deleteMany };
    return { svc, deleteMany };
  }

  it('throws when NODE_ENV is unset (the dangerous default)', async () => {
    delete process.env.NODE_ENV;
    const { svc, deleteMany } = makeService();
    await expect(svc.cleanDatabase()).rejects.toThrow(/NODE_ENV=test/);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('throws in production', async () => {
    process.env.NODE_ENV = 'production';
    const { svc, deleteMany } = makeService();
    await expect(svc.cleanDatabase()).rejects.toThrow(/NODE_ENV=test/);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('runs only when NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test';
    const { svc, deleteMany } = makeService();
    await expect(svc.cleanDatabase()).resolves.toBeDefined();
    expect(deleteMany).toHaveBeenCalledTimes(1);
  });
});
