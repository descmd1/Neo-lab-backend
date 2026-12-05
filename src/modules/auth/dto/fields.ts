import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { normalizeEmail, normalizePhone } from '../identifiers.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../password.service.js';

const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Shared, documented field definitions so every endpoint validates identities identically. */

export const EmailField = (optional = false) =>
  applyDecorators(
    optional
      ? ApiPropertyOptional({ example: 'amaka@example.com', maxLength: 254 })
      : ApiProperty({ example: 'amaka@example.com', maxLength: 254 }),
    ...(optional ? [IsOptional()] : []),
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? normalizeEmail(value) : value,
    ),
    IsEmail(),
    MaxLength(254),
  );

export const PhoneField = (optional = false) =>
  applyDecorators(
    optional
      ? ApiPropertyOptional({ example: '+2348012345678', description: 'E.164 format' })
      : ApiProperty({ example: '+2348012345678', description: 'E.164 format' }),
    ...(optional ? [IsOptional()] : []),
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? normalizePhone(value) : value,
    ),
    IsString(),
    Matches(/^\+[1-9][0-9]{6,14}$/, {
      message: 'phone must be in international format, e.g. +2348012345678',
    }),
  );

export const PasswordField = () =>
  applyDecorators(
    ApiProperty({
      minLength: PASSWORD_MIN_LENGTH,
      maxLength: PASSWORD_MAX_LENGTH,
      format: 'password',
      description: 'Not trimmed. Rejected if too short, too common or similar to the account.',
    }),
    IsString(),
    MinLength(PASSWORD_MIN_LENGTH),
    MaxLength(PASSWORD_MAX_LENGTH),
  );

export const DisplayNameField = (optional = false) =>
  applyDecorators(
    optional
      ? ApiPropertyOptional({ example: 'Amaka Obi', maxLength: 200 })
      : ApiProperty({ example: 'Amaka Obi', maxLength: 200 }),
    ...(optional ? [IsOptional()] : []),
    Transform(trimString),
    IsString(),
    IsNotEmpty(),
    MaxLength(200),
  );

export const DeviceIdField = () =>
  applyDecorators(
    ApiPropertyOptional({
      format: 'uuid',
      description:
        'The deviceId returned by an earlier sign-in on this device, to keep one device.',
    }),
    IsOptional(),
    IsUUID(),
  );

export const DeviceLabelField = () =>
  applyDecorators(
    ApiPropertyOptional({ example: 'Shop phone', maxLength: 100 }),
    IsOptional(),
    Transform(trimString),
    IsString(),
    MaxLength(100),
  );

/** An opaque one-time secret (refresh token, invite code, reset code). */
export const CodeField = (description: string) =>
  applyDecorators(ApiProperty({ description }), IsString(), IsNotEmpty(), MaxLength(100));
