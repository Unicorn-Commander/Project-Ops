import { ApiProperty } from '@nestjs/swagger';
import { PaymentStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsOptional, ValidateBy } from 'class-validator';
import { validPaymentAmount } from '../payment-amount';

export class UpdateProjectBillingDto {
  @ApiProperty({ example: 0.0, required: false })
  @IsOptional()
  @ValidateBy({
    name: 'paymentAmount',
    validator: {
      validate: (value: unknown) => validPaymentAmount(value),
      defaultMessage: () =>
        'amountPaid must be between 0 and 99999999.99 with at most two decimals',
    },
  })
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
