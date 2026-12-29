import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, MaxLength, Validate } from 'class-validator';
import { DeviceIdField, DeviceLabelField } from '../../auth/dto/fields.js';
import { SUPPORTED_CURRENCIES } from '../currencies.js';
import { IsIanaTimezone } from './tenancy.dto.js';

const IdTokenField = (): PropertyDecorator => {
  const decorators = [
    ApiProperty({
      description:
        'The ID token (credential) Google Identity Services gave the browser. It is checked against ' +
        'Google’s keys, this server’s client id and expiry, and must carry a verified email.',
      maxLength: 8192,
    }),
    IsString(),
    IsNotEmpty(),
    MaxLength(8192),
  ];
  return (target, key) => {
    for (const d of decorators) d(target, key);
  };
};

export class GoogleSignInDto {
  @IdTokenField()
  idToken!: string;

  @DeviceIdField()
  deviceId?: string;

  @DeviceLabelField()
  deviceLabel?: string;
}

export class GoogleRegisterDto {
  @IdTokenField()
  idToken!: string;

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

  @DeviceIdField()
  deviceId?: string;

  @DeviceLabelField()
  deviceLabel?: string;
}
