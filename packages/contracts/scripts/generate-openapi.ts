/** Writes packages/contracts/openapi.json from the operation registry (`pnpm openapi:generate`). */
import { writeFileSync } from 'node:fs';

import { buildOpenApi } from '../src/openapi.ts';

const target = new URL('../openapi.json', import.meta.url);
writeFileSync(target, `${JSON.stringify(buildOpenApi(), null, 2)}\n`);
process.stdout.write(`wrote ${target.pathname}\n`);
