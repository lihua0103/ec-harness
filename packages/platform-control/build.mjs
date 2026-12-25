import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { assertCleanUpstream } from '../../scripts/assert-clean-upstream.cjs';
// ENG-05：坏检出（upstream/download-*、upstream/commit-response.json）不得参与构建。
assertCleanUpstream({ allowMissing: true });
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
const entries = [
  ['src/index.ts', 'lib/index.js'],
  ['src/cordis.ts', 'lib/cordis.js'],
  ['src/http.ts', 'lib/http.js'],
  ['src/api-cli.ts', 'lib/api-cli.js'],
  ['src/migration.ts', 'lib/migration.js'],
  ['src/backup-cli.ts', 'lib/backup-cli.js'],
  ['src/doctor-cli.ts', 'lib/doctor-cli.js'],
  ['src/pg/pg-connection-worker.mjs', 'lib/pg-connection-worker.mjs'],
  // 打包后 import.meta.url 落在 lib 入口（与 pg-connection-worker.mjs 同口径），worker 输出到 lib 根；
  // pump 源码里的 new URL('./audit-integrity-worker.mjs', import.meta.url) 才解析到同名产物。
  ['src/autonomy/audit-integrity-worker.mjs', 'lib/audit-integrity-worker.mjs'],
];
for (const [entry, outfile] of entries) {
  await build({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm',
    target: 'node24', packages: 'external', sourcemap: true,
  });
}
// 防回归：pump 引用的 worker 必须在上面的构建清单里，且对应产物确实落到 lib。
const pumpSource = readFileSync(new URL('./src/autonomy/audit-integrity-pump.ts', import.meta.url), 'utf8');
const workerName = /new URL\('\.\/([^']+\.mjs)'/.exec(pumpSource)?.[1];
if (workerName === undefined) throw new Error('audit-integrity-pump.ts: worker URL not found');
if (!entries.some(([entry, outfile]) => entry === `src/autonomy/${workerName}` && outfile === `lib/${workerName}`)) {
  throw new Error(`build.mjs: missing worker entry for ${workerName}`);
}
for (const [entry, outfile] of entries) {
  if (!entry.endsWith('.mjs')) continue;
  if (!existsSync(new URL(`./${outfile}`, import.meta.url))) {
    throw new Error(`build.mjs: worker bundle missing at ${outfile}`);
  }
}
console.log('Platform control bundle built.');