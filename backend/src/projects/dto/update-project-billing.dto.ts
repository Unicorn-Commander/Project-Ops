import { ApiProperty } from '@nestjs/swagger';
import { PaymentStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsNumber, IsOptional, Max, Min } from 'class-validator';
import { MAX_PAYMENT } from '../payment-amount';

export class UpdateProjectBillingDto {
  @ApiProperty({ example: 0.0, required: false })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  @Max(MAX_PAYMENT)
  // Keep the raw JSON type despite the global pipe's implicit conversion.
  @Type(() => Object)
  amountPaid?: number | null;

  @ApiProperty({ enum: PaymentStatus, example: PaymentStatus.UNPAID, required: false })
  @IsEnum(PaymentStatus)
  @IsOptional()
  paymentStatus?: PaymentStatus;

  @ApiProperty({ example: '2026-02-15T00:00:00Z', required: false })
  @IsDateString({ strict: true })
  @IsOptional()
  paymentDueDate?: string;

  @ApiProperty({ example: '2026-02-10T00:00:00Z', required: false })
  @IsDateString({ strict: true })
  @IsOptional()
  paymentReceivedDate?: string;
}
