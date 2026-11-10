import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MinLength } from 'class-validator';

export const PROVISIONED_STATUSES = ['active', 'suspended', 'archived'] as const;
export type ProvisionedStatus = (typeof PROVISIONED_STATUSES)[number];

/**
 * Wire body for POST /api/v1/provisioning/workspaces.
 * Snake case matches the cross-app Ops-Center contract. A second POST with
 * the same org_id returns the existing workspace id.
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
  slug!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  display_name!: string;

  @ApiPropertyOptional({ enum: PROVISIONED_STATUSES })
  @IsOptional()
  @IsIn(PROVISIONED_STATUSES)
  status?: ProvisionedStatus;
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
