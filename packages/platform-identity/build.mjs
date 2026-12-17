import { build } from '../platform-control/node_modules/esbuild/lib/main.js';
import { mkdir } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { assertCleanUpstream } from '../../scripts/assert-clean-upstream.cjs';
// ENG-05：坏检出（upstream/download-*、upstream/commit-response.json）不得参与构建。
assertCleanUpstream({ allowMissing: true });
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
// Windows：并发测试进程可能正映射 lib 下的产物（user-mapped section），覆盖写会失败，做有限退避重试。
const WRITE_BUSY = /Failed to write to output file|user-mapped section open|being used by another process|EBUSY|EPERM/;
for (let attempt = 1; ; attempt++) {
  try {
    await build({
      entryPoints: ['src/index.ts', 'src/enterprise/index.ts'],
      outdir: 'lib', bundle: true, platform: 'node', format: 'esm',
      target: 'node24', packages: 'external', sourcemap: true,
    });
    break;
  } catch (error) {
    if (attempt >= 20 || !WRITE_BUSY.test(String(error?.message))) throw error;
    console.warn(`esbuild write busy (attempt ${attempt}/20), retrying in 500ms...`);
    await setTimeout(500);
  }
}
execSync('node node_modules/typescript/bin/tsc -p tsconfig.build.json', { stdio: 'inherit' });
console.log('Platform identity bundle built.');