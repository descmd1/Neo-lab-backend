import { Body, Controller, HttpCode, Ip, Post } from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../platform/http/access.js';
import { ApiErrors } from '../../platform/http/api-errors.js';
import { Authenticated, CurrentAuth, OpenDuringPasswordChange } from './access.decorators.js';
import type { AuthContext } from './auth-context.js';
import { AuthService } from './auth.service.js';
import { ChangePasswordDto, LoginDto, RefreshDto, ResetPasswordDto } from './dto/auth.dto.js';
import { RefreshResponseDto, SessionResponseDto } from './dto/session.dto.js';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign in with email or phone and password',
    description:
      'Wrong identifier and wrong password return the same error. After repeated failures the ' +
      'account is temporarily locked (429), even for the correct password.',
  })
  @ApiOkResponse({ type: SessionResponseDto })
  @ApiErrors(400, 401, 403, 429)
  login(@Body() dto: LoginDto, @Ip() ip: string): Promise<SessionResponseDto> {
    return this.auth.login(dto, ip);
  }

  @Post('refresh')
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Exchange a refresh token for a new token pair',
    description:
      'Refresh tokens are single use and rotate. Presenting one that was already used ends the ' +
      'whole session (treated as theft); the client must sign in again. The response also carries ' +
      'the person’s current user (role read now) and permissions, so a role change made since ' +
      'sign-in applies at the next renewal.',
  })
  @ApiOkResponse({ type: RefreshResponseDto })
  @ApiErrors(400, 401, 429)
  refresh(@Body() dto: RefreshDto, @Ip() ip: string): Promise<RefreshResponseDto> {
    return this.auth.refresh(dto.refreshToken, ip);
  }

  @Post('logout')
  @Public()
  @HttpCode(204)
  @ApiOperation({ summary: 'Sign this device out (idempotent)' })
  @ApiNoContentResponse({ description: 'Signed out. Also returned for an unknown token.' })
  @ApiErrors(400, 429)
  async logout(@Body() dto: RefreshDto, @Ip() ip: string): Promise<void> {
    await this.auth.logout(dto.refreshToken, ip);
  }

  @Post('change-password')
  @Authenticated()
  @OpenDuringPasswordChange()
  @HttpCode(204)
  @ApiOperation({
    summary: 'Change your own password',
    description: 'Signs every other device out. This device stays signed in.',
  })
  @ApiNoContentResponse({ description: 'Password changed.' })
  @ApiErrors(400, 401, 429)
  async changePassword(
    @CurrentAuth() auth: AuthContext,
    @Body() dto: ChangePasswordDto,
  ): Promise<void> {
    await this.auth.changePassword(auth, dto);
  }

  @Post('reset-password')
  @Public()
  @HttpCode(204)
  @ApiOperation({
    summary: 'Set a new password with a one-time reset code',
    description:
      'The code is issued by an owner or manager (POST /staff/{id}/reset-code). It is single use ' +
      'and expires. All of the person’s sessions are ended.',
  })
  @ApiNoContentResponse({ description: 'Password changed; sign in with it.' })
  @ApiErrors(400, 403, 410, 429)
  async resetPassword(@Body() dto: ResetPasswordDto, @Ip() ip: string): Promise<void> {
    await this.auth.resetPassword(dto, ip);
  }
}
