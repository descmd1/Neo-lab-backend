import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ERROR_CODES } from './errors.js';

export class ErrorDetailDto {
  @ApiProperty({ example: 'items.0.quantity', description: 'Dotted path of the invalid field.' })
  field!: string;

  @ApiProperty({ example: 'isPositive', description: 'Machine-readable rule that failed.' })
  rule!: string;

  @ApiProperty({ example: 'quantity must be a positive number' })
  message!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Only with rule `duplicate_name`: the product that already has the name.',
  })
  existingProductId?: string;
}

export class ErrorResponseDto {
  @ApiProperty({
    enum: Object.keys(ERROR_CODES),
    description: 'Stable machine-readable error code. Clients branch on this, never on message.',
    example: 'validation_failed',
  })
  code!: string;

  @ApiProperty({ example: 'Some of the information sent is not valid.' })
  message!: string;

  @ApiProperty({
    example: '3f1d6a1e-9f0b-4a54-b7a2-0c8c2f6a9d11',
    description: 'Correlation id, also returned in the x-request-id header. Quote it to support.',
  })
  requestId!: string;

  @ApiPropertyOptional({ type: [ErrorDetailDto] })
  details?: ErrorDetailDto[];
}
