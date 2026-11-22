import {
  BadRequestException,
  Controller,
  Get,
  Logger,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Request } from 'express';
import { createHash } from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import { SkipWorkspaceMembership } from '../common/workspace/skip-workspace-membership.decorator';
import { HomeSummaryCallerGuard } from './home-summary-caller.guard';
import { HomeSummaryQueryDto } from './dto/home-summary-query.dto';
import { HomeSummaryResponse, HomeSummaryService } from './home-summary.service';

/**
 * GET /api/v1/home-summary — HOME SUMMARY CONTRACT v1 (Kit, FINISHER-77,
 * 11-21, per DESKO-128 (2)). Read-only, GET-only, called only by the
 * Ops-Center Home service client (HomeSummaryCallerGuard). `@Public()` +
 * `@SkipWorkspaceMembership()` keep the user-resolving global guards off this
 * route: the service token has no user, and the person is resolved from the
 * `email` query parameter inside the service.
 */
@Public()
@SkipWorkspaceMembership()
@ApiExcludeController()
@Controller('home-summary')
@UseGuards(HomeSummaryCallerGuard)
export class HomeSummaryController {
  private readonly logger = new Logger(HomeSummaryController.name);

  constructor(private readonly service: HomeSummaryService) {}

  @Get()
  async summary(
    @Query() query: HomeSummaryQueryDto,
    @Req() request: Request,
  ): Promise<HomeSummaryResponse> {
    const workspace = query.workspace?.trim();
    const email = query.email?.trim();
    if (!workspace || !email) {
      throw new BadRequestException('workspace and email query parameters are required.');
    }

    const startedAt = Date.now();
    const result = await this.service.summary(workspace, email);

    // One INFO audit line per call. Never the token, never the raw email.
    const azp =
      (request as Request & { homeSummaryCaller?: { azp: string } }).homeSummaryCaller?.azp ??
      'unknown';
    const emailHash = createHash('sha256').update(email).digest('hex').slice(0, 12);
    this.logger.log(
      `home-summary azp=${azp} workspace=${workspace} email_sha256=${emailHash} ` +
        `state=${result.state} ms=${Date.now() - startedAt}`,
    );
    return result;
  }
}
