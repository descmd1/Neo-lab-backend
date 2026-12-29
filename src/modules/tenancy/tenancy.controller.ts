import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Public } from '../../platform/http/access.js';
import { ApiErrors } from '../../platform/http/api-errors.js';
import {
  Authenticated,
  CurrentAuth,
  OpenDuringPasswordChange,
  RequirePermission,
} from '../auth/access.decorators.js';
import type { AuthContext } from '../auth/auth-context.js';
import { SessionResponseDto } from '../auth/dto/session.dto.js';
import {
  AcceptInviteDto,
  CreateInviteDto,
  CreateStaffDto,
  InviteCreatedDto,
  InviteDto,
  MeDto,
  RegisterDto,
  RegisterResponseDto,
  ResetCodeDto,
  StaffMemberDto,
  UpdateStaffDto,
} from './dto/tenancy.dto.js';
import { InviteService } from './invite.service.js';
import { OnboardingService } from './onboarding.service.js';
import { ProfileService } from './profile.service.js';
import { StaffService } from './staff.service.js';

@ApiTags('auth')
@Controller('auth')
export class OnboardingController {
  constructor(
    private readonly onboarding: OnboardingService,
    private readonly invites: InviteService,
  ) {}

  @Post('register')
  @Public()
  @ApiOperation({
    summary: 'Create a business and its owner account (open sign-up)',
    description:
      'Open to anyone (D-073). A registration code is optional; one that is given must match the ' +
      'email address and is spent. The owner signs up with an ' +
      'email address and password, and chooses the business currency and time zone. The ' +
      'currency cannot be changed once there is stock history. Each business has exactly one owner.',
  })
  @ApiCreatedResponse({ type: RegisterResponseDto })
  @ApiErrors(400, 409, 410, 429)
  register(@Body() dto: RegisterDto, @Ip() ip: string): Promise<RegisterResponseDto> {
    return this.onboarding.register(dto, ip);
  }

  @Post('accept-invite')
  @Public()
  @ApiOperation({
    summary: 'Join a business with a staff invite code',
    description:
      'Creates the account with the role the invite was issued for (the request cannot choose a ' +
      'role) and signs the person in. A code works once.',
  })
  @ApiCreatedResponse({ type: SessionResponseDto })
  @ApiErrors(400, 409, 410, 429)
  acceptInvite(@Body() dto: AcceptInviteDto, @Ip() ip: string): Promise<SessionResponseDto> {
    return this.invites.accept(dto, ip);
  }
}

@ApiTags('me')
@Controller('me')
export class MeController {
  constructor(private readonly profile: ProfileService) {}

  @Get()
  @Authenticated()
  @OpenDuringPasswordChange()
  @ApiOperation({ summary: 'The signed-in person, their business and what their role may do' })
  @ApiOkResponse({ type: MeDto })
  me(@CurrentAuth() auth: AuthContext): Promise<MeDto> {
    return this.profile.me(auth);
  }
}

@ApiTags('staff')
@Controller('staff/invites')
export class InviteController {
  constructor(private readonly invites: InviteService) {}

  @Post()
  @RequirePermission('staff.manage_attendants')
  @ApiOperation({
    summary: 'Invite a staff member',
    description:
      'Owner or manager may invite an attendant. Only the owner may invite a manager; a manager ' +
      'trying to is refused (403) and the attempt is recorded in the audit log. The code is ' +
      'returned once and stored only as a hash.',
  })
  @ApiCreatedResponse({ type: InviteCreatedDto })
  @ApiErrors(400, 403)
  create(
    @CurrentAuth() auth: AuthContext,
    @Body() dto: CreateInviteDto,
  ): Promise<InviteCreatedDto> {
    return this.invites.create(auth, dto);
  }

  @Get()
  @RequirePermission('staff.manage_attendants')
  @ApiOperation({ summary: 'List invites (never includes the codes)' })
  @ApiOkResponse({ type: [InviteDto] })
  list(@CurrentAuth() auth: AuthContext): Promise<InviteDto[]> {
    return this.invites.list(auth);
  }

  @Delete(':id')
  @RequirePermission('staff.manage_attendants')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Revoke an unused invite',
    description: 'This only cancels an invite code; it deletes no business data.',
  })
  @ApiNoContentResponse({ description: 'Revoked (also when it already was).' })
  @ApiErrors(400, 403, 404, 410)
  async revoke(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.invites.revoke(auth, id);
  }
}

@ApiTags('staff')
@Controller('staff')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  @RequirePermission('staff.manage_attendants')
  @ApiOperation({ summary: 'List the people in this business' })
  @ApiOkResponse({ type: [StaffMemberDto] })
  list(@CurrentAuth() auth: AuthContext): Promise<StaffMemberDto[]> {
    return this.staff.list(auth);
  }

  @Post()
  @RequirePermission('staff.manage_attendants')
  @ApiOperation({
    summary: 'Add a person to the business directly (D-073)',
    description:
      'Creates the account straight away with a temporary password the owner or manager chooses and ' +
      'hands over. The person signs in with their email or phone and that password, and must choose ' +
      'their own password before anything else works (403 password_change_required). Owner and ' +
      'manager add attendants; only the owner adds managers (403 otherwise, audited). An email or ' +
      'phone already in use answers 409.',
  })
  @ApiCreatedResponse({ type: StaffMemberDto })
  @ApiErrors(400, 403, 409, 429)
  create(
    @CurrentAuth() auth: AuthContext,
    @Body() dto: CreateStaffDto,
    @Ip() ip: string,
  ): Promise<StaffMemberDto> {
    return this.staff.create(auth, dto, ip);
  }

  @Patch(':id')
  @RequirePermission('staff.manage_attendants')
  @ApiOperation({
    summary: 'Rename, promote, demote, deactivate or reactivate a staff member',
    description:
      'Owner and manager manage attendants. Only the owner manages managers or changes anyone’s ' +
      'role. Nobody changes their own role, and the owner account cannot be changed here. ' +
      'Refused attempts return 403 and are recorded in the audit log. Deactivating signs the ' +
      'person out of every device at once.',
  })
  @ApiOkResponse({ type: StaffMemberDto })
  @ApiErrors(400, 403, 404)
  update(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateStaffDto,
  ): Promise<StaffMemberDto> {
    return this.staff.update(auth, id, dto);
  }

  @Post(':id/reset-code')
  @RequirePermission('staff.manage_attendants')
  @ApiOperation({
    summary: 'Issue a one-time password-reset code for a staff member',
    description:
      'Same authority as editing that person. The code is shown once; the person uses it at ' +
      'POST /auth/reset-password.',
  })
  @ApiCreatedResponse({ type: ResetCodeDto })
  @ApiErrors(400, 403, 404)
  resetCode(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ResetCodeDto> {
    return this.staff.issueResetCode(auth, id);
  }
}
