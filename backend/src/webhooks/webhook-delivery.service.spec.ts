import axios from 'axios';
import { WebhookDeliveryStatus } from '@prisma/client';
import { Logger } from '@nestjs/common';
import {
  WebhookDeliveryService,
  httpErrorClass,
  shownDeliveryError,
  transportErrorClass,
} from './webhook-delivery.service';
import { WebhookEventEnvelope } from './webhook-events';
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  SIGNATURE_HEADER,
  serializeEnvelope,
  verifySignature,
} from './webhook-signing';

const mockedPost = axios.post as unknown as jest.Mock;

const target = { id: 'wh1', url: 'https://hooks.example.com/in', secret: 'whsec_000000000000' };
const envelope: WebhookEventEnvelope = {
  event: 'task.created',
  workspaceId: 'ws1',
  data: { id: 't1' },
  timestamp: '2026-06-18T00:00:00.000Z',
};

/**
 * Build a service over a fake workspace chokepoint that captures the create +
 * update calls so we can assert what delivery row got recorded.
 */
function makeService() {
  const created: any = { id: 'd1' };
  const createArgs: any[] = [];
  const updateArgs: any[] = [];

  const tx = {
    webhookDelivery: {
      create: jest.fn(async (args: any) => {
        createArgs.push(args);
        return created;
      }),
      update: jest.fn(async (args: any) => {
        updateArgs.push(args);
        return { ...created, ...args.data };
      }),
    },
  };

  const workspaceContext = {
    runInWorkspace: jest.fn(async (_ws: string, _uid: any, fn: (t: any) => any) => fn(tx)),
  };

  const svc = new WebhookDeliveryService(workspaceContext as any);
  // Fake resolver (no network): fixed answers per name, public otherwise.
  const lookup = jest.fn(async (host: string) => FAKE_DNS[host] ?? [PUBLIC]);
  (svc as any).lookup = lookup;
  return { svc, tx, createArgs, updateArgs, lookup };
}

const PUBLIC = { address: '93.184.216.34', family: 4 };
const FAKE_DNS: Record<string, { address: string; family: number }[]> = {
  localhost: [{ address: '127.0.0.1', family: 4 }],
  'rebound.example.com': [{ address: '10.0.0.5', family: 4 }],
  'mixed.example.com': [PUBLIC, { address: '169.254.169.254', family: 4 }],
};

