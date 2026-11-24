import { ProjectOpsTools } from './mcp.tools';
import { User, UserRole } from '@prisma/client';

/**
 * MCP create_project mints its project number through ProjectsService's shared
 * high-water sequence (same lock as the REST create path), not its own unlocked
 * P- max+1. A regression would let the MCP tool reissue a number after the
 * newest project is deleted, or collide with a concurrent REST create.
 */
describe('MCP create_project — project number via the shared sequence', () => {
  const WS_ID = 'ws-1';
  const staff: User = {
    id: 'user-id',
    email: 'user@example.com',
    username: 'user',
    firstName: 'Test',
    lastName: 'User',
    role: UserRole.STAFF,
    keycloakId: null,
  } as unknown as User;

  it('delegates to ProjectsService.nextProjectNumber and stores the result', async () => {
    const nextProjectNumber = jest.fn(async () => 'PROJ-2026-000042');
    const projectCreate = jest.fn(async (arg: any) => ({ id: 'p1', ...arg.data }));
    const tx = {
      // The old unlocked max+1 lookup must NOT be issued.
      project: {
        findFirst: jest.fn(async () => {
          throw new Error('create_project must not read the P- max itself');
        }),
        create: projectCreate,
      },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const projects = { nextProjectNumber } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      projects,
    );

    const result = await tools.createProject(staff, {
      title: 'T',
      clientName: 'C',
    });

    expect(nextProjectNumber).toHaveBeenCalledTimes(1);
    expect((nextProjectNumber as jest.Mock).mock.calls[0][0]).toBe(tx);
    expect(tx.project.findFirst as jest.Mock).not.toHaveBeenCalled();
    expect(result.projectNumber).toBe('PROJ-2026-000042');
    expect(projectCreate.mock.calls[0][0].data.projectNumber).toBe('PROJ-2026-000042');
  });

  it('keeps the legacy unlocked P- sequence when the Projects service is not wired', async () => {
    // Test harnesses that construct the tool without ProjectsService keep main's
    // legacy unlocked P- max+1 (the production wiring always provides it).
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx0(), WS_ID),
    } as any;
    function tx0() {
      return {
        project: {
          findFirst: jest.fn(async () => ({ projectNumber: 'P-00041' })),
          create: jest.fn(async (arg: any) => ({ id: 'p1', ...arg.data })),
        },
      };
    }
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    const result = await tools.createProject(staff, { title: 'T', clientName: 'C' });
    expect(result.projectNumber).toBe('P-00042');
  });
});
