import { build } from '../platform-control/node_modules/esbuild/lib/main.js';
import { mkdir } from 'node:fs/promises';
import { execSync } from 'node:child_process';
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
await build({
  entryPoints: ['src/index.ts', 'src/enterprise/index.ts'],
  outdir: 'lib', bundle: true, platform: 'node', format: 'esm',
  target: 'node24', packages: 'external', sourcemap: true,
});
execSync('node node_modules/typescript/bin/tsc -p tsconfig.build.json', { stdio: 'inherit' });
console.log('Platform identity bundle built.');