beforeEach(() => {
  mockedPost.mockReset();
  // Make backoff instantaneous + deterministic: run the timer callback now.
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: (...a: any[]) => void) => {
    fn();
    return 0 as any;
  }) as any);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('WebhookDeliveryService.deliver', () => {
  it('PO-SILENT-2 r3 1: hides payload markers in row error constructor names', async () => {
    const { svc, tx } = makeService();
    const logs = ['error', 'warn', 'log', 'debug', 'verbose', 'fatal'].map((level) =>
      jest.spyOn(Logger.prototype, level as 'error').mockImplementation(() => undefined),
    );
    class PRIVATE_PAYLOAD_MARKER extends Error {}
    const failure = new PRIVATE_PAYLOAD_MARKER('private');
    tx.webhookDelivery.create.mockRejectedValue(failure);

    await expect(svc.deliver('ws1', target, envelope)).rejects.toBe(failure);

    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(
      'PRIVATE_PAYLOAD_MARKER',
    );
    expect(logs[0].mock.calls).toEqual(
      [1, 2, 3].map((attempt) => [
        `Failed to create delivery row for endpoint wh1 (event=task.created, attempt=${attempt}/3, class=OtherError)`,
      ]),
    );
  });

  it.each([
    [204, WebhookDeliveryStatus.SUCCESS, 1],
    [503, WebhookDeliveryStatus.FAILED, 2],
  ])(
    'PO-SILENT-2 r2 3: counts POSTs after a create failure (HTTP %i)',
    async (status, result, posts) => {
      const { svc, tx, updateArgs } = makeService();
      tx.webhookDelivery.create.mockRejectedValueOnce(new Error('database unavailable'));
      mockedPost.mockResolvedValue({ status });

      const outcome = await svc.deliver('ws1', target, envelope);

      expect(tx.webhookDelivery.create).toHaveBeenCalledTimes(2);
      expect(mockedPost).toHaveBeenCalledTimes(posts);
      expect(outcome.status).toBe(result);
      expect(outcome.attempts).toBe(posts);
      expect(updateArgs[0].data.attempts).toBe(posts);
    },
  );

  it('PO-SILENT-2 r2 1: logs only metadata when row creation exposes payload or query text', async () => {
    const { svc, tx } = makeService();
    const logs = ['error', 'warn', 'log', 'debug', 'verbose', 'fatal'].map((level) =>
      jest.spyOn(Logger.prototype, level as 'error').mockImplementation(() => undefined),
    );
    const failure = Object.assign(
      new Error('payload=PRIVATE_PAYLOAD_MARKER https://hooks.example.com/?token=QUERY_MARKER'),
      { code: 'P2002' },
    );
    tx.webhookDelivery.create.mockRejectedValue(failure);

    await expect(svc.deliver('ws1', target, envelope)).rejects.toBe(failure);

    const logged = JSON.stringify(logs.map((log) => log.mock.calls));
    expect(logged).not.toContain('PRIVATE_PAYLOAD_MARKER');
    expect(logged).not.toContain('QUERY_MARKER');
    expect(logged).not.toContain('https://');
    expect(logs[0].mock.calls).toEqual(
      [1, 2, 3].map((attempt) => [
        `Failed to create delivery row for endpoint wh1 (event=task.created, attempt=${attempt}/3, class=Error, code=P2002)`,
      ]),
    );
  });

  it('PO-SILENT-2 a: retries a failed row create and delivers a recorded event', async () => {
    const { svc, tx, updateArgs } = makeService();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    tx.webhookDelivery.create.mockRejectedValueOnce(new Error('database unavailable'));
    mockedPost.mockResolvedValue({ status: 204 });

    const outcome = await svc.deliver('ws1', target, envelope);

    expect(outcome.status).toBe(WebhookDeliveryStatus.SUCCESS);
    expect(tx.webhookDelivery.create).toHaveBeenCalledTimes(2);
    expect(mockedPost).toHaveBeenCalledTimes(1);
    expect(mockedPost.mock.calls[0][1]).toBe(serializeEnvelope(envelope));
    expect(mockedPost.mock.calls[0][2].headers[DELIVERY_HEADER]).toBe(outcome.deliveryId);
    expect(updateArgs[0].data.status).toBe(WebhookDeliveryStatus.SUCCESS);
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/Failed to create delivery row.*wh1.*task.created/),
    );
    expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 500);
  });

  it('PO-SILENT-2 a: surfaces persistent row failure after bounded retries', async () => {
    const { svc, tx } = makeService();
    const failure = new Error('database unavailable');
    tx.webhookDelivery.create.mockRejectedValue(failure);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(svc.deliver('ws1', target, envelope)).rejects.toBe(failure);

    expect(tx.webhookDelivery.create).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledTimes(3);
    expect(mockedPost).not.toHaveBeenCalled();
    expect(tx.webhookDelivery.update).not.toHaveBeenCalled();
  });

  it('records SUCCESS on a 2xx after one attempt and signs the exact body sent', async () => {
    mockedPost.mockResolvedValue({ status: 200 });
    const { svc, createArgs, updateArgs } = makeService();

    const outcome = await svc.deliver('ws1', target, envelope);

    expect(outcome.status).toBe(WebhookDeliveryStatus.SUCCESS);
    expect(outcome.responseCode).toBe(200);
    expect(outcome.attempts).toBe(1);

    // PENDING row created first.
    expect(createArgs[0].data).toMatchObject({
      workspaceId: 'ws1',
      endpointId: 'wh1',
      event: 'task.created',
      status: WebhookDeliveryStatus.PENDING,
    });

    // Finalized to SUCCESS with a deliveredAt.
    expect(updateArgs[0].data).toMatchObject({
      status: WebhookDeliveryStatus.SUCCESS,
      responseCode: 200,
      attempts: 1,
    });
    expect(updateArgs[0].data.deliveredAt).toBeInstanceOf(Date);

    // The signature header verifies against the EXACT body bytes POSTed.
    const [url, body, config] = mockedPost.mock.calls[0];
    expect(url).toBe(target.url);
    expect(body).toBe(serializeEnvelope(envelope));
    expect(config.headers[EVENT_HEADER]).toBe('task.created');
    expect(config.headers[DELIVERY_HEADER]).toBe('d1');
    expect(verifySignature(target.secret, body, config.headers[SIGNATURE_HEADER])).toBe(true);
    expect(config.timeout).toBeGreaterThan(0);
  });

  it('retries on non-2xx up to 3 attempts then records FAILED with the last code', async () => {
    mockedPost
      .mockResolvedValueOnce({ status: 500 })
      .mockResolvedValueOnce({ status: 502 })
      .mockResolvedValueOnce({ status: 503 });
    const { svc, updateArgs } = makeService();

    const outcome = await svc.deliver('ws1', target, envelope);

    expect(mockedPost).toHaveBeenCalledTimes(3);
    expect(outcome.status).toBe(WebhookDeliveryStatus.FAILED);
    expect(outcome.attempts).toBe(3);
    expect(outcome.responseCode).toBe(503);
    expect(updateArgs[0].data).toMatchObject({
      status: WebhookDeliveryStatus.FAILED,
      attempts: 3,
      responseCode: 503,
    });
    expect(updateArgs[0].data.deliveredAt).toBeNull();
  });

  it('stops retrying and records SUCCESS as soon as a retry succeeds', async () => {
    mockedPost.mockResolvedValueOnce({ status: 500 }).mockResolvedValueOnce({ status: 204 });
    const { svc } = makeService();

    const outcome = await svc.deliver('ws1', target, envelope);

    expect(mockedPost).toHaveBeenCalledTimes(2);
    expect(outcome.status).toBe(WebhookDeliveryStatus.SUCCESS);
    expect(outcome.responseCode).toBe(204);
    expect(outcome.attempts).toBe(2);
  });

  it('records FAILED with a class word when the POST throws every time', async () => {
    mockedPost.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED 93.184.216.34:443'), { code: 'ECONNREFUSED' }),
    );
    const { svc, updateArgs } = makeService();

    const outcome = await svc.deliver('ws1', target, envelope);

    expect(mockedPost).toHaveBeenCalledTimes(3);
    expect(outcome.status).toBe(WebhookDeliveryStatus.FAILED);
    expect(updateArgs[0].data.error).toBe('refused');
    expect(updateArgs[0].data.responseCode).toBeNull();
  });

  it('NEVER throws even if the POST rejects (resilience)', async () => {
    mockedPost.mockRejectedValue(new Error('boom'));
    const { svc } = makeService();
    await expect(svc.deliver('ws1', target, envelope)).resolves.toBeDefined();
  });

  it('deliverToTargets fans out to every target and reports each outcome', async () => {
    mockedPost.mockResolvedValue({ status: 200 });
    const { svc } = makeService();

    const outcomes = await svc.deliverToTargets(
      'ws1',
      [target, { id: 'wh2', url: 'https://b.example.com', secret: 's2' }],
      envelope,
    );

    expect(outcomes).toHaveLength(2);
    expect(outcomes.every((o) => o.status === WebhookDeliveryStatus.SUCCESS)).toBe(true);
    expect(mockedPost).toHaveBeenCalledTimes(2);
  });
});

