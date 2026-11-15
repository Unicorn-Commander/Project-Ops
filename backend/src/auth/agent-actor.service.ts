import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditAction, UserRole } from '@prisma/client';
import { Request } from 'express';
import { AuditService } from '../audit/audit.service';
import { MembershipService } from '../common/workspace/membership.service';
import { explicitRequestedWorkspaceId } from '../common/workspace/workspace.util';
import { PrismaService } from '../prisma/prisma.service';
import { AgentActorUser, agentActorToolAllowed } from './agent-actor.policy';
import { isMcpRequest } from './oauth-discovery/mcp-auth-header';

@Injectable()
export class AgentActorService {
  // Single-process pilot. Synchronous check+set occurs before any await; entries
  // are never evicted while live. Capacity exhaustion fails closed.
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly membership: MembershipService,
    private readonly audit: AuditService,
  ) {}

  isEnabled(): boolean {
    return this.config.get<string>('PROJECT_OPS_AGENT_ACTOR_ENABLED') === 'true';
  }

  /** Called ONLY after the existing Brigade JWKS signature verification. */
  async authorize(request: Request, payload: any): Promise<AgentActorUser> {
    if (!this.isEnabled()) throw new ForbiddenException('Agent actor denied');
    const workspaceId = this.config.get<string>('PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID');
    const agents = new Set(
      (this.config.get<string>('PROJECT_OPS_AGENT_ACTOR_AGENTS') ?? '')
        .split(',')
        .map((agent) => agent.trim())
        .filter(Boolean),
    );
    // No arbitrary token workspace is used as the audit write destination.
    if (!workspaceId || !agents.size) {
      throw new ForbiddenException('Agent actor denied');
    }
    const tool = request?.body?.params?.name;
    let user: AgentActorUser | null = null;
    let decision = 'deny';
    let reason = 'invalid_claims';
    try {
      const now = Math.floor(Date.now() / 1000);
      if (
        payload.aud !== 'project-ops' ||
        typeof payload.sub !== 'string' ||
        !payload.sub.trim() ||
        payload.sub.length > 256 ||
        payload.sub.startsWith('oidc:') ||
        !payload.act ||
        typeof payload.act.sub !== 'string' ||
        payload.act.sub.length > 256 ||
        !/^agent:[^\s:]+$/.test(payload.act.sub) ||
        payload.act.client_id !== 'brigade' ||
        !Number.isSafeInteger(payload.iat) ||
        !Number.isSafeInteger(payload.exp) ||
        payload.iat > now ||
        payload.exp <= now ||
        payload.exp <= payload.iat ||
        payload.exp - payload.iat > 300 ||
        typeof payload.jti !== 'string' ||
        !payload.jti.trim() ||
        payload.jti.length > 256 ||
        !Array.isArray(payload.scopes) ||
        !payload.scopes.every((scope: unknown) => typeof scope === 'string')
      ) {
        throw new ForbiddenException('Agent actor denied');
      }
      reason = 'pilot_boundary';
      if (
        !agents.has(payload.act.sub) ||
        payload.workspace_id !== workspaceId ||
        (explicitRequestedWorkspaceId(request) ?? payload.workspace_id) !== workspaceId ||
        ((request as Request & { workspaceId?: string }).workspaceId ?? payload.workspace_id) !==
          workspaceId
      ) {
        throw new ForbiddenException('Agent actor denied');
      }
      reason = 'mcp_call_required';
      if (
        !request ||
        !isMcpRequest(request) ||
        request.method !== 'POST' ||
        Array.isArray(request.body) ||
        request.body?.jsonrpc !== '2.0' ||
        request.body?.method !== 'tools/call' ||
        typeof tool !== 'string' ||
        request.headers['x-uc-uid'] !== undefined
      ) {
        throw new ForbiddenException('Agent actor denied');
      }
      reason = 'replay';
      for (const [key, expires] of this.seen) {
        if (expires <= now) this.seen.delete(key);
      }
      const replayKey = JSON.stringify([payload.iss, payload.jti]);
      if (this.seen.has(replayKey) || this.seen.size >= 100_000) {
        throw new ForbiddenException('Agent actor denied');
      }
      this.seen.set(replayKey, payload.exp);

      // Primary Keycloak identity uses the raw sub in User.keycloakId. No
      // email/local-id fallback, JIT creation, or grant seeding is permitted.
      reason = 'person_membership';
      user = await this.prisma.user.findUnique({ where: { keycloakId: payload.sub } });
      if (
        !user?.isActive ||
        user.role === UserRole.CLIENT ||
        !(await this.membership.isActiveMember(user, workspaceId))
      ) {
        throw new ForbiddenException('Agent actor denied');
      }
      reason = 'tool_scope';
      if (!agentActorToolAllowed(tool, payload.scopes)) {
        throw new ForbiddenException('Agent actor denied');
      }
      decision = 'allow';
      reason = 'authorized';
      return Object.assign({}, user, {
        __workspaceClaim: workspaceId,
        __ucUid: payload.sub,
        __invitationSession: false,
        __agentActor: {
          subject: payload.sub,
          actor: payload.act.sub,
          client: 'brigade' as const,
          workspaceId,
          tool,
          jti: payload.jti,
          scopes: [...payload.scopes],
        },
      });
    } finally {
      // Fixed fields only: never retain the JWT, request headers or arguments.
      // A failed audit prevents dispatch, unlike best-effort activity capture.
      const row = await this.audit.log({
        workspaceId,
        userId: user?.id,
        action: AuditAction.READ,
        resource: 'mcp_agent_actor',
        details: {
          subject: safeString(payload.sub),
          person: safeString(payload.sub),
          actor: safeString(payload.act?.sub),
          client: safeString(payload.act?.client_id),
          workspace: workspaceId,
          tool: safeString(tool),
          decision,
          reason,
          jti: safeString(payload.jti),
          scopes: Array.isArray(payload.scopes)
            ? payload.scopes
                .filter((scope: unknown) => typeof scope === 'string')
                .slice(0, 32)
                .map(safeString)
            : [],
        },
      });
      if (!row) throw new ServiceUnavailableException('Agent actor audit unavailable');
    }
  }
}

function safeString(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 256) : null;
}
