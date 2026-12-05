import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AccountingOpsPort,
  AoCallContext,
  AoCreateResult,
  AoInvoice,
  AoInvoiceDenied,
  AoInvoiceUnavailable,
  CreateInvoiceInput,
} from './accounting-ops.port';
import { billableRollupLive } from '../../common/workspace/feature-flags';
import { redactText } from '../../common/logging/redact-error';

/**
 * Live Accounting-Ops AR client over AO's REST API:
 *   POST /api/workspaces/{ao_workspace_id}/invoices
 *   GET  /api/workspaces/{ao_workspace_id}/invoices/{invoice_id}
 *
 * Auth: forwards the acting user's bearer (Authorization header). AO resolves
 * workspace membership + role + the project-ops entitlement off that token.
 *
 * Config:
 *   ACCOUNTING_OPS_BASE_URL    e.g. https://accounting.example.com
 *   ACCOUNTING_OPS_WORKSPACE_ID  AO workspace UUID Project-Ops bills into
 *   ACCOUNTING_OPS_ENTITY_ID     AO billing entity UUID
 *   BILLABLE_ROLLUP_LIVE=true    arms the live call (else the rollup previews)
 *
 * Until these are set + AO entitlement is open (or Lago emits claims), the
 * rollup degrades gracefully to a draft + PDF preview.
 */
@Injectable()
export class HttpAccountingOpsClient extends AccountingOpsPort {
  private readonly logger = new Logger(HttpAccountingOpsClient.name);

  constructor(private readonly config: ConfigService) {
    super();
  }

  private get baseUrl(): string | undefined {
    return this.config.get<string>('ACCOUNTING_OPS_BASE_URL')?.replace(/\/$/, '');
  }
  private get aoWorkspaceId(): string | undefined {
    return this.config.get<string>('ACCOUNTING_OPS_WORKSPACE_ID');
  }
  private get aoEntityId(): string | undefined {
    return this.config.get<string>('ACCOUNTING_OPS_ENTITY_ID');
  }

  private clampWarned = false;

  /**
   * Hard cap on one AO call (P1-B); ACCOUNTING_OPS_TIMEOUT_MS, default 60 s,
   * clamped to 1 s .. 120 s (P3-3); a clamp is logged once.
   */
  private get timeoutMs(): number {
    const raw = this.config.get<string>('ACCOUNTING_OPS_TIMEOUT_MS');
    const n = Number(raw);
    if (raw === undefined || raw === null || raw === '' || !Number.isFinite(n) || n <= 0) {
      return 60_000;
    }
    const clamped = Math.min(120_000, Math.max(1_000, n));
    if (clamped !== n && !this.clampWarned) {
      this.clampWarned = true;
      this.logger.warn(`ACCOUNTING_OPS_TIMEOUT_MS=${n} is outside 1000..120000; using ${clamped}`);
    }
    return clamped;
  }

  private isTimeout(err: unknown): boolean {
    const name = (err as Error)?.name;
    return name === 'TimeoutError' || name === 'AbortError';
  }

  /**
   * PO-CDX30-B-R2-C1: only a failure that PROVES the request never left this
   * process may be a definite UNREACHABLE: a DNS failure or a refused
   * connection (the socket never opened). Everything else after connect —
   * UND_ERR_HEADERS_TIMEOUT, resets, hangs, any unknown transport breakage —
   * is AMBIGUOUS: AO may have received the write, so the claim stays.
   */
  private isPreSendError(err: unknown): boolean {
    const e = err as { code?: string; cause?: { code?: string }; message?: string };
    const code = String(e?.code ?? e?.cause?.code ?? '');
    if (['ENOTFOUND', 'EAI_NONAME', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code)) return true;
    return /getaddrinfo|enotfound|eai_again|connection refused/i.test(String(e?.message ?? ''));
  }

