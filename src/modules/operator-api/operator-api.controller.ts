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
} from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { OperatorSigned } from '../../platform/http/access.js';
import { ApiErrors } from '../../platform/http/api-errors.js';
import {
  CreatedRegistrationInviteDto,
  CreateRegistrationInviteDto,
  FingerprintParamDto,
  ListRegistrationInvitesQueryDto,
  OperatorIdentityDto,
  RegistrationInviteDto,
  RegistrationInvitePageDto,
  RevokeRegistrationInviteDto,
} from './dto/operator-invites.dto.js';
import { OperatorApiService, type RawRequest } from './operator-api.service.js';

const SIGNING =
  'Needs the four X-Operator-* headers: a fresh signature made with an active operator key over the ' +
  'signed text described in docs/engineering/OPERATOR_API.md. A business sign-in token is not accepted.';

function raw(request: FastifyRequest, ip: string): RawRequest {
  return {
    method: request.method,
    target: request.raw.url ?? request.url,
    headers: request.headers,
    ip,
  };
}

@ApiTags('platform-operator')
@Controller('platform/operator')
export class OperatorApiController {
  constructor(private readonly operator: OperatorApiService) {}

  @Get('identity/:fingerprint')
  @OperatorSigned()
  @ApiOperation({
    summary: 'Look up the operator id for a key fingerprint',
    description:
      'The console needs the operator id to build the signed text. Only an active operator is ' +
      'found; the answer holds public data only.',
  })
  @ApiOkResponse({ type: OperatorIdentityDto })
  @ApiErrors(404, 429)
  identity(@Param() params: FingerprintParamDto, @Ip() ip: string): Promise<OperatorIdentityDto> {
    return this.operator.identity(params.fingerprint, ip);
  }

  @Post('registration-invites')
  @OperatorSigned()
  @ApiOperation({
    summary: 'Generate a registration code for a new business owner',
    description: `${SIGNING} The code is in this response only and can never be retrieved again.`,
  })
  @ApiCreatedResponse({ type: CreatedRegistrationInviteDto })
  @ApiErrors(400, 401, 409, 429)
  create(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Body() dto: CreateRegistrationInviteDto,
  ): Promise<CreatedRegistrationInviteDto> {
    return this.operator.create(raw(request, ip), dto);
  }

  @Get('registration-invites')
  @OperatorSigned()
  @ApiOperation({
    summary: 'List registration invitations (newest first; never the codes)',
    description: SIGNING,
  })
  @ApiOkResponse({ type: RegistrationInvitePageDto })
  @ApiErrors(400, 401, 429)
  list(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Query() query: ListRegistrationInvitesQueryDto,
  ): Promise<RegistrationInvitePageDto> {
    return this.operator.list(raw(request, ip), query.page ?? 1, query.pageSize ?? 20);
  }

  @Get('registration-invites/:id')
  @OperatorSigned()
  @ApiOperation({ summary: 'One registration invitation (never the code)', description: SIGNING })
  @ApiOkResponse({ type: RegistrationInviteDto })
  @ApiErrors(400, 401, 404, 429)
  detail(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RegistrationInviteDto> {
    return this.operator.detail(raw(request, ip), id);
  }

  @Post('registration-invites/:id/revoke')
  @HttpCode(200)
  @OperatorSigned()
  @ApiOperation({
    summary: 'Revoke an unused registration invitation',
    description: `${SIGNING} Only an unused, unexpired invitation can be revoked.`,
  })
  @ApiOkResponse({ type: RegistrationInviteDto })
  @ApiErrors(400, 401, 404, 409, 429)
  revoke(
    @Req() request: FastifyRequest,
    @Ip() ip: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RevokeRegistrationInviteDto,
  ): Promise<RegistrationInviteDto> {
    return this.operator.revoke(raw(request, ip), id, dto);
  }
}
