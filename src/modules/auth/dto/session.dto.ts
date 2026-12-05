import { ApiProperty } from '@nestjs/swagger';
import type { IssuedSession } from '../session.service.js';
import type { Role } from '../rbac/permissions.js';

/** The plain data of a DTO class, so results can be spread and extended. */
export type Plain<T> = { [K in keyof T]: T[K] };

export const ROLES: readonly Role[] = ['owner', 'manager', 'attendant'];

/** The token pair returned by register, login, refresh and accept-invite. */
export class TokensDto {
  @ApiProperty({ enum: ['Bearer'] })
  tokenType!: 'Bearer';

  @ApiProperty({ description: 'Short-lived JWT; send as `Authorization: Bearer <token>`.' })
  accessToken!: string;

  @ApiProperty({ format: 'date-time' })
  accessTokenExpiresAt!: string;

  @ApiProperty({
    description:
      'Single-use. Exchange it at POST /auth/refresh for a new pair; using it twice ends the session.',
  })
  refreshToken!: string;

  @ApiProperty({ format: 'date-time' })
  refreshTokenExpiresAt!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Identifies this device. Store it and send it on the next sign-in.',
  })
  deviceId!: string;
}

export class SessionUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  displayName!: string;

  @ApiProperty({ enum: ROLES })
  role!: Role;
}

export class SessionResponseDto extends TokensDto {
  @ApiProperty({ type: SessionUserDto })
  user!: SessionUserDto;
}

export function toTokensDto(s: IssuedSession): Plain<TokensDto> {
  return {
    tokenType: 'Bearer',
    accessToken: s.accessToken,
    accessTokenExpiresAt: s.accessTokenExpiresAt.toISOString(),
    refreshToken: s.refreshToken,
    refreshTokenExpiresAt: s.refreshTokenExpiresAt.toISOString(),
    deviceId: s.deviceId,
  };
}

export function toSessionResponse(
  s: IssuedSession,
  user: { id: string; displayName: string; role: Role },
): Plain<SessionResponseDto> {
  return {
    ...toTokensDto(s),
    user: { id: user.id, displayName: user.displayName, role: user.role },
  };
}
