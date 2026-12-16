import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { OperatorSession, Public } from '../../platform/http/access.js';
import { ApiErrors } from '../../platform/http/api-errors.js';
import type { OperatorContext } from '../auth/operator-session.service.js';
import {
  OperatorChangePasswordDto,
  OperatorEnrolmentConfirmedDto,
  OperatorLoginDto,
  OperatorLoginResponseDto,
  OperatorMeDto,
  OperatorMfaEnrolmentDto,
  OperatorMfaVerifyDto,
  OperatorMfaVerifyResponseDto,
  OperatorTotpCodeDto,
} from './dto/operator-auth.dto.js';
import {
  CreatedRegistrationInviteDto,
  CreateRegistrationInviteDto,
  ListRegistrationInvitesQueryDto,
  RegistrationInviteDto,
  RegistrationInvitePageDto,
} from './dto/operator-invites.dto.js';
import { NoStoreInterceptor } from './no-store.interceptor.js';
import { OperatorApiService } from './operator-api.service.js';
import { OperatorAuthService } from './operator-auth.service.js';

/** The signed-in operator the guard attached to the request (never undefined on these routes). */
function operatorOf(request: FastifyRequest): OperatorContext {
  if (request.operator === undefined) throw new Error('operator route reached without a session');
  return request.operator;
}

const SESSION =
  'Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted.';

/** Everything here is sensitive (tokens, secrets, one-time codes): never cached by a browser or proxy. */
@ApiTags('platform-operator')
@UseInterceptors(NoStoreInterceptor)
@Controller('platform/operator')
export class OperatorAuthController {
  constructor(private readonly auth: OperatorAuthService) {}

  @Post('auth/login')
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Operator sign-in, step 1: email and password',
    description:
      'Returns a PENDING session token and what to do next: change the temporary password, enrol an ' +
      'authenticator, or enter a code. The token works only for that step. Rate limited with progressive delays.',
  })
  @ApiOkResponse({ type: OperatorLoginResponseDto })
  @ApiErrors(400, 401, 403, 429, 503)
  login(@Body() dto: OperatorLoginDto, @Ip() ip: string): Promise<OperatorLoginResponseDto> {
    return this.auth.login(dto, ip);
  }

  @Get('me')
  @OperatorSession('password_change', 'mfa_enrolment', 'mfa_required', 'active')
  @ApiOperation({
    summary: 'The signed-in operator and how far the sign-in has got',
    description: SESSION,
  })
  @ApiOkResponse({ type: OperatorMeDto })
  @ApiErrors(401)
  me(@Req() request: FastifyRequest): OperatorMeDto {
    return this.auth.me(operatorOf(request));
  }

  @Post('auth/password/change')
  @OperatorSession('password_change', 'active')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Change the operator password',
    description: `${SESSION} Ends every session of this operator: sign in again with the new password.`,
  })
  @ApiNoContentResponse({ description: 'Changed; all sessions ended.' })
  @ApiErrors(400, 401, 429)
  async changePassword(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Body() dto: OperatorChangePasswordDto,
  ): Promise<void> {
    await this.auth.changePassword(operatorOf(request), ip, dto);
  }

  @Post('auth/mfa/enrol')
  @OperatorSession('mfa_enrolment')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Start authenticator enrolment',
    description: `${SESSION} Returns the TOTP secret and otpauth URI once. Calling again replaces the unconfirmed secret.`,
  })
  @ApiOkResponse({ type: OperatorMfaEnrolmentDto })
  @ApiErrors(401, 503)
  startEnrolment(@Req() request: FastifyRequest): Promise<OperatorMfaEnrolmentDto> {
    return this.auth.startEnrolment(operatorOf(request));
  }

  @Post('auth/mfa/enrol/confirm')
  @OperatorSession('mfa_enrolment')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Confirm enrolment with a code from the authenticator',
    description: `${SESSION} Activates MFA, returns the ACTIVE session token (replacing the pending one) and one-time recovery codes, shown once.`,
  })
  @ApiOkResponse({ type: OperatorEnrolmentConfirmedDto })
  @ApiErrors(400, 401, 409, 429, 503)
  confirmEnrolment(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Body() dto: OperatorTotpCodeDto,
  ): Promise<OperatorEnrolmentConfirmedDto> {
    return this.auth.confirmEnrolment(operatorOf(request), ip, dto.code);
  }

  @Post('auth/mfa/verify')
  @OperatorSession('mfa_required')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Operator sign-in, step 2: authenticator code or recovery code',
    description: `${SESSION} Returns the ACTIVE session token. A code works once; five wrong codes end the pending session. A RECOVERY code instead returns status mfa_enrolment_required: the authenticator is discarded and a new one must be enrolled.`,
  })
  @ApiOkResponse({ type: OperatorMfaVerifyResponseDto })
  @ApiErrors(400, 401, 409, 429, 503)
  verifyMfa(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Body() dto: OperatorMfaVerifyDto,
  ): Promise<OperatorMfaVerifyResponseDto> {
    return this.auth.verifyMfa(operatorOf(request), ip, dto);
  }

  @Post('auth/logout')
  @OperatorSession('password_change', 'mfa_enrolment', 'mfa_required', 'active')
  @HttpCode(204)
  @ApiOperation({ summary: 'End this session', description: SESSION })
  @ApiNoContentResponse({ description: 'Signed out.' })
  @ApiErrors(401)
  async logout(@Req() request: FastifyRequest): Promise<void> {
    await this.auth.logout(operatorOf(request));
  }

  @Post('auth/sessions/revoke-all')
  @OperatorSession('active')
  @HttpCode(204)
  @ApiOperation({
    summary: 'End every session of this operator, including this one',
    description: SESSION,
  })
  @ApiNoContentResponse({ description: 'All sessions ended.' })
  @ApiErrors(401)
  async revokeAll(@Req() request: FastifyRequest): Promise<void> {
    await this.auth.revokeAll(operatorOf(request));
  }
}

