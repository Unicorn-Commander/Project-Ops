import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { User, UserRole } from '@prisma/client';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatScopeExempt } from '../auth/guards/pat-scope.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { SkipWorkspaceMembership } from '../common/workspace/skip-workspace-membership.decorator';
import { WorkspacesService } from './workspaces.service';
import { CreateWorkspaceDto, RenameWorkspaceDto } from './dto/create-workspace.dto';
import { AddMemberDto } from './dto/add-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';

/**
 * Workspace & member management ("easy sharing").
 *
 * Routing/authz notes:
 *  - The member routes use a `:workspaceId` PATH PARAM (not `:id`) deliberately:
 *    that is the first tier of the guard's D4 addressing precedence, so the
 *    GLOBAL WorkspaceMembershipGuard membership-checks the caller against the
 *    TARGET workspace (when tenancy is ON) before the handler runs. The service
 *    additionally enforces the suite RANK (OWNER/ADMIN) for every manage op, so
 *    authorization is correct even while the flag is OFF (guard inert).
 *  - POST /workspaces creates a NEW workspace, so there is no membership to
 *    check yet — it opts out with @SkipWorkspaceMembership(). Any authenticated
 *    user may create one and becomes its OWNER.
 *
 * JwtAuthGuard + WorkspaceMembershipGuard are also registered GLOBALLY in
 * AppModule; listing them here is idempotent and keeps the controller's intent
 * explicit (matching ContactsController).
 *
 * PO-CDX30-A1: the controller has no @PatScope (no "workspaces" resource in
 * PAT_AVAILABLE_SCOPES) so PATs are denied by default. The two routes a PAT
 * legitimately reaches instead — creating a workspace (no membership to check
 * yet, any workspace member may do it) and renaming one (OWNER/ADMIN) — carry
 * @PatScopeExempt(): no mapped resource, so the PAT resource check does not
 * apply; WorkspaceMembershipGuard (suspended/archived lock, write policy, the
 * caller's effective role) and RolesGuard keep authorizing every call.
 */
@ApiTags('workspaces')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
@Controller('workspaces')
export class WorkspacesController {
  constructor(private readonly workspaces: WorkspacesService) {}

  @Post()
  @SkipWorkspaceMembership()
  @PatScopeExempt
  @ApiOperation({ summary: 'Create a workspace (caller becomes OWNER)' })
  @ApiResponse({ status: 201, description: 'Workspace created' })
  create(@CurrentUser() user: User, @Body() dto: CreateWorkspaceDto) {
    return this.workspaces.create(user, dto.displayName);
  }

  @Patch(':workspaceId')
  @PatScopeExempt
  @ApiOperation({ summary: 'Rename a workspace (OWNER or ADMIN)' })
  @ApiResponse({ status: 200, description: 'Workspace renamed' })
  @ApiResponse({ status: 403, description: 'Requires OWNER or ADMIN' })
  rename(
    @CurrentUser() user: User,
    @Param('workspaceId') workspaceId: string,
    @Body() dto: RenameWorkspaceDto,
  ) {
    return this.workspaces.rename(user, workspaceId, dto.displayName);
  }

  // A portal CLIENT is an external customer: the roster (staff emails, pending
  // invites) is not theirs. RolesGuard runs after the class-level membership guard.
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @UseGuards(RolesGuard)
  @Get(':workspaceId/members')
  @ApiOperation({ summary: 'List members of a workspace (any member)' })
  @ApiResponse({ status: 200, description: 'List of members + pending invites' })
  @ApiResponse({ status: 403, description: 'Not a member of this workspace' })
  listMembers(@CurrentUser() user: User, @Param('workspaceId') workspaceId: string) {
    return this.workspaces.listMembers(user, workspaceId);
  }

  @Post(':workspaceId/members')
  @HttpCode(202)
  @ApiOperation({ summary: 'Add/share a workspace by email (OWNER or ADMIN)' })
  @ApiResponse({
    status: 202,
    description: "Accepted: {status:'pending'}, identical whether or not the email has an account",
  })
  @ApiResponse({ status: 403, description: 'Requires OWNER or ADMIN' })
  addMember(
    @CurrentUser() user: User,
    @Param('workspaceId') workspaceId: string,
    @Body() dto: AddMemberDto,
  ) {
    return this.workspaces.addMember(user, workspaceId, dto);
  }

  @Patch(':workspaceId/members/:userKey')
  @ApiOperation({ summary: 'Change a member role (OWNER only)' })
  @ApiResponse({ status: 200, description: 'Role updated' })
  @ApiResponse({ status: 400, description: 'Cannot demote the last owner' })
  @ApiResponse({ status: 403, description: 'Requires OWNER' })
  updateMemberRole(
    @CurrentUser() user: User,
    @Param('workspaceId') workspaceId: string,
    @Param('userKey') userKey: string,
    @Body() dto: UpdateMemberRoleDto,
  ) {
    return this.workspaces.updateMemberRole(user, workspaceId, userKey, dto.role);
  }

  @Post(':workspaceId/members/:userKey/pause')
  @ApiOperation({ summary: 'Pause a member (OWNER only)' })
  pauseMember(
    @CurrentUser() user: User,
    @Param('workspaceId') workspaceId: string,
    @Param('userKey') userKey: string,
  ) {
    return this.workspaces.setMemberPaused(user, workspaceId, userKey, true);
  }

  @Post(':workspaceId/members/:userKey/resume')
  @ApiOperation({ summary: 'Resume a member (OWNER only)' })
  resumeMember(
    @CurrentUser() user: User,
    @Param('workspaceId') workspaceId: string,
    @Param('userKey') userKey: string,
  ) {
    return this.workspaces.setMemberPaused(user, workspaceId, userKey, false);
  }

  @Delete(':workspaceId/members/:userKey')
  @ApiOperation({ summary: 'Remove a member (OWNER only)' })
  @ApiResponse({ status: 200, description: 'Member removed' })
  @ApiResponse({ status: 400, description: 'Cannot remove the last owner' })
  @ApiResponse({ status: 403, description: 'Requires OWNER' })
  removeMember(
    @CurrentUser() user: User,
    @Param('workspaceId') workspaceId: string,
    @Param('userKey') userKey: string,
  ) {
    return this.workspaces.removeMember(user, workspaceId, userKey);
  }
}
