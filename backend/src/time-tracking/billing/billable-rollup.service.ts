import {
  Injectable,
  Inject,
  Logger,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  ConflictException,
  BadGatewayException,
  UnprocessableEntityException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, User, PaymentStatus } from '@prisma/client';
import { isEffectiveAdmin, isEffectiveManagerOrAdmin } from '../../common/workspace/effective-role';
import { Decimal } from '@prisma/client/runtime/library';
import { PrismaService, WorkspaceTxClient } from '../../prisma/prisma.service';
import { WorkspaceContextService } from '../../common/workspace/workspace-context.service';
import { AuditService } from '../../audit/audit.service';
import { BillableDraftAssembler, BillableSource } from './billable-draft.assembler';
import { InvoicePdfService } from './invoice-pdf.service';
import { buildInvoicePresentation, FixedFeeLine, selectFixedFeesForScope } from './fixed-fee';
import {
  ACCOUNTING_OPS_PORT,
  AccountingOpsPort,
  AoCallContext,
  AoCreateResult,
  AoInvoice,
  isAoInvoiceDenied,
  isAoInvoiceUnavailable,
} from './accounting-ops.port';
import { CreateBillableDraftDto, BillableGroupBy } from '../dto/create-billable-draft.dto';
import { buildExternalRef } from './external-ref.util';
import {
  CLAIM_PREFIX,
  CLAIMED_WHERE,
  aoIdFromClaimRef,
  claimBaseRef,
  claimRefWithAoId,
  isCompleteClaimRef,
  isClaimRef,
} from './claim-ref';
import { ObjectStorageNotConfiguredException } from '../../documents/object-storage.exception';
import { CONTACT_READ_SCALAR_SELECT } from '../../common/contacts/contact-read-select';
import { businessDateForInstant, dateOnlyToUtcDate } from '../../common/time/business-time';
import { moneyOrNull, parseAoMoney } from './ao-money';
import { SYNC_NEEDS_BEARER_MESSAGE } from './accounting-ops.port';

/** Thrown inside the mark-billed tx when fewer entries than claimed were updated. */
class ClaimLostError extends Error {
  constructor(readonly count: number) {
    super('billing claim lost');
  }
}

function mapPaymentStatus(aoStatus?: string | null): PaymentStatus {
  // PO-CDX30-B-R2-C2: defence in depth - a non-string status must never throw
  // inside settlement (the client already refuses a malformed 2xx as
  // ambiguous, so this maps to UNPAID only for a port that ignores the port).
  const status = (typeof aoStatus === 'string' ? aoStatus : '').toLowerCase();
  switch (status) {
    case 'paid':
      return PaymentStatus.PAID;
    case 'partial':
      return PaymentStatus.PARTIALLY_PAID;
    case 'overdue':
      return PaymentStatus.OVERDUE;
    case 'void':
      return PaymentStatus.CANCELLED;
    default:
      return PaymentStatus.UNPAID;
  }
}

/**
 * PO-MASSASSIGN MA4-1: the payment state of a newly mirrored invoice. The paid
 * amount comes from Accounting-Ops (total minus balance due, kept within
 * 0..total); without a balance only a PAID invoice counts as fully paid. The
 * previous invoice's due and received dates do not carry over.
 */
export function newInvoicePayment(
  invoiceTotal: unknown,
  balanceDue: unknown,
  paymentStatus: PaymentStatus,
  businessDate: Date,
) {
  const total = parseAoMoney(invoiceTotal);
  const balance = parseAoMoney(balanceDue);
  let amountPaid = new Decimal(0);
  if (total !== null && balance !== null) {
    amountPaid = Decimal.min(total, Decimal.max(0, new Decimal(total).minus(balance)));
  } else if (total !== null && paymentStatus === PaymentStatus.PAID) {
    amountPaid = new Decimal(total);
  }
  return {
    amountPaid,
    paymentDueDate: null,
    paymentReceivedDate: paymentStatus === PaymentStatus.PAID ? businessDate : null,
  };
}

/** PO-CDX30-B-R2-C5: money equality against the priced snapshot (2 dp, like fixed-fee money()). */
function sameMoney(db: unknown, priced: Decimal): boolean {
  try {
    return new Decimal(String(db)).toDecimalPlaces(2).equals(priced);
  } catch {
    return false;
  }
}

@Injectable()
export class BillableRollupService {
  private readonly logger = new Logger(BillableRollupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    private readonly config: ConfigService,
    private readonly assembler: BillableDraftAssembler,
    private readonly pdf: InvoicePdfService,
    @Inject(ACCOUNTING_OPS_PORT) private readonly ao: AccountingOpsPort,
    private readonly workspaceContext: WorkspaceContextService,
  ) {}

