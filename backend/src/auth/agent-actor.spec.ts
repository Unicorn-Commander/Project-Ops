import { generateKeyPairSync, randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { ConfigService } from '@nestjs/config';
import { ForbiddenException } from '@nestjs/common';
import { MembershipStatus, UserRole } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { AuditService } from '../audit/audit.service';
import { MembershipService } from '../common/workspace/membership.service';
import { PrismaService } from '../prisma/prisma.service';
import { McpService } from '../mcp/mcp.service';
import { McpController } from '../mcp/mcp.controller';
import { validateEnv } from '../config/env.validation';
import { ProjectOpsTools } from '../mcp/mcp.tools';
import { EXCLUDED_FROM_OPEN_WORK } from '../tasks/open-work-statuses';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { clearJwksKeysForUri, setJwksKeyForUri } from '../test-compat/jwks-rsa';
import { AgentActorService } from './agent-actor.service';
import { AGENT_ACTOR_READ_TOOLS } from './agent-actor.policy';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';

const issuer = 'https://brigade.example.com';
const testTime = Math.floor(Date.now() / 1000);
const workspaceId = '019e50a3-d995-723f-ab66-0f765f92c0f4';
const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const localSecret = randomBytes(48).toString('hex');
const person = {
  id: 'local-person-row',
  keycloakId: 'person-keycloak-sub-123',
  email: 'reader@example.com',
  role: UserRole.STAFF,
  isActive: true,
};
const handlers = new Map<string, (args: any) => Promise<any>>();
setMcpToolRegistration((name, _schema, handler) => handlers.set(name, handler));

function claims(overrides: Record<string, unknown> = {}) {
  const now = testTime;
  return {
    iss: issuer,
    sub: person.keycloakId,
    act: { sub: 'agent:sample-reader', client_id: 'brigade' },
    aud: 'project-ops',
    workspace_id: workspaceId,
    scopes: ['read:projects', 'read:tasks'],
    iat: now,
    nbf: now,
    exp: now + 300,
    jti: randomUUID(),
    ...overrides,
  };
}

function signed(payload = claims()) {
  return jwt.sign(payload, keyPair.privateKey, { algorithm: 'RS256', keyid: 'runtime-key' });
}

function harness(configOverrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    JWT_SECRET: localSecret,
    BRIGADE_TRUSTED_ISSUERS: issuer,
    PROJECT_OPS_AGENT_ACTOR_ENABLED: 'true',
    PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID: workspaceId,
    PROJECT_OPS_AGENT_ACTOR_AGENTS: 'agent:sample-reader',
    ...configOverrides,
  };
  const config = {
    get: (key: string, fallback?: unknown) => values[key] ?? fallback,
  } as ConfigService;
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ ...person }) as any) },
    membership: { findUnique: jest.fn(async () => ({ status: MembershipStatus.ACTIVE }) as any) },
  };
  const audit = { log: jest.fn(async () => ({ id: randomUUID() }) as any) };
  const membership = new MembershipService(prisma as unknown as PrismaService, config);
  const service = new AgentActorService(
    config,
    prisma as unknown as PrismaService,
    membership,
    audit as unknown as AuditService,
  );
  const legacy = { validateJwtPayload: jest.fn(async () => ({ ...person })) };
  const strategy = new JwtStrategy(config, legacy as unknown as AuthService, service);
  return { strategy, prisma, audit, legacy, service };
}

function authenticate(strategy: JwtStrategy, token: string, requestOverrides: any = {}) {
  return new Promise<{ kind: string; value: any }>((resolve) => {
    // Passport clones the strategy per request; use the same lifecycle here,
    // while retaining the singleton replay store under concurrent requests.
    const instance = Object.create(strategy) as any;
    instance.success = (user: unknown) => resolve({ kind: 'success', value: user });
    instance.fail = () => resolve({ kind: 'fail', value: null });
    instance.error = (error: unknown) => resolve({ kind: 'error', value: error });
    instance.authenticate({
      method: 'POST',
      path: '/api/v1/mcp',
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_project_open_tasks',
          arguments: { projectNumber: 'P-00182', secretInput: 'do-not-audit' },
        },
      },
      ...requestOverrides,
      headers: { authorization: `Bearer ${token}`, ...requestOverrides.headers },
    });
  });
}

