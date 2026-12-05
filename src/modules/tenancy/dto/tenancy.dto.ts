import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Validate,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import {
  CodeField,
  DeviceIdField,
  DeviceLabelField,
  DisplayNameField,
  EmailField,
  PasswordField,
  PhoneField,
} from '../../auth/dto/fields.js';
import { SessionResponseDto, ROLES } from '../../auth/dto/session.dto.js';
import type { Permission } from '../../auth/rbac/permissions.js';
import { PERMISSIONS } from '../../auth/rbac/permissions.js';
import type { Role } from '../../auth/rbac/permissions.js';
import { isValidTimezone, SUPPORTED_CURRENCIES } from '../currencies.js';

const ASSIGNABLE_ROLES = ['manager', 'attendant'] as const;
const STAFF_STATUSES = ['active', 'deactivated'] as const;

@ValidatorConstraint({ name: 'isIanaTimezone', async: false })
class IsIanaTimezone implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && isValidTimezone(value);
  }
  defaultMessage(): string {
    return 'timezone must be an IANA time zone such as Africa/Lagos';
  }
}

export class BusinessDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    enum: SUPPORTED_CURRENCIES,
    description: 'Fixed at sign-up; money is stored in minor units.',
  })
  currency!: string;

  @ApiProperty({ example: 'Africa/Lagos' })
  timezone!: string;
}

export class RegisterDto {
  @CodeField(
    'Registration code issued by the platform operator. Business sign-up is invite-only during the pilot.',
  )
  registrationCode!: string;

  @ApiProperty({ example: 'Mama Put Foods', maxLength: 200 })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  businessName!: string;

  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency!: string;

  @ApiProperty({
    example: 'Africa/Lagos',
    description: 'IANA zone; expiry and daily logic use it.',
  })
  @Validate(IsIanaTimezone)
  timezone!: string;

  @DisplayNameField()
  ownerName!: string;

  @EmailField()
  email!: string;

  @PasswordField()
  password!: string;

  @DeviceIdField()
  deviceId?: string;

  @DeviceLabelField()
  deviceLabel?: string;
}

export class RegisterResponseDto extends SessionResponseDto {
  @ApiProperty({ type: BusinessDto })
  business!: BusinessDto;
}

export class AcceptInviteDto {
  @CodeField('The invite code the owner or manager gave you.')
  code!: string;

  @DisplayNameField()
  displayName!: string;

  @ApiPropertyOptional({ description: 'Provide an email, a phone number, or both.' })
  @EmailField(true)
  email?: string;

  @PhoneField(true)
  phone?: string;

  @PasswordField()
  password!: string;

  @DeviceIdField()
  deviceId?: string;

  @DeviceLabelField()
  deviceLabel?: string;
}

export class CreateInviteDto {
  @ApiProperty({ enum: ASSIGNABLE_ROLES, description: 'Only the owner can invite a manager.' })
  @IsIn(ASSIGNABLE_ROLES)
  role!: 'manager' | 'attendant';

  @DisplayNameField(true)
  inviteeName?: string;
}

export class InviteCreatedDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Shown once. Share it with the person (for example on WhatsApp).' })
  code!: string;

  @ApiProperty({ enum: ASSIGNABLE_ROLES })
  role!: 'manager' | 'attendant';

  @ApiProperty({ type: String, nullable: true })
  inviteeName!: string | null;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;
}

export class InviteDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: ASSIGNABLE_ROLES })
  role!: 'manager' | 'attendant';

  @ApiProperty({ type: String, nullable: true })
  inviteeName!: string | null;

  @ApiProperty({ enum: ['pending', 'accepted', 'revoked', 'expired'] })
  status!: 'pending' | 'accepted' | 'revoked' | 'expired';

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;
}

export class StaffMemberDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  displayName!: string;

  @ApiProperty({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  @ApiProperty({ enum: ROLES })
  role!: Role;

  @ApiProperty({ enum: STAFF_STATUSES })
  status!: 'active' | 'deactivated';

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  deactivatedAt!: string | null;
}

export class UpdateStaffDto {
  @DisplayNameField(true)
  displayName?: string;

  @ApiPropertyOptional({
    enum: ASSIGNABLE_ROLES,
    description: 'Promote or demote. Owner only. The owner role cannot be assigned.',
  })
  @IsOptional()
  @IsIn(ASSIGNABLE_ROLES)
  role?: 'manager' | 'attendant';

  @ApiPropertyOptional({
    enum: STAFF_STATUSES,
    description: 'Deactivating ends all sessions at once; the history stays attributable.',
  })
  @IsOptional()
  @IsIn(STAFF_STATUSES)
  status?: 'active' | 'deactivated';
}

export class ResetCodeDto {
  @CodeField('Shown once. Give it to the person; they use it at POST /auth/reset-password.')
  code!: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;
}

export class MeUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  displayName!: string;

  @ApiProperty({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  @ApiProperty({ enum: ROLES })
  role!: Role;
}

export class MeDto {
  @ApiProperty({ type: MeUserDto })
  user!: MeUserDto;

  @ApiProperty({ type: BusinessDto })
  business!: BusinessDto;

  @ApiProperty({
    enum: PERMISSIONS,
    isArray: true,
    description: 'What this role may do; use it to hide actions the person cannot use.',
  })
  permissions!: Permission[];
}
