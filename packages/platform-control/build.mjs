import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { assertCleanUpstream } from '../../scripts/assert-clean-upstream.cjs';
// ENG-05：坏检出（upstream/download-*、upstream/commit-response.json）不得参与构建。
assertCleanUpstream({ allowMissing: true });
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
for (const [entry, outfile] of [
  ['src/index.ts', 'lib/index.js'],
  ['src/cordis.ts', 'lib/cordis.js'],
  ['src/http.ts', 'lib/http.js'],
  ['src/api-cli.ts', 'lib/api-cli.js'],
  ['src/migration.ts', 'lib/migration.js'],
  ['src/backup-cli.ts', 'lib/backup-cli.js'],
  ['src/doctor-cli.ts', 'lib/doctor-cli.js'],
  ['src/pg/pg-connection-worker.mjs', 'lib/pg-connection-worker.mjs'],
]) {
  await build({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm',
    target: 'node24', packages: 'external', sourcemap: true,
  });
}
console.log('Platform control bundle built.');