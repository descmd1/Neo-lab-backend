import { Controller, Get, HttpCode, Res } from '@nestjs/common';
import { ApiOkResponse, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiProperty } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { Public } from '../http/access.js';
import { ErrorResponseDto } from '../http/error-response.dto.js';
import { ReadinessService } from './readiness.service.js';

class LivenessDto {
  @ApiProperty({ enum: ['ok'] })
  status!: 'ok';
}

class ReadinessChecksDto {
  @ApiProperty({ enum: ['up', 'down'] })
  database!: string;

  @ApiProperty({ enum: ['current', 'pending', 'unknown'] })
  migrations!: string;

  @ApiProperty({ enum: ['ok', 'unsafe', 'unknown'] })
  databaseRole!: string;
}

class ReadinessDto {
  @ApiProperty({ enum: ['ok', 'unavailable'] })
  status!: 'ok' | 'unavailable';

  @ApiProperty({ type: ReadinessChecksDto })
  checks!: ReadinessChecksDto;
}

@ApiTags('health')
@Public()
@Controller()
export class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  @Get('health')
  @ApiOkResponse({
    type: LivenessDto,
    description: 'The process is running. Does not touch the database.',
  })
  liveness(): LivenessDto {
    return { status: 'ok' };
  }

  @Get('ready')
  @HttpCode(200)
  @ApiOkResponse({ type: ReadinessDto, description: 'Database reachable and migrations current.' })
  @ApiResponse({
    status: 503,
    type: ReadinessDto,
    description: 'Not ready to take traffic. Body lists which check failed; no internal details.',
  })
  @ApiResponse({ status: 500, type: ErrorResponseDto, description: 'Unexpected error.' })
  async ready(@Res({ passthrough: true }) reply: FastifyReply): Promise<ReadinessDto> {
    const result = await this.readiness.check();
    if (!result.ready) void reply.status(503);
    return { status: result.ready ? 'ok' : 'unavailable', checks: result.checks };
  }
}
