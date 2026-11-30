import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { AutomationTrigger } from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Validate,
} from 'class-validator';
import { IsAutomationActionArray, IsAutomationConditionArray } from './automation-validation';
import { StrictBoolean } from '../../common/validation/strict-boolean';

/**
 * Partial update of an automation rule. Every field is optional; only the
 * fields present are changed. `actions`/`conditions`, when present, are
 * re-validated to the same shapes as on create. `trigger` may be changed.
 *
 * `@Type(() => Object)` is load-bearing for the same reason as on the create
 * DTO (PO-VALPIPE-1): it stops the production pipe's implicit conversion from
 * turning each array element object into a nested array before validation.
 */
export class UpdateAutomationRuleDto {
  @ApiPropertyOptional({ example: 'Auto-assign urgent tasks to lead' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  @IsOptional()
  name?: string;

  @ApiPropertyOptional({ example: false })
  @StrictBoolean()
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @ApiPropertyOptional({ enum: AutomationTrigger })
  @IsEnum(AutomationTrigger)
  @IsOptional()
  trigger?: AutomationTrigger;

  @ApiPropertyOptional({
    description: 'Array of conditions { field, op, value }.',
    example: [{ field: 'priority', op: 'eq', value: 'URGENT' }],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @Type(() => Object)
  @Validate(IsAutomationConditionArray)
  conditions?: unknown[];

  @ApiPropertyOptional({
    description: 'Array of actions { type, params }.',
    example: [{ type: 'set_status', params: { status: 'IN_PROGRESS' } }],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @Type(() => Object)
  @Validate(IsAutomationActionArray)
  actions?: unknown[];
}
