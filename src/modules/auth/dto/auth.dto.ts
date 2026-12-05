import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { CodeField, DeviceIdField, DeviceLabelField, PasswordField } from './fields.js';

export class LoginDto {
  @ApiProperty({
    example: 'amaka@example.com',
    description: 'Email address or phone number (E.164). Owners use email; staff may use either.',
    maxLength: 254,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(254)
  identifier!: string;

  @ApiProperty({ format: 'password', maxLength: 1024 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  password!: string;

  @DeviceIdField()
  deviceId?: string;

  @DeviceLabelField()
  deviceLabel?: string;
}

export class RefreshDto {
  @CodeField('The refresh token from the last sign-in or refresh.')
  refreshToken!: string;
}

export class ChangePasswordDto {
  @ApiProperty({ format: 'password', maxLength: 1024 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  currentPassword!: string;

  @PasswordField()
  newPassword!: string;
}

export class ResetPasswordDto {
  @CodeField('The reset code an owner or manager gave you.')
  code!: string;

  @PasswordField()
  newPassword!: string;
}
