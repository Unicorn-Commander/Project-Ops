import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  ParseIntPipe,
  DefaultValuePipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { CommentsService } from './comments.service';
import { CreateCommentDto } from './dto/create-comment.dto';
import { UpdateCommentDto } from './dto/update-comment.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentWorkspace } from '../common/workspace/current-workspace.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { GuestAccess, guestTarget } from '../common/workspace/guest-access.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { User, UserRole } from '@prisma/client';
import { clampLimit } from '../common/pagination/clamp';

/**
 * Suite tenancy (Phase 2, B3): every route resolves the active workspace via
 * @CurrentWorkspace + WorkspaceMembershipGuard and passes (workspaceId, user)
 * into the service, which runs all DB access inside that workspace's RLS tx.
 */
@ApiTags('comments')
@Controller('comments')
@Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
@UseGuards(JwtAuthGuard, RolesGuard, WorkspaceMembershipGuard)
@ApiBearerAuth('JWT-auth')
export class CommentsController {
  constructor(private readonly commentsService: CommentsService) {}

  @GuestAccess('project', { target: guestTarget.projectBody('projectId'), write: true })
  @Post()
  @ApiOperation({ summary: 'Create a new comment' })
  @ApiResponse({ status: 201, description: 'Comment created successfully' })
  create(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() createCommentDto: CreateCommentDto,
  ) {
    return this.commentsService.create(workspaceId, user, createCommentDto);
  }

  @GuestAccess('project')
  @Get()
  @ApiOperation({ summary: 'Get all comments with pagination' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'projectId', required: false, type: String })
  @ApiResponse({ status: 200, description: 'Returns list of comments' })
  async findAll(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('projectId') projectId?: string,
  ) {
    // Clamp to a bounded page size (default 20, max 100) so a caller can't
    // request the whole table with ?limit=100000.
    const safeLimit = clampLimit(limit);
    const safePage = page > 0 ? page : 1;
    const skip = (safePage - 1) * safeLimit;
    const where = projectId ? { projectId } : undefined;

    const { comments, total } = await this.commentsService.findAll(workspaceId, user, {
      skip,
      take: safeLimit,
      where,
      orderBy: { createdAt: 'desc' },
    });

    return {
      data: comments,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  @GuestAccess('project', { target: guestTarget.projectParam('projectId') })
  @Get('project/:projectId')
  @ApiOperation({ summary: 'Get comments for a project (paginated)' })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Page size (default 50, max 100)',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'Rows to skip (default 0)',
  })
  @ApiResponse({ status: 200, description: 'Returns project comments' })
  findByProjectId(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('projectId') projectId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
  ) {
    // Default 50, max 100 (task spec); offset normalized to >= 0.
    const take = clampLimit(limit, 50);
    return this.commentsService.findByProjectId(workspaceId, user, projectId, {
      take,
      skip: offset,
    });
  }

  @GuestAccess('project', { target: guestTarget.commentParam('id') })
  @Get(':id')
  @ApiOperation({ summary: 'Get comment by ID' })
  @ApiResponse({ status: 200, description: 'Returns comment details' })
  @ApiResponse({ status: 404, description: 'Comment not found' })
  findOne(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    return this.commentsService.findOne(workspaceId, user, id);
  }

  @GuestAccess('project', { target: guestTarget.commentParam('id'), write: true })
  @Patch(':id')
  @ApiOperation({ summary: 'Update comment' })
  @ApiResponse({ status: 200, description: 'Comment updated successfully' })
  update(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() updateCommentDto: UpdateCommentDto,
  ) {
    return this.commentsService.update(workspaceId, user, id, updateCommentDto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete comment' })
  @ApiResponse({ status: 200, description: 'Comment deleted successfully' })
  remove(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    return this.commentsService.remove(workspaceId, user, id);
  }
}
