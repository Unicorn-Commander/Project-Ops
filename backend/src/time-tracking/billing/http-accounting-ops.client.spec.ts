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
