import { HttpAccountingOpsClient } from './http-accounting-ops.client';
import { isAoInvoiceDenied } from './accounting-ops.port';

function makeClient(extra: Record<string, string> = {}) {
  const cfg: Record<string, string> = {
    ...extra,
    ACCOUNTING_OPS_BASE_URL: 'https://ao.example.com',
    ACCOUNTING_OPS_WORKSPACE_ID: 'ws-ao',
    ACCOUNTING_OPS_ENTITY_ID: 'ent',
    BILLABLE_ROLLUP_LIVE: 'true',
  };
  const client = new HttpAccountingOpsClient({ get: (k: string) => cfg[k] } as any);
  const errorSpy = jest.spyOn((client as any).logger, 'error').mockImplementation(() => undefined);
  return { client, errorSpy };
}

const input = {
  externalRef: 'ref',
  currency: 'USD',
  customer: { name: 'Client' },
  lineItems: [],
} as any;

function respond(status: number, body: string) {
  (global as any).fetch = jest.fn(async () => new Response(body, { status }));
}

describe('HttpAccountingOpsClient responses', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['empty', ''],
    ['not json', '<html>ok</html>'],
    ['no id', '{"status":"draft"}'],
  ])(
    'PO-SILENT-2: a 2xx with %s body is INVALID_RESPONSE and logs status + excerpt',
    async (_n, body) => {
      const { client, errorSpy } = makeClient();
      respond(201, body);
      const r = await client.createInvoiceFromDraft(input, { bearerToken: 't' });
      expect(r).toMatchObject({ ok: false, reason: 'INVALID_RESPONSE' });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('201'));
      expect((global as any).fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['{}', '{}'],
    ['{"id":{}}', '{"id":{}}'],
    ['{"id":""}', '{"id":""}'],
    ['{"id":"  "}', '{"id":"  "}'],
    ['{"id":123}', '{"id":123}'],
  ])(
    'PO-CDX30-B4: a 2xx body %s without a non-empty string id is ambiguous, never a bad-id success',
    async (_n, body) => {
      const { client } = makeClient();
      respond(201, body);
      const r = await client.createInvoiceFromDraft(input, { bearerToken: 't' });
      expect(r).toMatchObject({ ok: false, reason: 'INVALID_RESPONSE' });
      if (r.ok) expect(r.invoice.id).not.toBe('[object Object]');
    },
  );

  it.each([
    ['status number', '{"id":"inv_1","status":5}'],
    ['status object', '{"id":"inv_1","status":{"v":"draft"}}'],
    ['total object', '{"id":"inv_1","total":{}}'],
    ['total unparseable (PO-MSD2-1)', '{"id":"inv_1","total":"abc"}'],
    ['balance_due unparseable (PO-MSD2-1)', '{"id":"inv_1","balance_due":"NaN"}'],
    ['invoice_number object', '{"id":"inv_1","invoice_number":{"n":1}}'],
    ['journal_entry_id array', '{"id":"inv_1","journal_entry_id":[]}'],
    ['external_ref number', '{"id":"inv_1","external_ref":42}'],
  ])(
    'PO-CDX30-B-R2-C2: a 2xx with a valid id but a malformed %s field is ambiguous, never a success',
    async (_n, body) => {
      const { client } = makeClient();
      respond(201, body);
      const r = await client.createInvoiceFromDraft(input, { bearerToken: 't' });
      expect(r).toMatchObject({ ok: false, reason: 'INVALID_RESPONSE' });
      respond(200, body);
      expect(await client.issueInvoice('inv_1', { bearerToken: 't' })).toMatchObject({
        ok: false,
        reason: 'INVALID_RESPONSE',
      });
    },
  );

  it('PO-CDX30-B4: a 2xx with a normal string id is still ok', async () => {
    const { client } = makeClient();
    respond(201, '{"id":"inv_1","status":"draft"}');
    const r = await client.createInvoiceFromDraft(input, { bearerToken: 't' });
    expect(r).toMatchObject({ ok: true, invoice: { id: 'inv_1' } });
  });

  it('a 2xx with an id is still ok', async () => {
    const { client } = makeClient();
    respond(201, '{"id":"inv-1","status":"draft"}');
    const r = await client.createInvoiceFromDraft(input, { bearerToken: 't' });
    expect(r).toMatchObject({ ok: true, invoice: { id: 'inv-1' } });
  });

  it('PO-SILENT-3: 401 and 404 on getInvoice give different results', async () => {
    const { client } = makeClient();
    respond(401, 'nope');
    const denied = await client.getInvoice('i', { bearerToken: 't' });
    expect(isAoInvoiceDenied(denied)).toBe(true);
    respond(404, 'gone');
    expect(await client.getInvoice('i', { bearerToken: 't' })).toBeNull();
  });

  it('P1-A: the invoice id is URL-encoded in every AO path', async () => {
    const { client } = makeClient();
    respond(200, '{"id":"x"}');
    await client.getInvoice('../../admin?x=1', { bearerToken: 't' });
    await client.issueInvoice('a/b', { bearerToken: 't' });
    const urls = ((global as any).fetch as jest.Mock).mock.calls.map((c: any[]) => c[0]);
    expect(urls[0]).toBe(
      'https://ao.example.com/api/workspaces/ws-ao/invoices/..%2F..%2Fadmin%3Fx%3D1',
    );
    expect(urls[1]).toBe('https://ao.example.com/api/workspaces/ws-ao/invoices/a%2Fb/issue');
  });

  it('P1-B: calls carry an abort signal; a create/issue timeout is ambiguous, not UNREACHABLE', async () => {
    const { client } = makeClient();
    (global as any).fetch = jest.fn(async (_u: string, init: any) => {
      expect(init.signal).toBeDefined();
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    });
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
    });
    expect(await client.issueInvoice('i', { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
    });
    expect(await client.getInvoice('i', { bearerToken: 't' })).toEqual({ unavailable: true });
  });

  it('P3-2: getInvoice 5xx is unavailable, 404 stays null', async () => {
    const { client } = makeClient();
    respond(503, 'down');
    expect(await client.getInvoice('i', { bearerToken: 't' })).toEqual({ unavailable: true });
    respond(404, 'gone');
    expect(await client.getInvoice('i', { bearerToken: 't' })).toBeNull();
  });

  it('PO-CDX30-B2: a 4xx is a definite failure (ERROR), so the claim may be released', async () => {
    const { client } = makeClient();
    respond(400, '{"error":"bad line"}');
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'ERROR',
    });
    respond(400, '{"error":"bad state"}');
    expect(await client.issueInvoice('inv-1', { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'ERROR',
    });
  });

  it('PO-CDX30-B2: a 502 after send is ambiguous (INVALID_RESPONSE), not a clean failure', async () => {
    const { client, errorSpy } = makeClient();
    const warnSpy = jest.spyOn((client as any).logger, 'warn').mockImplementation(() => undefined);
    respond(502, 'bad gateway');
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
    });
    respond(502, 'bad gateway');
    expect(await client.issueInvoice('inv-1', { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('create_invoice'));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('PO-CDX30-B2: a reset after send is ambiguous; a refused connection before send stays definite', async () => {
    const { client } = makeClient();
    (global as any).fetch = jest.fn(async () => {
      const e: any = new Error('connection reset by peer');
      e.code = 'ECONNRESET';
      throw e;
    });
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
    });
    expect(await client.issueInvoice('inv-1', { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
    });
    (global as any).fetch = jest.fn(async () => {
      const e: any = new Error('connect ECONNREFUSED 127.0.0.1:443');
      e.code = 'ECONNREFUSED';
      throw e;
    });
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'UNREACHABLE',
    });
  });

  it('PO-CDX30-B-R2-C1: only DNS failure / refused connection stay UNREACHABLE; everything else after connect is ambiguous', async () => {
    const { client } = makeClient();
    // A headers timeout proves the request was sent: AO may have created the
    // invoice, so the claim must be kept (INVALID_RESPONSE), never released.
    for (const [code, message] of [
      ['UND_ERR_HEADERS_TIMEOUT', 'headers timeout error'],
      ['UND_ERR_SOCKET', 'other side closed'],
      ['', 'some unknown transport breakage'],
    ]) {
      (global as any).fetch = jest.fn(async () => {
        const e: any = new Error(message);
        e.code = code;
        throw e;
      });
      expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
        ok: false,
        reason: 'INVALID_RESPONSE',
      });
      expect(await client.issueInvoice('inv-1', { bearerToken: 't' })).toMatchObject({
        ok: false,
        reason: 'INVALID_RESPONSE',
      });
    }
    // Proof the request never left (DNS failure) stays a definite UNREACHABLE.
    (global as any).fetch = jest.fn(async () => {
      const e: any = new Error('getaddrinfo ENOTFOUND ao.example.com');
      e.code = 'ENOTFOUND';
      throw e;
    });
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'UNREACHABLE',
    });
  });

  it('PO-CDX30-B3 (R2-C4 contract): neither the AO error body nor its code is ever logged', async () => {
    const { client, errorSpy } = makeClient();
    const warnSpy = jest.spyOn((client as any).logger, 'warn').mockImplementation(() => undefined);
    respond(400, '{"error":"Authorization: Bearer abc123 rejected","code":"invalid_line"}');
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'ERROR',
    });
    respond(400, '{"error":"Bearer abc123"}');
    expect(await client.issueInvoice('inv-1', { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'ERROR',
    });
    respond(401, 'Authorization: Bearer abc123 denied');
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'NOT_ENTITLED',
    });
    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .filter((x) => typeof x === 'string');
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.some((s) => s.includes('abc123'))).toBe(false);
    // PO-CDX30-B-R2-C4 overrides round 1: even the short body.code stays out
    // of the logs; only the fixed operation name and the HTTP status remain.
    expect(logged.some((s) => s.includes('invalid_line'))).toBe(false);
    expect(logged.some((s) => s.includes('400'))).toBe(true);
  });

  it('PO-CDX30-B-R2-C4: a credential in a 2xx unusable body or a 4xx body.code never reaches a log', async () => {
    const { client, errorSpy } = makeClient();
    const warnSpy = jest.spyOn((client as any).logger, 'warn').mockImplementation(() => undefined);
    respond(201, '{"id":{"leak":"Bearer zzz999"},"note":"Bearer zzz999"}');
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
    });
    respond(400, '{"code":"Bearer zzz999","error":"nope"}');
    expect(await client.createInvoiceFromDraft(input, { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'ERROR',
    });
    respond(401, '{"error":"Authorization: Bearer zzz999 rejected"}');
    expect(await client.issueInvoice('inv-1', { bearerToken: 't' })).toMatchObject({
      ok: false,
      reason: 'NOT_ENTITLED',
    });
    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .filter((x) => typeof x === 'string');
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.some((s) => s.includes('zzz999'))).toBe(false);
    // The logs still name the operation and the status.
    expect(logged.some((s) => s.includes('create_invoice') && s.includes('201'))).toBe(true);
    expect(logged.some((s) => s.includes('create_invoice') && s.includes('400'))).toBe(true);
    expect(logged.some((s) => s.includes('issue_invoice') && s.includes('401'))).toBe(true);
  });

  it('P3-3: ACCOUNTING_OPS_TIMEOUT_MS is clamped to 1s..120s and the clamp is logged once', () => {
    const t = (v: string | undefined) => {
      const { client } = makeClient(v === undefined ? {} : { ACCOUNTING_OPS_TIMEOUT_MS: v });
      const warn = jest.spyOn((client as any).logger, 'warn').mockImplementation(() => undefined);
      const a = (client as any).timeoutMs;
      const b = (client as any).timeoutMs;
      return { a, b, warns: warn.mock.calls.length };
    };
    expect(t(undefined)).toMatchObject({ a: 60_000, warns: 0 });
    expect(t('30000')).toMatchObject({ a: 30_000, warns: 0 });
    expect(t('9999999')).toMatchObject({ a: 120_000, b: 120_000, warns: 1 });
    expect(t('5')).toMatchObject({ a: 1_000, warns: 1 });
  });
});
