import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertCleanUpstream } from '../../scripts/assert-clean-upstream.cjs';
const fromHere = (path) => fileURLToPath(new URL(path, import.meta.url));
// ENG-05：坏检出（upstream/download-*、upstream/commit-response.json）不得参与构建。
assertCleanUpstream({ allowMissing: true });
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
await build({
  entryPoints: [fromHere('src/entry-visibility.ts')], outfile: fromHere('lib/index.js'),
  bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', sourcemap: true,
});
execSync(process.execPath + ' ' + fromHere('node_modules/typescript/bin/tsc') + ' -p ' + fromHere('tsconfig.build.json'), { stdio: 'inherit' });
console.log('Plugin client common bundle built.');
