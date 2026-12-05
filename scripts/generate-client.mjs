// Generates clients/typescript/schema.d.ts from openapi/openapi.json, deterministically.
// Usage: node scripts/generate-client.mjs [--check]
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import openapiTS, { astToString } from 'openapi-typescript';
import prettier from 'prettier';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const specPath = path.join(root, 'openapi', 'openapi.json');
const outPath = path.join(root, 'clients', 'typescript', 'schema.d.ts');

const ast = await openapiTS(pathToFileURL(specPath), { alphabetize: true, immutable: true });
const options = (await prettier.resolveConfig(outPath)) ?? {};
const generated = await prettier.format(astToString(ast), { ...options, filepath: outPath });

if (process.argv.includes('--check')) {
  const committed = await readFile(outPath, 'utf8').catch(() => '');
  if (committed !== generated) {
    console.error('clients/typescript/schema.d.ts is out of date. Run: pnpm client:generate');
    process.exit(1);
  }
  console.log('clients/typescript/schema.d.ts is up to date.');
} else {
  await writeFile(outPath, generated, 'utf8');
  console.log('Wrote clients/typescript/schema.d.ts');
}
