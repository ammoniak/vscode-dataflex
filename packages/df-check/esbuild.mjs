import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { version } = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8'));

/**
 * One self-contained ESM file, minified.
 *
 * The point is that a CI job can run it with a bare `node dataflex-check.mjs` from a checkout
 * that has no `node_modules`, so it can be committed next to the pipeline that calls it. Nothing
 * is external, and it is minified because it is committed: the source map stays out of the
 * repository that carries it.
 *
 * The banner supplies what bundled CommonJS dependencies expect and ESM does not define.
 */
const banner = `#!/usr/bin/env node
import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);
`;

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/dataflex-check.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: true,
  legalComments: 'none',
  define: { __CHECK_VERSION__: JSON.stringify(version) },
  banner: { js: banner },
  logLevel: 'info'
});
