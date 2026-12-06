import {
  assertWebAppChange,
  classifyAuthenticatedRequest,
  requestContext,
  webAppSessionContext,
} from './web-app-session';
import { Controller, Get, INestApplication, Post, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { generateKeyPairSync } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { JwtStrategy } from './strategies/jwt.strategy';
import { AuthService } from './auth.service';
import { setJwksPublicKey } from '../test-compat/jwks-rsa';
import { PatService } from './pat/pat.service';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { WorkspaceInvitationsService } from '../workspaces/workspace-invitations.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { UsersService } from '../users/users.service';
import { ContactsService } from '../contacts/contacts.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { ProjectMembersService } from '../projects/project-members.service';
import { ProjectOpsTools } from '../mcp/mcp.tools';

const config = {
  get: (key: string) =>
    ({
      KEYCLOAK_CLIENT_ID: 'project-ops',
      KEYCLOAK_URL: 'https://sso.example.com',
      KEYCLOAK_REALM: 'example',
    })[key],
} as any;
const realm = 'https://sso.example.com/realms/example';
const callers = [
  [
    'PO Keycloak',
    { verifiedJwt: { alg: 'RS256', payload: { iss: realm, azp: 'project-ops', sid: 's' } } },
    true,
  ],
  [
    'PO local',
    { verifiedJwt: { alg: 'HS256', payload: { po_session: true } }, localWebSessionVerified: true },
    true,
  ],
  ['forged shared marker', { verifiedJwt: { alg: 'HS256', payload: { po_session: true } } }, false],
  ['legacy local', { verifiedJwt: { alg: 'HS256', payload: { sub: 'u' } } }, false],
  [
    'sibling browser',
    { verifiedJwt: { alg: 'RS256', payload: { iss: realm, azp: 'meeting-ops-prod', sid: 's' } } },
    false,
  ],
  [
    'connector',
    { verifiedJwt: { alg: 'RS256', payload: { iss: realm, azp: 'self-registered', sid: 's' } } },
    false,
  ],
  ['full-scope PAT', { pat: { scopes: ['write:projects', 'write:users'] } }, false],
  ['Brigade-style machine', { verifiedJwt: { alg: 'HS256', payload: { sub: 'u' } } }, false],
] as const;

const user = { id: 'u' } as any;
const httpWrites = jest.fn();

@Controller('api/v1')
@UseGuards(JwtAuthGuard)
class FenceRouteFixture {
  @Get('projects')
  projects() {
    return { projects: [], total: 0 };
  }

  @Post('workspaces/:workspaceId/members')
  addMember() {
    assertWebAppChange();
    httpWrites();
    return { status: 'pending' };
  }
}
const serviceMethods: [string, any, string, unknown[]][] = [
  ['PAT create', PatService.prototype, 'create', [user, { name: 'fixture' }]],
  ['PAT revoke', PatService.prototype, 'revoke', ['u', 'p']],
  [
    'workspace add member',
    WorkspacesService.prototype,
    'addMember',
    [user, 'w', { email: 'member' }],
  ],
  ['workspace role', WorkspacesService.prototype, 'updateMemberRole', [user, 'w', 'u', 'MEMBER']],
  ['workspace remove member', WorkspacesService.prototype, 'removeMember', [user, 'w', 'u']],
  [
    'workspace pause member',
    WorkspacesService.prototype,
    'setMemberPaused',
    [user, 'w', 'u', true],
  ],
  [
    'workspace resume member',
    WorkspacesService.prototype,
    'setMemberPaused',
    [user, 'w', 'u', false],
  ],
  [
    'invitation create',
    WorkspaceInvitationsService.prototype,
    'create',
    [user, 'w', 'member', 'MEMBER'],
  ],
  ['invitation revoke', WorkspaceInvitationsService.prototype, 'revoke', [user, 'w', 'i']],
  ['webhook create', WebhooksService.prototype, 'create', ['w', user, {}]],
  ['webhook update', WebhooksService.prototype, 'update', ['w', user, 'e', {}]],
  ['webhook remove', WebhooksService.prototype, 'remove', ['w', user, 'e']],
  ['webhook test', WebhooksService.prototype, 'sendTest', ['w', user, 'e']],
  ['user create', UsersService.prototype, 'create', [{}]],
  ['user workspace create', UsersService.prototype, 'createInWorkspace', ['w', {}]],
  ['user operator create', UsersService.prototype, 'createAsOperator', ['w', {}]],
  ['user update', UsersService.prototype, 'update', ['u', {}]],
  ['user profile', UsersService.prototype, 'updateProfile', ['u', {}]],
  ['user operator update', UsersService.prototype, 'updateAccount', ['u', {}]],
  ['user remove', UsersService.prototype, 'removeInWorkspace', ['w', 'u']],
  ['user deactivate', UsersService.prototype, 'deactivateInWorkspace', ['w', user]],
  ['user global deactivate', UsersService.prototype, 'deactivate', ['u']],
  ['user activate', UsersService.prototype, 'activate', ['u']],
  ['portal invite', ContactsService.prototype, 'inviteToPortal', ['w', user, 'c']],
  [
    'organization portal toggle',
    OrganizationsService.prototype,
    'togglePortalAccess',
    ['w', user, 'o', true],
  ],
  [
    'project member add',
    ProjectMembersService.prototype,
    'add',
    ['w', user, 'p', { userKey: 'u' }],
  ],
  ['project member remove', ProjectMembersService.prototype, 'remove', ['w', user, 'p', 'u']],
];

describe('FENCE0-PO-2 shared service fence', () => {
  it('uses the real JWT guard and middleware for signed sibling reads and fenced writes', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    setJwksPublicKey(keys.publicKey.export({ format: 'pem', type: 'spki' }).toString());
    const values: Record<string, string> = {
      JWT_SECRET: 'shared-fixture-key',
      PO_SESSION_JWT_SECRET: 'web-fixture-key',
      KEYCLOAK_URL: 'https://sso.example.com',
      KEYCLOAK_REALM: 'example',
      KEYCLOAK_CLIENT_ID: 'project-ops',
      BRIGADE_TRUSTED_ISSUERS: '',
    };
    const cfg = { get: (key: string) => values[key] } as ConfigService;
    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [FenceRouteFixture],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: cfg },
        { provide: AuthService, useValue: { validateJwtPayload: async () => user } },
      ],
    }).compile();
    const app: INestApplication = module.createNestApplication();
    app.use(webAppSessionContext);
    await app.init();
    httpWrites.mockClear();
    try {
      const sibling = jwt.sign(
        { iss: realm, sub: 'u', azp: 'meeting-ops-prod', aud: 'project-ops', sid: 's' },
        keys.privateKey,
        { algorithm: 'RS256', keyid: 'fixture', expiresIn: '1h' },
      );
      const forged = jwt.sign({ sub: 'u', po_session: true }, values.JWT_SECRET);
      for (const bearer of [sibling, forged]) {
        const read = await request(app.getHttpServer())
          .get('/api/v1/projects')
          .set('Authorization', `Bearer ${bearer}`);
        expect(read.status).toBe(200);
        expect(
          (
            await request(app.getHttpServer())
              .post('/api/v1/workspaces/w/members')
              .set('Authorization', `Bearer ${bearer}`)
              .send({})
          ).status,
        ).toBe(403);
      }
      expect(httpWrites).not.toHaveBeenCalled();
      const web = jwt.sign({ sub: 'u', po_session: true }, values.PO_SESSION_JWT_SECRET);
      expect(
        (
          await request(app.getHttpServer())
            .post('/api/v1/workspaces/w/members')
            .set('Authorization', `Bearer ${web}`)
            .send({})
        ).status,
      ).toBe(201);
      expect(httpWrites).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
  it.each(callers)('%s retains project, member, PAT, and MCP lookups', async (_label, fields) => {
    const req = { headers: {}, ...fields } as any;
    await requestContext.run({ request: req }, async () => {
      classifyAuthenticatedRequest(req, config);
      const members = {
        requireMember: async () => ({ role: 'MEMBER' }),
        prisma: { membership: { findMany: async () => [] } },
      };
      await expect(
        WorkspacesService.prototype.listMembers.call(members as any, user, 'w'),
      ).resolves.toEqual([]);
      const pats = { prisma: { personalAccessToken: { findMany: async () => [] } } };
      await expect(PatService.prototype.list.call(pats as any, 'u')).resolves.toEqual([]);
      const tools = {
        requireWorkspaceAdmin: () => ({ listMembers: async () => [] }),
        resolveWorkspace: async () => 'w',
        logger: { log: () => {} },
      };
      await expect(
        ProjectOpsTools.prototype.listMembers.call(tools as any, user, {}),
      ).resolves.toEqual([]);
    });
  });

  it.each(callers)(
    '%s classifies and enforces the service boundary',
    async (_label, fields, permitted) => {
      const req = { headers: {}, ...fields } as any;
      await requestContext.run({ request: req }, async () => {
        const callerClass = classifyAuthenticatedRequest(req, config);
        expect(callerClass === 'H1').toBe(permitted);
        if (permitted) {
          // The real HTTP case above asserts that a signed H1 write succeeds.
          // Here the H1 row pins successful entry through the shared boundary.
          expect(() => assertWebAppChange()).not.toThrow();
          return;
        }
        for (const [, proto, method, args] of serviceMethods) {
          const instance = Object.create(proto);
          const outcome = await Promise.resolve()
            .then(() => instance[method](...args))
            .then(
              () => null,
              (error) => error,
            );
          expect(outcome?.message).toContain('only allowed from the Project-Ops web app');
        }
      });
    },
  );

  it('refuses the entire organization update when the portal field is present', async () => {
    const req = {
      headers: {},
      verifiedJwt: { alg: 'RS256', payload: { iss: realm, azp: 'meeting-ops-prod', sid: 's' } },
    } as any;
    await requestContext.run({ request: req }, async () => {
      classifyAuthenticatedRequest(req, config);
      await expect(
        OrganizationsService.prototype.update.call({} as any, 'w', user, 'o', {
          name: 'changed',
          portalAccessEnabled: true,
        }),
      ).rejects.toThrow('only allowed from the Project-Ops web app');
      await expect(
        OrganizationsService.prototype.create.call({} as any, 'w', user, {
          name: 'created',
          portalAccessEnabled: true,
        }),
      ).rejects.toThrow('only allowed from the Project-Ops web app');
      await expect(
        ProjectOpsTools.prototype.updateOrganization.call(
          { assertCanManageOrgs: () => {} } as any,
          user,
          { id: 'o', name: 'changed', portalAccessEnabled: true },
        ),
      ).rejects.toThrow('only allowed from the Project-Ops web app');
      await expect(
        ProjectOpsTools.prototype.createOrganization.call(
          { assertCanManageOrgs: () => {} } as any,
          user,
          { name: 'created', type: 'AGENCY', portalAccessEnabled: true },
        ),
      ).rejects.toThrow('only allowed from the Project-Ops web app');
    });
  });

  it('MCP member tools reject connector calls before a membership write', async () => {
    const req = {
      headers: {},
      verifiedJwt: { alg: 'RS256', payload: { iss: realm, azp: 'self-registered', sid: 's' } },
    } as any;
    const writes = jest.fn();
    const workspaceAdmin = {
      requireRole: writes,
      addMember: WorkspacesService.prototype.addMember,
      updateMemberRole: WorkspacesService.prototype.updateMemberRole,
      removeMember: WorkspacesService.prototype.removeMember,
    };
    const tools = {
      requireWorkspaceAdmin: () => workspaceAdmin,
      resolveWorkspace: async () => 'w',
    };
    await requestContext.run({ request: req }, async () => {
      classifyAuthenticatedRequest(req, config);
      await expect(
        ProjectOpsTools.prototype.inviteMember.call(tools as any, user, { email: 'member' }),
      ).rejects.toThrow('only allowed from the Project-Ops web app');
      await expect(
        ProjectOpsTools.prototype.updateMemberRole.call(tools as any, user, {
          userKey: 'u',
          role: 'MEMBER',
        }),
      ).rejects.toThrow('only allowed from the Project-Ops web app');
      await expect(
        ProjectOpsTools.prototype.removeMember.call(tools as any, user, { userKey: 'u' }),
      ).rejects.toThrow('only allowed from the Project-Ops web app');
      expect(writes).not.toHaveBeenCalled();
    });
  });

  it('sibling callers may update other organization fields over REST and MCP', async () => {
    const req = {
      headers: {},
      verifiedJwt: { alg: 'RS256', payload: { iss: realm, azp: 'meeting-ops-prod', sid: 's' } },
    } as any;
    const update = jest.fn(async ({ data }: any) => ({ id: 'o', ...data }));
    const tx = { organization: { findFirst: async () => ({ id: 'o' }), update } };
    await requestContext.run({ request: req }, async () => {
      classifyAuthenticatedRequest(req, config);
      const rest = {
        workspaceContext: { runForUser: async (_user: any, fn: any) => fn(tx) },
        logger: { log: () => {} },
      };
      await expect(
        OrganizationsService.prototype.update.call(rest as any, 'w', user, 'o', {
          name: 'changed',
        }),
      ).resolves.toMatchObject({ name: 'changed' });
      const mcp = {
        assertCanManageOrgs: () => {},
        runScoped: async (_user: any, fn: any) => fn(tx, 'w'),
        resolveOrganizationId: async () => 'o',
        logger: { log: () => {} },
      };
      await expect(
        ProjectOpsTools.prototype.updateOrganization.call(mcp as any, user, {
          id: 'o',
          name: 'changed',
        }),
      ).resolves.toMatchObject({ name: 'changed' });
      expect(update).toHaveBeenCalledTimes(2);
      expect(update.mock.calls.every(([arg]) => !('portalAccessEnabled' in arg.data))).toBe(true);
    });
  });
});
