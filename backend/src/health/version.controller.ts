/**
 * GET /api/v1/version — unauthenticated, returns the build identity
 * of this running backend so a quick `curl` confirms which release
 * actually shipped vs. what the deploy thinks shipped.
 *
 * Build args (`SENTRY_RELEASE`, `BUILD_COMMIT`, `BUILD_DATE`) are
 * optional — when unset we fall back to the package.json version.
 * Throttling is skipped to match the rest of the health surface.
 */

import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';
import { SkipWorkspaceMembership } from '../common/workspace/skip-workspace-membership.decorator';

const PACKAGE_VERSION =
  // Runtime package metadata must resolve from the deployed package layout.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  (require('../../package.json') as { version: string }).version;

@ApiTags('health')
// Unauthenticated build-identity endpoint: opt out of the global auth +
// membership guards. Throttling is skipped to match the health surface.
@Public()
@SkipWorkspaceMembership()
@SkipThrottle({ short: true, long: true })
@Controller('version')
export class VersionController {
  @Get()
  @ApiOperation({
    summary: 'Build identity (version, commit, build timestamp)',
  })
  get() {
    return {
      service: 'project-ops-backend',
      version: PACKAGE_VERSION,
      release: process.env.SENTRY_RELEASE || `project-ops-backend@${PACKAGE_VERSION}`,
      commit: process.env.BUILD_COMMIT || null,
      builtAt: process.env.BUILD_DATE || null,
      // PO-VERSION-ANON-1: this endpoint is anonymous. Environment, Node
      // version and uptime are attacker-reconnaissance material, not build
      // identity, so they are NOT answered here. The commit field stays
      // exactly as-is: release tooling reads it.
    };
  }
}
