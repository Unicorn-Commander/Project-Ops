import { Body, Controller, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { InstanceOperatorGuard } from '../common/guards/instance-operator.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentWorkspace } from '../common/workspace/current-workspace.decorator';
import { UsersService, toSafeUser } from './users.service';
import { OperatorCreateUserDto } from './dto/operator-create-user.dto';
import { OperatorUpdateUserDto } from './dto/operator-update-user.dto';

/**
 * GLOBAL user-account administration: instance operator only.
 *
 * `users` is the shared identity table and `UserRole` is global, so the fields
 * edited here (email, username, role, isActive; and on create keycloakId) change
 * the account in EVERY workspace it belongs to. Before this controller existed
 * those writes sat on the workspace-scoped `PATCH /users/:id`, where any
 * customer workspace owner (a global ADMIN after JIT sign-in) could rewrite the
 * identity of any account shared into their workspace: an account takeover.
 *
 * `InstanceOperatorGuard` is applied at class level so every route here, and
 * any route added later, is reachable only by an ADMIN acting inside the
 * operator workspace (DEFAULT_WORKSPACE_ID). This is the only route that can
 * mint a global ADMIN.
 */
@ApiTags('operator-users')
@Controller('operator/users')
@UseGuards(JwtAuthGuard, RolesGuard, InstanceOperatorGuard)
@ApiBearerAuth('JWT-auth')
export class OperatorUsersController {
  constructor(private readonly usersService: UsersService) {}

  @Post()
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Operator: create a user with an explicit global role' })
  @ApiResponse({ status: 201, description: 'User created successfully' })
  @ApiResponse({ status: 403, description: 'Not the instance operator workspace' })
  @ApiResponse({ status: 409, description: 'Email or username already exists' })
  create(@CurrentWorkspace() workspaceId: string, @Body() dto: OperatorCreateUserDto) {
    return this.usersService.createAsOperator(workspaceId, dto);
  }

  @Patch(':id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Operator: update global account fields of any user' })
  @ApiResponse({ status: 200, description: 'User updated successfully' })
  @ApiResponse({ status: 403, description: 'Not the instance operator workspace' })
  @ApiResponse({ status: 404, description: 'User not found' })
  async update(@Param('id') id: string, @Body() dto: OperatorUpdateUserDto) {
    return toSafeUser(await this.usersService.updateAccount(id, dto));
  }
}
