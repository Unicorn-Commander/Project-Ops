/**
 * PO-MCP-INSTRUCTIONS-1: the initialize instructions this MCP server hands to
 * a customer's AI client are product copy. This spec pins the exact text —
 * change it only together with a deliberate copy decision.
 *
 * The SDK echoes the `instructions` server option verbatim into
 * initialize.result.instructions, so comparing what createServerForUser passes
 * to the McpServer constructor is a string comparison of what a client reads.
 */
import { Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { setMcpToolRegistration, getLastMcpServerConstruction } from '../test-compat/mcp';
import { McpService } from './mcp.service';
import { resetMcpMetricsForTests } from './mcp.metrics';

setMcpToolRegistration(() => undefined);

const EXPECTED_INSTRUCTIONS =
  "Project-Ops is the home for this workspace's projects, tasks, deadlines, reminders, comments and time. When someone asks you to plan, track, assign or report on work, record it here, not in a local file. Start with list_my_projects, then list_my_tasks or get_project_open_tasks, and run search_projects before create_project so you do not make a duplicate. Write with create_task, update_task, update_task_status and add_task_comment. Action items from meetings go through submit_candidate_action_items; a person approves them. Stays with a person: billing, passwords, client portal acceptance, creating API tokens. Neighbours: people and their details live in Contact-Ops, leads and quotes in Customer-Ops, recordings in Meeting-Ops, mail in Email-Ops, invoices and books in Accounting-Ops.";

function makeService() {
  const noop = {} as any;
  const workspace = {
    resolve: () => 'ws-1',
    resolveAuthorized: jest.fn(async () => 'ws-1'),
    assertCanWrite: jest.fn(async () => undefined),
    assertCanWriteProjectScoped: jest.fn(async () => undefined),
  } as any;
  const svc = new McpService(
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
  (svc as any).logger = new Logger('test');
  return svc;
}

describe('MCP initialize instructions (customer-facing copy)', () => {
  const previousTimeTracking = process.env.TIME_TRACKING_ENABLED;

  beforeEach(() => {
    resetMcpMetricsForTests();
    process.env.TIME_TRACKING_ENABLED = 'true';
  });
  afterEach(() => {
    if (previousTimeTracking === undefined) delete process.env.TIME_TRACKING_ENABLED;
    else process.env.TIME_TRACKING_ENABLED = previousTimeTracking;
  });

  it('returns exactly the audited copy in initialize.result.instructions', async () => {
    const svc = makeService();
    const user = {
      id: 'u-copy',
      email: 'member@example.com',
      role: UserRole.STAFF,
      keycloakId: 'kc-copy',
    } as any;
    await svc.createServerForUser(user, null, null, null);

    const construction = getLastMcpServerConstruction();
    expect(construction).toBeDefined();
    const options = construction!.options as { instructions?: string };
    expect(options.instructions).toBe(EXPECTED_INSTRUCTIONS);
  });
});
