import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

/** Groups of audit actions the audit log screen filters by. */
export const AUDIT_CATEGORIES = ['access', 'staff', 'catalogue', 'stock', 'other'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export class ListAuditQueryDto {
  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;

  @ApiPropertyOptional({
    enum: AUDIT_CATEGORIES,
    description:
      'access: sign-ins, sign-outs, passwords and sessions; staff: people, roles, invites and the ' +
      'business itself; catalogue: products, units, suppliers, purchase orders; stock: counts, ' +
      'expired-stock approvals and sync decisions; other: alerts, notifications and exports.',
  })
  @IsOptional()
  @IsIn(AUDIT_CATEGORIES)
  category?: AuditCategory;
}

export class AuditPersonDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;
}

export class AuditEntryDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'date-time' })
  at!: string;

  @ApiProperty({
    description: 'What happened, e.g. auth.signed_in, staff.created, product.updated.',
  })
  action!: string;

  @ApiProperty({ enum: ['success', 'denied'] })
  outcome!: 'success' | 'denied';

  @ApiProperty({
    type: AuditPersonDto,
    nullable: true,
    description: 'Who did it (null for an unknown or signed-out caller).',
  })
  actor!: AuditPersonDto | null;

  @ApiProperty({
    type: AuditPersonDto,
    nullable: true,
    description: 'The person it was done to, if any.',
  })
  target!: AuditPersonDto | null;

  @ApiProperty({
    type: 'object',
    additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
    description:
      'Safe details (ids, field names, counts, reasons); never personal data or secrets.',
  })
  details!: Record<string, string | number | boolean | null>;
}

export class AuditPageDto {
  @ApiProperty({ type: [AuditEntryDto] })
  entries!: AuditEntryDto[];

  @ApiProperty()
  page!: number;

  @ApiProperty()
  pageSize!: number;

  @ApiProperty()
  total!: number;
}
