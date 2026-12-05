import { WorkspaceMutationGuard } from '../common/workspace/workspace-mutation.guard';
import { Controller, Get, Post, Body, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { TriageService } from './triage.service';
import { IngestCandidatesDto } from './dto/ingest-candidates.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatScope } from '../auth/guards/pat-scope.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentWorkspace } from '../common/workspace/current-workspace.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { FederationActorGuard } from '../common/workspace/federation-actor.guard';
import { SkipWorkspaceMembership } from '../common/workspace/skip-workspace-membership.decorator';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { User, UserRole } from '@prisma/client';
import {
  ApproveTriageProposalDto,
  BulkTriageProposalsDto,
  ListTriageProposalsDto,
  RejectTriageProposalDto,
} from './dto/triage-proposals.dto';

/**
 * Approval surface for the PO-owned triage agent. Everything is propose-then-
 * approve: ingest creates proposals, nothing becomes a Task until a human acts.
 * Bodies are class DTOs (ingest: IngestCandidatesDto) so the global
 * ValidationPipe checks them; the other bodies are typed inline.
 *
 * Suite tenancy (Phase 2, B9): every route resolves the active workspace via
 * @CurrentWorkspace + WorkspaceMembershipGuard and passes (workspaceId, user)
 * into the service, which runs all DB access inside that workspace's RLS tx.
 */
@ApiTags('triage')
@ApiBearerAuth()
// Guard order matters: authenticate (JwtAuthGuard) → elevate a trusted
// federation actor on the propose-only `ingest` route (FederationActorGuard,
// which then short-circuits the next two) → human role (RolesGuard) → human
// workspace membership / D5 (WorkspaceMembershipGuard). Non-federation requests
// flow through the human path exactly as before.
@UseGuards(JwtAuthGuard, FederationActorGuard, RolesGuard, WorkspaceMembershipGuard)
@Controller('triage')
// PO-CDX30-A1 PAT scopes, per handler and in step with the MCP map
// (submit_candidate_action_items / rule_triage_proposals: write:tasks,
// list_triage_proposals: read:tasks): ruling a proposal writes Task rows, so a
// triage route needs the tasks scope, never approvals. create-project writes a
// project AND its tasks, which no single PAT scope covers, so it carries no
// @PatScope and a PAT is refused there (deny unmapped).
export class TriageController {
  constructor(
    private readonly triage: TriageService,
    private readonly workspace: WorkspaceContextService,
  ) {}

  /** Submit candidate action items for triage (propose-only). Source-agnostic. */
  @Post('ingest')
  @PatScope('tasks')
  @UseGuards(WorkspaceMutationGuard)
  // Opt OUT of the GLOBAL WorkspaceMembershipGuard: this is the federation
  // ingress. A trusted sibling-app actor is NOT a workspace member, and the
  // global guard runs BEFORE this route's per-route FederationActorGuard (which
  // is what stamps req.federationActor + the vouched workspace claim).
  //
  // L2 hardening: this route is MACHINE-TOKEN ONLY. FederationActorGuard now
  // rejects a human session with 403 FEDERATION_ACTOR_REQUIRED — there is no
  // human fall-through on the Meeting-Ops bridge write. The @Roles decorator
  // remains only as documentation of the (now-unreachable) human surface.
  @SkipWorkspaceMembership()
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @ApiOperation({ summary: 'Submit candidate action items for triage (propose-only)' })
  async ingest(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() req: { federationActor?: string | null },
    @Body() body: IngestCandidatesDto,
  ) {
    // This route opts out of WorkspaceMembershipGuard, so the #126 workspace
    // lock never runs for it: re-check the lifecycle here before any write.
    // A suspended/archived/deleting workspace answers 403 workspace_suspended
    // / workspace_archived; the operator workspace stays exempt (same check).
    await this.workspace.assertWorkspaceOpen(workspaceId);
    const items = (body.items ?? []).map((it) => ({
      ...it,
      sourceType: it.sourceType ?? body.sourceType,
    }));
    // req.federationActor is set ONLY by FederationActorGuard after the actor
    // allow-list check; when present the service uses the membership-free
    // workspace path (the actor is not a human member).
    return this.triage.ingestCandidates(workspaceId, user, items, {
      federationActor: req.federationActor ?? null,
    });
  }

  /** The "Unassigned / needs a project" inbox. */
  @Get('inbox')
  @PatScope('tasks')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @ApiOperation({ summary: 'Unassigned proposals that need a project' })
  inbox(@CurrentWorkspace() workspaceId: string, @CurrentUser() user: User) {
    return this.triage.listInbox(workspaceId, user);
  }

  /** All pending proposals (assigned + unassigned). */
  @Get('proposals')
  @PatScope('tasks')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @ApiOperation({ summary: 'List pending triage proposals' })
  proposals(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query() query: ListTriageProposalsDto,
  ) {
    return this.triage.listProposals(workspaceId, user, query);
  }

  /** Approve or reject up to 200 proposals, returning one result per id. */
  @Post('proposals/bulk')
  @PatScope('tasks')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @ApiOperation({ summary: 'Bulk approve or reject triage proposals' })
  bulk(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: BulkTriageProposalsDto,
  ) {
    const { proposalIds, action, ...metadata } = body;
    return this.triage.bulk(workspaceId, user, proposalIds, action, metadata);
  }

  /** Approve a proposal -> creates the task (optionally override the project). */
  @Post('proposals/:id/approve')
  @PatScope('tasks')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @ApiOperation({ summary: 'Approve a proposal and create the task' })
  approve(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: ApproveTriageProposalDto,
  ) {
    return this.triage.approve(workspaceId, user, id, body?.targetProjectId);
  }

  /** Reject a proposal (no task created). */
  @Post('proposals/:id/reject')
  @PatScope('tasks')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @ApiOperation({ summary: 'Reject a proposal' })
  reject(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: RejectTriageProposalDto,
  ) {
    return this.triage.reject(workspaceId, user, id, body ?? {});
  }

  /** Create a NEW project from unassigned proposals, then apply them as its tasks. */
  @Post('create-project')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @ApiOperation({ summary: 'Create a project from unassigned proposals and apply them' })
  createProject(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body()
    body: {
      proposalIds: string[];
      title: string;
      clientName: string;
      description?: string;
      priority?: string;
    },
  ) {
    const { proposalIds, ...projectInput } = body;
    return this.triage.createProjectFromUnassigned(
      workspaceId,
      user,
      proposalIds ?? [],
      projectInput,
    );
  }
}
