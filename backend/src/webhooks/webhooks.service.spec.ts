import { requestContext } from '../auth/web-app-session';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { WebhookDeliveryStatus } from '@prisma/client';
import { WEBHOOK_URL_REFUSED, WebhooksService } from './webhooks.service';

/**
 * Unit tests for WebhooksService. The workspace chokepoint is mocked to invoke
 * the callback with a fake tx (mirroring comments.service.spec) so we exercise
 * the service's validation, secret handling, and event-matching logic without a
 * DB.
 */
function makeService(tx: any) {
  const workspaceContext = {
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    runInWorkspace: jest.fn(async (_ws: string, _uid: any, fn: (t: any) => any) => fn(tx)),
  };
  const delivery = { deliver: jest.fn(), deliverToTargets: jest.fn() };
  const svc = new WebhooksService(workspaceContext as any, delivery as any);
  // Fake resolver (no network): the names below map to fixed answers,
  // everything else is a public address.
  (svc as any).lookup = async (host: string) => FAKE_DNS[host] ?? [PUBLIC];
  return { svc, workspaceContext, delivery };
}

const PUBLIC = { address: '93.184.216.34', family: 4 };
const FAKE_DNS: Record<string, { address: string; family: number }[]> = {
  localhost: [
    { address: '127.0.0.1', family: 4 },
    { address: '::1', family: 6 },
  ],
  'internal.example.com': [{ address: '10.0.0.5', family: 4 }],
  'mixed.example.com': [PUBLIC, { address: 'fd00::1', family: 6 }],
};

const user = { id: 'u1', email: 'a@x.co', keycloakId: 'kc1' } as any;

const endpointRow = (over: Partial<any> = {}) => ({
  id: 'wh1',
  workspaceId: 'ws1',
  url: 'https://hooks.example.com/in',
  secret: 'whsec_000000000000',
  events: ['task.created'],
  enabled: true,
  description: null,
  createdById: 'u1',
  createdAt: new Date('2026-06-18T00:00:00Z'),
  updatedAt: new Date('2026-06-18T00:00:00Z'),
  ...over,
});

