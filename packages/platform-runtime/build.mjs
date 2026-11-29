import { build } from '../platform-control/node_modules/esbuild/lib/main.js';
import { mkdir } from 'node:fs/promises';
import { execSync } from 'node:child_process';
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
await build({
  entryPoints: ['src/index.ts'], outfile: 'lib/index.js', bundle: true, platform: 'node', format: 'esm',
  target: 'node24', packages: 'external', sourcemap: true,
});
// Emit .d.ts alongside the bundle so consumers resolve types without src.
execSync('node node_modules/typescript/bin/tsc -p tsconfig.build.json', { stdio: 'inherit' });
console.log('Platform runtime bundle built.');