import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';

export const API_VERSION = '0.1.0';

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** Deterministic serialisation: sorted keys, 2-space indent, trailing newline, LF endings. */
export function serializeOpenApi(doc: OpenAPIObject): string {
  return `${JSON.stringify(sortKeys(doc), null, 2)}\n`;
}

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Afro Food Inventory API')
    .setDescription(
      [
        'Backend for the Afro Food Inventory PWA.',
        '',
        'Errors: every non-2xx response is `{ code, message, requestId, details? }`.',
        'Branch on `code`; `message` is plain English for end users.',
        'Money is always an integer in minor units with a currency code.',
        'Quantities are decimal strings.',
        'Authentication: sign in at POST /auth/login (or register / accept an invite) and send the access token as `Authorization: Bearer <token>`. Refresh tokens are single use.',
      ].join('\n'),
    )
    .setVersion(API_VERSION)
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'bearer')
    .build();
  return SwaggerModule.createDocument(app, config);
}

export function mountApiDocs(app: INestApplication): void {
  SwaggerModule.setup('docs', app, buildOpenApiDocument(app), {
    ui: false, // Swagger UI would need @fastify/static; the JSON spec is what clients consume
    jsonDocumentUrl: 'openapi.json',
  });
}
