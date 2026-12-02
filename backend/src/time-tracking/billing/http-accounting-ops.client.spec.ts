import { HttpAccountingOpsClient } from './http-accounting-ops.client';
import { isAoInvoiceDenied } from './accounting-ops.port';

function makeClient() {
  const cfg: Record<string, string> = {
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
});
