import { Logger } from '@nestjs/common';
import { PendingUploadSweeper } from './pending-upload.sweeper';
import { PENDING_UPLOAD_GRACE_SECONDS, UPLOAD_URL_TTL_SECONDS } from './document-keys';

const WS_A = 'ws-a';
const WS_B = 'ws-b';
const NOW = new Date('2026-11-24T12:00:00.000Z');
const key = (ws: string, n: number) =>
  `documents/${ws}/0b9c3f1e-2a4d-4c8e-9f10-${String(n).padStart(12, '0')}.pdf`;
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

type Row = { id: string; workspaceId: string; status: string; s3Key: string; uploadedAt: Date };

/**
 * A fake workspace chokepoint that scopes every query to the workspace it was
 * opened for (what RLS does) and rolls a transaction back when the callback
 * throws, so the row-then-object order can be checked without a database.
 */
function makeWorld(rows: Row[], objects: Set<string>) {
  const matches = (r: Row, where: any) =>
    (where.id === undefined || r.id === where.id) &&
    (where.workspaceId === undefined || r.workspaceId === where.workspaceId) &&
    (where.status === undefined || r.status === where.status) &&
    (where.uploadedAt?.lt === undefined || r.uploadedAt < where.uploadedAt.lt) &&
    (where.s3Key?.startsWith === undefined || r.s3Key.startsWith(where.s3Key.startsWith));

  const workspaceContext = {
    runInWorkspace: jest.fn(async (ws: string, _uid: null, fn: (tx: any) => Promise<any>) => {
      const snapshot = rows.map((r) => ({ ...r }));
      const tx = {
        document: {
          findMany: async ({ where, take, orderBy }: any) => {
            let out = rows.filter((r) => r.workspaceId === ws && matches(r, where));
            if (orderBy?.uploadedAt === 'asc') {
              out = [...out].sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime());
            }
            return out.slice(0, take);
          },
          deleteMany: async ({ where }: any) => {
            const hit = rows.filter((r) => r.workspaceId === ws && matches(r, where));
            for (const r of hit) rows.splice(rows.indexOf(r), 1);
            return { count: hit.length };
          },
        },
      };
      try {
        return await fn(tx);
      } catch (e) {
        rows.splice(0, rows.length, ...snapshot); // rollback
        throw e;
      }
    }),
  };
  const minio = {
    deleteObject: jest.fn(async (k: string) => {
      objects.delete(k);
    }),
  };
  const prisma = {
    workspace: { findMany: jest.fn(async () => [{ id: WS_A }, { id: WS_B }]) },
  };
  const sweeper = new PendingUploadSweeper(prisma as any, minio as any, workspaceContext as any);
  return { sweeper, minio, prisma, workspaceContext };
}

