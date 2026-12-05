import { Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { User, UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatScope } from '../auth/guards/pat-scope.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentWorkspace } from '../common/workspace/current-workspace.decorator';
import { GuestAccess, guestTarget } from '../common/workspace/guest-access.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { AddProjectMemberDto } from './dto/project-member.dto';
import { ProjectMembersService } from './project-members.service';

/**
 * Who is on one project (task ed38db55). Reading follows the project
 * visibility rule; changing needs a workspace manager, a global
 * ADMIN / MANAGER, or a PROJECT_MANAGER of the project.
 */
@ApiTags('projects')
@Controller('projects')
@Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
@UseGuards(JwtAuthGuard, RolesGuard, WorkspaceMembershipGuard)
@ApiBearerAuth('JWT-auth')
@PatScope('projects')
export class ProjectMembersController {
  constructor(private readonly members: ProjectMembersService) {}

  @GuestAccess('project', { target: guestTarget.projectParam('id') })
  @Get(':id/members')
  @ApiOperation({ summary: 'List the people and agents on a project' })
  @ApiResponse({ status: 200, description: 'Returns the project members' })
  @ApiResponse({ status: 404, description: 'Project not found' })
  list(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    return this.members.list(workspaceId, user, id);
  }

  @GuestAccess('project-manager', { target: guestTarget.projectParam('id'), write: true })
  @Post(':id/members')
  @ApiOperation({ summary: 'Add an existing workspace member to a project, or change their role' })
  @ApiResponse({ status: 201, description: 'Member added or role changed' })
  @ApiResponse({ status: 400, description: 'The person is not a member of this workspace yet' })
  add(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() dto: AddProjectMemberDto,
  ) {
    return this.members.add(workspaceId, user, id, dto);
  }

  @GuestAccess('project-manager', { target: guestTarget.projectParam('id'), write: true })
  @Delete(':id/members/:userKey')
  @ApiOperation({ summary: 'Remove a person or agent from a project' })
  @ApiResponse({ status: 200, description: 'Member removed' })
  remove(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Param('userKey') userKey: string,
  ) {
    return this.members.remove(workspaceId, user, id, userKey);
  }
}
