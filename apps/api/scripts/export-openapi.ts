import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { exportOpenApiJson } from '../src/openapi/export.ts';

const target = fileURLToPath(new URL('../../../packages/api-client/openapi.json', import.meta.url));
writeFileSync(target, await exportOpenApiJson());
process.stdout.write(`OpenAPI document written to packages/api-client/openapi.json\n`);