describe('WebhooksService.create', () => {
  it('generates a secret, returns it ONCE, and never leaks it in the masked shape', async () => {
    const create = jest.fn(async ({ data }: any) =>
      endpointRow({ secret: data.secret, events: data.events }),
    );
    const { svc } = makeService({ webhookEndpoint: { create } });

    const res = await svc.create('ws1', user, {
      url: 'https://hooks.example.com/in',
      events: ['task.created', 'task.completed'],
    });

    // Secret returned once on create.
    expect(res.secret).toBeDefined();
    expect(res.secret.startsWith('whsec_')).toBe(true);
    // Masked hint is the last 4 chars, never the full secret.
    expect(res.secretHint).toBe(`…${res.secret.slice(-4)}`);
    expect((res as any).secret).not.toEqual(res.secretHint);
    // Persisted with enabled default + creator.
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ workspaceId: 'ws1', enabled: true, createdById: 'u1' }),
      }),
    );
  });

  it('dedupes requested events', async () => {
    const create = jest.fn(async ({ data }: any) => endpointRow({ events: data.events }));
    const { svc } = makeService({ webhookEndpoint: { create } });

    await svc.create('ws1', user, {
      url: 'https://h.example.com',
      events: ['task.created', 'task.created', 'task.completed'],
    });

    expect(create.mock.calls[0][0].data.events).toEqual(['task.created', 'task.completed']);
  });

  it('rejects an unknown event with 400', async () => {
    const { svc } = makeService({ webhookEndpoint: { create: jest.fn() } });
    await expect(
      svc.create('ws1', user, {
        url: 'https://h.example.com',
        events: ['task.created', 'bogus.event'],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects plain http to a non-loopback host', async () => {
    const { svc } = makeService({ webhookEndpoint: { create: jest.fn() } });
    await expect(
      svc.create('ws1', user, { url: 'http://hooks.example.com/in', events: ['task.created'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows http for localhost receivers with PO_ALLOW_LOOPBACK_TARGETS=1 only', async () => {
    expect(process.env.PO_ALLOW_LOOPBACK_TARGETS).toBe('1');
    const create = jest.fn(async ({ data }: any) => endpointRow({ url: data.url }));
    const { svc } = makeService({ webhookEndpoint: { create } });
    await expect(
      svc.create('ws1', user, { url: 'http://localhost:4000/hook', events: ['task.created'] }),
    ).resolves.toBeDefined();
  });
});

describe('WebhooksService loopback allowance keys off the flag, not NODE_ENV (PO-SSRF-1)', () => {
  const realEnv = process.env.NODE_ENV;
  const realFlag = process.env.PO_ALLOW_LOOPBACK_TARGETS;
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
  });
  afterEach(() => {
    process.env.NODE_ENV = realEnv;
    if (realFlag === undefined) delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
    else process.env.PO_ALLOW_LOOPBACK_TARGETS = realFlag;
  });

  it('refuses https://127.0.0.1 with NODE_ENV=test and the flag unset', async () => {
    const create = jest.fn();
    const { svc } = makeService({ webhookEndpoint: { create } });
    const err = await svc
      .create('ws1', user, { url: 'https://127.0.0.1/hook', events: ['task.created'] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe(WEBHOOK_URL_REFUSED);
    expect(create).not.toHaveBeenCalled();
  });

  it('allows https://127.0.0.1 once PO_ALLOW_LOOPBACK_TARGETS=1 is set', async () => {
    process.env.PO_ALLOW_LOOPBACK_TARGETS = '1';
    const create = jest.fn(async ({ data }: any) => endpointRow({ url: data.url }));
    const { svc } = makeService({ webhookEndpoint: { create } });
    await expect(
      svc.create('ws1', user, { url: 'https://127.0.0.1/hook', events: ['task.created'] }),
    ).resolves.toBeDefined();
  });
});

describe('WebhooksService url guard with PO_ALLOW_LOOPBACK_TARGETS unset (PO-SSRF-1)', () => {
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

  const REFUSED = [
    'http://localhost:4000/hook',
    'https://localhost:4000/hook',
    'http://127.0.0.1:8080/hook',
    'https://127.0.0.1/hook',
    'https://10.1.2.3/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://172.17.0.1/hook',
    'https://192.168.1.10/hook',
    'https://[::1]/hook',
    'https://[::ffff:7f00:1]/hook',
    'https://[64:ff9b::a9fe:a9fe]/hook',
    'https://[2002:7f00:1::1]/hook',
    'https://2130706433/hook',
    'https://169.254.169.254#@example.com/',
    'https://internal.example.com/hook',
    'https://mixed.example.com/hook',
    'http://hooks.example.com/in',
    'ftp://hooks.example.com/in',
    'not a url',
  ];

  it.each(REFUSED)('create refuses %s with the one fixed message', async (url) => {
    const create = jest.fn();
    const { svc } = makeService({ webhookEndpoint: { create } });
    const err = await svc.create('ws1', user, { url, events: ['task.created'] }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    // Same text for every reason: no oracle for what a host resolves to.
    expect(err.message).toBe(WEBHOOK_URL_REFUSED);
    expect(create).not.toHaveBeenCalled();
  });

  it.each(REFUSED)('update refuses %s and writes nothing', async (url) => {
    const findUnique = jest.fn(async () => endpointRow());
    const update = jest.fn();
    const { svc } = makeService({ webhookEndpoint: { findUnique, update } });
    const err = await svc.update('ws1', user, 'wh1', { url }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe(WEBHOOK_URL_REFUSED);
    expect(update).not.toHaveBeenCalled();
  });

  it('still accepts an https url on a public host', async () => {
    const create = jest.fn(async ({ data }: any) => endpointRow({ url: data.url }));
    const { svc } = makeService({ webhookEndpoint: { create } });
    await expect(
      svc.create('ws1', user, { url: 'https://hooks.example.com/in', events: ['task.created'] }),
    ).resolves.toBeDefined();
  });
});

describe('WebhooksService.update', () => {
  it('rotates the secret and returns the NEW one once', async () => {
    const findUnique = jest.fn(async () => endpointRow());
    const update = jest.fn(async ({ data }: any) => endpointRow({ secret: data.secret }));
    const { svc } = makeService({ webhookEndpoint: { findUnique, update } });

    const res = (await svc.update('ws1', user, 'wh1', { rotateSecret: true })) as any;

    expect(res.secret).toBeDefined();
    expect(res.secret).not.toBe('whsec_000000000000');
    expect(update.mock.calls[0][0].data.secret).toBe(res.secret);
  });

  it('does NOT return a secret on a normal update', async () => {
    const findUnique = jest.fn(async () => endpointRow());
    const update = jest.fn(async () => endpointRow({ enabled: false }));
    const { svc } = makeService({ webhookEndpoint: { findUnique, update } });

    const res = (await svc.update('ws1', user, 'wh1', { enabled: false })) as any;
    expect(res.secret).toBeUndefined();
    expect(res.secretHint).toBeDefined();
  });

  it('404s when the endpoint is not in the workspace', async () => {
    const findUnique = jest.fn(async () => null);
    const { svc } = makeService({ webhookEndpoint: { findUnique, update: jest.fn() } });
    await expect(svc.update('ws1', user, 'missing', { enabled: false })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('WebhooksService.findEnabledTargetsForEvent', () => {
  it('queries enabled endpoints whose events[] contains the event and maps to targets', async () => {
    const findMany = jest.fn(async () => [
      { id: 'wh1', url: 'https://a.example.com', secret: 's1' },
      { id: 'wh2', url: 'https://b.example.com', secret: 's2' },
    ]);
    const { svc } = makeService({ webhookEndpoint: { findMany } });

    const targets = await svc.findEnabledTargetsForEvent('ws1', 'task.created');

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: 'ws1', enabled: true, events: { has: 'task.created' } },
        select: { id: true, url: true, secret: true },
      }),
    );
    expect(targets).toEqual([
      { id: 'wh1', url: 'https://a.example.com', secret: 's1' },
      { id: 'wh2', url: 'https://b.example.com', secret: 's2' },
    ]);
  });

  it('returns [] when no endpoint subscribes to the event', async () => {
    const { svc } = makeService({ webhookEndpoint: { findMany: jest.fn(async () => []) } });
    expect(await svc.findEnabledTargetsForEvent('ws1', 'task.completed')).toEqual([]);
  });
});

describe('WebhooksService.sendTest', () => {
  it('dispatches a signed ping through the delivery engine', async () => {
    const findUnique = jest.fn(async () => endpointRow());
    const { svc, delivery } = makeService({ webhookEndpoint: { findUnique } });
    (delivery.deliver as jest.Mock).mockResolvedValue({
      deliveryId: 'd1',
      status: WebhookDeliveryStatus.SUCCESS,
      responseCode: 200,
      attempts: 1,
    });

    const res = await svc.sendTest('ws1', user, 'wh1');

    expect(delivery.deliver).toHaveBeenCalledWith(
      'ws1',
      { id: 'wh1', url: 'https://hooks.example.com/in', secret: 'whsec_000000000000' },
      expect.objectContaining({ event: 'ping', workspaceId: 'ws1' }),
    );
    expect(res).toEqual({ deliveryId: 'd1', status: WebhookDeliveryStatus.SUCCESS });
  });
});

describe('WebhooksService.list', () => {
  it('never returns a raw secret', async () => {
    const findMany = jest.fn(async () => [
      endpointRow(),
      endpointRow({ id: 'wh2', secret: 'whsec_000000000000' }),
    ]);
    const { svc } = makeService({ webhookEndpoint: { findMany } });

    const rows = await svc.list('ws1', user);
    for (const r of rows) {
      expect((r as any).secret).toBeUndefined();
      expect(r.secretHint.startsWith('…')).toBe(true);
    }
  });

  it('PO-B93-3: pins workspaceId in the findMany where clause', async () => {
    const findMany = jest.fn(async () => [endpointRow()]);
    const { svc } = makeService({ webhookEndpoint: { findMany } });

    await svc.list('ws1', user);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: 'ws1' } }),
    );
  });
});

describe('WebhooksService.listDeliveries (F86-P3: no raw upstream text)', () => {
  it('returns class words as stored and masks rows written before the classes existed', async () => {
    const rows = [
      { id: 'd1', endpointId: 'wh1', status: WebhookDeliveryStatus.FAILED, error: 'refused' },
      {
        id: 'd2',
        endpointId: 'wh1',
        status: WebhookDeliveryStatus.FAILED,
        error: 'connect ECONNREFUSED 10.20.30.40:6379',
      },
      { id: 'd3', endpointId: 'wh1', status: WebhookDeliveryStatus.FAILED, error: 'HTTP 503' },
      { id: 'd4', endpointId: 'wh1', status: WebhookDeliveryStatus.SUCCESS, error: null },
    ];
    const { svc } = makeService({
      webhookEndpoint: { findUnique: jest.fn(async () => endpointRow()) },
      webhookDelivery: {
        findMany: jest.fn(async () => rows),
        count: jest.fn(async () => rows.length),
      },
    });

    const res = await svc.listDeliveries('ws1', user, 'wh1', {});

    expect(res.data.map((d) => d.error)).toEqual(['refused', 'network', 'network', null]);
    expect(JSON.stringify(res)).not.toMatch(/10\.20|ECONNREFUSED|6379/);
    expect(res.total).toBe(4);
  });

  it('PO-B93-3: pins workspaceId in the delivery findMany + count where clauses', async () => {
    const findMany = jest.fn(async () => []);
    const count = jest.fn(async () => 0);
    const { svc } = makeService({
      webhookEndpoint: { findUnique: jest.fn(async () => endpointRow()) },
      webhookDelivery: { findMany, count },
    });

    await svc.listDeliveries('ws1', user, 'wh1', {});

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: 'ws1', endpointId: 'wh1' }),
      }),
    );
    expect(count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: 'ws1', endpointId: 'wh1' }),
      }),
    );
  });
});

