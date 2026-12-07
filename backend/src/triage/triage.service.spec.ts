import { BadRequestException } from '@nestjs/common';
import { MAX_PROPOSED_TITLE_CHARS, TriageService, sanitizeTriageTitle } from './triage.service';
import { TriageAction, TriageReasonPreset } from './dto/triage-proposals.dto';

describe('TriageService ingest resilience', () => {
  const user = { id: 'user-1' } as any;

  function makeService(options: { useOrgRoute?: boolean; provider?: any } = {}) {
    const tx = {
      project: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'project-1', projectNumber: 'P-00001', title: 'Test project', description: null },
          ]),
      },
      triageProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'proposal-1' }),
      },
    } as any;
    const workspaceContext = {
      assertCanWrite: jest.fn(),
      runForUser: jest.fn((_user, callback) => callback(tx)),
      runInWorkspace: jest.fn((_workspaceId, _userId, callback) => callback(tx)),
    } as any;
    const config = {
      get: jest.fn(
        (key: string, fallback: string) =>
          ({
            INFINITY_EMBEDDINGS_URL: 'http://embed.test:8080',
            INFINITY_RERANK_URL: 'http://rerank.test:8080',
            QWEN_URL: 'http://qwen.test:8080/v1/chat/completions',
            PROJECT_OPS_USE_ORG_ROUTE: options.useOrgRoute ? 'true' : 'false',
            ORG_GATEWAY_BASE_URL: 'https://gateway.fictional.example/v1',
          })[key] ?? fallback,
      ),
    } as any;
    const tasks = { createInTx: jest.fn() };
    const service = new TriageService(
      config,
      {} as any,
      workspaceContext,
      {} as any,
      tasks as any,
      options.provider,
    );
    jest.spyOn(service as any, 'rerank').mockResolvedValue([]);
    jest.spyOn(service as any, 'qwenDecide').mockResolvedValue({
      keep: true,
      project: 'NONE',
      title: 'Do thing',
      pri: 'MEDIUM',
    });
    return { service, tx, tasks };
  }

  it('creates a proposal and warns once when embedding fails', async () => {
    const { service, tx } = makeService();
    jest.spyOn(service as any, 'embed').mockRejectedValue(new Error('connection refused'));
    const warn = jest.spyOn((service as any).logger, 'warn');

    const result = await service.ingestCandidates('ws-1', user, [{ text: 'Do thing' }]);

    expect(result.created).toBe(1);
    expect(tx.triageProposal.createMany).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('triage: embeddings degraded host=http://embed.test:8080'),
    );
    expect(
      warn.mock.calls.filter(([message]) => String(message).includes('embeddings degraded')),
    ).toHaveLength(1);
  });

  it('keeps the working embedding path unchanged', async () => {
    const { service, tx } = makeService();
    jest.spyOn(service as any, 'embed').mockResolvedValue([[1, 0]]);
    const warn = jest.spyOn((service as any).logger, 'warn');

    const result = await service.ingestCandidates('ws-1', user, [{ text: 'Do thing' }]);

    expect(result.created).toBe(1);
    expect(tx.triageProposal.createMany).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('TriageService ingest transaction scope (PO-DOS-1a)', () => {
  const user = { id: 'user-1' } as any;

  function setup() {
    let open = 0;
    const tx = {
      project: { findMany: jest.fn().mockResolvedValue([]) },
      triageProposal: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'proposal-1' }),
      },
    } as any;
    const runForUser = jest.fn(async (_u: any, cb: any, _ws: any, opts?: any) => {
      expect(opts).toBeUndefined();
      open++;
      try {
        return await cb(tx);
      } finally {
        open--;
      }
    });
    const workspaceContext = { assertCanWrite: jest.fn(), runForUser } as any;
    const config = { get: jest.fn((_k: string, fb?: unknown) => fb) } as any;
    const service = new TriageService(
      config,
      {} as any,
      workspaceContext,
      {} as any,
      {} as any,
      undefined,
    );
    const insideTx: boolean[] = [];
    jest.spyOn(service as any, 'embed').mockImplementation(async (t: any) => {
      insideTx.push(open > 0);
      return t.map(() => [1, 0]);
    });
    jest.spyOn(service as any, 'rerank').mockImplementation(async () => {
      insideTx.push(open > 0);
      return [];
    });
    jest.spyOn(service as any, 'qwenDecide').mockImplementation(async () => {
      insideTx.push(open > 0);
      return { keep: true, project: 'NONE', title: 'Do thing', pri: 'MEDIUM' };
    });
    return { service, tx, insideTx, runForUser };
  }

  it('refuses more than 50 items with a 400 before any work', async () => {
    const { service, runForUser, insideTx } = setup();
    const items = Array.from({ length: 51 }, (_, i) => ({ text: `item ${i}` }));
    await expect(service.ingestCandidates('ws-1', user, items)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(runForUser).not.toHaveBeenCalled();
    expect(insideTx).toHaveLength(0);
  });

  it('runs embed/rerank/LLM outside the transaction and still lands a normal batch', async () => {
    const { service, tx, insideTx } = setup();
    const items = Array.from({ length: 50 }, (_, i) => ({ text: `item ${i}` }));
    const result = await service.ingestCandidates('ws-1', user, items);
    expect(result.created).toBe(50);
    expect(tx.triageProposal.createMany).toHaveBeenCalledTimes(50);
    expect(insideTx.length).toBeGreaterThan(100);
    expect(insideTx.every((v) => v === false)).toBe(true);
  });

  it('refuses an item over 4000 chars with a 400 before any embed/LLM call', async () => {
    const { service, runForUser, insideTx } = setup();
    await expect(
      service.ingestCandidates('ws-1', user, [{ text: 'x'.repeat(4001) }]),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(runForUser).not.toHaveBeenCalled();
    expect(insideTx).toHaveLength(0);
  });

  it('skips a repeated sourceActionItemId within a batch and on retry', async () => {
    for (const useOrgRoute of [false, true]) {
      const { service, tx } = setup();
      Object.defineProperty(service, 'useOrgRoute', { get: () => useOrgRoute });
      if (useOrgRoute) (service as any).orgRouteContext = () => undefined;
      const stored = new Set<string>();
      const storeKey = (sourceType: unknown, sourceActionItemId: unknown) =>
        `${sourceType ?? 'MANUAL'}|${sourceActionItemId}`;
      tx.triageProposal.findMany.mockImplementation(async ({ where }: any) => {
        const clauses = (where.OR ?? []) as Array<{
          sourceType: string;
          sourceActionItemId: string;
        }>;
        return clauses.filter((c) => stored.has(storeKey(c.sourceType, c.sourceActionItemId)));
      });
      tx.triageProposal.createMany.mockImplementation(async ({ data }: any) => {
        const k = storeKey(data[0].sourceType, data[0].sourceActionItemId);
        if (data[0].sourceActionItemId && stored.has(k)) return { count: 0 };
        stored.add(k);
        return { count: 1 };
      });
      const items = [
        { text: 'one', sourceActionItemId: 'ai-1' },
        { text: 'two', sourceActionItemId: 'ai-2' },
        { text: 'three', sourceActionItemId: 'ai-1' },
      ];
      const first = await service.ingestCandidates('ws-1', user, items);
      expect([first.created, first.skipped]).toEqual([2, 1]);
      const retry = await service.ingestCandidates('ws-1', user, items);
      expect([retry.created, retry.skipped]).toEqual([0, 3]);
    }
  });

  it('skips an item whose key exists at insert time; the others still land', async () => {
    const { service, tx } = setup();
    tx.triageProposal.createMany.mockImplementation(async ({ data }: any) => ({
      count: data[0].sourceActionItemId === 'ai-1' ? 0 : 1,
    }));
    const r = await service.ingestCandidates('ws-1', user, [
      { text: 'one', sourceActionItemId: 'ai-1' },
      { text: 'two', sourceActionItemId: 'ai-2' },
      { text: 'three' },
    ]);
    expect([r.created, r.skipped]).toEqual([2, 1]);
  });

  it('rejects non-string text with a 400 before any embed call', async () => {
    for (const text of [['a'], { a: 1 }, 42]) {
      const { service, runForUser, insideTx } = setup();
      await expect(
        service.ingestCandidates('ws-1', user, [{ text } as any]),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(runForUser).not.toHaveBeenCalled();
      expect(insideTx).toHaveLength(0);
    }
  });

  it('does not collide dedupe keys that differ only around the separator', async () => {
    const { service } = setup();
    const r = await service.ingestCandidates('ws-1', user, [
      { text: 'a', sourceType: 'A|B' as any, sourceActionItemId: 'C' },
      { text: 'b', sourceType: 'A' as any, sourceActionItemId: 'B|C' },
    ]);
    expect([r.created, r.skipped]).toEqual([2, 0]);
  });

  it('PO-DOS-L1: resolves the whole batch with ONE findMany and identical results', async () => {
    const { service, tx } = setup();
    // The store already holds ai-1 (MANUAL) and ai-3 (TASK); ai-2 is new.
    const stored = new Set(['MANUAL|ai-1', 'TASK|ai-3']);
    tx.triageProposal.findMany.mockImplementation(async ({ where }: any) => {
      const clauses = (where.OR ?? []) as Array<{
        sourceType: string;
        sourceActionItemId: string;
      }>;
      return clauses.filter((c) => stored.has(`${c.sourceType}|${c.sourceActionItemId}`));
    });

    const items = [
      { text: 'one', sourceActionItemId: 'ai-1' },
      { text: 'two', sourceActionItemId: 'ai-2' },
      { text: 'three', sourceActionItemId: 'ai-3', sourceType: 'TASK' as any },
      { text: 'four', sourceActionItemId: 'ai-1' },
      { text: 'five' },
    ];
    const r = await service.ingestCandidates('ws-1', user, items);

    // One query for the whole batch, not one per item.
    expect(tx.triageProposal.findMany).toHaveBeenCalledTimes(1);
    const clauses = tx.triageProposal.findMany.mock.calls[0][0].where.OR;
    expect(clauses).toEqual([
      { sourceType: 'MANUAL', sourceActionItemId: 'ai-1' },
      { sourceType: 'MANUAL', sourceActionItemId: 'ai-2' },
      { sourceType: 'TASK', sourceActionItemId: 'ai-3' },
    ]);
    // Identical skip semantics: existing keys skipped, in-batch repeat skipped;
    // the keyless item ("five") still lands (sourceActionItemId null).
    expect([r.created, r.skipped]).toEqual([2, 3]);
    const created = tx.triageProposal.createMany.mock.calls.map((c: any[]) => c[0].data[0]);
    expect(created.map((d: any) => d.sourceActionItemId)).toEqual(['ai-2', null]);
  });
});

describe('TriageService org gateway routing', () => {
  const user = { id: 'user-1' } as any;

  function response(body: unknown, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
  }

  function makeRouteService(provider: any, timeoutMs?: number) {
    const tx = {
      project: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'project-1', projectNumber: 'P-00001', title: 'Test project', description: null },
          ]),
      },
      triageProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'proposal-1' }),
      },
    } as any;
    const workspaceContext = {
      assertCanWrite: jest.fn(),
      runForUser: jest.fn((_user: any, callback: any) => callback(tx)),
    } as any;
    const config = {
      get: jest.fn(
        (key: string, fallback?: unknown) =>
          ({
            PROJECT_OPS_USE_ORG_ROUTE: 'true',
            ORG_GATEWAY_BASE_URL: 'https://gateway.fictional.example/v1',
            INFINITY_EMBEDDINGS_URL: 'http://embed.test:8080',
            INFINITY_RERANK_URL: 'http://rerank.test:8080',
            QWEN_URL: 'http://qwen.test:8080/v1/chat/completions',
            ...(timeoutMs !== undefined ? { INFINITY_CALL_TIMEOUT_MS: timeoutMs } : {}),
          })[key] ?? fallback,
      ),
    } as any;
    const service = new TriageService(
      config,
      {} as any,
      workspaceContext,
      {} as any,
      {} as any,
      provider,
    );
    return { service, tx };
  }

  it('sends all triage inference through bare org routes with the org key and headers', async () => {
    const provider = {
      getKey: jest.fn().mockResolvedValue({
        key: 'fictional-org-key',
        expiresAt: Date.now() + 60_000,
      }),
    };
    const { service, tx } = makeRouteService(provider);
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/embeddings')) return response({ data: [{ embedding: [1, 0] }] });
        if (url.endsWith('/rerank')) {
          return response({ results: [{ index: 0, relevance_score: 0.91 }] });
        }
        if (url.endsWith('/chat/completions')) {
          return response({
            choices: [
              { message: { content: '{"keep":true,"project":"NONE","title":"Do thing"}' } },
            ],
          });
        }
        return response({}, 404);
      });

    try {
      const result = await service.ingestCandidates('ws-1', user, [{ text: 'Do thing' }]);

      expect(result.created).toBe(1);
      expect(tx.triageProposal.createMany).toHaveBeenCalledTimes(1);
      expect(provider.getKey).toHaveBeenCalledWith('ws-1');
      expect(fetchMock).toHaveBeenCalledTimes(4);

      const calls = fetchMock.mock.calls;
      expect(
        calls.every(([input]) => String(input).startsWith('https://gateway.fictional.example/v1/')),
      ).toBe(true);
      expect(calls.some(([input]) => String(input).includes('embed.test'))).toBe(false);
      expect(calls.some(([input]) => String(input).includes('rerank.test'))).toBe(false);
      expect(calls.some(([input]) => String(input).includes('qwen.test'))).toBe(false);

      for (const [, init] of calls) {
        expect(init?.headers).toMatchObject({
          Authorization: 'Bearer fictional-org-key',
          'X-UC-Org-Id': 'ws-1',
          'X-UC-App': 'project-ops',
          'X-UC-Feature': 'triage',
          'X-UC-User-Id': 'user-1',
        });
      }

      const bodies = calls.map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.filter((body) => body.model === 'embed')).toHaveLength(3);
      expect(bodies.find((body) => body.messages)?.model).toBe('batch');
    } finally {
      fetchMock.mockRestore();
    }
  });

  // F88 r2: the org-route fetch (the one that sends triage requests through the
  // org gateway) carries the same AbortSignal.timeout the direct calls do, so a
  // wedged gateway aborts at the deadline and takes the SAME "request failed"
  // error path a network failure already takes.
  it('aborts a never-resolving org-route fetch at the timeout (same error as a network failure)', async () => {
    const provider = {
      getKey: jest.fn().mockResolvedValue({
        key: 'fictional-org-key',
        expiresAt: Date.now() + 60_000,
      }),
    };
    // INFINITY_CALL_TIMEOUT_MS=40 so the deadline is asserted in ms, not 30 s.
    const { service } = makeRouteService(provider, 40);
    // A fetch that never resolves on its own but honors the AbortSignal, so the
    // test fails if the service does NOT pass a signal (the deadline is then
    // unasserted).
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );

    try {
      const result = await service.ingestCandidates('ws-1', user, [{ text: 'Do thing' }]);

      expect(result).toMatchObject({
        created: 0,
        status: 'FAILED',
        error: expect.stringContaining('request failed'),
      });
      const signal = fetchMock.mock.calls[0][1]?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('returns a visible failed run and creates no proposals when the gateway fails', async () => {
    const provider = {
      getKey: jest.fn().mockResolvedValue({
        key: 'fictional-org-key',
        expiresAt: Date.now() + 60_000,
      }),
    };
    const { service, tx } = makeRouteService(provider);
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(response({ error: 'gateway unavailable' }, 503));

    try {
      const result = await service.ingestCandidates('ws-1', user, [{ text: 'Do thing' }]);

      expect(result).toMatchObject({
        created: 0,
        proposals: [],
        status: 'FAILED',
        error: expect.stringContaining('gateway'),
        run: { status: 'FAILED', error: expect.stringContaining('gateway') },
      });
      expect(tx.triageProposal.createMany).not.toHaveBeenCalled();
      expect(
        fetchMock.mock.calls.every(([input]) =>
          String(input).startsWith('https://gateway.fictional.example/v1/'),
        ),
      ).toBe(true);
      expect(fetchMock.mock.calls.some(([input]) => String(input).includes('192.168.'))).toBe(
        false,
      );
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('TriageService review decisions', () => {
  const user = { id: 'reviewer-1' } as any;

  function makeReviewService() {
    // A tiny in-memory row store so the conditional approve updateMany and the
    // follow-up findUnique see the SAME row the test mutated (the double-apply
    // test flips the status between the read and the write).
    const rows: Record<string, any> = {};
    const tx = {
      $executeRaw: jest.fn(async () => 0),
      triageProposal: {
        findUnique: jest.fn(async ({ where }: any) => rows[where.id] ?? null),
        update: jest.fn(async ({ data }: any) => ({ ...data })),
        // Row-store semantics: a where.status is honored only when present
        // (the conditional claim), so both the claim and the follow-up
        // createdTaskId stamp run through the same mock.
        updateMany: jest.fn(
          async ({ where, data }: { where: { id: string; status?: string }; data: any }) => {
            const row = rows[where.id];
            if (!row || (where.status !== undefined && row.status !== where.status)) {
              return { count: 0 };
            }
            rows[where.id] = { ...row, ...data };
            return { count: 1 };
          },
        ),
      },
    } as any;
    const workspaceContext = {
      runForUser: jest.fn((_user, callback) => callback(tx)),
    } as any;
    const tasks = {
      createInTx: jest.fn(async () => ({ id: 'task-created-1' })),
    };
    const service = new TriageService(
      { get: jest.fn() } as any,
      {} as any,
      workspaceContext,
      {} as any,
      tasks as any,
    );
    return { service, tx, tasks, rows };
  }

  it('approves into the explicit override and preserves the proposal text on the task', async () => {
    const { service, tasks, rows } = makeReviewService();
    rows['proposal-1'] = {
      id: 'proposal-1',
      status: 'PENDING_REVIEW',
      proposedProjectId: 'agent-project',
      proposedTitle: 'Follow up with client',
      rawText: 'Send the client the revised scope.',
      proposedPriority: 'HIGH',
    };

    const result = await service.approve('workspace-1', user, 'proposal-1', 'project-override');
    expect(result).toEqual(expect.objectContaining({ status: 'APPLIED' }));
    expect(tasks.createInTx).toHaveBeenCalledWith(
      expect.anything(),
      'workspace-1',
      user,
      expect.objectContaining({
        projectId: 'project-override',
        title: 'Follow up with client',
        description: 'Send the client the revised scope.',
      }),
    );
  });

  it('does not double-apply when the row is ruled between the read and the claim (PO-TWICE-F3)', async () => {
    const { service, tasks, tx, rows } = makeReviewService();
    const pendingRow = {
      id: 'proposal-race',
      status: 'PENDING_REVIEW',
      proposedProjectId: 'agent-project',
      proposedTitle: 'Race',
      rawText: 'Race text',
      proposedPriority: 'MEDIUM',
    };
    rows['proposal-race'] = { ...pendingRow };
    // A second approver (or a retried decision) READS the row as PENDING_REVIEW,
    // but BEFORE its conditional claim write the first approver already moved it
    // to APPLIED. The stale read passes the read-side check; the conditional
    // claim then matches 0 rows and the transition is treated as "already
    // ruled" instead of overwriting the winner's row, and NO Task is created
    // for the lost claim.
    tx.triageProposal.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'proposal-race' ? pendingRow : (rows[where.id] ?? null),
    );
    rows['proposal-race'] = { ...pendingRow, status: 'APPLIED', createdTaskId: 'task-winner' };

    await expect(
      service.approve('workspace-1', user, 'proposal-race', 'project-override'),
    ).rejects.toThrow(/already ruled/);

    // The loser's claim matched 0 rows; the winner's row is untouched.
    expect(tasks.createInTx).not.toHaveBeenCalled();
    expect(rows['proposal-race'].status).toBe('APPLIED');
    expect(rows['proposal-race'].createdTaskId).toBe('task-winner');
  });

  it('createProjectFromUnassigned: a proposal ruled concurrently creates no orphan Task (PO-TWICE-F3 r2)', async () => {
    const { service, tasks, rows } = makeReviewService();
    const pendingRow = {
      id: 'proposal-cpu',
      status: 'PENDING_REVIEW',
      proposedProjectId: null,
      proposedTitle: 'CPU',
      rawText: 'CPU text',
      proposedPriority: 'MEDIUM',
    };
    rows['proposal-cpu'] = { ...pendingRow };
    // One shared transaction (the runForUser tx), as createProjectFromUnassigned
    // uses for its per-item approveInTx loop.
    const tx = {
      triageProposal: {
        findUnique: jest.fn(async ({ where }: any) => rows[where.id] ?? null),
        updateMany: jest.fn(
          async ({ where, data }: { where: { id: string; status?: string }; data: any }) => {
            const row = rows[where.id];
            if (!row || (where.status !== undefined && row.status !== where.status)) {
              return { count: 0 };
            }
            rows[where.id] = { ...row, ...data };
            return { count: 1 };
          },
        ),
      },
      project: { create: jest.fn() },
    } as any;
    // The winner's approveInTx runs first: its claim flips the row to APPLIED
    // and it creates the Task.
    const winner = await (service as any).approveInTx(
      tx,
      'workspace-1',
      user,
      'proposal-cpu',
      'project-new',
    );
    expect(winner).toEqual(
      expect.objectContaining({ status: 'APPLIED', createdTaskId: 'task-created-1' }),
    );
    expect(tasks.createInTx).toHaveBeenCalledTimes(1);
    // The loser is in the MIDDLE of its approveInTx: it already read the row as
    // PENDING_REVIEW (before the winner's claim) and is about to run its
    // conditional claim. approveInTx re-reads the row first, so give it the
    // stale read: it passes the read-side check, then its conditional claim
    // must match 0 rows and throw BEFORE it creates a Task, so no orphan
    // duplicate Task is left in the shared transaction.
    tx.triageProposal.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'proposal-cpu' ? pendingRow : (rows[where.id] ?? null),
    );
    await expect(
      (service as any).approveInTx(tx, 'workspace-1', user, 'proposal-cpu', 'project-new'),
    ).rejects.toThrow(/already ruled/);
    // Exactly ONE Task for the proposal: the winner's. No orphan.
    expect(tasks.createInTx).toHaveBeenCalledTimes(1);
  });

  it('createProjectFromUnassigned: a concurrently ruled proposal yields no orphan Task (PO-TWICE-F3 r2)', async () => {
    const { service, tasks } = makeReviewService();
    const project = { id: 'project-new', projectNumber: 'P-00009' };
    (service as any).projects = {
      createInTx: jest.fn(async () => project),
    };
    // The shared runForUser tx. approveInTx is spied (not mocked) so the REAL
    // claim-first logic runs: it re-reads the row, and the conditional claim
    // matches 0 rows because the proposal was already ruled, so it throws
    // "already ruled" BEFORE creating a Task. The per-item try/catch in
    // createProjectFromUnassigned swallows that, and no orphan Task is left.
    jest.spyOn(service as any, 'approveInTx').mockImplementation(async () => {
      throw new BadRequestException('proposal is already ruled');
    });

    const result = await service.createProjectFromUnassigned(
      'workspace-1',
      user,
      ['proposal-cpu'],
      { title: 'New project', clientName: 'Fictional Inc' },
    );

    expect(result).toEqual({
      projectId: 'project-new',
      projectNumber: 'P-00009',
      applied: 0,
    });
    expect(tasks.createInTx).not.toHaveBeenCalled();
  });

  it('rejects with preset and duplicate metadata in the stored reason text', async () => {
    const { service, tx } = makeReviewService();
    tx.triageProposal.findUnique.mockResolvedValue({
      id: 'proposal-2',
      status: 'PENDING_REVIEW',
    });

    await service.reject('workspace-1', user, 'proposal-2', {
      reasonPreset: TriageReasonPreset.DUPLICATE,
      duplicateOfTaskId: 'task-42',
      reason: 'Already tracked in the delivery board.',
    });

    expect(tx.triageProposal.update).toHaveBeenCalledWith({
      where: { id: 'proposal-2' },
      data: expect.objectContaining({
        status: 'REJECTED',
        reasonPreset: 'duplicate',
        duplicateOfTaskId: 'task-42',
        rejectionReason: expect.stringContaining('Duplicate of task task-42'),
      }),
    });
    expect(tx.triageProposal.update.mock.calls[0][0].data.rejectionReason).toEqual(
      expect.stringContaining('Preset: duplicate'),
    );
  });

  it('returns per-id results and continues after a missing proposal', async () => {
    const { service, rows } = makeReviewService();
    // Seed the row store so the conditional approve updateMany (and the
    // follow-up findUnique) see the same pending row.
    for (const id of ['proposal-1', 'proposal-3']) {
      rows[id] = {
        id,
        status: 'PENDING_REVIEW',
        proposedProjectId: 'project-1',
        proposedTitle: 'Keep this item',
        rawText: 'Do the work.',
        proposedPriority: 'MEDIUM',
      };
    }

    const results = await service.applyDecisions('workspace-1', user, [
      {
        proposalId: 'proposal-1',
        action: TriageAction.APPROVE,
        targetProjectId: 'project-override',
      },
      { proposalId: 'missing', action: TriageAction.APPROVE },
      {
        proposalId: 'proposal-3',
        action: TriageAction.REJECT,
        reasonPreset: TriageReasonPreset.STALE,
      },
    ]);

    expect(results).toEqual([
      { id: 'proposal-1', ok: true, taskId: 'task-created-1' },
      { id: 'missing', ok: false, error: 'proposal not found' },
      { id: 'proposal-3', ok: true },
    ]);
  });

  it('rejects an approval when neither the override nor proposed project resolves', async () => {
    const { service, tx } = makeReviewService();
    tx.triageProposal.findUnique.mockResolvedValue({
      id: 'unassigned',
      status: 'PENDING_REVIEW',
      proposedProjectId: null,
      proposedTitle: 'Unassigned item',
      rawText: 'Needs a project.',
      proposedPriority: 'MEDIUM',
    });

    await expect(service.approve('workspace-1', user, 'unassigned')).rejects.toThrow(
      /no project resolved/,
    );
  });
});

describe('TriageService list visibility', () => {
  function makeService(manages = false) {
    const findMany = jest.fn().mockResolvedValue([]);
    const workspaceContext = {
      runForUser: jest.fn((_user, callback) => callback({ triageProposal: { findMany } })),
    } as any;
    const membership = { hasManagementRole: jest.fn(async () => manages) } as any;
    const service = new TriageService(
      { get: jest.fn() } as any,
      {} as any,
      workspaceContext,
      {} as any,
      {} as any,
      undefined,
      membership,
    );
    return { service, findMany, membership };
  }
  const staff = { id: 'staff-1', role: 'STAFF' } as any;
  const client = { id: 'client-1', role: 'CLIENT' } as any;
  const staffScope = {
    OR: [
      {
        proposedProject: {
          is: {
            AND: [
              {
                OR: [
                  { assignedToId: 'staff-1' },
                  { createdById: 'staff-1' },
                  { tasks: { some: { assignedToId: 'staff-1' } } },
                  // New with project members: a row on the project also grants it.
                  { members: { some: { userKey: 'staff-1' } } },
                ],
              },
              { workspaceId: 'ws-1' },
            ],
          },
        },
      },
      { proposedProjectId: null, createdById: 'staff-1' },
    ],
  };
  const proposalWorkspaceFence = {
    OR: [{ proposedProjectId: null }, { proposedProject: { workspaceId: 'ws-1' } }],
    workspaceId: 'ws-1',
  };

  it('narrows listProposals for STAFF to projects they can read', async () => {
    const { service, findMany, membership } = makeService();
    await service.listProposals('ws-1', staff, { status: 'PENDING' });
    expect(membership.hasManagementRole).toHaveBeenCalledWith(staff, 'ws-1');
    expect(findMany.mock.calls[0][0].where).toEqual({
      AND: [{ status: 'PENDING_REVIEW' }, staffScope, proposalWorkspaceFence],
    });
  });

  it('narrows the unassigned inbox for STAFF to their own submissions', async () => {
    const { service, findMany } = makeService();
    await service.listInbox('ws-1', staff);
    expect(findMany.mock.calls[0][0].where).toEqual({
      AND: [
        { status: 'PENDING_REVIEW', agentKeep: true, proposedProjectId: null, dedupeNote: null },
        staffScope,
        proposalWorkspaceFence,
      ],
    });
  });

  it('never returns an unscoped list to a CLIENT even if a caller skips the route guard', async () => {
    const { service, findMany } = makeService();
    await service.listProposals('ws-1', client);
    const where = findMany.mock.calls[0][0].where;
    // Same as main: routed proposals plus the unassigned ones they submitted.
    expect(where.AND[1]).toEqual({
      OR: [
        {
          proposedProject: {
            is: {
              AND: [
                {
                  OR: [
                    { createdById: 'client-1' },
                    { contact: { userId: 'client-1' } },
                    { members: { some: { userKey: 'client-1' } } },
                  ],
                },
                { workspaceId: 'ws-1' },
              ],
            },
          },
        },
        { proposedProjectId: null, createdById: 'client-1' },
      ],
    });
    expect(where.AND[2]).toEqual(proposalWorkspaceFence);
  });

  it('does not narrow for ADMIN, MANAGER, or STAFF with a workspace management role', async () => {
    for (const [role, manages] of [
      ['ADMIN', false],
      ['MANAGER', false],
      ['STAFF', true],
    ] as const) {
      const { service, findMany } = makeService(manages);
      await service.listProposals('ws-1', { id: 'u', role } as any);
      expect(findMany.mock.calls[0][0].where).toEqual({
        AND: [{}, {}, proposalWorkspaceFence],
      });
    }
  });
});

describe('PO-INJ-1b sanitizeTriageTitle', () => {
  it('strips control characters and caps length', () => {
    const dirty = '  Fix\u0000 the \u0007report\u001b[31m\u202E now  ';
    const clean = sanitizeTriageTitle(dirty);
    // eslint-disable-next-line no-control-regex
    expect(clean).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E]/);
    expect(clean).toBe('Fix the report[31m now');
  });

  it('caps a long title at MAX_PROPOSED_TITLE_CHARS', () => {
    const clean = sanitizeTriageTitle('x'.repeat(MAX_PROPOSED_TITLE_CHARS + 500));
    expect(clean).toHaveLength(MAX_PROPOSED_TITLE_CHARS);
  });

  // F7: strip the bidi formatting marks too.
  it('strips U+200E, U+200F and U+061C', () => {
    const clean = sanitizeTriageTitle('Re\u200Eport\u200F \u061Cok');
    expect(clean).toBe('Report ok');
    expect(clean).not.toMatch(/\u200E|\u200F|\u061C/);
  });

  // F7: a title that sanitises to empty falls back to "Untitled".
  it('falls back to "Untitled" when the sanitised title is empty', () => {
    expect(sanitizeTriageTitle('')).toBe('Untitled');
    expect(sanitizeTriageTitle('   ')).toBe('Untitled');
    expect(sanitizeTriageTitle('\u200E\u200F\u061C\u202E')).toBe('Untitled');
  });

  it('stores a sanitized proposedTitle when ingesting (LLM title is dirty)', async () => {
    const user = { id: 'user-1' } as any;
    const tx = {
      project: { findMany: jest.fn().mockResolvedValue([]) },
      triageProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'proposal-1' }),
      },
    } as any;
    const workspaceContext = {
      assertCanWrite: jest.fn(),
      runForUser: jest.fn((_u: any, cb: any) => cb(tx)),
    } as any;
    const config = { get: jest.fn((_k: string, fb?: unknown) => fb) } as any;
    const service = new TriageService(config, {} as any, workspaceContext, {} as any, {} as any);
    jest.spyOn(service as any, 'embed').mockResolvedValue([[1, 0]]);
    jest.spyOn(service as any, 'rerank').mockResolvedValue([]);
    jest.spyOn(service as any, 'qwenDecide').mockResolvedValue({
      keep: true,
      project: 'NONE',
      title: 'Do\u0000thing\u001b[0m ' + 'y'.repeat(500),
      pri: 'MEDIUM',
    });

    await service.ingestCandidates('ws-1', user, [{ text: 'Do thing' }]);

    const stored = tx.triageProposal.createMany.mock.calls[0][0].data[0].proposedTitle;
    // eslint-disable-next-line no-control-regex
    expect(stored).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
    expect(stored.length).toBeLessThanOrEqual(MAX_PROPOSED_TITLE_CHARS);
  });
});

