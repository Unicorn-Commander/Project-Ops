import { ProblemDocumentException } from '../common/http/problem-document';
import { JwtService } from '@nestjs/jwt';
import { RealtimeGateway } from './realtime.gateway';

/**
 * A suspended or archived workspace closes the realtime channel as it closes
 * REST: the socket is refused at connect, room joins are refused, and the
 * gateway emits nothing for it. The workspace context is a test double whose
 * `assertWorkspaceOpen` throws the same problem the membership service throws.
 */
describe('RealtimeGateway workspace lock', () => {
  const USER = { id: 'u1', email: 'a@example.com', keycloakId: 'kc-1', role: 'STAFF' };
  const WS = 'ws-suspended';

  const lock = (status: 'suspended' | 'archived') =>
    new ProblemDocumentException({
      type: `https://example.com/problems/${status === 'suspended' ? 'workspace-suspended' : 'workspace-archived'}`,
      title: 'Workspace is closed',
      status: 403,
      detail: 'closed',
      code: status === 'suspended' ? 'workspace_suspended' : 'workspace_archived',
      workspace_id: WS,
      workspace_status: status,
    });

  const build = (open: () => Promise<void>) => {
    const workspace = {
      resolveAuthorized: jest.fn().mockResolvedValue(WS),
      assertWorkspaceOpen: jest.fn().mockImplementation(open),
      projectCaller: jest.fn().mockResolvedValue({ role: 'STAFF', workspaceActive: true }),
    };
    const projects = { findOne: jest.fn().mockResolvedValue({ id: 'p1' }) };
    const jwt = { verify: jest.fn().mockReturnValue({ sub: 'u1', email: USER.email, exp: 9e10 }) };
    const auth = { validateJwtPayload: jest.fn().mockResolvedValue(USER) };
    const gateway = new RealtimeGateway(
      jwt as any,
      auth as any,
      workspace as any,
      projects as any,
      {} as any,
      { get: jest.fn() } as any,
    );
    return { gateway, workspace, projects };
  };

  const socket = () => {
    const client: any = {
      id: 'c1',
      handshake: { auth: { token: 'tok', workspaceId: WS }, headers: {} },
      data: { authClaims: { sub: 'u1', email: USER.email, exp: 9e10 } },
      join: jest.fn(),
      leave: jest.fn(),
      emit: jest.fn(),
      disconnect: jest.fn(),
      rooms: new Set<string>(),
    };
    return client;
  };

  it('refuses the socket connection for a suspended workspace', async () => {
    const { gateway } = build(() => Promise.reject(lock('suspended')));
    const client = socket();
    await gateway.handleConnection(client);
    expect(client.disconnect).toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith('error', { code: 'workspace_suspended' });
    expect(client.emit).not.toHaveBeenCalledWith('connected', expect.anything());
  });

  it('refuses the socket connection for an archived workspace with its own code', async () => {
    const { gateway } = build(() => Promise.reject(lock('archived')));
    const client = socket();
    await gateway.handleConnection(client);
    expect(client.disconnect).toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith('error', { code: 'workspace_archived' });
  });

  it('keeps an open workspace connected', async () => {
    const { gateway, workspace } = build(() => Promise.resolve());
    const client = socket();
    await gateway.handleConnection(client);
    expect(workspace.assertWorkspaceOpen).toHaveBeenCalledWith(WS);
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith('connected', expect.anything());
  });

  it('accepts a separately signed web session and a shared-key token', async () => {
    const { gateway } = build(() => Promise.resolve());
    const shared = new JwtService({ secret: 'fictional-shared-key' });
    const web = new JwtService({ secret: 'fictional-web-key' });
    (gateway as any).jwtService = shared;
    (gateway as any).configService = {
      get: (key: string) => (key === 'PO_SESSION_JWT_SECRET' ? 'fictional-web-key' : undefined),
    };
    for (const token of [
      web.sign({ sub: USER.id, email: USER.email, po_session: true }, { expiresIn: '1h' }),
      shared.sign({ sub: USER.id, email: USER.email }, { expiresIn: '1h' }),
    ]) {
      const client = socket();
      client.handshake.auth.token = token;
      await gateway.handleConnection(client);
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith(
        'connected',
        expect.objectContaining({ userId: USER.id }),
      );
    }
  });

  it('refuses join-project for a suspended workspace and returns the lock code', async () => {
    const { gateway, projects } = build(() => Promise.reject(lock('suspended')));
    const client = socket();
    client.data.workspaceId = WS;
    const reply = await gateway.handleJoinProject(client, { projectId: 'p1' });
    expect(reply).toEqual({ event: 'error', data: { code: 'workspace_suspended' } });
    expect(client.join).not.toHaveBeenCalled();
    expect(projects.findOne).not.toHaveBeenCalled();
  });

  it('joins a project in an open workspace', async () => {
    const { gateway } = build(() => Promise.resolve());
    const client = socket();
    client.data.workspaceId = WS;
    const reply = await gateway.handleJoinProject(client, { projectId: 'p1' });
    expect(reply).toEqual({ event: 'joined-project', data: { projectId: 'p1' } });
    expect(client.join).toHaveBeenCalledWith('project:p1');
  });

  it('does not deliver project events to a socket once its workspace is suspended', async () => {
    let open = true;
    const { gateway } = build(() => (open ? Promise.resolve() : Promise.reject(lock('suspended'))));
    const client = socket();
    client.data.workspaceId = WS;
    client.data.projectWorkspaces = { p1: WS };
    client.rooms.add('project:p1');
    (gateway as any).connectedClients.set(client.id, client);

    open = false;
    await (gateway as any).emitProject('p1', 'comment-created', { id: 'c1' });
    expect(client.emit).not.toHaveBeenCalled();
    // The lock refusal drops the socket from the project room.
    expect(client.leave).toHaveBeenCalledWith('project:p1');
  });
});
