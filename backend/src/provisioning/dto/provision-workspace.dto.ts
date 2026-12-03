import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { WorkspaceRole } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

export const PROVISIONED_STATUSES = ['active', 'suspended', 'archived'] as const;
export type ProvisionedStatus = (typeof PROVISIONED_STATUSES)[number];

/** Same shape the control plane checks on the workspace_id it gets back. */
export const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/;

/**
 * The workspace owner as Ops-Center sends it. `subject` is the identity
 * provider subject (the membership key): when present and the person has no
 * membership in the workspace yet, ProvisioningService.setOwner creates it
 * ACTIVE as OWNER. An existing membership is never changed by this route.
 * The user row itself is created just in time when the person signs in. The
 * email is never stored or logged here.
 */
export class ProvisionedOwnerDto {
  @ApiPropertyOptional({
    description:
      'Identity-provider subject; empty until an owner exists. Creates the OWNER membership when none exists.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  subject?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  email?: string;
}

/**
 * Wire body for POST /api/v1/provisioning/workspaces.
 * Snake case matches the cross-app Ops-Center contract. A second POST with
 * the same org_id returns the existing workspace id.
 *
 * plan_tier, entitlements and timezone are Ops-Center contract fields. They
 * are accepted so the body validates; this app reads plan and entitlements at
 * sign-in from the control plane and has no column for them. owner.subject
 * is applied (see ProvisionedOwnerDto).
 */
export class CreateProvisionedWorkspaceDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  org_id!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Registry workspace id. Ignored when this org already has a workspace.',
  })
  @IsOptional()
  @IsUUID()
  workspace_id?: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @Matches(/\S/)
  slug!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @Matches(/\S/)
  display_name!: string;

  @ApiPropertyOptional({ enum: PROVISIONED_STATUSES })
  @IsOptional()
  @IsIn(PROVISIONED_STATUSES)
  status?: ProvisionedStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  plan_tier?: string | null;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  entitlements?: string[];

  @ApiPropertyOptional({ type: ProvisionedOwnerDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ProvisionedOwnerDto)
  owner?: ProvisionedOwnerDto;

  @ApiPropertyOptional({ example: 'America/New_York' })
  @IsOptional()
  @IsString()
  timezone?: string;
}

/** Path parameters for the by-id routes. */
export class ProvisionedWorkspaceParams {
  @ApiProperty()
  @Matches(WORKSPACE_ID_PATTERN)
  workspaceId!: string;
}

export class ProvisionedMemberParams extends ProvisionedWorkspaceParams {
  @ApiProperty({ description: 'Identity-provider subject (same value as owner.subject)' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  subject!: string;
}

/**
 * POREM-R4-12: an event instant must be a full ISO 8601 timestamp WITH a zone
 * (a trailing `Z` or a `±HH:MM` offset). A bare date or a no-offset string is
 * ambiguous (read in the server's local zone) and a number coerces through the
 * implicit-conversion pipe, so both are refused with 400.
 */
export const EVENT_AT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Body for POST /api/v1/provisioning/workspaces/{workspace_id}/members/{subject}
 * (POREM-R3-2). `eventAt` is the instant Ops-Center DECIDED the add (ISO 8601
 * UTC). It orders the add against a removal: a REVOKED membership is only
 * reinstated when the event is strictly later than the removal, so a replayed
 * or delayed ADD cannot undo a removal. More than 5 seconds in the future is
 * refused (400), as is a missing value. `role` (POREM-FU-H) is the role to
 * grant when the add creates or revives a membership; it is optional and
 * defaults to OWNER, so a body without it is accepted exactly as before.
 * A value outside the WorkspaceRole enum is refused (400).
 */
export class AddProvisionedMemberDto {
  @ApiProperty({
    description: 'ISO 8601 UTC instant Ops-Center decided the add',
    example: '2026-11-28T12:00:00Z',
  })
  @IsString()
  @IsISO8601({ strict: true })
  @Matches(EVENT_AT_PATTERN, {
    message: 'eventAt must be an ISO 8601 instant with a Z or a ±HH:MM offset',
  })
  eventAt!: string;

  @ApiPropertyOptional({
    description: 'Role to grant when the add creates or revives the membership; OWNER when absent',
    enum: WorkspaceRole,
    default: WorkspaceRole.OWNER,
    example: WorkspaceRole.VIEWER,
  })
  @IsOptional()
  @IsEnum(WorkspaceRole)
  role?: WorkspaceRole;
}

/**
 * Body for DELETE /api/v1/provisioning/workspaces/{workspace_id}/members/{subject}
 * (POREM-R3-2). `eventAt` is optional: when present the tombstone stamps
 * revokedAt with the LATER of the event and the database clock (POREM-R4-1:
 * the fence only moves forward, so an event earlier than the clock does not
 * lower it — it only lets Ops-Center push the fence later than the wall clock
 * when its decision predates transport). The same future bound applies (more
 * than 5 seconds ahead is refused, 400).
 */
export class RemoveProvisionedMemberDto {
  @ApiPropertyOptional({
    description: 'ISO 8601 UTC instant Ops-Center decided the removal',
    example: '2026-11-28T12:00:00Z',
  })
  @IsOptional()
  @IsString()
  @IsISO8601({ strict: true })
  @Matches(EVENT_AT_PATTERN, {
    message: 'eventAt must be an ISO 8601 instant with a Z or a ±HH:MM offset',
  })
  eventAt?: string;
}

/** Body for PATCH /api/v1/provisioning/workspaces/{workspace_id}. */
export class PatchProvisionedWorkspaceStateDto {
  @ApiProperty({ enum: PROVISIONED_STATUSES })
  @IsIn(PROVISIONED_STATUSES)
  state!: ProvisionedStatus;
}

export class GetProvisionedWorkspaceQuery {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  org_id!: string;
}

export class PatchProvisionedWorkspaceDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  org_id!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  slug?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  display_name?: string;

  @ApiPropertyOptional({ enum: PROVISIONED_STATUSES })
  @IsOptional()
  @IsIn(PROVISIONED_STATUSES)
  status?: ProvisionedStatus;
}