  /**
   * PO-CDX30-B3: AO error bodies can carry a reflected bearer or another
   * credential, so they are NEVER logged. At most a short, safe AO error code
   * field is appended when the body parses as JSON with one.
   */
  private async aoErrorCode(res: Response): Promise<string> {
    const text = await res.text().catch(() => '');
    try {
      const data = text ? JSON.parse(text) : null;
      if (
        data &&
        typeof data === 'object' &&
        typeof data.code === 'string' &&
        data.code.length <= 64 &&
        /^[\w.:-]+$/.test(data.code)
      )
        return ` code=${data.code}`;
    } catch {
      // not JSON: log nothing of the body
    }
    return '';
  }

  /**
   * PO-CDX30-B2: an ambiguous write. AO may have created the invoice, so this
   * is never a clean failure: the caller keeps the claim (claim-ref stays on
   * the entries) and one warning names the op for operator reconciliation.
   */
  private ambiguous(op: string, detail: string): AoCreateResult {
    this.logger.warn(
      `Accounting-Ops ${op} outcome unknown (${detail}); the invoice may exist. ` +
        `Keep the claim and reconcile with Accounting-Ops.`,
    );
    return {
      ok: false,
      reason: 'INVALID_RESPONSE',
      message: 'Accounting-Ops did not answer cleanly; the invoice may exist.',
    };
  }

  isLive(): boolean {
    return (
      billableRollupLive((k) => this.config.get<string>(k)) &&
      !!this.baseUrl &&
      !!this.aoWorkspaceId &&
      !!this.aoEntityId
    );
  }

