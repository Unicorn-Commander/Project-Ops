import {
  ConflictException,
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
} from '@nestjs/common';
import { clampLimit, clampOffset } from '../common/pagination/clamp';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UsersService, toSafeUser } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentWorkspace } from '../common/workspace/current-workspace.decorator';
import { UserRole, User } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../auth/auth.service';
import { DEFAULT_WORKSPACE_FALLBACK } from '../common/workspace/workspace.util';

/**
 * User administration surface.
 *
 * TENANCY (fixes the cross-tenant user read/write defect): the global
 * `UserRole` enum on the users table has NO workspace dimension — an ADMIN of
 * tenant A and an ADMIN of tenant B are the same `role` value. `@Roles(...)`
 * alone therefore authorizes *a* role, never *which tenant's* records that role
 * may touch.
 *
 * Every route below that addresses a user by id resolves the caller's active
 * workspace (via the globally-applied WorkspaceMembershipGuard, surfaced by
 * `@CurrentWorkspace()`) and requires the TARGET to hold an ACTIVE membership
 * in that same workspace. Out-of-workspace targets 404 — never 403 — so this
 * endpoint cannot be used to enumerate the existence of other tenants' users.
 *
 * SHARED IDENTITY (fixes the cross-workspace account takeover): membership
 * proves the target is in the caller's workspace, but the `users` row is the
 * same row in every workspace that user belongs to, and every Ops-Center org
 * owner is a global ADMIN. So on top of the membership check, every WRITE
 * below that is not performed from the instance-operator workspace requires
 * the target to be EXCLUSIVE to the caller's workspace (no other membership,
 * not an operator) and may change display fields only. Identity, credential
 * and role fields are reachable solely through `OperatorUsersController`
 * (InstanceOperatorGuard) or the dedicated password routes here, which are
 * subject to the same exclusivity rule and, outside the operator workspace,
 * refuse an SSO-linked target (`credentialTarget`).
 *
 * Responses are serialized through `toSafeUser`, which strips `password`,
 * `keycloakId` and `forcePasswordChange`.
 */
