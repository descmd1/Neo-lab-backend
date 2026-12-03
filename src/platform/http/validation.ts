import { ValidationPipe, type ValidationError } from '@nestjs/common';
import { ApiException, type ErrorDetail } from './errors.js';

function flatten(errors: ValidationError[], prefix = ''): ErrorDetail[] {
  const out: ErrorDetail[] = [];
  for (const e of errors) {
    const field = prefix === '' ? e.property : `${prefix}.${e.property}`;
    for (const [rule, message] of Object.entries(e.constraints ?? {})) {
      // class-validator messages quote the property name only, never the submitted value
      out.push({ field, rule, message });
    }
    if (e.children !== undefined && e.children.length > 0) {
      out.push(...flatten(e.children, field));
    }
  }
  return out;
}

/** Global pipe: whitelist, reject unknown fields, transform types, uniform error format. */
export function createValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: true,
    transform: true,
    transformOptions: { enableImplicitConversion: false },
    stopAtFirstError: false,
    exceptionFactory: (errors) => new ApiException('validation_failed', undefined, flatten(errors)),
  });
}
