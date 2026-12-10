import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { WorkspaceRole } from '@prisma/client';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Response } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { SkipWorkspaceMembership } from '../common/workspace/skip-workspace-membership.decorator';
import {
  AddProvisionedMemberDto,
  CreateProvisionedWorkspaceDto,
  GetProvisionedWorkspaceQuery,
  PatchProvisionedWorkspaceDto,
  PatchProvisionedWorkspaceStateDto,
  ProvisionedMemberParams,
  ProvisionedWorkspaceParams,
  RemoveProvisionedMemberDto,
} from './dto/provision-workspace.dto';
import { ProvisioningAccessGuard } from './provisioning-access.guard';
import { ProvisionedWorkspace, ProvisioningService } from './provisioning.service';

/**
 * App-side provisioning contract (Ops-Center P2).
 *
 * Flag PROVISIONING_ENABLED defaults OFF. While it is off every method
 * returns 404. While it is on, callers present an Ops-Center service JWT
 * (HS256 or RS256, `iss` ops-center, `aud` project-ops, `iat`, `exp` at most
 * 60 seconds after `iat`, a `jti` used once). This does not change the
 * Keycloak audience list.
 *
 * ```
 * POST /api/v1/provisioning/workspaces
 * { "org_id", "slug", "display_name", "plan_tier"?: string|null, "entitlements"?,
 *   "owner"?: { "subject"?: string, "email"?: string }, "timezone"?, "workspace_id"?, "status"? }
 * Unknown create fields are ignored. owner.subject names the workspace owner:
 * when that subject has NO membership in the workspace one is created ACTIVE
 * as OWNER. Any existing membership row (any role, any status — including a
 * REVOKED tombstone) is left as it is: this create-or-update never promotes
 * and never reactivates, so a delayed or retried POST cannot undo a removal or
 * a demotion. Promoting an existing member is an in-app owner action or an
 * operator action. owner.email is accepted but never stored.
 * A supplied Idempotency-Key must equal "<org_id>:project-ops".
 * → 201 first time, 200 when the org already has a workspace (same workspace_id)
 *
 * GET /api/v1/provisioning/workspaces/{workspace_id}
 * PATCH /api/v1/provisioning/workspaces/{workspace_id} { "state" }
 * → 200 with the workspace
 *
 * POST /api/v1/provisioning/workspaces/{workspace_id}/members/{subject}
 * { "eventAt": ISO-8601-UTC, "role"?: WorkspaceRole }
 * eventAt is required: the instant Ops-Center decided the add; missing or
 * more than 5 seconds in the future → 400. role is optional (POREM-FU-H):
 * the role granted when the add creates or revives a membership; a missing
 * or unknown value → 400, a missing role defaults to OWNER, so a body
 * without one behaves exactly as before.
 * → 200; the explicit, ordered way back for a removed person: creates the
 * membership at the sent role (OWNER when none) when none exists, or flips a
 * REVOKED tombstone back to ACTIVE at that role only when eventAt is
 * strictly later than the removal (a stale event → 409 code
 * stale_membership_event, the row stays REVOKED). An ACTIVE or SUSPENDED
 * row is left as it is, whatever role is sent.
 *
 * DELETE /api/v1/provisioning/workspaces/{workspace_id}/members/{subject}
 * { "eventAt"?: ISO-8601-UTC } (optional; the tombstone stamps revokedAt with
 * the LATER of the event and the database clock — the fence only moves
 * forward; same future bound → 400)
 * → 204; ends the membership (a REVOKED tombstone) and revokes that person's
 * PATs for the workspace. A subject with no row still gets a tombstone, so a
 * later replay of an older ADD is refused (409).
 *
 * Earlier org_id forms, unchanged:
 * GET /api/v1/provisioning/workspaces?org_id=
 * → 200 even when status is suspended or archived
 *
 * PATCH /api/v1/provisioning/workspaces
 * { "org_id", "slug"?, "display_name"?, "status"? }
 * → 200, including a transition onto or off of suspended/archived
 *
 * { "workspace_id", "org_id", "slug", "display_name", "status" }
 * ```
 *
 * A suspended or archived workspace still answers 200 here. User-facing
 * writes are refused by WorkspaceMembershipGuard with a problem document.
 */
@ApiTags('provisioning')
@ApiBearerAuth('JWT-auth')
@Public()
@SkipWorkspaceMembership()
@UseGuards(ProvisioningAccessGuard)
@Controller('provisioning/workspaces')
export class ProvisioningController {
  constructor(private readonly provisioning: ProvisioningService) {}

  @Post()
  @ApiOperation({ summary: 'Create or return the workspace for an organization' })
  @ApiBody({ type: CreateProvisionedWorkspaceDto })
  @ApiResponse({ status: 201, description: 'Workspace created' })
  @ApiResponse({ status: 200, description: 'Existing workspace for this org' })
  @ApiResponse({ status: 401, description: 'Service JWT rejected' })
  @ApiResponse({ status: 404, description: 'Provisioning is disabled' })
  async create(
    // `object` skips the strict global pipe; this parameter pipe validates and
    // strips unknown create fields, including unknown nested owner fields.
    @Body(
      new ValidationPipe({
        expectedType: CreateProvisionedWorkspaceDto,
        whitelist: true,
        transform: true,
      }),
    )
    body: object,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const dto = body as CreateProvisionedWorkspaceDto;
    if (idempotencyKey !== undefined && idempotencyKey !== `${dto.org_id}:project-ops`) {
      throw new BadRequestException('Invalid Idempotency-Key.');
    }
    const result = await this.provisioning.upsert({
      orgId: dto.org_id,
      workspaceId: dto.workspace_id,
      slug: dto.slug,
      displayName: dto.display_name.trim().slice(0, 120),
      status: dto.status,
      ownerSubject: dto.owner?.subject,
    });
    res.status(result.created ? 201 : 200);
    return toWire(result.workspace);
  }

