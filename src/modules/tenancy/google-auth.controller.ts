import { Body, Controller, HttpCode, Ip, Post } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../platform/http/access.js';
import { ApiErrors } from '../../platform/http/api-errors.js';
import { SessionResponseDto } from '../auth/dto/session.dto.js';
import { GoogleRegisterDto, GoogleSignInDto } from './dto/google.dto.js';
import { RegisterResponseDto } from './dto/tenancy.dto.js';
import { GoogleAuthService } from './google-auth.service.js';

@ApiTags('auth')
@Controller('auth/google')
export class GoogleAuthController {
  constructor(private readonly google: GoogleAuthService) {}

  @Post()
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign in with Google',
    description:
      'Signs in the account whose email matches the verified email in the Google ID token (D-091). ' +
      '404 not_found when no account uses that email: offer POST /auth/google/register. A person who ' +
      'still had a temporary password no longer needs to choose one; the temporary password stops ' +
      'working. 503 when Google sign-in is not set up on this server.',
  })
  @ApiOkResponse({ type: SessionResponseDto })
  @ApiErrors(400, 401, 403, 404, 429, 503)
  signIn(@Body() dto: GoogleSignInDto, @Ip() ip: string): Promise<SessionResponseDto> {
    return this.google.signIn(dto, ip);
  }

  @Post('register')
  @Public()
  @ApiOperation({
    summary: 'Create a business with a Google account',
    description:
      'Open sign-up (D-073) with Google (D-091): creates the business and its Owner, named and ' +
      'emailed from the Google account. The owner has no password and signs in with Google. 409 ' +
      'when an account already uses that email.',
  })
  @ApiCreatedResponse({ type: RegisterResponseDto })
  @ApiErrors(400, 401, 409, 429, 503)
  register(@Body() dto: GoogleRegisterDto, @Ip() ip: string): Promise<RegisterResponseDto> {
    return this.google.register(dto, ip);
  }
}
