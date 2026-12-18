import { ApiProperty } from '@nestjs/swagger';
import { PaymentStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsNumber, IsOptional, Min } from 'class-validator';

export class UpdateProjectBillingDto {
  @ApiProperty({ example: 0.0, required: false })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  @Type(() => Number)
  amountPaid?: number;

  @ApiProperty({ enum: PaymentStatus, example: PaymentStatus.UNPAID, required: false })
  @IsEnum(PaymentStatus)
  @IsOptional()
  paymentStatus?: PaymentStatus;

  @ApiProperty({ example: '2026-02-15T00:00:00Z', required: false })
  @IsDateString()
  @IsOptional()
  paymentDueDate?: string;

  @ApiProperty({ example: '2026-02-10T00:00:00Z', required: false })
  @IsDateString()
  @IsOptional()
  paymentReceivedDate?: string;
}