  async createInvoiceFromDraft(
    input: CreateInvoiceInput,
    ctx: AoCallContext,
  ): Promise<AoCreateResult> {
    if (!this.isLive()) {
      return {
        ok: false,
        reason: 'DISABLED',
        message: 'Live Accounting-Ops invoicing is not enabled.',
      };
    }
    if (!ctx.bearerToken) {
      return {
        ok: false,
        reason: 'NOT_ENTITLED',
        message: 'No bearer token available to authenticate the Accounting-Ops call.',
      };
    }

    const url = `${this.baseUrl}/api/workspaces/${this.aoWorkspaceId}/invoices`;
    const body = {
      entity_id: this.aoEntityId,
      external_source: 'project-ops',
      external_ref: input.externalRef,
      customer: {
        name: input.customer.name,
        contact_id: input.customer.contactId ?? null,
        email: input.customer.email ?? null,
        billing_address: input.customer.billingAddress ?? null,
      },
      line_items: input.lineItems.map((li) => ({
        description: li.description,
        quantity: li.quantity,
        unit_price: li.unitPrice,
        ...(li.amount !== undefined ? { amount: li.amount } : {}),
        source_ref: li.sourceRef ?? null,
      })),
      currency: input.currency,
      ...(input.issueDate ? { issue_date: input.issueDate } : {}),
      ...(input.dueDate ? { due_date: input.dueDate } : {}),
      ...(input.netTerms != null ? { net_terms: input.netTerms } : {}),
      ...(input.poNumber ? { po_number: input.poNumber } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      auto_send: input.autoSend ?? false,
      post_journal: input.postJournal ?? false,
      ...(input.customerOpsCustomerId
        ? { customer_ops_customer_id: input.customerOpsCustomerId }
        : {}),
      ...(input.presentation ? { presentation: input.presentation } : {}),
    };

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ctx.bearerToken}`,
          // Path is authoritative; the header matches AO's resolver precedence.
          'X-Workspace-Id': this.aoWorkspaceId as string,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (this.isTimeout(err)) return this.timedOut('create_invoice');
      if (this.isPreSendError(err)) {
        this.logger.error(
          `Accounting-Ops unreachable at ${redactText(url)}: ${(err as Error).message}`,
        );
        return {
          ok: false,
          reason: 'UNREACHABLE',
          message: 'Accounting-Ops is unreachable right now.',
        };
      }
      return this.ambiguous('create_invoice', 'transport error after send');
    }

    if (res.status === 401 || res.status === 403) {
      this.logger.warn(
        `Accounting-Ops denied invoice (${res.status})${await this.aoErrorCode(res)}`,
      );
      return {
        ok: false,
        reason: 'NOT_ENTITLED',
        message:
          'Accounting-Ops declined the invoice (not entitled or insufficient role). ' +
          'Connect Accounting-Ops to invoice.',
      };
    }
    if (!res.ok) {
      // PO-CDX30-B2: a 5xx after the create was sent is ambiguous (AO may have
      // created the invoice); only a 4xx is a definite rejection.
      if (res.status >= 500) return this.ambiguous('create_invoice', `HTTP ${res.status}`);
      this.logger.warn(`Accounting-Ops invoice failed ${res.status}${await this.aoErrorCode(res)}`);
      return { ok: false, reason: 'ERROR', message: `Accounting-Ops error ${res.status}.` };
    }

    return this.readInvoice(res, 'create_invoice');
  }

  async issueInvoice(invoiceId: string, ctx: AoCallContext): Promise<AoCreateResult> {
    if (!this.isLive()) {
      return {
        ok: false,
        reason: 'DISABLED',
        message: 'Live Accounting-Ops invoicing is not enabled.',
      };
    }
    if (!ctx.bearerToken) {
      return {
        ok: false,
        reason: 'NOT_ENTITLED',
        message: 'No bearer token available to authenticate the Accounting-Ops call.',
      };
    }
    if (!invoiceId) {
      return {
        ok: false,
        reason: 'ERROR',
        message: 'Accounting-Ops did not return an invoice id.',
      };
    }
    const url = `${this.baseUrl}/api/workspaces/${this.aoWorkspaceId}/invoices/${encodeURIComponent(invoiceId)}/issue`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ctx.bearerToken}`,
          'X-Workspace-Id': this.aoWorkspaceId as string,
        },
        body: JSON.stringify({ send_email: true }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (this.isTimeout(err)) return this.timedOut('issue_invoice');
      if (this.isPreSendError(err)) {
        this.logger.error(
          `Accounting-Ops unreachable at ${redactText(url)}: ${(err as Error).message}`,
        );
        return {
          ok: false,
          reason: 'UNREACHABLE',
          message: 'Accounting-Ops is unreachable right now.',
        };
      }
      return this.ambiguous('issue_invoice', 'transport error after send');
    }
    if (res.status === 401 || res.status === 403) {
      // PO-CDX30-B3: status + fixed message only, never the AO error body.
      this.logger.warn(`Accounting-Ops denied issue (${res.status})${await this.aoErrorCode(res)}`);
      return {
        ok: false,
        reason: 'NOT_ENTITLED',
        message: 'Accounting-Ops declined issuing the invoice (not entitled or insufficient role).',
      };
    }
    if (!res.ok) {
      // PO-CDX30-B2: a 5xx after the issue was sent is ambiguous; only a 4xx
      // is a definite rejection.
      if (res.status >= 500) return this.ambiguous('issue_invoice', `HTTP ${res.status}`);
      this.logger.warn(`Accounting-Ops issue failed ${res.status}${await this.aoErrorCode(res)}`);
      return { ok: false, reason: 'ERROR', message: `Accounting-Ops error ${res.status}.` };
    }
    return this.readInvoice(res, 'issue_invoice');
  }

  /** P1-B: a timed-out write is ambiguous (AO may have created it): never a clean failure. */
  private timedOut(op: string): AoCreateResult {
    this.logger.error(
      `Accounting-Ops ${op} timed out after ${this.timeoutMs} ms; the invoice may exist, reconcile before retrying.`,
    );
    return {
      ok: false,
      reason: 'INVALID_RESPONSE',
      message: 'Accounting-Ops did not answer in time; the invoice may exist.',
    };
  }

  /**
   * PO-SILENT-2: a 2xx whose body is unreadable or has no invoice id is NOT a
   * success and NOT a clean failure: the AO invoice may exist. Return a
   * distinct INVALID_RESPONSE (never retried here) and log the status and a
   * short, redacted excerpt so it can be reconciled by hand.
   */
  private async readInvoice(res: Response, op: string): Promise<AoCreateResult> {
    const text = await res.text().catch(() => '');
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    // PO-CDX30-B4: a non-string or blank id ({} or {"id":{}}) must NOT pass:
    // entries would be marked billed against "[object Object]". Anything that
    // is not a non-empty string is ambiguous per PO-CDX30-B2.
    const id = data && typeof data === 'object' ? (data as any).id : undefined;
    // PO-CDX30-B-R2-C2: EVERY field the rollup reads off a success must be
    // usable BEFORE the success is returned. A valid id with a malformed
    // status/total/number used to be accepted; the rollup then threw while
    // reading it and the finally released the claim of an invoice that may
    // exist. A malformed success is ambiguous and keeps the claim.
    const strOrNull = (v: unknown) => v === undefined || v === null || typeof v === 'string';
    const moneyOrNull = (v: unknown) => strOrNull(v) || typeof v === 'number';
    const usable =
      typeof id === 'string' &&
      id.trim() !== '' &&
      strOrNull(data.status) &&
      strOrNull(data.invoice_number) &&
      strOrNull(data.external_ref) &&
      strOrNull(data.journal_entry_id) &&
      strOrNull(data.pdf_url) &&
      strOrNull(data.hosted_pay_url) &&
      strOrNull(data.public_url) &&
      moneyOrNull(data.total) &&
      moneyOrNull(data.balance_due);
    if (!usable) {
      this.logger.error(
        `Accounting-Ops ${op} returned ${res.status} with an unusable body (no usable invoice); ` +
          `the invoice may exist, reconcile before retrying.`,
      );
      return {
        ok: false,
        reason: 'INVALID_RESPONSE',
        message: `Accounting-Ops answered ${res.status} without a usable invoice.`,
      };
    }
    return { ok: true, invoice: this.mapInvoice(data) };
  }

  async getInvoice(
    invoiceId: string,
    ctx: AoCallContext,
  ): Promise<AoInvoice | AoInvoiceDenied | AoInvoiceUnavailable | null> {
    if (!this.baseUrl || !this.aoWorkspaceId || !ctx.bearerToken) return null;
    const url = `${this.baseUrl}/api/workspaces/${this.aoWorkspaceId}/invoices/${encodeURIComponent(invoiceId)}`;
    try {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${ctx.bearerToken}`,
          'X-Workspace-Id': this.aoWorkspaceId,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        // PO-SILENT-3: a refused token is not a missing invoice; the caller logs it.
        return { denied: true, status: res.status };
      }
      if (res.status >= 500) return { unavailable: true };
      if (!res.ok) return null;
      const data: any = await res.json().catch(() => null);
      return data ? this.mapInvoice(data) : null;
    } catch (err) {
      this.logger.warn(`get_invoice failed for ${invoiceId}: ${(err as Error).message}`);
      return { unavailable: true };
    }
  }

  private mapInvoice(data: any): AoInvoice {
    return {
      id: String(data.id ?? ''),
      invoiceNumber: data.invoice_number ?? null,
      status: data.status ?? null,
      total: data.total != null ? String(data.total) : null,
      balanceDue: data.balance_due != null ? String(data.balance_due) : null,
      externalRef: data.external_ref ?? null,
      pdfUrl: data.pdf_url ?? null,
      journalEntryId: data.journal_entry_id ?? null,
      hostedPayUrl: data.hosted_pay_url ?? null,
      publicUrl: data.public_url ?? null,
      raw: data,
    };
  }
}