  async createBillableDraft(
    workspaceId: string,
    user: User,
    dto: CreateBillableDraftDto,
    ctx: AoCallContext,
  ) {
    if (!isEffectiveManagerOrAdmin(user)) {
      throw new ForbiddenException('Only MANAGER or ADMIN can create a billable draft');
    }
    if (!dto.projectId && !dto.clientId) {
      throw new BadRequestException('Provide projectId or clientId');
    }

    // Read phase: time entries + uninvoiced flat fees + the customer, in ONE
    // short workspace tx. Close it before PDF / Accounting-Ops I/O. The
    // write-back opens a second tx, and only after a successful issue.
    const { entries, customer, fees, feeProjects } = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const rows = await this.gatherEntries(tx, workspaceId, dto);
        const gathered = await this.gatherFixedFees(tx, workspaceId, dto);
        const cust = await this.resolveCustomer(tx, workspaceId, dto, rows, gathered.projects);
        return {
          entries: rows,
          customer: cust,
          fees: gathered.selection,
          feeProjects: gathered.projects,
        };
      },
      workspaceId,
    );

    const excluded = new Set(fees.excludedTaskIds);
    const hourlyEntries = entries.filter((e) => !e.taskId || !excluded.has(e.taskId));
    const priced = hourlyEntries.filter(
      (e) => e.billableAmount !== null && e.billRateApplied !== null,
    );
    const unpricedCount = hourlyEntries.length - priced.length;

    const timeSources: BillableSource[] = priced.map((e) => ({
      id: e.id,
      date: e.startedAt,
      description: e.description || e.task?.title || 'Work',
      quantityHours: new Decimal(e.roundingAppliedSeconds ?? e.durationSeconds ?? 0).div(3600),
      unitRate: new Decimal(e.billRateApplied as Prisma.Decimal),
      amount: new Decimal(e.billableAmount as Prisma.Decimal),
      currency: e.currency,
      taskId: e.taskId,
      taskTitle: e.task?.title ?? null,
      role: e.user?.role ?? null,
      userId: e.userId,
    }));
    const fixedSources: BillableSource[] = fees.lines.map((line) => ({
      id: line.sourceId,
      date: new Date(),
      description: line.title,
      quantityHours: new Decimal(1),
      unitRate: line.amount,
      amount: line.amount,
      currency: 'USD',
      taskId: line.taskId,
      taskTitle: line.title,
    }));

    if (timeSources.length === 0 && fixedSources.length === 0) {
      if (entries.length > 0 && hourlyEntries.length === 0) {
        throw new BadRequestException(
          'The matching time sits on flat-fee tasks, and no uninvoiced flat fee remains',
        );
      }
      if (hourlyEntries.length > 0) {
        throw new BadRequestException(
          'Matching entries have no resolved bill rate; set a BillingRate or project default rate first',
        );
      }
      throw new BadRequestException(
        'No approved, billable, unbilled time and no uninvoiced flat fee match this scope',
      );
    }

    const sources = [...timeSources, ...fixedSources];
    const draft = this.assembler.assemble(sources, dto.groupBy ?? BillableGroupBy.TASK);
    const externalRef = buildExternalRef(
      workspaceId,
      { projectId: dto.projectId, clientId: dto.clientId },
      draft.sourceIds,
    );
    const projectIds = Array.from(
      new Set<string>([...priced.map((e) => e.projectId), ...fees.lines.map((l) => l.projectId)]),
    );
    const singleProject =
      projectIds.length === 1
        ? (priced[0]?.project ?? feeProjects.find((p) => p.id === projectIds[0]) ?? null)
        : null;

    const periodLabel =
      dto.periodStart || dto.periodEnd
        ? `${dto.periodStart?.slice(0, 10) ?? '…'} → ${dto.periodEnd?.slice(0, 10) ?? '…'}`
        : 'All approved, unbilled';

    // Always produce a preview so there's an artifact regardless of the AO
    // call — UNLESS this deployment has no object storage at all, in which
    // case the preview cannot be stored: answer a plain 503 with the stable
    // code (PO-SEAT-3) instead of a generic 500.
    let previewUrl: string;
    try {
      ({ previewUrl } = await this.pdf.renderAndStore(workspaceId, draft, {
        fromName: this.config.get<string>('INVOICE_FROM_NAME', 'Project Ops'),
        customerName: customer.name,
        customerEmail: customer.email,
        projectLabel: singleProject
          ? `${singleProject.projectNumber} — ${singleProject.title}`
          : `${projectIds.length} projects`,
        periodLabel,
        externalRef,
      }));
    } catch (error) {
      if (error instanceof ObjectStorageNotConfiguredException) {
        this.logger.warn(
          `create_billable_draft: user=${user.email} refused: object storage not configured`,
        );
        throw new ObjectStorageNotConfiguredException();
      }
      throw error;
    }

    const fixedOnly = timeSources.length === 0 && fixedSources.length > 0;
    const netTerms = fixedOnly
      ? 0
      : Number(this.config.get<string>('INVOICE_NET_TERMS', '30')) || 30;
    const presentation = buildInvoicePresentation(fees.lines, timeSources.length);
    const suiteCustomerId = this.oneSuiteId(feeProjects.map((p) => p.customerOpsCustomerId));
    const suiteContactId = this.oneSuiteId(feeProjects.map((p) => p.contactOpsContactId));
    const aoCustomer = {
      ...customer,
      ...(suiteContactId ? { contactId: suiteContactId } : {}),
    };
    const feeNote =
      fees.lines.length === 0
        ? ''
        : `${fees.lines.length} flat fee${fees.lines.length === 1 ? '' : 's'}`;
    const timeNote =
      priced.length === 0 ? '' : `${priced.length} time entr${priced.length === 1 ? 'y' : 'ies'}`;
    const notes = `Generated from Project-Ops — ${[feeNote, timeNote].filter(Boolean).join(' and ')}.`;

    // PO-RACE-1: claim the exact entries to invoice BEFORE the AO call. The
    // claim is billed=true + invoiceRef=<claim token> (no pending column exists
    // and the schema is frozen in this batch); it is reverted on a definite
    // failure and replaced by the AO invoice id on success.
    // PO-CDX30-B1: the flat-fee rows are claimed in the SAME step and the same
    // conditional way, into the columns that already record their invoicing
    // (Task.invoicedAt + Task.invoiceExternalRef, Project.flatFeeInvoicedAt),
    // so two concurrent rollups can never bill the same flat fee twice.
    const claimToken = `${CLAIM_PREFIX}${randomUUID()}`;
    const claimStamp = new Date();
    const claimIds = priced.map((e) => e.id);
    const claimTaskIds = fees.lines
      .filter((line) => line.kind === 'fixed_task' && line.taskId)
      .map((line) => line.taskId as string);
    const claimProjectIds = fees.lines
      .filter((line) => line.kind === 'fixed_project')
      .map((line) => line.projectId);
    let claimed = false;
    if (this.ao.isLive() && claimIds.length + claimTaskIds.length + claimProjectIds.length > 0) {
      await this.claimEntries(user, workspaceId, claimIds, claimToken, fees.lines, claimStamp);
      claimed = true;
    }
    try {
      let aoResult: AoCreateResult | null = null;
      if (this.ao.isLive()) {
        aoResult = await this.ao.createInvoiceFromDraft(
          {
            externalRef,
            currency: draft.currency,
            customer: aoCustomer,
            lineItems: draft.lineItems.map((li) => ({
              description: li.description,
              quantity: li.quantity,
              unitPrice: li.unitPrice,
              amount: li.amount,
              sourceRef: this.lineSourceRef(li.sourceRefs),
            })),
            netTerms,
            poNumber: singleProject?.projectNumber ?? null,
            notes,
            autoSend: false,
            postJournal: false,
            customerOpsCustomerId: suiteCustomerId,
            presentation,
          },
          ctx,
        );
      }

      if (aoResult && !aoResult.ok && aoResult.reason === 'INVALID_RESPONSE') {
        // PO-SILENT-2: the AO invoice may exist. Keep the entries claimed.
        claimed = false;
        this.throwAmbiguous();
      }

      const wantIssue = dto.issue === true || dto.autoSend === true;
      const preview = {
        previewUrl,
        draft: this.draftView(draft),
        unpricedCount,
        externalRef,
      };

      if (wantIssue && aoResult?.ok) {
        let invoice = aoResult.invoice;
        if (!this.alreadyPosted(invoice)) {
          const issued = await this.ao.issueInvoice(invoice.id, ctx);
          if (!issued.ok) {
            if (issued.reason === 'INVALID_RESPONSE') {
              claimed = false; // the AO invoice may exist: stay claimed
              // F4: the create succeeded, so the AO id is known; keep it with the claim.
              await this.recordAoIdOnClaim(
                user,
                workspaceId,
                claimToken,
                invoice.id,
                claimTaskIds,
                claimStamp,
              );
              this.throwAmbiguous();
            }
            await this.auditDraft(
              user,
              workspaceId,
              singleProject?.id,
              'DRAFT',
              issued.reason,
              externalRef,
            );
            // PO-FIRST-SEEN-BATCH-1: the raw AO diagnostic stays in the server
            // log; the client only sees the plain reason copy.
            this.logger.warn(
              `issue_invoice failed: user=${user.email} reason=${issued.reason} message=${issued.message}`,
            );
            return {
              status: 'DRAFT',
              invoice,
              reason: issued.reason,
              message: issued.message,
              ...preview,
            };
          }
          invoice = issued.invoice;
        }
        claimed = false; // the AO invoice exists: the claim now belongs to it
        await this.markBilledAndMirror(
          user,
          workspaceId,
          priced.map((e) => e.id),
          fees.lines,
          projectIds,
          singleProject ? singleProject.id : null,
          { ok: true, invoice },
          draft.total,
          claimToken,
          claimStamp,
        );
        await this.audit.log({
          workspaceId,
          userId: user.id,
          projectId: singleProject?.id,
          action: 'EXPORT',
          resource: 'TimeEntry',
          details: {
            action: 'issue_invoice',
            result: 'INVOICED',
            invoiceId: invoice.id,
            externalRef,
            entryCount: draft.sourceIds.length,
          },
        });
        this.events.emit('billing.invoiced', { workspaceId, projectIds, invoice });
        this.logger.log(
          `issue_invoice: user=${user.email} INVOICED invoice=${invoice.id} sources=${draft.sourceIds.length}`,
        );
        return { status: 'INVOICED', invoice, ...preview };
      }

      if (!wantIssue && aoResult?.ok) {
        await this.auditDraft(
          user,
          workspaceId,
          singleProject?.id,
          'DRAFT',
          'preview',
          externalRef,
        );
        this.logger.log(
          `create_billable_draft: user=${user.email} DRAFT invoice=${aoResult.invoice.id}`,
        );
        return { status: 'DRAFT', invoice: aoResult.invoice, ...preview };
      }

      const reason = aoResult && !aoResult.ok ? aoResult.reason : 'DISABLED';
      const message =
        aoResult && !aoResult.ok
          ? aoResult.message
          : 'Live Accounting-Ops invoicing is off. Connect Accounting-Ops to invoice.';
      await this.auditDraft(
        user,
        workspaceId,
        singleProject?.id,
        'DRAFT_ONLY',
        reason,
        externalRef,
      );
      // PO-FIRST-SEEN-BATCH-1: the raw AO diagnostic stays in the server log;
      // the client only sees the plain reason copy.
      this.logger.log(
        `create_billable_draft: user=${user.email} DRAFT_ONLY reason=${reason} message=${message}`,
      );
      return {
        status: 'DRAFT_ONLY',
        reason,
        message,
        connectAccountingOps: true,
        ...preview,
      };
    } finally {
      if (claimed)
        await this.releaseClaim(
          workspaceId,
          user,
          claimToken,
          claimTaskIds,
          claimProjectIds,
          claimStamp,
        );
    }
  }

  /**
   * Pull invoice status from AO for billed entries and mirror onto the Project
   * billing fields. AO has no webhooks, so this is poll-driven. Requires a
   * bearer (service token in the poller, or the user's token on demand); a
   * call without one is a 401 (PO-MSD2-3), never a silent synced:0.
   *
   * SUITE TENANCY (§6): the DB reads/writes are workspace-scoped and MUST run on
   * a workspace RLS tx — under live RLS a cross-workspace scan is illegal. Pass
   * `scope`:
   *   - `{ workspaceId, user }` (on-demand REST/MCP) → wrapped in runForUser,
   *   - `{ workspaceId }` (poller, no request user) → wrapped in withWorkspace.
   * When `scope` is omitted there is no workspace to fence the query to, so it is
   * a safe no-op (returns synced:0). Network I/O (AO getInvoice) is done between
   * short reads/writes, never holding a tx open across the HTTP call.
   *
   * NOTE: `bearerToken` stays the FIRST positional arg; both the REST route and
   * the MCP `sync_invoice_status` tool now pass `{ workspaceId, user }` as scope.
   */
  async syncInvoiceStatuses(
    bearerToken: string | null | undefined,
    scope?: { workspaceId: string; user?: User },
    limit = 100,
  ): Promise<{ synced: number; failed?: number; denied?: { status: number } }> {
    // PO-MSD2-3: no bearer means AO was never asked; that is an error for the
    // caller, not "synced 0". The poller always passes its service token.
    if (!bearerToken) throw new UnauthorizedException(SYNC_NEEDS_BEARER_MESSAGE);
    if (!scope?.workspaceId) {
      // No workspace context → can't fence the query under RLS; do nothing.
      this.logger.debug('syncInvoiceStatuses skipped: no workspace scope provided');
      return { synced: 0 };
    }
    const businessDate = dateOnlyToUtcDate(businessDateForInstant(new Date()));

    // Read the distinct billed invoice refs for THIS workspace in one short tx.
    const refs = await this.runScopedSync(scope, (tx) =>
      tx.timeEntry.findMany({
        where: {
          workspaceId: scope.workspaceId,
          billed: true,
          invoiceRef: { not: null },
          NOT: { invoiceRef: { startsWith: CLAIM_PREFIX } }, // never ask AO about a claim token
        },
        distinct: ['invoiceRef'],
        select: { invoiceRef: true },
        take: limit,
      }),
    );

    let synced = 0;
    let failed = 0;
    for (const r of refs) {
      const invoiceId = r.invoiceRef as string;
      if (isClaimRef(invoiceId)) continue; // defence in depth: a claim is not an AO id
      // Network call OUTSIDE any tx.
      const inv = await this.ao.getInvoice(invoiceId, { bearerToken });
      if (isAoInvoiceDenied(inv)) {
        // PO-SILENT-3: every other call would be refused too, so stop and tell the
        // caller. The poller logs ONE ERROR per run; REST/MCP callers get an error.
        return { synced, failed, denied: { status: inv.status } };
      }
      if (!inv || isAoInvoiceUnavailable(inv)) continue;

      // PO-MSD2-2: every amount AO sends must parse. A present but unparseable
      // total or balance skips THIS invoice's mirror (never NaN, never 0),
      // counts it as failed and is logged with the invoice id only.
      if (!moneyOrNull(inv.total) || !moneyOrNull(inv.balanceDue)) {
        failed += 1;
        this.logger.warn(
          `syncInvoiceStatuses: invoice ${invoiceId} has an unparseable amount; mirror not updated ws=${scope.workspaceId}`,
        );
        continue;
      }
      // PO-MSD2-FOLLOWUP-1: amountPaid comes from the parseAoMoney results, not
      // from inv.total again: AO may send a finite number, where .trim() throws.
      const total = parseAoMoney(inv.total);
      const balanceDue = parseAoMoney(inv.balanceDue);
      const amountPaid =
        total !== null && balanceDue !== null
          ? Decimal.max(0, new Decimal(total).minus(new Decimal(balanceDue)))
          : undefined;
      const paymentStatus = mapPaymentStatus(inv.status);

      // Read affected projects + mirror onto them in one short workspace tx.
      const projects = await this.runScopedSync(scope, async (tx) => {
        const ps = await tx.timeEntry.findMany({
          where: { workspaceId: scope.workspaceId, invoiceRef: invoiceId },
          distinct: ['projectId'],
          select: { projectId: true },
        });
        for (const p of ps) {
          await tx.project.update({
            where: { id: p.projectId },
            data: {
              paymentStatus,
              ...(amountPaid !== undefined ? { amountPaid } : {}),
              ...(paymentStatus === PaymentStatus.PAID
                ? { paymentReceivedDate: businessDate }
                : {}),
            },
          });
        }
        return ps;
      });

      for (const p of projects) {
        this.events.emit('project.status-changed', { projectId: p.projectId, paymentStatus });
      }
      synced += 1;
    }
    if (synced)
      this.logger.log(
        `syncInvoiceStatuses: updated ${synced} invoice mirror(s) ws=${scope.workspaceId}`,
      );
    return { synced, failed };
  }

  /**
   * Run `fn` inside the right workspace RLS tx for a sync call: runForUser when a
   * request user is present (re-authorizes membership), else withWorkspace for
   * the system poller. Kept private so the sync loop can open several short txns
   * around the AO network I/O instead of one long-held transaction.
   */
  private runScopedSync<T>(
    scope: { workspaceId: string; user?: User },
    fn: (tx: WorkspaceTxClient) => Promise<T>,
  ): Promise<T> {
    if (scope.user) {
      return this.workspaceContext.runForUser(scope.user, fn, scope.workspaceId);
    }
    return this.prisma.withWorkspace(scope.workspaceId, '', fn);
  }

  /** Claims older than this are treated as stuck (a live request finishes in seconds). */
  static readonly STUCK_CLAIM_MS = 15 * 60 * 1000;

  /** ADMIN only: claims older than 15 minutes, grouped by claim token. */
  async listStuckClaims(workspaceId: string, user: User) {
    this.assertAdmin(user);
    const cutoff = new Date(Date.now() - BillableRollupService.STUCK_CLAIM_MS);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const entryRows = await tx.timeEntry.findMany({
          where: { workspaceId, AND: [CLAIMED_WHERE], updatedAt: { lt: cutoff } },
          select: { id: true, projectId: true, invoiceRef: true, updatedAt: true },
          orderBy: { updatedAt: 'asc' },
        });
        // PO-CDX30-B-R2-K1: claimed task fees carry the token in
        // invoiceExternalRef (plain or with the recorded AO id).
        const taskRows = await tx.task.findMany({
          where: {
            workspaceId,
            invoiceExternalRef: { startsWith: CLAIM_PREFIX },
            invoicedAt: { lt: cutoff },
          },
          select: { id: true, projectId: true, invoiceExternalRef: true, invoicedAt: true },
          orderBy: { invoicedAt: 'asc' },
        });
        const byClaim = new Map<string, any>();
        const group = (ref: string, since: Date) => {
          const g = byClaim.get(ref) ?? {
            claimRef: ref,
            knownAoInvoiceId: aoIdFromClaimRef(ref),
            claimedSince: since,
            entryIds: [] as string[],
            taskFeeIds: [] as string[],
            projectFeeIds: [] as string[],
          };
          if (since && since < g.claimedSince) g.claimedSince = since;
          const ao = aoIdFromClaimRef(ref);
          if (ao) g.knownAoInvoiceId = ao;
          byClaim.set(ref, g);
          return g;
        };
        for (const r of entryRows) group(r.invoiceRef as string, r.updatedAt).entryIds.push(r.id);
        for (const r of taskRows)
          group(r.invoiceExternalRef as string, r.invoicedAt as Date).taskFeeIds.push(r.id);
        // PO-CDX30-B-R2-K1: project fees carry only a timestamp, so the claim
        // audit row written at claim time is what makes them - and claims
        // holding NO time entries at all - listable.
        // PO-CDX30-B-R3-K1-R3: drive the audit scan from what can STILL be
        // stuck instead of the oldest 200 billing_claim rows (settled ones
        // included, which after 200 claims hid every newer stuck claim):
        // projects still stamped older than the cutoff, then the claim rows
        // whose details.claimStamp is one of those stamps, then ONE project
        // query for the whole lot. No cap can drop a newer stuck claim.
        const stampedProjects = await tx.project.findMany({
          where: { workspaceId, flatFeeInvoicedAt: { not: null, lt: cutoff } },
          select: { id: true, flatFeeInvoicedAt: true },
        });
        const stampHolders = new Map<string, string[]>();
        for (const p of stampedProjects) {
          if (!p.flatFeeInvoicedAt) continue;
          const s = new Date(p.flatFeeInvoicedAt).toISOString();
          const ids = stampHolders.get(s) ?? [];
          ids.push(p.id);
          stampHolders.set(s, ids);
        }
        const stamps = Array.from(stampHolders.keys());
        if (stamps.length) {
          const claimRows = await tx.auditLog.findMany({
            where: {
              workspaceId,
              action: 'EXPORT',
              resource: 'TimeEntry',
              timestamp: { lt: cutoff },
              OR: stamps.map((s) => ({ details: { path: ['claimStamp'], equals: s } })),
            },
            select: { details: true, timestamp: true },
          });
          type ClaimAudit = {
            action?: string;
            claimRef?: string;
            taskFeeIds?: string[];
            projectFeeIds?: string[];
            claimStamp?: string;
            aoInvoiceId?: string;
          };
          const parsed = claimRows
            .map((c) => ({ at: c.timestamp, d: (c.details ?? {}) as ClaimAudit }))
            .filter((x) => typeof x.d.claimRef === 'string' && isCompleteClaimRef(x.d.claimRef));
          for (const { at, d } of parsed) {
            if (d.action !== 'billing_claim') continue;
            const holders = stampHolders.get(typeof d.claimStamp === 'string' ? d.claimStamp : '');
            const projectFeeIds = Array.isArray(d.projectFeeIds) ? d.projectFeeIds : [];
            if (!holders || !projectFeeIds.some((id) => holders.includes(id))) {
              continue; // settled or released meanwhile
            }
            const base = claimBaseRef(d.claimRef as string);
            const existingKey = Array.from(byClaim.keys()).find((k) => claimBaseRef(k) === base);
            const g = group(existingKey ?? (d.claimRef as string), at);
            for (const id of projectFeeIds) {
              if (!g.projectFeeIds.includes(id)) g.projectFeeIds.push(id);
            }
            for (const id of Array.isArray(d.taskFeeIds) ? d.taskFeeIds : []) {
              if (!g.taskFeeIds.includes(id)) g.taskFeeIds.push(id);
            }
          }
          // PO-CDX30-B-R3-C3: a settlement that failed after AO answered
          // recorded the invoice id in its own audit row; surface it so the
          // operator can attach it (fee-only claims carry it nowhere else).
          for (const { d } of parsed) {
            if (d.action !== 'billing_claim_ao_id') continue;
            if (typeof d.aoInvoiceId !== 'string' || !d.aoInvoiceId) continue;
            const base = claimBaseRef(d.claimRef as string);
            const key = Array.from(byClaim.keys()).find((k) => claimBaseRef(k) === base);
            if (!key) continue;
            byClaim.get(key).knownAoInvoiceId = d.aoInvoiceId;
          }
        }
        return { claims: Array.from(byClaim.values()) };
      },
      workspaceId,
    );
  }

  /**
   * PO-CDX30-B-R2-K1: the claim audit row written at claim time, if any:
   * the fee ids and the claim stamp reconcile needs to release/attach the
   * project fees (which carry no token column of their own).
   */
  private async findClaimRecord(
    tx: WorkspaceTxClient,
    workspaceId: string,
    baseRef: string,
    cutoff: Date,
  ): Promise<{
    entryIds: string[];
    taskFeeIds: string[];
    projectFeeIds: string[];
    claimStamp: Date | null;
  } | null> {
    const rows = await tx.auditLog.findMany({
      where: {
        workspaceId,
        action: 'EXPORT',
        resource: 'TimeEntry',
        timestamp: { lt: cutoff },
        AND: [
          { details: { path: ['action'], equals: 'billing_claim' } },
          { details: { path: ['claimRef'], equals: baseRef } },
        ],
      },
      select: { details: true },
      take: 1,
    });
    const d = (rows[0]?.details ?? null) as {
      claimRef?: string;
      entryIds?: string[];
      taskFeeIds?: string[];
      projectFeeIds?: string[];
      claimStamp?: string;
    } | null;
    if (!d || d.claimRef !== baseRef) return null;
    return {
      entryIds: Array.isArray(d.entryIds) ? d.entryIds : [],
      taskFeeIds: Array.isArray(d.taskFeeIds) ? d.taskFeeIds : [],
      projectFeeIds: Array.isArray(d.projectFeeIds) ? d.projectFeeIds : [],
      claimStamp: typeof d.claimStamp === 'string' ? new Date(d.claimStamp) : null,
    };
  }

  /**
   * ADMIN only: settle a stuck claim. `release` puts the entries back to unbilled;
   * `attach` links the verified AO invoice (entries become invoiced and the project
   * mirror is stamped exactly like a normal invoice). Only claims older than 15
   * minutes in THIS workspace are touched. Audit-logged; matching 0 entries is a 409.
   */
  async resolveStuckClaim(
    workspaceId: string,
    user: User,
    input: { claimRef: string; action: 'release' | 'attach'; aoInvoiceId?: string },
    ctx: AoCallContext = {},
  ) {
    this.assertAdmin(user);
    // Older entry-only reservations can have a hyphenated non-UUID token.
    // Reconcile them only by exact entry ref; they have no fee audit record.
    const legacyEntryRef =
      !isCompleteClaimRef(input.claimRef) &&
      /^claim:[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(input.claimRef);
    if (!isCompleteClaimRef(input.claimRef) && !legacyEntryRef)
      throw new BadRequestException('claimRef is not a claim token');
    if (input.action !== 'release' && input.action !== 'attach') {
      throw new BadRequestException('action must be release or attach');
    }
    const base = claimBaseRef(input.claimRef);
    const cutoff = new Date(Date.now() - BillableRollupService.STUCK_CLAIM_MS);
    const stuckWhere: Prisma.TimeEntryWhereInput = {
      workspaceId,
      billed: true,
      OR: [{ invoiceRef: base }, { invoiceRef: { startsWith: `${base}:ao:` } }],
      updatedAt: { lt: cutoff },
    };
    const noMatch = () =>
      new ConflictException('No stuck claim matches (already settled, too recent, or not found)');
    if (legacyEntryRef && input.action === 'attach') throw noMatch();
    let count: number;
    let aoId: string | null = null;

    if (input.action === 'release') {
      const partial = () =>
        new ConflictException(
          'This claim is being settled by another request; nothing was released.',
        );
      count = await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          if (legacyEntryRef) {
            const rows = await tx.timeEntry.findMany({
              where: {
                workspaceId,
                billed: true,
                invoiceRef: input.claimRef,
                updatedAt: { lt: cutoff },
              },
              select: { id: true, invoiceRef: true, updatedAt: true },
            });
            if (!rows.length) throw noMatch();
            for (const row of rows) {
              const released = (
                await tx.timeEntry.updateMany({
                  where: {
                    workspaceId,
                    id: row.id,
                    billed: true,
                    invoiceRef: row.invoiceRef,
                    updatedAt: row.updatedAt,
                  },
                  data: { billed: false, invoiceRef: null },
                })
              ).count;
              if (released !== 1) throw partial();
            }
            return rows.length;
          }
          const rec = await this.findClaimRecord(tx, workspaceId, base, cutoff);
          if (!rec) throw noMatch();
          // PO-CDX30-B-R2-K1: the claim's task fees (token in
          // invoiceExternalRef, plain or carrying the recorded AO id) and its
          // project fees (ids + stamp from the claim audit row) are released
          // too, so a fees-only claim is resolvable and nothing stays
          // reserved behind a released invoice.
          // PO-CDX30-B-R3-K1-R4: every part releases on the SAME rule (the
          // base claim ref, with or without a recorded AO id), and a part
          // that cannot be freed fails the whole release (tx rollback), so a
          // divergent claim is freed all or nothing.
          let tasks = 0;
          if (rec.taskFeeIds.length) {
            tasks = (
              await tx.task.updateMany({
                where: {
                  workspaceId,
                  id: { in: rec.taskFeeIds },
                  OR: [
                    { invoiceExternalRef: base },
                    { invoiceExternalRef: { startsWith: `${base}:ao:` } },
                  ],
                  invoicedAt: { lt: cutoff },
                },
                data: { invoicedAt: null, invoiceExternalRef: null },
              })
            ).count;
            if (tasks !== rec.taskFeeIds.length) throw partial();
          }
          const held = rec.entryIds.length
            ? await tx.timeEntry.findMany({
                where: {
                  workspaceId,
                  id: { in: rec.entryIds },
                  billed: true,
                  updatedAt: { lt: cutoff },
                  OR: [{ invoiceRef: base }, { invoiceRef: { startsWith: `${base}:ao:` } }],
                },
                select: { id: true, invoiceRef: true, updatedAt: true },
              })
            : [];
          const rows = held.filter(
            (r) =>
              isCompleteClaimRef(r.invoiceRef) && claimBaseRef(r.invoiceRef as string) === base,
          );
          if (rows.length !== rec.entryIds.length) throw partial();
          let entries = 0;
          for (const row of rows) {
            const released = (
              await tx.timeEntry.updateMany({
                where: {
                  workspaceId,
                  id: row.id,
                  billed: true,
                  invoiceRef: row.invoiceRef,
                  updatedAt: row.updatedAt,
                },
                data: { billed: false, invoiceRef: null },
              })
            ).count;
            if (released !== 1) throw partial();
            entries += released;
          }
          let projects = 0;
          if (rec.projectFeeIds.length && !rec.claimStamp) throw partial();
          if (rec.projectFeeIds.length && rec.claimStamp) {
            projects = (
              await tx.project.updateMany({
                where: {
                  workspaceId,
                  id: { in: rec.projectFeeIds },
                  flatFeeInvoicedAt: rec.claimStamp,
                },
                data: { flatFeeInvoicedAt: null },
              })
            ).count;
            if (projects !== rec.projectFeeIds.length) throw partial();
          }
          return entries + tasks + projects;
        },
        workspaceId,
      );
      if (count === 0) throw noMatch();
    } else {
      const { rows, taskFeeRows, feeRecord } = await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          const feeRecord = await this.findClaimRecord(tx, workspaceId, base, cutoff);
          if (!feeRecord) throw noMatch();
          const rows = await tx.timeEntry.findMany({
            where: stuckWhere,
            select: { id: true, projectId: true, invoiceRef: true, updatedAt: true },
          });
          const taskFeeRows = await tx.task.findMany({
            where: {
              workspaceId,
              id: { in: feeRecord.taskFeeIds },
              OR: [
                { invoiceExternalRef: base },
                { invoiceExternalRef: { startsWith: `${base}:ao:` } },
              ],
              invoicedAt: { lt: cutoff },
            },
            select: { id: true, projectId: true, invoiceExternalRef: true, invoicedAt: true },
          });
          const valid = (ref: string | null) =>
            isCompleteClaimRef(ref) && claimBaseRef(ref as string) === base;
          if (
            rows.length !== feeRecord.entryIds.length ||
            taskFeeRows.length !== feeRecord.taskFeeIds.length ||
            rows.some((r) => !feeRecord.entryIds.includes(r.id) || !valid(r.invoiceRef)) ||
            taskFeeRows.some(
              (r) => !feeRecord.taskFeeIds.includes(r.id) || !valid(r.invoiceExternalRef),
            )
          ) {
            throw new ConflictException('This claim changed; nothing was attached.');
          }
          return { rows, taskFeeRows, feeRecord };
        },
        workspaceId,
      );
      // PO-CDX30-B-R2-K1: a claim holding only fees (no time entries) is
      // attachable too; project fees need the claim stamp to be attachable.
      const projectFeeIds = feeRecord?.claimStamp ? feeRecord.projectFeeIds : [];
      if (rows.length === 0 && taskFeeRows.length === 0 && projectFeeIds.length === 0) {
        throw noMatch();
      }
      const known = aoIdFromClaimRef(input.claimRef);
      const given = input.aoInvoiceId?.trim() || null;
      if (given && isClaimRef(given)) {
        throw new BadRequestException('attach needs the Accounting-Ops invoice id');
      }
      if (known && given && given !== known) {
        throw new BadRequestException(
          'This claim already records its Accounting-Ops invoice id; a different one is refused',
        );
      }
      aoId = known ?? given;
      if (!aoId) throw new BadRequestException('attach needs the Accounting-Ops invoice id');

      const reused = await this.workspaceContext.runForUser(
        user,
        (tx) =>
          tx.timeEntry.findFirst({
            where: {
              workspaceId,
              invoiceRef: aoId,
              NOT: { invoiceRef: { startsWith: CLAIM_PREFIX } },
            },
            select: { id: true },
          }),
        workspaceId,
      );
      if (reused) {
        throw new ConflictException('That invoice id is already attached to other time entries');
      }
      const invoice = await this.ao.getInvoice(aoId, ctx);
      if (isAoInvoiceUnavailable(invoice)) {
        throw new BadGatewayException('Accounting-Ops unreachable, try again');
      }
      if (!invoice) throw new NotFoundException('Accounting-Ops has no such invoice');
      if (isAoInvoiceDenied(invoice)) {
        throw new BadGatewayException(
          `Accounting-Ops refused the token (${invoice.status}); cannot verify the invoice`,
        );
      }
      // P2-1: all PO workspaces share one AO workspace, so the external ref must
      // carry THIS workspace id. Missing source or ref = unverifiable = refused.
      const source = (invoice.raw as any)?.external_source;
      if (
        invoice.id !== aoId ||
        source !== 'project-ops' ||
        !invoice.externalRef ||
        !invoice.externalRef.startsWith(`po:${workspaceId}:`)
      ) {
        throw new BadRequestException(
          'That invoice cannot be verified as a Project-Ops invoice of this workspace',
        );
      }
      // PO-MSD2-1: the mirror stamps the AO total as the project's billing
      // amount (the client portal shows it). A missing or unparseable total is
      // refused BEFORE any write; it never becomes $0.
      const attachTotal = parseAoMoney(invoice.total);
      if (attachTotal === null) {
        throw new UnprocessableEntityException(
          `Accounting-Ops invoice ${aoId} has no usable total; nothing was attached`,
        );
      }
      // PO-CDX30-B-R2-K1: attach the claim's task fees and project fees with
      // the same conditional stamps a normal settlement uses.
      const feeLines: FixedFeeLine[] = [
        ...taskFeeRows.map((r) => ({
          kind: 'fixed_task' as const,
          sourceId: `fixed-task:${r.id}`,
          taskId: r.id,
          projectId: r.projectId,
          title: '',
          amount: new Decimal(0),
          deliverables: [],
        })),
        ...projectFeeIds.map((id) => ({
          kind: 'fixed_project' as const,
          sourceId: `fixed-project:${id}`,
          taskId: null,
          projectId: id,
          title: '',
          amount: new Decimal(0),
          deliverables: [],
        })),
      ];
      const projectIds = Array.from(
        new Set([
          ...rows.map((r) => r.projectId).filter(Boolean),
          ...taskFeeRows.map((r) => r.projectId).filter(Boolean),
          ...projectFeeIds,
        ]),
      ) as string[];
      await this.markBilledAndMirror(
        user,
        workspaceId,
        rows.map((r) => r.id),
        feeLines,
        projectIds,
        projectIds.length === 1 ? projectIds[0] : null,
        { ok: true, invoice },
        invoice.total as string,
        input.claimRef,
        feeRecord?.claimStamp ?? null,
        {
          entries: rows.map((r) => ({
            id: r.id,
            ref: r.invoiceRef as string,
            updatedAt: r.updatedAt,
          })),
          tasks: taskFeeRows.map((r) => ({
            id: r.id,
            ref: r.invoiceExternalRef as string,
            invoicedAt: r.invoicedAt as Date,
          })),
        },
      );
      count = rows.length + taskFeeRows.length + projectFeeIds.length;
    }
    await this.audit.log({
      workspaceId,
      userId: user.id,
      action: 'UPDATE',
      resource: 'TimeEntry',
      details: {
        action: 'reconcile_billing_claim',
        result: input.action,
        claimRef: input.claimRef,
        aoInvoiceId: aoId,
        entryCount: count,
      },
    });
    return { action: input.action, entryCount: count };
  }

  private assertAdmin(user: User) {
    if (!isEffectiveAdmin(user)) {
      throw new ForbiddenException('Only ADMIN can reconcile billing claims');
    }
  }

  /** F4: keep the known AO invoice id with a claim that stays reserved (best effort). */
  private async recordAoIdOnClaim(
    user: User,
    workspaceId: string,
    token: string,
    aoId: string,
    fixedTaskIds: string[] = [],
    claimStamp: Date | null = null,
  ) {
    try {
      await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          await tx.timeEntry.updateMany({
            where: { workspaceId, billed: true, invoiceRef: token },
            data: { invoiceRef: claimRefWithAoId(token, aoId) },
          });
          if (fixedTaskIds.length) {
            // PO-CDX30-B1: a claimed task fee carries the same claim token in
            // invoiceExternalRef; keep the known AO id with it too.
            await tx.task.updateMany({
              where: { workspaceId, invoiceExternalRef: token },
              data: { invoiceExternalRef: claimRefWithAoId(token, aoId) },
            });
          }
        },
        workspaceId,
      );
    } catch {
      this.logger.error('Billing claim AO id row update failed; audit recovery is required');
    }
    // PO-CDX30-B-R3-C3: a PROJECT-fee-only claim has no token column anywhere,
    // so the row updates above would leave an existing AO invoice with no
    // recoverable id. Record the id in its own audit row (its own write, so a
    // failed row update cannot swallow it); listStuckClaims returns it and
    // attach can use it.
    const details = {
      action: 'billing_claim_ao_id',
      claimStamp: claimStamp ? claimStamp.toISOString() : null,
      claimRef: token,
      aoInvoiceId: aoId,
    };
    let recorded = false;
    try {
      recorded = !!(await this.audit.log({
        workspaceId,
        userId: user.id,
        action: 'EXPORT',
        resource: 'TimeEntry',
        details,
      }));
    } catch {
      // AuditService can also throw when called with a transaction.
    }
    if (!recorded) {
      this.logger.error('Billing claim AO id audit write failed; attempting recovery record');
      try {
        await this.workspaceContext.runForUser(
          user,
          (tx) =>
            tx.auditLog.create({
              data: {
                workspaceId,
                userId: user.id,
                action: 'EXPORT',
                resource: 'TimeEntry',
                details,
              },
            }),
          workspaceId,
        );
      } catch {
        this.logger.error(
          'Billing claim AO id recovery record failed; manual reconciliation required',
        );
        throw new BadGatewayException(
          'An Accounting-Ops invoice exists, but its recovery record could not be saved. Manual reconciliation is required.',
        );
      }
    }
  }

  // ── internals ────────────────────────────────────────────

  private async gatherEntries(
    tx: WorkspaceTxClient,
    workspaceId: string,
    dto: CreateBillableDraftDto,
  ) {
    const where: Prisma.TimeEntryWhereInput = {
      workspaceId,
      // A malformed link must not supply another workspace's task or contact
      // to an invoice draft. Keep the client filter in its own AND clause.
      AND: [
        { OR: [{ taskId: null }, { task: { workspaceId } }] },
        {
          project: {
            workspaceId,
            OR: [{ contactId: null }, { contact: { workspaceId } }],
          },
        },
      ],
      approvalStatus: 'APPROVED',
      billable: true,
      billed: false,
      endedAt: { not: null },
    };
    if (dto.projectId) {
      where.projectId = dto.projectId;
    } else if (dto.clientId) {
      (where.AND as Prisma.TimeEntryWhereInput[]).push({ project: { contactId: dto.clientId } });
    }
    if (dto.periodStart || dto.periodEnd) {
      const range: Prisma.DateTimeFilter = {};
      if (dto.periodStart) range.gte = new Date(dto.periodStart);
      if (dto.periodEnd) range.lte = new Date(dto.periodEnd);
      where.startedAt = range;
    }

    return tx.timeEntry.findMany({
      where,
      orderBy: { startedAt: 'asc' },
      include: {
        user: { select: { role: true, firstName: true, lastName: true, email: true } },
        task: { select: { id: true, title: true } },
        project: {
          select: {
            id: true,
            projectNumber: true,
            title: true,
            clientName: true,
            clientEmail: true,
            contactId: true,
            contact: {
              select: { id: true, firstName: true, lastName: true, email: true, company: true },
            },
          },
        },
      },
    });
  }

  private async gatherFixedFees(
    tx: WorkspaceTxClient,
    workspaceId: string,
    dto: CreateBillableDraftDto,
  ) {
    const where: Prisma.ProjectWhereInput = {
      workspaceId,
      OR: [{ contactId: null }, { contact: { workspaceId } }],
    };
    if (dto.projectId) where.id = dto.projectId;
    else if (dto.clientId) where.contactId = dto.clientId;
    const projects = await tx.project.findMany({
      where,
      select: {
        id: true,
        title: true,
        projectNumber: true,
        flatFeeAmount: true,
        flatFeeInvoicedAt: true,
        customerOpsCustomerId: true,
        contactOpsContactId: true,
        clientName: true,
        clientEmail: true,
        contactId: true,
        contact: {
          select: { id: true, firstName: true, lastName: true, email: true, company: true },
        },
      },
    });
    const tasks = projects.length
      ? await tx.task.findMany({
          where: { workspaceId, projectId: { in: projects.map((p) => p.id) } },
          select: {
            id: true,
            projectId: true,
            title: true,
            description: true,
            fixedAmount: true,
            invoicedAt: true,
          },
        })
      : [];
    return { projects, selection: selectFixedFeesForScope(projects, tasks) };
  }

  private oneSuiteId(ids: Array<string | null | undefined>): string | null {
    const present = Array.from(new Set(ids.filter((id): id is string => !!id)));
    return present.length === 1 ? present[0] : null;
  }

  private alreadyPosted(invoice: AoInvoice): boolean {
    if (invoice.journalEntryId) return true;
    // PO-CDX30-B-R2-C2: a non-string status never throws here; the client
    // already treats a malformed 2xx as ambiguous and keeps the claim.
    const status = (typeof invoice.status === 'string' ? invoice.status : '').toLowerCase();
    return status !== '' && status !== 'draft';
  }

  private async auditDraft(
    user: User,
    workspaceId: string,
    projectId: string | undefined,
    result: string,
    reason: string,
    externalRef: string,
  ) {
    await this.audit.log({
      workspaceId,
      userId: user.id,
      projectId,
      action: 'EXPORT',
      resource: 'TimeEntry',
      details: { action: 'create_billable_draft', result, reason, externalRef },
    });
  }

  private async resolveCustomer(
    tx: WorkspaceTxClient,
    workspaceId: string,
    dto: CreateBillableDraftDto,
    priced: any[],
    feeProjects: Array<{
      clientName: string | null;
      clientEmail: string | null;
      contactId: string | null;
      contact: {
        id: string;
        firstName: string | null;
        lastName: string | null;
        email: string | null;
        company: string | null;
      } | null;
    }> = [],
  ): Promise<{ name: string; email?: string | null; contactId?: string | null }> {
    if (dto.clientId) {
      // PO-INVTOK-1: whitelist scalar select keeps the live invitation token
      // out of the read; this rollup only needs the client's name/email/id.
      // PO-IDOR-B: the client must be a contact of THIS workspace; a foreign
      // clientId 404s and nothing is written (never leak another workspace's
      // contact onto a draft).
      const contact = await tx.contact.findFirst({
        where: { id: dto.clientId, workspaceId },
        select: CONTACT_READ_SCALAR_SELECT,
      });
      if (!contact) {
        throw new NotFoundException(`Client contact with ID ${dto.clientId} not found`);
      }
      const name = `${contact.firstName} ${contact.lastName}`.trim() || contact.company || 'Client';
      return { name, email: contact.email, contactId: contact.id };
    }
    const project = priced[0]?.project ?? feeProjects[0];
    if (!project) return { name: 'Client' };
    if (project?.contact) {
      const c = project.contact;
      const name = `${c.firstName} ${c.lastName}`.trim() || c.company || project.clientName;
      return { name, email: c.email ?? project.clientEmail, contactId: c.id };
    }
    return {
      name: project?.clientName ?? 'Client',
      email: project?.clientEmail,
      contactId: project?.contactId,
    };
  }

  private lineSourceRef(refs: string[]): string {
    if (refs.length === 1) return refs[0];
    const joined = refs.join(',');
    return joined.length <= 256 ? joined : `${refs[0]}+${refs.length - 1}`;
  }

  /**
   * PO-RACE-1: claim exactly the entries about to be invoiced, atomically.
   * The conditional update (billed=false) means a concurrent run cannot claim
   * the same entry; if fewer rows are claimed than requested the partial claim
   * is rolled back with the tx and the caller gets a 409.
   */
  private async claimEntries(
    user: User,
    workspaceId: string,
    ids: string[],
    token: string,
    feeLines: FixedFeeLine[],
    claimStamp: Date,
  ) {
    const fixedTaskLines = feeLines.filter((line) => line.kind === 'fixed_task' && line.taskId);
    const projectLines = feeLines.filter((line) => line.kind === 'fixed_project');
    const fixedTaskIds = fixedTaskLines.map((line) => line.taskId as string);
    const flatFeeProjectIds = projectLines.map((line) => line.projectId);
    await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        if (ids.length) {
          const res = await tx.timeEntry.updateMany({
            where: {
              id: { in: ids },
              workspaceId,
              billed: false,
              approvalStatus: 'APPROVED',
              billable: true,
              endedAt: { not: null },
            },
            data: { billed: true, invoiceRef: token },
          });
          if (res.count !== ids.length) {
            throw new ConflictException(
              'Some of these time entries are being invoiced by another request. Retry shortly.',
            );
          }
        }
        // PO-CDX30-B1: claim the flat-fee rows the same conditional way, in the
        // same tx, into the columns that already record their invoicing. A
        // concurrent rollup (any scope) loses the race here, not on the AO side.
        if (fixedTaskLines.length) {
          // PO-CDX30-B-R2-C5: inside the claim tx re-check every claimed task
          // fee against the snapshot the draft was priced from (amount AND
          // project AND still-uninvoiced). A changed snapshot is a stale
          // draft: 409 BEFORE Accounting-Ops is called, never a silent
          // re-price of money the customer never saw.
          const rows = await tx.task.findMany({
            where: { id: { in: fixedTaskIds }, workspaceId },
            select: { id: true, fixedAmount: true, projectId: true, invoicedAt: true },
          });
          const byId = new Map(rows.map((r) => [r.id, r]));
          for (const line of fixedTaskLines) {
            const row = byId.get(line.taskId as string);
            if (
              !row ||
              row.invoicedAt ||
              row.projectId !== line.projectId ||
              !sameMoney(row.fixedAmount, line.amount)
            ) {
              throw new ConflictException(
                'A flat fee changed after this draft was priced. Start a new draft.',
              );
            }
          }
          // PO-CDX30-B-R3-C5: the priced amount AND project go INTO the
          // conditional predicate (per fee), so a fee edit committed between
          // the re-check read and this update loses the race instead of being
          // billed at the stale price.
          let claimedTasks = 0;
          for (const line of fixedTaskLines) {
            const res = await tx.task.updateMany({
              where: {
                id: { in: [line.taskId as string] },
                workspaceId,
                invoicedAt: null,
                projectId: line.projectId,
                fixedAmount: line.amount as any,
              },
              data: { invoicedAt: claimStamp, invoiceExternalRef: token },
            });
            claimedTasks += res.count;
          }
          if (claimedTasks !== fixedTaskIds.length) {
            throw new ConflictException(
              'A flat fee changed or is being invoiced by another request. Start a new draft.',
            );
          }
        }
        if (projectLines.length) {
          // PO-CDX30-B-R2-C5: same re-check for project flat fees (amount AND
          // still-uninvoiced) before the conditional claim stamp.
          const rows = await tx.project.findMany({
            where: { id: { in: flatFeeProjectIds }, workspaceId },
            select: { id: true, flatFeeAmount: true, flatFeeInvoicedAt: true },
          });
          const byId = new Map(rows.map((r) => [r.id, r]));
          for (const line of projectLines) {
            const row = byId.get(line.projectId);
            if (!row || row.flatFeeInvoicedAt || !sameMoney(row.flatFeeAmount, line.amount)) {
              throw new ConflictException(
                'A project flat fee changed after this draft was priced. Start a new draft.',
              );
            }
          }
          // PO-CDX30-B-R3-C5: the priced amount goes INTO the conditional
          // predicate (per project), so an edit committed between the
          // re-check read and this update loses the race.
          let claimedProjects = 0;
          for (const line of projectLines) {
            const res = await tx.project.updateMany({
              where: {
                id: { in: [line.projectId] },
                workspaceId,
                flatFeeInvoicedAt: null,
                flatFeeAmount: line.amount as any,
              },
              data: { flatFeeInvoicedAt: claimStamp },
            });
            claimedProjects += res.count;
          }
          if (claimedProjects !== flatFeeProjectIds.length) {
            throw new ConflictException(
              'A project flat fee changed or is being invoiced by another request. ' +
                'Start a new draft.',
            );
          }
        }
        // PO-CDX30-B-R2-K1: record what this claim holds, in the same tx.
        // Projects carry only a timestamp, so the claimed project ids AND the
        // claim stamp are written here (task ids too) to make every claim -
        // fee-only claims included - findable, releasable and attachable by
        // reconcile from the DB alone.
        await this.audit.log(
          {
            workspaceId,
            userId: user.id,
            action: 'EXPORT',
            resource: 'TimeEntry',
            details: {
              action: 'billing_claim',
              claimRef: token,
              entryIds: ids,
              taskFeeIds: fixedTaskIds,
              projectFeeIds: flatFeeProjectIds,
              claimStamp: claimStamp.toISOString(),
            },
          },
          tx,
        );
      },
      workspaceId,
    );
  }

  /** Release a claim after a definite failure (AO said no / never created one). */
  private async releaseClaim(
    workspaceId: string,
    user: User,
    token: string,
    fixedTaskIds: string[] = [],
    flatFeeProjectIds: string[] = [],
    claimStamp?: Date,
  ) {
    try {
      await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          await tx.timeEntry.updateMany({
            where: { workspaceId, billed: true, invoiceRef: token },
            data: { billed: false, invoiceRef: null },
          });
          if (fixedTaskIds.length) {
            await tx.task.updateMany({
              where: { workspaceId, id: { in: fixedTaskIds }, invoiceExternalRef: token },
              data: { invoicedAt: null, invoiceExternalRef: null },
            });
          }
          if (flatFeeProjectIds.length && claimStamp) {
            await tx.project.updateMany({
              where: { workspaceId, id: { in: flatFeeProjectIds }, flatFeeInvoicedAt: claimStamp },
              data: { flatFeeInvoicedAt: null },
            });
          }
        },
        workspaceId,
      );
    } catch {
      this.logger.error('Billing claim release failed; entries stay claimed');
    }
  }

  private throwAmbiguous(): never {
    this.logger.error(
      'Billing claim kept after ambiguous Accounting-Ops response; reconcile before retrying',
    );
    throw new BadGatewayException(
      'Accounting-Ops returned an unreadable answer; the invoice may exist. The entries stay ' +
        'reserved. Check Accounting-Ops before retrying.',
    );
  }

  private async markBilledAndMirror(
    user: User,
    workspaceId: string,
    timeEntryIds: string[],
    feeLines: FixedFeeLine[],
    projectIds: string[],
    singleProjectId: string | null,
    aoResult: Extract<AoCreateResult, { ok: true }>,
    total: string,
    claimToken: string,
    claimStamp: Date | null = null,
    observedRefs: {
      entries: Array<{ id: string; ref: string; updatedAt: Date }>;
      tasks: Array<{ id: string; ref: string; invoicedAt: Date }>;
    } | null = null,
  ) {
    const now = new Date();
    const businessDate = dateOnlyToUtcDate(businessDateForInstant(now));
    const invoice = aoResult.invoice;
    const paymentStatus = mapPaymentStatus(invoice.status);
    const fixedTaskIds = feeLines
      .filter((line) => line.kind === 'fixed_task' && line.taskId)
      .map((line) => line.taskId as string);
    const flatFeeProjectIds = feeLines
      .filter((line) => line.kind === 'fixed_project')
      .map((line) => line.projectId);

    // A $transaction(ARRAY) batch CANNOT carry SET LOCAL, so it would bypass the
    // RLS GUC under the NOBYPASSRLS runtime role. Rewritten as an interactive
    // runForUser callback: same atomicity (single tx, all-or-nothing) AND the
    // GUC is pinned for the duration.
    try {
      await this.markBilledTx(
        user,
        workspaceId,
        now,
        timeEntryIds,
        fixedTaskIds,
        flatFeeProjectIds,
        projectIds,
        singleProjectId,
        invoice,
        total,
        paymentStatus,
        businessDate,
        claimToken,
        claimStamp,
        observedRefs,
      );
    } catch (err) {
      // PO-CDX30-B-R2-C3: the AO invoice EXISTS. Whatever failed below (claim
      // lost, DB error, mirror failure), leave the known AO id on every row
      // still holding the claim token (time entries AND task fees, fee-only
      // claims included) so reconcile can attach it from the DB, then
      // propagate the original failure.
      if (!aoIdFromClaimRef(claimToken)) {
        await this.recordAoIdOnClaim(
          user,
          workspaceId,
          claimToken,
          invoice.id,
          fixedTaskIds,
          claimStamp,
        );
      }
      if (!(err instanceof ClaimLostError)) throw err;
      // P1-B: the claim was released or changed mid-flight (e.g. reconcile). The tx
      // rolled back: no fee stamp, no mirror. The AO invoice exists, so do not say INVOICED.
      this.logger.error(
        `Billing claim lost mid-flight (${err.count}/${timeEntryIds.length} entries still held); reconcile the Accounting-Ops invoice`,
      );
      // P3-1: the outcome is audited (the AO id is already recorded above).
      try {
        await this.audit.log({
          workspaceId,
          userId: user.id,
          action: 'UPDATE',
          resource: 'TimeEntry',
          details: {
            action: 'billing_claim_lost',
            claimRef: claimToken,
            aoInvoiceId: invoice.id,
            heldEntries: err.count,
            claimedEntries: timeEntryIds.length,
          },
        });
      } catch {
        this.logger.error('Billing claim loss audit failed; manual reconciliation required');
      }
      throw new BadGatewayException(
        'The invoice was created in Accounting-Ops but the time entries could not be marked ' +
          'billed (their reservation changed). Reconcile before retrying.',
      );
    }
  }

  private async markBilledTx(
    user: User,
    workspaceId: string,
    now: Date,
    timeEntryIds: string[],
    fixedTaskIds: string[],
    flatFeeProjectIds: string[],
    projectIds: string[],
    singleProjectId: string | null,
    invoice: AoInvoice,
    total: string,
    paymentStatus: PaymentStatus,
    businessDate: Date,
    claimToken: string,
    claimStamp: Date | null,
    observedRefs: {
      entries: Array<{ id: string; ref: string; updatedAt: Date }>;
      tasks: Array<{ id: string; ref: string; invoicedAt: Date }>;
    } | null,
  ) {
    await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        if (timeEntryIds.length) {
          // Only entries THIS run claimed (invoiceRef holds the claim token).
          if (observedRefs) {
            for (const row of observedRefs.entries) {
              const res = await tx.timeEntry.updateMany({
                where: {
                  id: row.id,
                  workspaceId,
                  billed: true,
                  invoiceRef: row.ref,
                  updatedAt: row.updatedAt,
                },
                data: { billed: true, invoiceRef: invoice.id, lockedAt: now },
              });
              if (res.count !== 1) throw new ClaimLostError(res.count);
            }
          } else {
            const res = await tx.timeEntry.updateMany({
              where: {
                id: { in: timeEntryIds },
                workspaceId,
                billed: true,
                invoiceRef: claimToken,
              },
              data: { billed: true, invoiceRef: invoice.id, lockedAt: now },
            });
            if (res.count !== timeEntryIds.length) throw new ClaimLostError(res.count);
          }
        }
        if (fixedTaskIds.length) {
          // PO-CDX30-B1: only the fees THIS run claimed (token in the column
          // that records their invoicing); a stamp that misses a claimed row
          // is a lost claim, exactly like the hourly path above.
          if (observedRefs) {
            for (const row of observedRefs.tasks) {
              const res = await tx.task.updateMany({
                where: {
                  id: row.id,
                  workspaceId,
                  invoiceExternalRef: row.ref,
                  invoicedAt: row.invoicedAt,
                },
                data: { invoicedAt: now, invoiceExternalRef: invoice.id },
              });
              if (res.count !== 1) throw new ClaimLostError(res.count);
            }
          } else {
            const res = await tx.task.updateMany({
              where: { id: { in: fixedTaskIds }, workspaceId, invoiceExternalRef: claimToken },
              data: { invoicedAt: now, invoiceExternalRef: invoice.id },
            });
            if (res.count !== fixedTaskIds.length) throw new ClaimLostError(res.count);
          }
        }
        if (flatFeeProjectIds.length) {
          const res = await tx.project.updateMany({
            where: {
              id: { in: flatFeeProjectIds },
              workspaceId,
              flatFeeInvoicedAt: claimStamp as Date,
            },
            data: { flatFeeInvoicedAt: now },
          });
          if (res.count !== flatFeeProjectIds.length) throw new ClaimLostError(res.count);
        }

        if (singleProjectId) {
          const billingAmount = invoice.total ?? total;
          await tx.project.update({
            where: { id: singleProjectId },
            data: {
              invoiceNumber: invoice.invoiceNumber ?? invoice.id,
              billingAmount,
              paymentStatus,
              billingDate: businessDate,
              // PO-MASSASSIGN MA4-1: the payment fields describe the invoice
              // mirrored above, never the one it replaces.
              ...newInvoicePayment(billingAmount, invoice.balanceDue, paymentStatus, businessDate),
            },
          });
        } else {
          // Multi-project client invoice: stamp the invoice ref on each project,
          // but don't overwrite per-project billingAmount.
          await tx.project.updateMany({
            where: { id: { in: projectIds } },
            data: {
              invoiceNumber: invoice.invoiceNumber ?? invoice.id,
              billingDate: businessDate,
            },
          });
        }
      },
      workspaceId,
    );
  }

  private draftView(draft: {
    lineItems: any[];
    total: string;
    currency: string;
    entryCount: number;
  }) {
    return {
      currency: draft.currency,
      total: draft.total,
      entryCount: draft.entryCount,
      lineItems: draft.lineItems,
    };
  }
}
