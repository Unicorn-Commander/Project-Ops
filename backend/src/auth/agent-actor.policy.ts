import { User } from '@prisma/client';

// Deliberately enumerated: adding a read scope or registering a tool does not
// expand the pilot. These tools use the existing person's visibility checks.
export const AGENT_ACTOR_READ_TOOLS: ReadonlySet<string> = new Set([
  'get_project_open_tasks',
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
  return (
    AGENT_ACTOR_READ_TOOLS.has(tool) &&
    scopes.includes('read:tasks') &&
    scopes.includes('read:projects') &&
    !scopes.some((scope) => scope.startsWith('write:'))
  );
}

/** Reserve this actor shape even while disabled; never downgrade it to a human. */
export function hasAgentActorClaim(payload: any): boolean {
  return typeof payload?.act?.sub === 'string' && payload.act.sub.startsWith('agent:');
}
