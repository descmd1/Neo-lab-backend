import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { EmailField } from '../../auth/dto/fields.js';

export class CreateRegistrationInviteDto {
  @EmailField()
  email!: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 90, default: 14 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  validityDays?: number;

  @ApiPropertyOptional({ maxLength: 200, description: 'Label shown in the list; never a secret.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class ListRegistrationInvitesQueryDto {
  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class RegistrationInviteDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'The only address that can register with this invitation.' })
  email!: string;

  @ApiProperty({ enum: ['UNUSED', 'USED', 'EXPIRED', 'REVOKED'] })
  status!: 'UNUSED' | 'USED' | 'EXPIRED' | 'REVOKED';

  @ApiProperty()
  note!: string;

  @ApiProperty({ description: 'Handle of the operator who issued it.' })
  issuedBy!: string;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;

  @ApiProperty({ format: 'date-time', nullable: true })
  usedAt!: string | null;

  @ApiProperty({ format: 'date-time', nullable: true })
  revokedAt!: string | null;
}

export class CreatedRegistrationInviteDto extends RegistrationInviteDto {
  @ApiProperty({
    description:
      'The registration code. Returned ONCE, here only (Cache-Control: no-store); the server keeps just its ' +
      'SHA-256 and can never show it again. If it is lost, create a new invitation and revoke this one.',
  })
  code!: string;
}

export class RegistrationInvitePageDto {
  @ApiProperty({ type: [RegistrationInviteDto] })
  items!: RegistrationInviteDto[];

  @ApiProperty()
  page!: number;

  @ApiProperty()
  pageSize!: number;

  @ApiProperty()
  total!: number;
}
