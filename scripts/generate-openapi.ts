import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/platform/config/env.schema.js';
import { buildOpenApiDocument, serializeOpenApi } from '../src/platform/http/openapi.js';

/**
 * Writes openapi/openapi.json (deterministic). With --check, exits 1 if the committed file differs.
 * No database is needed: the pool is lazy and nothing queries during document generation.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const target = path.join(root, 'openapi', 'openapi.json');

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const config = parseConfig({
    APP_ENV: 'development',
    DATABASE_URL: 'postgres://placeholder:placeholder@localhost:5432/openapi_generation',
    LOG_LEVEL: 'silent',
    ENABLE_API_DOCS: 'false',
  });
  const app = await createApp(config);
  try {
    const generated = serializeOpenApi(buildOpenApiDocument(app));
    if (check) {
      const committed = await readFile(target, 'utf8').catch(() => '');
      if (committed !== generated) {
        process.stderr.write('openapi/openapi.json is out of date. Run: pnpm openapi:generate\n');
        process.exitCode = 1;
      } else {
        process.stdout.write('openapi/openapi.json is up to date.\n');
      }
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, generated, 'utf8');
      process.stdout.write('Wrote openapi/openapi.json\n');
    }
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(
    `OpenAPI generation failed: ${err instanceof Error ? err.message : 'unknown'}\n`,
  );
  process.exit(1);
});
