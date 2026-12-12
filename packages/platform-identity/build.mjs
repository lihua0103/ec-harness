import { build } from '../platform-control/node_modules/esbuild/lib/main.js';
import { mkdir } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { assertCleanUpstream } from '../../scripts/assert-clean-upstream.cjs';
// ENG-05：坏检出（upstream/download-*、upstream/commit-response.json）不得参与构建。
assertCleanUpstream({ allowMissing: true });
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
await build({
  entryPoints: ['src/index.ts', 'src/enterprise/index.ts'],
  outdir: 'lib', bundle: true, platform: 'node', format: 'esm',
  target: 'node24', packages: 'external', sourcemap: true,
});
execSync('node node_modules/typescript/bin/tsc -p tsconfig.build.json', { stdio: 'inherit' });
console.log('Platform identity bundle built.');