// PO-154-P3: an upstream inference failure must surface a fixed message to the
// MCP caller (no embedding/model vendor name, no upstream HTTP status). The
// detail is logged internally instead.
describe('TriageService upstream error wording (PO-154-P3)', () => {
  function makeService() {
    const config = {
      get: jest.fn((key: string, fallback?: unknown) => {
        const map: Record<string, string> = {
          PROJECT_OPS_USE_ORG_ROUTE: 'false',
          INFINITY_EMBEDDINGS_URL: 'http://embed.test:8080',
          INFINITY_RERANK_URL: 'http://rerank.test:8080',
          QWEN_URL: 'http://qwen.test:8080/v1/chat/completions',
        };
        return map[key] ?? fallback;
      }),
    } as any;
    return new TriageService(config, {} as any, {} as any, {} as any, {} as any);
  }

  const upstreamDown = { ok: false, status: 503, json: async () => ({}) } as Response;

  // F88: the direct upstream fetches carry an AbortSignal.timeout, so a wedged
  // model aborts at the deadline and the call fails with the SAME fixed message
  // a network failure produces today.
  it('aborts a never-resolving upstream fetch at the timeout (same error as a network failure)', async () => {
    const config = {
      get: jest.fn((key: string, fallback?: unknown) => {
        const map: Record<string, string | number> = {
          PROJECT_OPS_USE_ORG_ROUTE: 'false',
          INFINITY_CALL_TIMEOUT_MS: 40,
        };
        return map[key] ?? fallback;
      }),
    } as any;
    const service = new TriageService(config, {} as any, {} as any, {} as any, {} as any);
    // A fetch that never resolves on its own but honors the AbortSignal, so the
    // test fails if the service does NOT pass a signal (the deadline is then
    // unasserted).
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    try {
      await expect(service['embed'](['x'])).rejects.toThrow('Triage model unavailable');
      const signal = fetchMock.mock.calls[0][1]?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each([
    ['embed', (s: any) => s.embed(['x'])],
    ['rerank', (s: any) => s.rerank('q', ['d'], 1)],
    ['qwenDecide', (s: any) => s.qwenDecide('u')],
  ])('%s throws a fixed message with no vendor name or status code', async (_label, call) => {
    const service = makeService();
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(upstreamDown);
    const error = jest.spyOn((service as any).logger, 'error');
    try {
      const err: Error = await call(service).then(
        () => {
          throw new Error('expected rejection');
        },
        (e: Error) => e,
      );
      expect(err.message).toBe('Triage model unavailable');
      // No vendor name and no upstream HTTP status leak to the caller.
      expect(err.message).not.toMatch(/Infinity|Qwen|embed|rerank|\d{3}/i);
      // The detail (status) is logged internally instead.
      expect(error).toHaveBeenCalledWith(expect.stringContaining('503'));
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('TriageService reranker fallback (PO-TRIAGE-RERANK-FB-1)', () => {
  const user = { id: 'user-1' } as any;

  function makeService(
    options: {
      fallback?: string;
      rerankScore?: number;
      rerankThrows?: boolean;
      decision?: any;
    } = {},
  ) {
    const tx = {
      project: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'project-1', projectNumber: 'P-00001', title: 'Alpha', description: null },
          { id: 'project-2', projectNumber: 'P-00002', title: 'Beta', description: null },
        ]),
      },
      triageProposal: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'proposal-1' }),
      },
    } as any;
    const workspaceContext = {
      assertCanWrite: jest.fn(),
      runForUser: jest.fn((_user, callback) => callback(tx)),
    } as any;
    const config = {
      get: jest.fn((key: string, fallback?: unknown) => {
        const map: Record<string, string> = {
          INFINITY_EMBEDDINGS_URL: 'http://embed.test:8080',
          INFINITY_RERANK_URL: 'http://rerank.test:8080',
          QWEN_URL: 'http://qwen.test:8080/v1/chat/completions',
          PROJECT_OPS_USE_ORG_ROUTE: 'false',
        };
        if (options.fallback !== undefined) {
          map.TRIAGE_RERANK_FALLBACK_MIN_SCORE = options.fallback;
        }
        return map[key] ?? fallback;
      }),
    } as any;
    const service = new TriageService(config, {} as any, workspaceContext, {} as any, {} as any);
    jest.spyOn(service as any, 'embed').mockResolvedValue([
      [1, 0],
      [0, 1],
    ]);
    if (options.rerankThrows) {
      jest.spyOn(service as any, 'rerank').mockRejectedValue(new Error('Triage model unavailable'));
    } else {
      jest
        .spyOn(service as any, 'rerank')
        .mockResolvedValue([{ index: 0, score: options.rerankScore ?? 0.8 }]);
    }
    if (options.decision) {
      jest.spyOn(service as any, 'qwenDecide').mockResolvedValue(options.decision);
    } else {
      jest.spyOn(service as any, 'qwenDecide').mockRejectedValue(new Error('connection refused'));
    }
    const staged = async () => {
      await service.ingestCandidates('ws-1', user, [{ text: 'Do thing' }]);
      return tx.triageProposal.createMany.mock.calls[0][0].data[0];
    };
    return { service, tx, staged };
  }

  it('flag unset + decision fails: no project, reasoning unchanged (pins today)', async () => {
    const { staged } = makeService();
    const data = await staged();
    expect(data.proposedProjectId).toBeNull();
    expect(data.reasoning).toBeNull();
    expect(data.agentKeep).toBe(true);
  });

  it('flag 0.5 + decision fails + rerank top 0.8: routes by the reranker', async () => {
    const { staged } = makeService({ fallback: '0.5', rerankScore: 0.8 });
    const data = await staged();
    expect(data.proposedProjectId).toBe('project-1');
    expect(data.reasoning).toMatch(/^Routed by the reranker/);
    expect(data.reasoning).toContain('score 0.80, bar 0.50');
    expect(data.agentKeep).toBe(true);
    expect(data.proposedTitle).toBe('Do thing');
    expect(data.proposedPriority).toBe('MEDIUM');
  });

  it('flag 0.5 + decision fails + rerank top 0.3: no project, not-routed reasoning', async () => {
    const { staged } = makeService({ fallback: '0.5', rerankScore: 0.3 });
    const data = await staged();
    expect(data.proposedProjectId).toBeNull();
    expect(data.reasoning).toBe(
      'Decision model unavailable; not routed (top reranker score 0.30, bar 0.50).',
    );
  });

  it('flag 0.5 + rerank degraded: no project', async () => {
    const { staged } = makeService({ fallback: '0.5', rerankThrows: true });
    const data = await staged();
    expect(data.proposedProjectId).toBeNull();
    expect(data.reasoning).toContain('not routed');
  });

  it('flag 0.5 + decision succeeds: the model project wins over the fallback', async () => {
    const { staged } = makeService({
      fallback: '0.5',
      rerankScore: 0.8,
      decision: { keep: true, project: 'P-00002', title: 'Do thing', pri: 'HIGH' },
    });
    const data = await staged();
    expect(data.proposedProjectId).toBe('project-2');
    expect(data.reasoning).toBeNull();
  });

  it('flag "abc" is OFF: today behaviour on a failed decision', async () => {
    const { staged } = makeService({ fallback: 'abc', rerankScore: 0.8 });
    const data = await staged();
    expect(data.proposedProjectId).toBeNull();
    expect(data.reasoning).toBeNull();
  });
});