describe('WebhookDeliveryService send-time SSRF guard (PO-SSRF-1)', () => {
  const realEnv = process.env.NODE_ENV;
  const realFlag = process.env.PO_ALLOW_LOOPBACK_TARGETS;
  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
  });
  afterEach(() => {
    process.env.NODE_ENV = realEnv;
    if (realFlag === undefined) delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
    else process.env.PO_ALLOW_LOOPBACK_TARGETS = realFlag;
  });

  it.each([
    'https://127.0.0.1/hook',
    'http://localhost:4000/hook',
    'https://10.1.2.3/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::ffff:7f00:1]/hook',
    'https://169.254.169.254#@example.com/',
    // Saved while it resolved publicly, private by the time it is sent.
    'https://rebound.example.com/hook',
    'https://mixed.example.com/hook',
  ])('never POSTs to %s: zero POST attempts, FAILED, no retry', async (url) => {
    const { svc, updateArgs } = makeService();

    const outcome = await svc.deliver('ws1', { ...target, url }, envelope);

    expect(mockedPost).not.toHaveBeenCalled();
    expect(outcome.status).toBe(WebhookDeliveryStatus.FAILED);
    expect(outcome.attempts).toBe(0);
    expect(updateArgs[0].data).toMatchObject({
      status: WebhookDeliveryStatus.FAILED,
      responseCode: null,
      error: 'blocked',
    });
  });

  it('pins the socket to the vetted address, caps the response and follows no redirect', async () => {
    mockedPost.mockResolvedValue({ status: 200 });
    const { svc, lookup } = makeService();

    await svc.deliver('ws1', target, envelope);

    expect(lookup).toHaveBeenCalledTimes(1);
    const config = mockedPost.mock.calls[0][2];
    expect(config.maxRedirects).toBe(0);
    expect(config.proxy).toBe(false);
    expect(config.maxContentLength).toBeGreaterThan(0);
    expect(config.maxContentLength).toBeLessThanOrEqual(1024 * 1024);
    // Whatever name the socket layer asks for, the agent answers the vetted IP.
    for (const agent of [config.httpsAgent, config.httpAgent]) {
      const cb = jest.fn();
      agent.options.lookup('evil-rebind.example.com', {}, cb);
      expect(cb).toHaveBeenCalledWith(null, PUBLIC.address, 4);
    }
  });

  it('a redirect to a private address is a failed attempt, never followed', async () => {
    mockedPost.mockResolvedValue({
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
    });
    const { svc, updateArgs } = makeService();

    const outcome = await svc.deliver('ws1', target, envelope);

    expect(outcome.status).toBe(WebhookDeliveryStatus.FAILED);
    // Only ever the stored public url: the Location is never requested.
    expect(mockedPost.mock.calls.every((c) => c[0] === target.url)).toBe(true);
    expect(mockedPost.mock.calls.every((c) => c[2].maxRedirects === 0)).toBe(true);
    expect(updateArgs[0].data.responseCode).toBe(302);
    expect(JSON.stringify(updateArgs[0].data)).not.toContain('169.254');
  });

  it('re-resolves on every attempt (a rebind between retries is caught)', async () => {
    mockedPost.mockResolvedValue({ status: 500 });
    const { svc, lookup, updateArgs } = makeService();
    lookup
      .mockResolvedValueOnce([PUBLIC])
      .mockResolvedValueOnce([{ address: '10.0.0.9', family: 4 }]);

    const outcome = await svc.deliver('ws1', target, envelope);

    expect(mockedPost).toHaveBeenCalledTimes(1);
    expect(outcome.attempts).toBe(1);
    expect(updateArgs[0].data.error).toBe('blocked');
  });
});

