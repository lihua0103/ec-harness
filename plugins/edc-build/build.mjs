import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
// EDC build plugin has no client bundle: the three tools are model-invoked only.
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
await build({ entryPoints: ['src/index.ts'], outfile: 'lib/index.js', bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', sourcemap: true });
console.log('EDC Build host bundle built.');
