import { IsOptional, IsString } from 'class-validator';

/**
 * Query contract (HOME SUMMARY CONTRACT v1). `workspace` and `email` are
 * required by the controller (400 when missing); `org` and `sub` are the
 * Ops-Center caller's own identifiers, accepted and ignored (informational).
 * Declaring all four keeps the global whitelist ValidationPipe from 400-ing
 * the legitimate caller while still rejecting unknown parameters.
 */
export class HomeSummaryQueryDto {
  @IsOptional()
  @IsString()
  workspace?: string;

  @IsOptional()
  @IsString()
  email?: string;

  @IsOptional()
  @IsString()
  org?: string;

  @IsOptional()
  @IsString()
  sub?: string;
}