describe('WebhookDelivery.error is a class word, never upstream text (F86-P3)', () => {
  const coded = (message: string, code: string) => Object.assign(new Error(message), { code });

  it.each([
    [coded('timeout of 5000ms exceeded', 'ECONNABORTED'), 'timeout'],
    [coded('connect ETIMEDOUT 93.184.216.34:443', 'ETIMEDOUT'), 'timeout'],
    [coded('getaddrinfo ENOTFOUND hooks.example.com', 'ENOTFOUND'), 'dns'],
    [coded('getaddrinfo EAI_AGAIN hooks.example.com', 'EAI_AGAIN'), 'dns'],
    [coded('connect ECONNREFUSED 93.184.216.34:8443', 'ECONNREFUSED'), 'refused'],
    [coded('certificate has expired', 'CERT_HAS_EXPIRED'), 'tls'],
    [coded('self-signed certificate', 'DEPTH_ZERO_SELF_SIGNED_CERT'), 'tls'],
    [
      coded("Hostname/IP does not match certificate's altnames", 'ERR_TLS_CERT_ALTNAME_INVALID'),
      'tls',
    ],
    [coded('unable to verify the first certificate', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'), 'tls'],
    [coded('wrong version number', 'EPROTO'), 'tls'],
    [coded('socket hang up', 'ECONNRESET'), 'network'],
    [coded('maxContentLength size of 65536 exceeded', 'ERR_BAD_RESPONSE'), 'network'],
    [new Error('boom'), 'network'],
    ['a string', 'network'],
  ])('%s is stored as %s, with the detail in the log under the delivery id', async (err, word) => {
    mockedPost.mockRejectedValue(err);
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, updateArgs } = makeService();

    await svc.deliver('ws1', target, envelope);

    expect(updateArgs[0].data.error).toBe(word);
    const raw = err instanceof Error ? err.message : String(err);
    // Nothing of the upstream text reaches the row.
    expect(JSON.stringify(updateArgs[0].data)).not.toContain(raw);
    expect(JSON.stringify(updateArgs[0].data)).not.toMatch(/93\.184|ECONN|ENOTFOUND|certificate/);
    // The operator still has it, keyed by the delivery id (the ref).
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/ref=d1.*class=/));
    expect(warned.mock.calls.some((c) => String(c[0]).includes(raw))).toBe(true);
  });

  it.each([
    [301, 'redirect'],
    [302, 'redirect'],
    [400, 'http_4xx'],
    [404, 'http_4xx'],
    [429, 'http_4xx'],
    [500, 'http_5xx'],
    [503, 'http_5xx'],
    [199, 'http_other'],
  ])('HTTP %i is stored as %s (the code stays in responseCode)', async (status, word) => {
    mockedPost.mockResolvedValue({ status, statusText: 'Internal detail from upstream' });
    const { svc, updateArgs } = makeService();

    await svc.deliver('ws1', target, envelope);

    expect(updateArgs[0].data.error).toBe(word);
    expect(updateArgs[0].data.responseCode).toBe(status);
    expect(JSON.stringify(updateArgs[0].data)).not.toContain('Internal detail');
  });

  it('reads the class from error.cause.code too, and never from the message', () => {
    expect(transportErrorClass({ cause: { code: 'ECONNREFUSED' } })).toBe('refused');
    expect(transportErrorClass(new Error('ECONNREFUSED ETIMEDOUT ENOTFOUND'))).toBe('network');
    expect(transportErrorClass(null)).toBe('network');
    expect(httpErrorClass(418)).toBe('http_4xx');
  });

  it('the secret and the signature never appear in a log line', async () => {
    mockedPost.mockRejectedValue(coded('connect ECONNREFUSED 93.184.216.34:443', 'ECONNREFUSED'));
    const lines: string[] = [];
    for (const level of ['warn', 'log', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((m: any) => {
        lines.push(String(m));
      });
    }
    const { svc } = makeService();

    await svc.deliver('ws1', target, envelope);

    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(target.secret);
    expect(lines.join('\n')).not.toMatch(/sha256=/);
  });
});

describe('shownDeliveryError: read-time mask for rows written before the classes (PO156-R2-P3-2)', () => {
  it('passes every class word and null through unchanged', () => {
    for (const word of [
      'blocked',
      'timeout',
      'dns',
      'tls',
      'refused',
      'redirect',
      'http_4xx',
      'http_5xx',
      'http_other',
      'network',
    ]) {
      expect(shownDeliveryError(word)).toBe(word);
    }
    expect(shownDeliveryError(null)).toBeNull();
  });

  it('shows anything else as "network": old raw text never leaves, whatever its shape', () => {
    for (const stored of [
      'connect ECONNREFUSED 10.20.30.40:6379',
      'getaddrinfo ENOTFOUND redis.internal.example.com',
      'timeout of 5000ms exceeded',
      'HTTP 503',
      'self-signed certificate in certificate chain',
      // Near misses are not class words either.
      'Refused',
      ' refused',
      'refused: 10.0.0.1',
      '',
    ]) {
      expect(shownDeliveryError(stored)).toBe('network');
    }
  });
});