async function buildServer(user: any, resolvedWorkspace = workspaceId) {
  const noop = {} as any;
  const workspace = {
    resolve: () => resolvedWorkspace,
    resolveAuthorized: async () => resolvedWorkspace,
  } as any;
  const service = new McpService(
    noop,
    noop,
    noop,
    workspace,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    noop,
    { nextProjectNumber: async () => 'P-00001' } as any,
  );
  await service.createServerForUser(
    user,
    user.__agentActor.scopes,
    null,
    workspaceId,
    null,
    workspaceId,
  );
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(testTime * 1000);
  setJwksKeyForUri(
    `${issuer}/.well-known/jwks.json`,
    'runtime-key',
    keyPair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  );
  handlers.clear();
});
afterEach(() => {
  jest.restoreAllMocks();
  clearJwksKeysForUri();
});

describe('Brigade agent-actor MCP pilot (runtime signed tokens, offline JWKS)', () => {
  it('publishes only the two required read scopes for the pilot tool', () => {
    const manifest = JSON.parse(readFileSync('../frontend/public/.well-known/mcps.json', 'utf8'));
    const tool = manifest.tools.find(
      (item: { name: string }) => item.name === 'get_project_open_tasks',
    );
    expect(tool).toMatchObject({
      read_only: true,
      scopes_required: ['read:projects', 'read:tasks'],
    });
  });

  it('runs a read as the existing person and audits only identity and admission metadata', async () => {
    const h = harness();
    const payload = claims();
    const token = signed(payload);
    const result = await authenticate(h.strategy, token);
    expect(result.kind).toBe('success');
    expect(result.value.id).toBe(person.id);
    expect(result.value.__ucUid).toBe(person.keycloakId);
    expect(h.prisma.user.findUnique).toHaveBeenCalledWith({
      where: { keycloakId: person.keycloakId },
    });
    expect(h.prisma.membership.findUnique).toHaveBeenCalledWith({
      where: { userKey_workspaceId: { userKey: person.keycloakId, workspaceId } },
    });
    expect(h.legacy.validateJwtPayload).not.toHaveBeenCalled();
    const read = jest
      .spyOn(ProjectOpsTools.prototype, 'listProjectTasks')
      .mockResolvedValue({ project: { projectNumber: 'P-00182' }, tasks: [] } as any);
    await buildServer(result.value);
    await handlers.get('get_project_open_tasks')!({ projectNumber: 'P-00182' });
    expect(read).toHaveBeenCalledWith(result.value, { projectNumber: 'P-00182' }, true);
    expect(h.audit.log).toHaveBeenCalledTimes(1);
    expect(h.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: person.id,
        workspaceId,
        details: {
          subject: person.keycloakId,
          person: person.keycloakId,
          actor: 'agent:sample-reader',
          client: 'brigade',
          workspace: workspaceId,
          tool: 'get_project_open_tasks',
          decision: 'allow',
          reason: 'authorized',
          jti: payload.jti,
          scopes: ['read:projects', 'read:tasks'],
        },
      }),
    );
    const auditText = JSON.stringify(h.audit.log.mock.calls);
    expect(auditText).not.toContain(token);
    expect(auditText).not.toContain('do-not-audit');
  });

  it('pins the open-task read to the addressed workspace and visible project', async () => {
    const h = harness();
    const admitted = await authenticate(h.strategy, signed());
    expect(admitted.kind).toBe('success');

    let addressedWorkspace = workspaceId;
    const projectFindFirst = jest.fn(async (query: any) => {
      const selectedWorkspace = query.where.AND[2].workspaceId;
      return selectedWorkspace === workspaceId
        ? {
            id: 'fictional-project',
            projectNumber: 'P-00182',
            title: 'Pilot',
            status: 'IN_PROGRESS',
          }
        : null;
    });
    const taskFindMany = jest.fn(async (_query: any) => []);
    const taskCount = jest.fn(async (_query: any) => 0);
    const tx = {
      project: { findFirst: projectFindFirst },
      task: { findMany: taskFindMany, count: taskCount },
    };
    const workspace = {
      resolveAuthorized: async () => addressedWorkspace,
      runForUser: async (_user: unknown, fn: (client: any) => Promise<any>) => fn(tx),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );

    const result = await tools.listProjectTasks(admitted.value, { projectNumber: 'P-00182' }, true);
    expect(result).toMatchObject({ project: { projectNumber: 'P-00182' }, tasks: [], total: 0 });
    expect(projectFindFirst.mock.calls[0][0].where.AND).toContainEqual({ workspaceId });
    expect(taskFindMany.mock.calls[0][0].where).toEqual({
      projectId: 'fictional-project',
      workspaceId,
      status: { notIn: EXCLUDED_FROM_OPEN_WORK },
    });
    expect(EXCLUDED_FROM_OPEN_WORK).toEqual(['COMPLETED', 'CANCELLED', 'BACKLOG']);

    addressedWorkspace = '019e50a3-d995-723f-ab66-0f765f92c0f5';
    await expect(
      tools.listProjectTasks(admitted.value, { projectNumber: 'P-00182' }, true),
    ).rejects.toThrow('Agent actor denied');
    expect(taskFindMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['wrong audience', { aud: 'accounting-ops' }],
    ['audience array', { aud: ['project-ops'] }],
    ['missing act', { act: undefined }],
    ['wrong client', { act: { sub: 'agent:sample-reader', client_id: 'other' } }],
    ['missing actor', { act: { client_id: 'brigade' } }],
    ['unnamed agent', { act: { sub: 'agent:another-reader', client_id: 'brigade' } }],
    ['wrong workspace', { workspace_id: '019e50a3-d995-723f-ab66-0f765f92c0f5' }],
    ['missing workspace', { workspace_id: undefined }],
    ['tenant alias only', { workspace_id: undefined, tenant_id: workspaceId }],
    ['missing jti', { jti: undefined }],
    ['missing scopes', { scopes: undefined }],
    ['empty scopes', { scopes: [] }],
    ['wrong scope spelling', { scopes: ['projects:read'] }],
    ['missing project scope', { scopes: ['read:tasks'] }],
    ['missing task scope', { scopes: ['read:projects'] }],
    ['write scopes', { scopes: ['write:projects'] }],
    ['write scope alongside reads', { scopes: ['read:projects', 'read:tasks', 'write:tasks'] }],
    ['long lifetime', { exp: testTime + 301 }],
    ['future iat', { iat: testTime + 30 }],
    ['zero lifetime', { exp: testTime }],
    [
      'expired',
      {
        iat: testTime - 60,
        nbf: testTime - 60,
        exp: testTime - 1,
      },
    ],
    ['future nbf', { nbf: testTime + 60 }],
    ['untrusted issuer', { iss: 'https://untrusted.example.com' }],
  ])('refuses %s', async (_label, override) => {
    const h = harness();
    const result = await authenticate(h.strategy, signed(claims(override)));
    expect(result.kind).not.toBe('success');
    expect(h.legacy.validateJwtPayload).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong audience', { aud: 'accounting-ops' }],
    ['wrong workspace', { workspace_id: '019e50a3-d995-723f-ab66-0f765f92c0f5' }],
    ['unknown actor', { act: { sub: 'agent:unlisted', client_id: 'brigade' } }],
    ['write scope', { scopes: ['read:projects', 'read:tasks', 'write:tasks'] }],
  ])('audits a fixed denial for %s', async (_label, override) => {
    const h = harness();
    const token = signed(claims(override));
    const result = await authenticate(h.strategy, token);
    expect(result.value.getStatus()).toBe(403);
    expect(result.value.getResponse().message).toBe('Agent actor denied');
    expect(h.audit.log).toHaveBeenCalledTimes(1);
    expect(h.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId,
        details: expect.objectContaining({ decision: 'deny', workspace: workspaceId }),
      }),
    );
    expect(JSON.stringify(h.audit.log.mock.calls)).not.toContain(token);
  });

  it.each(['false', ''])('refuses with flag disabled (%s)', async (flag) => {
    const h = harness({ PROJECT_OPS_AGENT_ACTOR_ENABLED: flag });
    expect((await authenticate(h.strategy, signed())).kind).toBe('error');
    expect(h.prisma.user.findUnique).not.toHaveBeenCalled();
    expect(h.audit.log).not.toHaveBeenCalled();
    expect(h.legacy.validateJwtPayload).not.toHaveBeenCalled();
  });

  it.each(['customer-ops', 'brigade'])(
    'preserves legacy %s token resolution while off',
    async (client) => {
      const h = harness({ PROJECT_OPS_AGENT_ACTOR_ENABLED: 'false' });
      expect(
        (await authenticate(h.strategy, signed(claims({ act: { client_id: client } })))).kind,
      ).toBe('success');
      expect(h.legacy.validateJwtPayload).toHaveBeenCalledTimes(1);
      expect(h.audit.log).not.toHaveBeenCalled();
    },
  );

  it.each(['PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID', 'PROJECT_OPS_AGENT_ACTOR_AGENTS'])(
    'requires %s',
    async (key) => {
      const h = harness({ [key]: '' });
      expect((await authenticate(h.strategy, signed())).kind).toBe('error');
    },
  );

  it.each([null, { status: MembershipStatus.REVOKED }, { status: MembershipStatus.SUSPENDED }])(
    'refuses absent/inactive membership even with tenancy off',
    async (membership) => {
      const h = harness({ PROJECT_OPS_TENANCY_ENABLED: 'false' });
      h.prisma.membership.findUnique.mockResolvedValue(membership);
      const result = await authenticate(h.strategy, signed());
      expect(result.value).toBeInstanceOf(ForbiddenException);
      expect(h.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({ decision: 'deny', reason: 'person_membership' }),
        }),
      );
    },
  );

  it.each([null, { ...person, isActive: false }, { ...person, role: UserRole.CLIENT }])(
    'refuses unknown, disabled, or portal-only people',
    async (user) => {
      const h = harness();
      h.prisma.user.findUnique.mockResolvedValue(user);
      expect((await authenticate(h.strategy, signed())).kind).toBe('error');
    },
  );

  it.each([
    { headers: { 'x-workspace-id': 'different-workspace' } },
    { workspaceId: 'different-workspace' },
    { headers: { 'x-uc-uid': 'different-person' } },
    { params: { workspaceId: 'different-workspace' } },
    { path: '/api/v1/projects' },
    { method: 'GET' },
    {
      body: [{ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_project_open_tasks' } }],
    },
    { body: { jsonrpc: '2.0', method: 'initialize', id: 1 } },
  ])('refuses request outside the single-call boundary: %j', async (request) => {
    const h = harness();
    expect((await authenticate(h.strategy, signed(), request)).kind).toBe('error');
  });

  it.each([
    'create_project',
    'list_members',
    'list_project_tasks',
    'unknown_tool',
    'toString',
    '__proto__',
  ])('returns 403 for non-allowlisted %s despite scopes', async (tool) => {
    const h = harness();
    const result = await authenticate(
      h.strategy,
      signed(claims({ scopes: ['read:projects', 'read:tasks', 'write:projects'] })),
      {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool } },
      },
    );
    expect(result.value.getStatus()).toBe(403);
    expect(h.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ decision: 'deny', tool }) }),
    );
  });

  it('allows only the paired project and task read scopes', async () => {
    for (const tool of AGENT_ACTOR_READ_TOOLS) {
      const h = harness();
      const result = await authenticate(h.strategy, signed(claims()), {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool } },
      });
      expect(result.kind).toBe('success');
    }
  });

  it('atomically rejects simultaneous and subsequent reuse of a jti', async () => {
    const h = harness();
    const token = signed();
    const results = await Promise.all([
      authenticate(h.strategy, token),
      authenticate(h.strategy, token),
    ]);
    expect(results.filter((result) => result.kind === 'success')).toHaveLength(1);
    expect((await authenticate(h.strategy, token)).kind).toBe('error');
    expect(h.audit.log).toHaveBeenCalledTimes(3);
    expect(h.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ decision: 'deny', reason: 'replay' }),
      }),
    );
  });

  it('fails closed if audit is unavailable and consumes the bearer', async () => {
    const h = harness();
    h.audit.log.mockResolvedValue(null);
    const token = signed();
    expect((await authenticate(h.strategy, token)).kind).toBe('error');
    h.audit.log.mockResolvedValue({ id: randomUUID() });
    expect((await authenticate(h.strategy, token)).kind).toBe('error');
  });

  it('rejects invalid signatures and local HS256 impersonation of Brigade', async () => {
    const h = harness();
    const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forged = jwt.sign(claims(), otherKey.privateKey, {
      algorithm: 'RS256',
      keyid: 'runtime-key',
    });
    expect((await authenticate(h.strategy, forged)).kind).toBe('fail');
    const local = jwt.sign(claims(), localSecret, { algorithm: 'HS256' });
    expect((await authenticate(h.strategy, local)).kind).toBe('fail');
    expect(h.prisma.user.findUnique).not.toHaveBeenCalled();
    expect(h.audit.log).not.toHaveBeenCalled();
  });

  it('threads the person, scopes and workspace through the controller without the bearer', async () => {
    const h = harness();
    const token = signed();
    const result = await authenticate(h.strategy, token);
    const connect = jest.fn(async () => {
      throw new Error('Stop before transport IO');
    });
    const mcp = { createServerForUser: jest.fn(async () => ({ connect })) };
    const workspace = { resolveFederationDelegation: jest.fn(async () => ({ kind: 'none' })) };
    const config = new ConfigService({
      PUBLIC_API_BASE_URL: 'https://api.example.com/ignored-path',
      API_PREFIX: '/api/v2/',
    });
    const controller = new McpController(mcp as any, workspace as any, config);
    const response = { on: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.handle(
      {
        user: result.value,
        workspaceId,
        headers: { authorization: `Bearer ${token}` },
      } as any,
      response as any,
    );
    expect(mcp.createServerForUser).toHaveBeenCalledWith(
      result.value,
      ['read:projects', 'read:tasks'],
      null,
      workspaceId,
      undefined,
      workspaceId,
      'https://api.example.com/api/v2',
    );
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('consumes a denied tool attempt before a retry with the same token', async () => {
    const h = harness();
    const token = signed(claims({ scopes: ['write:projects', 'read:projects', 'read:tasks'] }));
    const denied = await authenticate(h.strategy, token, {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_project' } },
    });
    expect(denied.value.getStatus()).toBe(403);
    expect((await authenticate(h.strategy, token)).kind).toBe('error');
    expect(h.audit.log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ decision: 'deny', reason: 'replay' }),
      }),
    );
  });

  it('removes expired replay entries without evicting live entries', async () => {
    const h = harness();
    const payload = claims();
    expect((await authenticate(h.strategy, signed(payload))).kind).toBe('success');
    jest.spyOn(Date, 'now').mockReturnValue((testTime + 301) * 1000);
    const next = claims({ iat: testTime + 301, nbf: testTime + 301, exp: testTime + 601 });
    expect((await authenticate(h.strategy, signed(next))).kind).toBe('success');
    expect((h.service as any).seen.size).toBe(1);
    expect((h.service as any).seen.has(JSON.stringify([issuer, payload.jti]))).toBe(false);
  });

  it('requires the pilot configuration at startup only when explicitly enabled', () => {
    const base = { NODE_ENV: 'test', DATABASE_URL: 'postgresql://db.example.com/project_ops' };
    expect(() => validateEnv(base)).not.toThrow();
    expect(() => validateEnv({ ...base, PROJECT_OPS_AGENT_ACTOR_ENABLED: 'true' })).toThrow(
      /PROJECT_OPS_AGENT_ACTOR/,
    );
    expect(() =>
      validateEnv({
        ...base,
        PROJECT_OPS_AGENT_ACTOR_ENABLED: 'true',
        PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID: workspaceId,
        PROJECT_OPS_AGENT_ACTOR_AGENTS: 'agent:sample-reader',
      }),
    ).not.toThrow();
  });

  it('keeps the MCP dispatcher bound to one authorized tool and one invocation', async () => {
    const h = harness();
    const result = await authenticate(h.strategy, signed());
    const read = jest
      .spyOn(ProjectOpsTools.prototype, 'listProjectTasks')
      .mockResolvedValue({ project: { projectNumber: 'P-00182' }, tasks: [] } as any);
    const write = jest.spyOn(ProjectOpsTools.prototype, 'createProject');
    await buildServer(result.value);
    expect((await handlers.get('create_project')!({})).isError).toBe(true);
    expect((await handlers.get('list_project_tasks')!({})).isError).toBe(true);
    await handlers.get('get_project_open_tasks')!({ projectNumber: 'P-00182' });
    expect((await handlers.get('get_project_open_tasks')!({})).isError).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('returns a fixed denial when the tool workspace drifts after admission', async () => {
    const h = harness();
    const admitted = await authenticate(h.strategy, signed());
    expect(admitted.kind).toBe('success');
    const read = jest.spyOn(ProjectOpsTools.prototype, 'listProjectTasks');
    await buildServer(admitted.value, '019e50a3-d995-723f-ab66-0f765f92c0f5');
    const denied = await handlers.get('get_project_open_tasks')!({ projectNumber: 'P-00182' });
    expect(JSON.parse(denied.content[0].text)).toEqual({
      statusCode: 403,
      error: 'agent_actor_denied',
    });
    expect(read).not.toHaveBeenCalled();
  });
});
