import { Module } from '@nestjs/common';
import { HomeSummaryCallerGuard } from './home-summary-caller.guard';
import { HomeSummaryController } from './home-summary.controller';
import { HomeSummaryService } from './home-summary.service';

/**
 * Ops-Center Home summary (HOME SUMMARY CONTRACT v1). Its own module: the
 * controller carries its own caller guard and never shares the existing
 * user-auth guard used by every other route.
 */
@Module({
  controllers: [HomeSummaryController],
  providers: [HomeSummaryCallerGuard, HomeSummaryService],
})
export class HomeSummaryModule {}
