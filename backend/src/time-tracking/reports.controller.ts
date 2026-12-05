import { Controller, Get, Query, UseGuards, Res, ParseUUIDPipe } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { User, UserRole } from '@prisma/client';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatScope } from '../auth/guards/pat-scope.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentWorkspace } from '../common/workspace/current-workspace.decorator';
import { TimeTrackingEnabledGuard } from '../common/workspace/time-tracking-enabled.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { ReportsService } from './reports.service';

@ApiTags('time-reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, TimeTrackingEnabledGuard, WorkspaceMembershipGuard)
@Controller('time-reports')
@PatScope('time')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Get('utilization')
  @ApiOperation({ summary: 'Utilization (billable/total hours) by user' })
  utilization(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('userId') userId?: string,
    @Query('organizationId', new ParseUUIDPipe({ optional: true })) organizationId?: string,
  ) {
    return this.reports.getUtilization(workspaceId, user, { from, to, userId, organizationId });
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Get('realization')
  @ApiOperation({ summary: 'Realization (billed/billable amount)' })
  realization(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.reports.getRealization(workspaceId, user, { from, to });
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Get('wip')
  @ApiOperation({ summary: 'Work in progress (approved, unbilled value) by project' })
  wip(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query('organizationId', new ParseUUIDPipe({ optional: true })) organizationId?: string,
  ) {
    return this.reports.getWip(workspaceId, user, organizationId);
  }

  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF)
  @Get('export.csv')
  @ApiOperation({ summary: 'Export time entries as CSV (never includes cost for CLIENT)' })
  async exportCsv(
    @CurrentWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): void },
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('projectId') projectId?: string,
  ) {
    // PO-DOS-L3: the CSV headers belong to the SUCCESS path only. The
    // over-cap BadRequestException (reports.service.ts, MAX_EXPORT_ROWS)
    // must answer as a plain 400 JSON error, not as a text/csv attachment.
    const csv = await this.reports.exportCsv(workspaceId, user, { from, to, projectId });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="time-entries.csv"');
    return csv;
  }
}
