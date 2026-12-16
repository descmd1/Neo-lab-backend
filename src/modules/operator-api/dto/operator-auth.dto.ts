import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { EmailField } from '../../auth/dto/fields.js';

export class OperatorLoginDto {
  @EmailField()
  email!: string;

  @ApiProperty({ format: 'password', maxLength: 128 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  password!: string;
}

export class OperatorChangePasswordDto {
  @ApiProperty({ format: 'password', maxLength: 128 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  currentPassword!: string;

  @ApiProperty({
    format: 'password',
    minLength: 10,
    maxLength: 128,
    description: 'Same policy as business passwords.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  newPassword!: string;

  @ApiPropertyOptional({
    example: '123456',
    description:
      'Required once an authenticator is enrolled (any active session): the current 6-digit code. Send this OR recoveryCode.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/\s/g, '') : value,
  )
  @Matches(/^[0-9]{6}$/)
  code?: string;

  @ApiPropertyOptional({
    example: 'a1b2-c3d4-e5f6',
    description: 'A one-time recovery code, instead of code.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  recoveryCode?: string;
}

export class OperatorTotpCodeDto {
  @ApiProperty({ example: '123456', description: 'The 6-digit code from the authenticator app.' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/\s/g, '') : value,
  )
  @Matches(/^[0-9]{6}$/)
  code!: string;
}

export class OperatorMfaVerifyDto {
  @ApiPropertyOptional({
    example: '123456',
    description: 'The 6-digit code. Send this OR recoveryCode.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/\s/g, '') : value,
  )
  @Matches(/^[0-9]{6}$/)
  code?: string;

  @ApiPropertyOptional({
    example: 'a1b2-c3d4-e5f6',
    description: 'One of the one-time recovery codes. Send this OR code.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  recoveryCode?: string;
}

export const LOGIN_STATUSES = [
  'password_change_required',
  'mfa_enrolment_required',
  'mfa_required',
] as const;

export class OperatorLoginResponseDto {
  @ApiProperty({
    enum: LOGIN_STATUSES,
    description: 'What the operator must do next. The token only works for that step.',
  })
  status!: (typeof LOGIN_STATUSES)[number];

  @ApiProperty({
    description:
      'Opaque bearer token (`ops.` + 43 characters). Send as `Authorization: Bearer <token>`.',
  })
  sessionToken!: string;

  @ApiProperty({
    format: 'date-time',
    description: 'This pending step must be finished before this time.',
  })
  expiresAt!: string;
}

export class OperatorMfaEnrolmentDto {
  @ApiProperty({ description: 'Base32 secret for manual entry. Shown only now.' })
  secret!: string;

  @ApiProperty({
    description: 'otpauth:// URI for an authenticator app or a QR code. Shown only now.',
  })
  otpauthUri!: string;
}

export class OperatorSessionDto {
  @ApiProperty({ enum: ['active'] })
  status!: 'active';

  @ApiProperty({
    description: 'The new, fully authenticated session token. Replaces the pending token.',
  })
  sessionToken!: string;

  @ApiProperty({ format: 'date-time', description: 'Hard end of the session.' })
  expiresAt!: string;

  @ApiProperty({
    format: 'date-time',
    description: 'Ends sooner if the session is idle; each request extends it.',
  })
  idleExpiresAt!: string;
}

export class OperatorMfaVerifyResponseDto {
  @ApiProperty({
    enum: ['active', 'mfa_enrolment_required'],
    description:
      'active after an authenticator code. mfa_enrolment_required after a RECOVERY code: the authenticator was ' +
      'discarded, so enrol a new one (POST /auth/mfa/enrol, then /auth/mfa/enrol/confirm) before using the dashboard.',
  })
  status!: 'active' | 'mfa_enrolment_required';

  @ApiProperty({ description: 'The new session token. Replaces the pending token.' })
  sessionToken!: string;

  @ApiProperty({ format: 'date-time', description: 'Hard end of this session or step.' })
  expiresAt!: string;

  @ApiProperty({
    format: 'date-time',
    description: 'Idle end (the same as expiresAt for a pending step).',
  })
  idleExpiresAt!: string;
}

export class OperatorEnrolmentConfirmedDto extends OperatorSessionDto {
  @ApiProperty({
    type: [String],
    description: 'One-time recovery codes. Shown only now; store them safely.',
  })
  recoveryCodes!: string[];
}

export class OperatorMeDto {
  @ApiProperty({ format: 'uuid' })
  operatorId!: string;

  @ApiProperty()
  handle!: string;

  @ApiProperty()
  displayName!: string;

  @ApiProperty({ enum: ['password_change', 'mfa_enrolment', 'mfa_required', 'active'] })
  stage!: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;

  @ApiProperty({ format: 'date-time' })
  idleExpiresAt!: string;
}