  @Get()
  @ApiOperation({ summary: 'Read the workspace provisioned for an organization' })
  @ApiResponse({ status: 200, description: 'Workspace, including suspended and archived' })
  async get(@Query() query: GetProvisionedWorkspaceQuery) {
    return toWire(await this.provisioning.getByOrg(query.org_id));
  }

  @Get(':workspaceId')
  @ApiOperation({ summary: 'Read a provisioned workspace by id' })
  @ApiResponse({ status: 200, description: 'Workspace, including suspended and archived' })
  @ApiResponse({ status: 404, description: 'Unknown workspace or provisioning disabled' })
  async getById(@Param() params: ProvisionedWorkspaceParams) {
    return toWire(await this.provisioning.getById(params.workspaceId));
  }

  @Patch(':workspaceId')
  @ApiOperation({ summary: 'Set the lifecycle state of a provisioned workspace' })
  @ApiResponse({ status: 200, description: 'Workspace in its new state' })
  @ApiResponse({ status: 404, description: 'Unknown workspace or provisioning disabled' })
  async patchState(
    @Param() params: ProvisionedWorkspaceParams,
    @Body() dto: PatchProvisionedWorkspaceStateDto,
  ) {
    return toWire(await this.provisioning.setState(params.workspaceId, dto.state));
  }

  @Post(':workspaceId/members/:subject')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Explicitly (re-)add a person to a workspace, with an optional role (OWNER when absent); the sanctioned way back for a removed member',
  })
  @ApiResponse({ status: 200, description: 'Added, reactivated, or already a member' })
  @ApiResponse({
    status: 400,
    description: 'eventAt missing/malformed, or role not a WorkspaceRole value',
  })
  @ApiResponse({
    status: 409,
    description: 'eventAt does not postdate the removal (stale_membership_event)',
  })
  @ApiResponse({ status: 404, description: 'Unknown workspace or provisioning disabled' })
  async addMember(
    @Param() params: ProvisionedMemberParams,
    @Body() dto: AddProvisionedMemberDto,
  ): Promise<void> {
    await this.provisioning.addMember(
      params.workspaceId,
      params.subject,
      parseEventAt(dto.eventAt, true)!,
      dto.role ?? WorkspaceRole.OWNER,
    );
  }

  @Delete(':workspaceId/members/:subject')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Remove a person from a workspace and revoke their personal access tokens for it',
  })
  @ApiBody({ type: RemoveProvisionedMemberDto, required: false })
  @ApiResponse({ status: 204, description: 'Removed, or was not a member' })
  @ApiResponse({ status: 404, description: 'Unknown workspace or provisioning disabled' })
  @ApiResponse({
    status: 409,
    description:
      'PO-HOOK-LAST-OWNER-1: the target is the last active owner/admin (code LAST_ADMIN)',
  })
  async removeMember(
    @Param() params: ProvisionedMemberParams,
    // POREM-R5-6: untyped on purpose, so the global pipe (which refuses any
    // field a DTO does not declare) does not see it; see removalEventAt.
    @Body() body: unknown,
  ): Promise<void> {
    await this.provisioning.removeMember(
      params.workspaceId,
      params.subject,
      parseEventAt(removalEventAt(body), false),
    );
  }

  @Patch()
  @ApiOperation({ summary: 'Update the workspace provisioned for an organization' })
  @ApiResponse({ status: 200, description: 'Workspace updated' })
  async patch(@Body() dto: PatchProvisionedWorkspaceDto) {
    return toWire(
      await this.provisioning.patch({
        orgId: dto.org_id,
        slug: dto.slug,
        displayName: dto.display_name,
        status: dto.status,
      }),
    );
  }
}

/**
 * POREM-R5-6: the ONE field a DELETE body contributes is `eventAt`. Ops-Center
 * sends every app the same removal map, so a field this app does not know is
 * IGNORED (a 400 here would leave the member in place: fail open) and never
 * trusted: who is removed, and from where, comes from the path alone. A
 * present `eventAt` is still validated strictly (400). A body that is not a
 * JSON object is refused as before.
 */
function removalEventAt(body: unknown): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('The body must be empty or a JSON object.');
  }
  const dto = plainToInstance(RemoveProvisionedMemberDto, {
    eventAt: (body as Record<string, unknown>).eventAt,
  });
  if (validateSync(dto).length > 0) {
    throw new BadRequestException(
      'eventAt must be an ISO 8601 instant with a Z or a ±HH:MM offset',
    );
  }
  return dto.eventAt ?? undefined;
}

/**
 * Parse an event instant (POREM-R3-2). The DTO already refuses a non-ISO-8601
 * string (400); this refuses an unparseable value (400) and returns undefined
 * for an absent optional event. The future bound (5 seconds) is NOT checked
 * here: it is measured against the DATABASE clock by the service
 * (ProvisioningService.assertEventNotAhead, POREM-R5-4), never this node's.
 */
function parseEventAt(value: string | undefined, required: boolean): Date | undefined {
  if (value === undefined || value === null) {
    if (required) throw new BadRequestException('eventAt is required.');
    return undefined;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException('eventAt must be an ISO 8601 UTC instant.');
  }
  return parsed;
}

export function toWire(workspace: ProvisionedWorkspace) {
  return {
    workspace_id: workspace.id,
    org_id: workspace.orgId,
    slug: workspace.slug,
    display_name: workspace.displayName,
    status: workspace.status,
  };
}