describe('PendingUploadSweeper (PO-UP-1)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('the cutoff is the signed upload lifetime plus the grace period', () => {
    expect(UPLOAD_URL_TTL_SECONDS).toBe(3600);
    expect(PENDING_UPLOAD_GRACE_SECONDS).toBeGreaterThan(0);
  });

  it('removes PENDING rows older than TTL + grace with their objects, in every workspace', async () => {
    const old = (UPLOAD_URL_TTL_SECONDS + PENDING_UPLOAD_GRACE_SECONDS) / 60 + 5;
    const rows: Row[] = [
      // Abandoned, bytes uploaded.
      {
        id: 'a-old',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_A, 1),
        uploadedAt: minutesAgo(old),
      },
      // Abandoned, never uploaded (no object).
      {
        id: 'a-empty',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_A, 2),
        uploadedAt: minutesAgo(old),
      },
      // Still inside the signed window.
      {
        id: 'a-fresh',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_A, 3),
        uploadedAt: minutesAgo(10),
      },
      // Past the signed window but inside the grace period.
      {
        id: 'a-grace',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_A, 4),
        uploadedAt: minutesAgo(old - 10),
      },
      // Confirmed long ago: never touched.
      {
        id: 'a-done',
        workspaceId: WS_A,
        status: 'UPLOADED',
        s3Key: key(WS_A, 5),
        uploadedAt: minutesAgo(9000),
      },
      {
        id: 'b-old',
        workspaceId: WS_B,
        status: 'PENDING',
        s3Key: key(WS_B, 6),
        uploadedAt: minutesAgo(old),
      },
    ];
    const objects = new Set([key(WS_A, 1), key(WS_A, 3), key(WS_A, 5), key(WS_B, 6)]);
    const { sweeper, minio } = makeWorld(rows, objects);

    const result = await sweeper.sweep(NOW);

    expect(result).toEqual({ removed: 3, kept: 0 });
    expect(rows.map((r) => r.id).sort()).toEqual(['a-done', 'a-fresh', 'a-grace']);
    expect([...objects].sort()).toEqual([key(WS_A, 3), key(WS_A, 5)].sort());
    expect(minio.deleteObject).toHaveBeenCalledTimes(3);
    expect(minio.deleteObject).not.toHaveBeenCalledWith(key(WS_A, 5));
  });

  it('keeps the row when storage refuses the delete, and retries it on the next run', async () => {
    const rows: Row[] = [
      {
        id: 'a-old',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_A, 1),
        uploadedAt: minutesAgo(600),
      },
    ];
    const objects = new Set([key(WS_A, 1)]);
    const { sweeper, minio } = makeWorld(rows, objects);
    minio.deleteObject.mockRejectedValueOnce(new Error('storage down'));

    expect(await sweeper.sweep(NOW)).toEqual({ removed: 0, kept: 1 });
    // Not stamped done: the row is back and the object is still there.
    expect(rows.map((r) => r.id)).toEqual(['a-old']);
    expect(objects.has(key(WS_A, 1))).toBe(true);

    expect(await sweeper.sweep(NOW)).toEqual({ removed: 1, kept: 0 });
    expect(rows).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it('does not delete the object of a row confirmed between the read and the delete', async () => {
    const rows: Row[] = [
      {
        id: 'a-old',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_A, 1),
        uploadedAt: minutesAgo(600),
      },
    ];
    const objects = new Set([key(WS_A, 1)]);
    const { sweeper, minio, workspaceContext } = makeWorld(rows, objects);
    // The confirm lands right after the sweeper listed the stale rows.
    const real = workspaceContext.runInWorkspace.getMockImplementation()!;
    let calls = 0;
    workspaceContext.runInWorkspace.mockImplementation(async (ws, uid, fn) => {
      const out = await real(ws, uid, fn);
      if (++calls === 1) rows[0].status = 'UPLOADED';
      return out;
    });

    expect(await sweeper.sweep(NOW)).toEqual({ removed: 0, kept: 0 });
    expect(minio.deleteObject).not.toHaveBeenCalled();
    expect(rows[0].status).toBe('UPLOADED');
    expect(objects.has(key(WS_A, 1))).toBe(true);
  });

  it('never deletes an object whose key was not issued for that workspace', async () => {
    const rows: Row[] = [
      // A PENDING row in A pointing at B's prefix, and a legacy-shaped key.
      {
        id: 'a-foreign',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_B, 9),
        uploadedAt: minutesAgo(600),
      },
      {
        id: 'a-legacy',
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: 'projects/p1/x.pdf',
        uploadedAt: minutesAgo(600),
      },
    ];
    const objects = new Set([key(WS_B, 9), 'projects/p1/x.pdf']);
    const { sweeper, minio } = makeWorld(rows, objects);

    // PO-156-G3: foreign/legacy keys are excluded by the query, so they are
    // neither removed nor counted as kept — they are simply not this sweep's
    // business. The object and the row must both survive.
    expect(await sweeper.sweep(NOW)).toEqual({ removed: 0, kept: 0 });
    expect(minio.deleteObject).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(objects.size).toBe(2);
  });

  it('a backlog of bad-shape rows does not stall the sweep of a real abandoned row', async () => {
    // PO-156-G3: before the fix, 500+ PENDING rows with foreign keys filled
    // SWEEP_BATCH (ordered oldest-first) every run, so a genuine abandoned row
    // behind them was never reached. With the prefix filter they are excluded
    // and the real row is swept in the same run.
    const old = (UPLOAD_URL_TTL_SECONDS + PENDING_UPLOAD_GRACE_SECONDS) / 60 + 5;
    const rows: Row[] = [];
    for (let i = 0; i < 600; i++) {
      rows.push({
        id: `a-bad-${i}`,
        workspaceId: WS_A,
        status: 'PENDING',
        s3Key: key(WS_B, i), // foreign prefix, older than the real row
        uploadedAt: minutesAgo(old + 100),
      });
    }
    rows.push({
      id: 'a-real',
      workspaceId: WS_A,
      status: 'PENDING',
      s3Key: key(WS_A, 1),
      uploadedAt: minutesAgo(old),
    });
    const objects = new Set([key(WS_A, 1)]);
    const { sweeper, minio } = makeWorld(rows, objects);

    expect(await sweeper.sweep(NOW)).toEqual({ removed: 1, kept: 0 });
    expect(minio.deleteObject).toHaveBeenCalledWith(key(WS_A, 1));
    expect(rows.find((r) => r.id === 'a-real')).toBeUndefined();
    // The bad rows are untouched.
    expect(rows.filter((r) => r.id.startsWith('a-bad-'))).toHaveLength(600);
  });

  it('one failing workspace does not stop the others, and the job never throws', async () => {
    const rows: Row[] = [
      {
        id: 'b-old',
        workspaceId: WS_B,
        status: 'PENDING',
        s3Key: key(WS_B, 6),
        uploadedAt: minutesAgo(600),
      },
    ];
    const objects = new Set([key(WS_B, 6)]);
    const { sweeper, workspaceContext, prisma } = makeWorld(rows, objects);
    const real = workspaceContext.runInWorkspace.getMockImplementation()!;
    workspaceContext.runInWorkspace.mockImplementation(async (ws, uid, fn) => {
      if (ws === WS_A) throw new Error('db hiccup');
      return real(ws, uid, fn);
    });

    expect(await sweeper.sweep(NOW)).toEqual({ removed: 1, kept: 0 });
    expect(rows).toHaveLength(0);

    prisma.workspace.findMany.mockRejectedValueOnce(new Error('db down'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(sweeper.sweep(NOW)).resolves.toEqual({ removed: 0, kept: 0 });
  });
});
