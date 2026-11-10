import { User } from '@prisma/client';
import { MCP_TOOL_SCOPE_MAP } from './pat/pat.constants';

// Deliberately enumerated: adding a read scope or registering a tool does not
// expand the pilot. These tools use the existing person's visibility checks.
export const AGENT_ACTOR_READ_TOOLS: ReadonlySet<string> = new Set([
  'list_my_projects',
  'get_project',
  'search_projects',
  'list_my_tasks',
  'get_task',
  'list_project_tasks',
  'list_task_subtasks',
  'list_task_comments',
]);

export interface AgentActorContext {
  subject: string;
  actor: string;
  client: 'brigade';
  workspaceId: string;
  tool: string;
  jti: string;
  scopes: string[];
}

export type AgentActorUser = User & { __agentActor?: AgentActorContext };

export function agentActorToolAllowed(tool: string, scopes: readonly string[]): boolean {
  const required = MCP_TOOL_SCOPE_MAP[tool];
  return (
    AGENT_ACTOR_READ_TOOLS.has(tool) &&
    typeof required === 'string' &&
    required.startsWith('read:') &&
    scopes.includes(required)
  );
}

/** Reserve this actor shape even while disabled; never downgrade it to a human. */
export function hasAgentActorClaim(payload: any): boolean {
  return typeof payload?.act?.sub === 'string' && payload.act.sub.startsWith('agent:');
}