@ApiTags('platform-operator')
@UseInterceptors(NoStoreInterceptor)
@Controller('platform/operator/registration-invites')
export class OperatorInvitesController {
  constructor(private readonly invites: OperatorApiService) {}

  @Post()
  @OperatorSession('active')
  @ApiOperation({
    summary: 'Generate a registration code for a new business owner',
    description: `${SESSION} The code is in this response only (Cache-Control: no-store) and can never be retrieved again.`,
  })
  @ApiCreatedResponse({ type: CreatedRegistrationInviteDto })
  @ApiErrors(400, 401, 429)
  create(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Body() dto: CreateRegistrationInviteDto,
  ): Promise<CreatedRegistrationInviteDto> {
    return this.invites.create(operatorOf(request), ip, dto);
  }

  @Get()
  @OperatorSession('active')
  @ApiOperation({
    summary: 'List registration invitations (newest first; never the codes)',
    description: SESSION,
  })
  @ApiOkResponse({ type: RegistrationInvitePageDto })
  @ApiErrors(400, 401)
  list(@Query() query: ListRegistrationInvitesQueryDto): Promise<RegistrationInvitePageDto> {
    return this.invites.list(query.page ?? 1, query.pageSize ?? 20);
  }

  @Get(':id')
  @OperatorSession('active')
  @ApiOperation({ summary: 'One registration invitation (never the code)', description: SESSION })
  @ApiOkResponse({ type: RegistrationInviteDto })
  @ApiErrors(400, 401, 404)
  detail(@Param('id', new ParseUUIDPipe()) id: string): Promise<RegistrationInviteDto> {
    return this.invites.detail(id);
  }

  @Post(':id/revoke')
  @OperatorSession('active')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Revoke an unused registration invitation',
    description: `${SESSION} Only an unused, unexpired invitation can be revoked (409 otherwise).`,
  })
  @ApiOkResponse({ type: RegistrationInviteDto })
  @ApiErrors(400, 401, 404, 409, 429)
  revoke(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RegistrationInviteDto> {
    return this.invites.revoke(operatorOf(request), ip, id);
  }
}
