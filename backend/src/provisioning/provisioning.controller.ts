import { Body, Controller, Get, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { SkipWorkspaceMembership } from '../common/workspace/skip-workspace-membership.decorator';
import {
  CreateProvisionedWorkspaceDto,
  GetProvisionedWorkspaceQuery,
  PatchProvisionedWorkspaceDto,
} from './dto/provision-workspace.dto';
import { ProvisioningAccessGuard } from './provisioning-access.guard';
import { ProvisionedWorkspace, ProvisioningService } from './provisioning.service';

/**
 * App-side provisioning contract (Ops-Center P2).
 *
 * Flag PROVISIONING_ENABLED defaults OFF. While it is off every method
 * returns 404. While it is on, callers present an Ops-Center service JWT
 * (`aud` defaults to `project-ops`, `exp` required). This does not change
 * the Keycloak audience list.
 *
 * ```
 * POST /api/v1/provisioning/workspaces
 * { "org_id", "workspace_id"?, "slug", "display_name", "status"? }
 * → 201 first time, 200 when the org already has a workspace (same workspace_id)
 *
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
  @ApiResponse({ status: 201, description: 'Workspace created' })
  @ApiResponse({ status: 200, description: 'Existing workspace for this org' })
  @ApiResponse({ status: 401, description: 'Service JWT rejected' })
  @ApiResponse({ status: 404, description: 'Provisioning is disabled' })
  async create(
    @Body() dto: CreateProvisionedWorkspaceDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.provisioning.upsert({
      orgId: dto.org_id,
      workspaceId: dto.workspace_id,
      slug: dto.slug,
      displayName: dto.display_name,
      status: dto.status,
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

export function toWire(workspace: ProvisionedWorkspace) {
  return {
    workspace_id: workspace.id,
    org_id: workspace.orgId,
    slug: workspace.slug,
    display_name: workspace.displayName,
    status: workspace.status,
  };
}