@ApiTags('users')
@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth('JWT-auth')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly authService: AuthService,
    private readonly config: ConfigService,
  ) {}

  /**
   * The instance-operator workspace (same source of truth as
   * InstanceOperatorGuard). A method, not a getter: guest-routes.spec walks
   * every controller prototype and a getter would run there with no `this`.
   */
  private operatorWorkspaceId(): string {
    return this.config.get<string>('DEFAULT_WORKSPACE_ID', DEFAULT_WORKSPACE_FALLBACK);
  }

  /**
   * Resolve the write target for a workspace-scoped mutation.
   *
   * From the operator workspace: the target only has to be a member (operators
   * administer shared accounts by design). From any other workspace: the target
   * must be exclusive to that workspace (409 otherwise). 404 if not a member.
   */
  private writeTarget(workspaceId: string, userId: string): Promise<User> {
    return workspaceId === this.operatorWorkspaceId()
      ? this.usersService.assertInWorkspace(workspaceId, userId)
      : this.usersService.assertExclusiveToWorkspace(
          workspaceId,
          userId,
          this.operatorWorkspaceId(),
        );
  }

  /**
   * Resolve the target of a workspace-scoped PASSWORD mutation (reset,
   * force-change). On top of `writeTarget`: from a non-operator workspace an
   * SSO-linked row (one with a `keycloakId`) is refused. Such a row signs in
   * through SSO only, so a password set on it is either dead weight or, if
   * the operator later re-enables local login, a credential a workspace admin
   * planted on someone else's account. Only the operator workspace may give a
   * linked row a password.
   */
  private async credentialTarget(workspaceId: string, userId: string): Promise<User> {
    const target = await this.writeTarget(workspaceId, userId);
    if (workspaceId !== this.operatorWorkspaceId() && target.keycloakId) {
      throw new ConflictException(
        'This account signs in through single sign-on; only the instance operator can manage its password',
      );
    }
    return target;
  }

  @Post()
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Create a new STAFF user in the current workspace (role/keycloakId/isActive: operator only)',
  })
  @ApiResponse({ status: 201, description: 'User created successfully' })
  @ApiResponse({ status: 400, description: 'Body carries a field only the operator may set' })
  @ApiResponse({ status: 409, description: 'Email or username already exists' })
  create(@CurrentWorkspace() workspaceId: string, @Body() createUserDto: CreateUserDto) {
    return this.usersService.createInWorkspace(workspaceId, createUserDto);
  }

  @Get()
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @ApiOperation({ summary: 'Get users in the current workspace with pagination' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({
    name: 'role',
    required: false,
    type: String,
    description: 'Single role or comma-separated roles (e.g., ADMIN,MANAGER,STAFF)',
  })
  @ApiResponse({ status: 200, description: 'Returns list of users in the caller workspace' })
  async findAll(
    @CurrentWorkspace() workspaceId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('role') role?: string,
  ) {
    // Parse pagination parameters
    const pageNum = clampOffset((page ? parseInt(page, 10) : 1) - 1) + 1;
    // Cap 1000: the users page and kanban fetch limit=500/1000 for assignee pickers.
    const limitNum = clampLimit(limit ? parseInt(limit, 10) : undefined, 10, 1000);
    const skip = (pageNum - 1) * limitNum;

    // Parse role parameter - support both single role and comma-separated roles
    let where: any = undefined;
    if (role) {
      const roles = role
        .split(',')
        .map((r) => r.trim())
        .filter((r) => r);
      if (roles.length === 1) {
        where = { role: roles[0] as UserRole };
      } else if (roles.length > 1) {
        where = { role: { in: roles as UserRole[] } };
      }
    }

    const { users, total } = await this.usersService.findAllInWorkspace(workspaceId, {
      skip,
      take: limitNum,
      where,
      orderBy: { createdAt: 'desc' },
    });

    return {
      data: users,
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    };
  }

  @Get(':id')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF, UserRole.CLIENT)
  @ApiOperation({ summary: 'Get user by ID (must be in the caller workspace)' })
  @ApiResponse({ status: 200, description: 'Returns user details' })
  @ApiResponse({ status: 404, description: 'User not found in this workspace' })
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @CurrentWorkspace() workspaceId: string,
  ) {
    // Admins included: `users` has no RLS, so without the membership check an
    // OWNER of any customer workspace could read any account on the instance.
    // The lookup is global only from the operator workspace.
    return this.usersService.findPublicOne(id, user, workspaceId, this.operatorWorkspaceId());
  }

  @Patch(':id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update display fields (firstName, lastName) of a workspace member' })
  @ApiResponse({ status: 200, description: 'User updated successfully' })
  @ApiResponse({ status: 400, description: 'Body carries a field this route never accepts' })
  @ApiResponse({ status: 404, description: 'User not found in this workspace' })
  @ApiResponse({
    status: 409,
    description: 'User is shared with another workspace or is an operator',
  })
  async update(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() caller: User,
    @Param('id') id: string,
    @Body() dto: UpdateUserProfileDto,
  ) {
    // Self-service: there is no separate profile route, so an admin renaming
    // THEMSELVES only needs membership (their own display name is theirs to
    // set wherever they are shared). Anyone else: exclusivity rule.
    if (caller.id === id) {
      await this.usersService.assertInWorkspace(workspaceId, id);
    } else {
      await this.writeTarget(workspaceId, id);
    }
    return toSafeUser(await this.usersService.updateProfile(id, dto));
  }

  @Delete(':id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Delete a user who belongs only to this workspace' })
  @ApiResponse({ status: 200, description: 'User deleted successfully' })
  @ApiResponse({ status: 400, description: 'User is the last owner of this workspace' })
  @ApiResponse({ status: 404, description: 'User not found in this workspace' })
  @ApiResponse({
    status: 409,
    description: 'User is shared with another workspace or is an operator',
  })
  async remove(@CurrentWorkspace() workspaceId: string, @Param('id') id: string) {
    await this.writeTarget(workspaceId, id);
    return toSafeUser(await this.usersService.removeInWorkspace(workspaceId, id));
  }

  @Patch(':id/deactivate')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Deactivate a user who belongs only to this workspace' })
  @ApiResponse({ status: 200, description: 'User deactivated successfully' })
  @ApiResponse({ status: 400, description: 'User is the last owner of this workspace' })
  @ApiResponse({ status: 404, description: 'User not found in this workspace' })
  @ApiResponse({
    status: 409,
    description: 'User is shared with another workspace or is an operator',
  })
  async deactivate(@CurrentWorkspace() workspaceId: string, @Param('id') id: string) {
    const target = await this.writeTarget(workspaceId, id);
    return toSafeUser(await this.usersService.deactivateInWorkspace(workspaceId, target));
  }

  @Patch(':id/activate')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Activate a user who belongs only to this workspace' })
  @ApiResponse({ status: 200, description: 'User activated successfully' })
  @ApiResponse({ status: 404, description: 'User not found in this workspace' })
  @ApiResponse({
    status: 409,
    description: 'User is shared with another workspace or is an operator',
  })
  async activate(@CurrentWorkspace() workspaceId: string, @Param('id') id: string) {
    await this.writeTarget(workspaceId, id);
    return toSafeUser(await this.usersService.activate(id));
  }

  @Post(':id/reset-password')
  @Throttle({ short: { limit: 3, ttl: 3600000 } }) // 3 attempts per hour
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Admin resets user password' })
  @ApiResponse({ status: 200, description: 'Password reset successfully' })
  @ApiResponse({ status: 401, description: 'Only admins can reset passwords' })
  @ApiResponse({ status: 404, description: 'User not found in this workspace' })
  @ApiResponse({
    status: 409,
    description: 'User is shared with another workspace, is an operator, or signs in through SSO',
  })
  @ApiResponse({ status: 429, description: 'Too many password reset attempts' })
  async resetPassword(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() admin: User,
    @Param('id') userId: string,
    @Body() body: { newPassword: string; forceChange?: boolean },
  ) {
    // A password is a GLOBAL credential: resetting it on a shared user is the
    // same takeover as rewriting their email. Exclusivity rule applies, and an
    // SSO-linked row never gets a password from a workspace admin.
    await this.credentialTarget(workspaceId, userId);
    return this.authService.resetUserPassword(
      admin,
      userId,
      body.newPassword,
      body.forceChange ?? true,
    );
  }

  @Patch(':id/force-password-change')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Toggle force password change flag' })
  @ApiResponse({ status: 200, description: 'Force password change flag updated' })
  @ApiResponse({ status: 401, description: 'Only admins can manage password policies' })
  @ApiResponse({ status: 404, description: 'User not found in this workspace' })
  @ApiResponse({
    status: 409,
    description: 'User is shared with another workspace, is an operator, or signs in through SSO',
  })
  async toggleForcePasswordChange(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() admin: User,
    @Param('id') userId: string,
    @Body() body: { force: boolean },
  ) {
    await this.credentialTarget(workspaceId, userId);
    return this.authService.toggleForcePasswordChange(admin, userId, body.force);
  }
}