describe('WebhooksService - PO-SCOPE-3 single-id lookups and writes carry the workspace', () => {
  it('findOne pins workspaceId next to id in the findUnique where clause', async () => {
    const findUnique = jest.fn(async () => endpointRow());
    const { svc } = makeService({ webhookEndpoint: { findUnique } });

    await svc.findOne('ws1', user, 'wh1');

    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'wh1', workspaceId: 'ws1' } });
  });

  it('update pins workspaceId in the existence check and the update write', async () => {
    const findUnique = jest.fn(async () => endpointRow());
    const update = jest.fn(async () => endpointRow({ enabled: false }));
    const { svc } = makeService({ webhookEndpoint: { findUnique, update } });

    await svc.update('ws1', user, 'wh1', { enabled: false });

    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'wh1', workspaceId: 'ws1' } });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'wh1', workspaceId: 'ws1' } }),
    );
  });

  // A row that lives in ANOTHER workspace. The fake DB has no RLS: it hands
  // the row back unless the where clause pins workspaceId to the caller's ws
  // (then it returns null). On main (where = { id } only) the row is returned,
  // so the 404 expectations below FAIL without the PO-SCOPE-3 pin.
  const foreignFindUnique = () => {
    const foreign = endpointRow({ workspaceId: 'ws-foreign' });
    return jest.fn(async ({ where }: any) =>
      where.workspaceId === undefined || where.workspaceId === foreign.workspaceId ? foreign : null,
    );
  };

  it('update 404s when the row belongs to another workspace (mock returns null)', async () => {
    const findUnique = foreignFindUnique();
    const update = jest.fn();
    const { svc } = makeService({ webhookEndpoint: { findUnique, update } });

    await expect(svc.update('ws1', user, 'wh1', { enabled: false })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('remove pins workspaceId in the existence check and the delete', async () => {
    const findUnique = jest.fn(async () => endpointRow());
    const del = jest.fn(async () => endpointRow());
    const { svc } = makeService({ webhookEndpoint: { findUnique, delete: del } });

    await svc.remove('ws1', user, 'wh1');

    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'wh1', workspaceId: 'ws1' } });
    expect(del).toHaveBeenCalledWith({ where: { id: 'wh1', workspaceId: 'ws1' } });
  });

  it('remove 404s when the row belongs to another workspace (mock returns null)', async () => {
    const findUnique = foreignFindUnique();
    const del = jest.fn();
    const { svc } = makeService({ webhookEndpoint: { findUnique, delete: del } });

    await expect(svc.remove('ws1', user, 'wh1')).rejects.toBeInstanceOf(NotFoundException);
    expect(del).not.toHaveBeenCalled();
  });
});

// Existing service cases exercise an authenticated Project-Ops web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
