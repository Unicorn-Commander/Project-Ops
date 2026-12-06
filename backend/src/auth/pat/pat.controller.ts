import { WorkspaceWriteException } from '../../common/workspace/workspace-write-policy.decorator';
import { GuestAccess } from '../../common/workspace/guest-access.decorator';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { User } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { PatManagementGuard } from '../guards/pat-management.guard';
import { PAT_AVAILABLE_SCOPES } from './pat.constants';
import { CreatePatDto } from './dto/create-pat.dto';
import { PatService } from './pat.service';

/**
 * Personal Access Token routes.
 *
 * Every route is JWT-only: you cannot mint or revoke PATs with a PAT.
 * That's deliberate — losing a PAT shouldn't let an attacker self-rotate
 * into a fresh one without going through the browser session.
 */
@ApiTags('auth')
@Controller('auth/pats')
// A project guest (a person or an agent) manages their own tokens; what a
// token can reach is still decided per call from the owner's membership.
@GuestAccess('self')
@UseGuards(JwtAuthGuard, PatManagementGuard)
export class PatController {
  constructor(private readonly pats: PatService) {}

  @Post()
  @WorkspaceWriteException('personal')
  @ApiBearerAuth('JWT-auth')
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Mint a new Personal Access Token for the current user',
    description:
      'The plaintext token is returned ONCE in the response - never again. The caller MUST show it to the user and tell them to copy it now.',
  })
  @ApiResponse({ status: 201, description: 'Token created. Plaintext returned exactly once.' })
  @ApiResponse({ status: 400, description: 'Invalid name, scopes, or expiresAt' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  async create(@CurrentUser() user: User, @Body() dto: CreatePatDto) {
    return this.pats.create(user, {
      name: dto.name,
      scopes: dto.scopes,
      workspaceId: dto.workspaceId ?? null,
      expiresAt:
        dto.expiresAt === undefined
          ? undefined
          : dto.expiresAt === null
            ? null
            : new Date(dto.expiresAt),
    });
  }

  @Get()
  @WorkspaceWriteException('personal')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "List the current user's Personal Access Tokens (metadata only)" })
  @ApiResponse({ status: 200, description: 'Token metadata array. No plaintext, no hash.' })
  async list(@CurrentUser() user: User) {
    return this.pats.list(user.id);
  }

  @Get('scopes')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'List the scopes the user can grant to a PAT',
    description:
      'Source of truth for the create-token UI. Mirrors the manifest at /.well-known/mcps.json.',
  })
  async scopes() {
    return { scopes: PAT_AVAILABLE_SCOPES };
  }

  @Delete(':id')
  @WorkspaceWriteException('personal')
  @ApiBearerAuth('JWT-auth')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke a Personal Access Token' })
  @ApiResponse({ status: 204, description: 'Revoked (or already revoked - idempotent)' })
  @ApiResponse({ status: 404, description: 'Token not found or not owned by caller' })
  async revoke(@CurrentUser() user: User, @Param('id') id: string) {
    await this.pats.revoke(user.id, id);
  }
}
