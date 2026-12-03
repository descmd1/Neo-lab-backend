import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { ErrorResponseDto } from './error-response.dto.js';
import { ERROR_CODES } from './errors.js';

const DESCRIPTIONS: Record<number, string> = {
  400: 'The request was not valid (see `code` and `details`).',
  401: 'Not signed in, or the credentials are wrong.',
  403: 'Not allowed.',
  404: 'Not found (also returned for records that belong to another business).',
  409: 'Conflicts with existing data.',
  410: 'The code has expired or was already used.',
  422: 'Refers to something that does not exist, or breaks a rule.',
  429: 'Too many attempts. Wait and try again.',
};

/** Documents the shared error body `{ code, message, requestId, details? }` for these statuses. */
export const ApiErrors = (...statuses: number[]) =>
  applyDecorators(
    ...statuses.map((status) =>
      ApiResponse({
        status,
        type: ErrorResponseDto,
        description: DESCRIPTIONS[status] ?? 'Error.',
      }),
    ),
  );

/** All error statuses the catalogue can produce, for tests. */
export const DOCUMENTED_ERROR_STATUSES = [
  ...new Set(Object.values(ERROR_CODES).map((c) => c.status)),
];
