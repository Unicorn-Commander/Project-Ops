import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { redactError } from '../common/logging/redact-error';
import { MinioService } from './minio.service';
import {
  PENDING_UPLOAD_GRACE_SECONDS,
  UPLOAD_URL_TTL_SECONDS,
  documentKeyPrefix,
  isIssuedKeyFor,
} from './document-keys';

/** Most PENDING rows handled per workspace in one run (the next run continues). */
const SWEEP_BATCH = 500;

export interface SweepResult {
  removed: number;
  kept: number;
}

/**
 * PO-UP-1: abandoned uploads. generatePresignedUploadUrl writes a PENDING row
 * and hands out a signed upload; when the client never confirms, the row and
 * any bytes it did upload stay forever. This job removes PENDING rows older
 * than the signed upload's lifetime (plus a grace period) together with their
 * objects.
 *
 * Per row, in ONE workspace transaction: delete the row only if it is still
 * PENDING (this takes the row, so a concurrent confirm cannot promote it), then
 * delete the object. If storage refuses, the transaction rolls back and the
 * row stays for the next run, so a row is never dropped while its object may
 * still exist. Only keys this server issued for that workspace are touched.
 */
@Injectable()
export class PendingUploadSweeper {
  private readonly logger = new Logger(PendingUploadSweeper.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly minio: MinioService,
    private readonly workspaceContext: WorkspaceContextService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async sweep(now: Date = new Date()): Promise<SweepResult> {
    const cutoff = new Date(
      now.getTime() - (UPLOAD_URL_TTL_SECONDS + PENDING_UPLOAD_GRACE_SECONDS) * 1000,
    );
    const total: SweepResult = { removed: 0, kept: 0 };

    let workspaces: { id: string }[];
    try {
      // Control-plane read (not RLS-scoped): every workspace, whatever its status.
      workspaces = await this.prisma.workspace.findMany({ select: { id: true } });
    } catch (error) {
      this.logger.error(`Pending upload sweep could not list workspaces: ${redactError(error)}`);
      return total;
    }

    for (const ws of workspaces) {
      try {
        const result = await this.sweepWorkspace(ws.id, cutoff);
        total.removed += result.removed;
        total.kept += result.kept;
      } catch (error) {
        this.logger.warn(`Pending upload sweep failed for ws=${ws.id}: ${redactError(error)}`);
      }
    }

    if (total.removed || total.kept) {
      this.logger.log(
        `Pending upload sweep: removed ${total.removed} abandoned upload(s), kept ${total.kept} for the next run`,
      );
    }
    return total;
  }

  private async sweepWorkspace(workspaceId: string, cutoff: Date): Promise<SweepResult> {
    // PO-156-G3: only fetch rows whose key is under this workspace's issued
    // prefix. A PENDING row with a foreign/legacy key (not the issued shape)
    // can never be deleted here, so leaving it in the query let 500+ such rows
    // fill SWEEP_BATCH every run and stall the sweep. The in-loop isIssuedKeyFor
    // check stays as defense in depth against an under-prefix-but-malformed key.
    const stale = await this.workspaceContext.runInWorkspace(workspaceId, null, (tx) =>
      tx.document.findMany({
        where: {
          workspaceId,
          status: 'PENDING',
          uploadedAt: { lt: cutoff },
          s3Key: { startsWith: documentKeyPrefix(workspaceId) },
        },
        select: { id: true, s3Key: true },
        orderBy: { uploadedAt: 'asc' },
        take: SWEEP_BATCH,
      }),
    );

    const result: SweepResult = { removed: 0, kept: 0 };
    for (const row of stale) {
      // Never delete an object outside this workspace's issued-key shape.
      if (!isIssuedKeyFor(row.s3Key, workspaceId)) {
        result.kept++;
        continue;
      }
      try {
        const removed = await this.workspaceContext.runInWorkspace(
          workspaceId,
          null,
          async (tx) => {
            const { count } = await tx.document.deleteMany({
              where: { id: row.id, workspaceId, status: 'PENDING', uploadedAt: { lt: cutoff } },
            });
            // Confirmed (or removed) since the read: not ours to delete.
            if (count === 0) return false;
            // Removing an object that was never uploaded succeeds; a storage
            // failure throws and rolls the row delete back.
            await this.minio.deleteObject(row.s3Key);
            return true;
          },
        );
        if (removed) result.removed++;
      } catch (error) {
        result.kept++;
        this.logger.warn(
          `Pending upload ${row.id} kept (ws=${workspaceId}): object delete failed: ${redactError(error)}`,
        );
      }
    }
    return result;
  }
}
