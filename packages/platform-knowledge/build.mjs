import { build } from 'esbuild';
import { copyFile, mkdir, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { assertCleanUpstream } from '../../scripts/assert-clean-upstream.cjs';
const fromHere = (filePath) => fileURLToPath(new URL(filePath, import.meta.url));
// ENG-05：坏检出（upstream/download-*、upstream/commit-response.json）不得参与构建。
assertCleanUpstream({ allowMissing: true });

const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'UNKNOWN']);
const isTransientFsError = (err) =>
  RETRYABLE_CODES.has(err?.code) || err?.errno === 1224 || /unknown|user-mapped/i.test(String(err?.message ?? ''));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const libDir = fromHere('./lib');
const stagingName = `.lib-staging-${process.pid}-${Date.now()}`;
const stagingDir = fromHere(`./${stagingName}`);

try {
  await mkdir(stagingDir, { recursive: true });
  for (const [entry, outfile] of [
    ['src/index.ts', 'lib/index.js'],
    ['src/cordis.ts', 'lib/cordis.js'],
    ['src/catalogue.ts', 'lib/catalogue.js'],
    ['src/access.ts', 'lib/access.js'],
    ['src/service.ts', 'lib/service.js'],
    ['src/release.ts', 'lib/release.js'],
    ['src/personal.ts', 'lib/personal.js'],
    ['src/learning-cases.ts', 'lib/learning-cases.js'],
    ['src/feedback-ledger.ts', 'lib/feedback-ledger.js'],
    ['src/validation.ts', 'lib/validation.js'],
    ['src/store.ts', 'lib/store.js'],
    ['src/schema.ts', 'lib/schema.js'],
    ['src/snapshot-readonly.ts', 'lib/snapshot-readonly.js'],
    ['src/identity-scope.ts', 'lib/identity-scope.js'],
    ['src/learning.ts', 'lib/learning.js'],
    ['src/preferences.ts', 'lib/preferences.js'],
    ['src/safety.ts', 'lib/safety.js'],
    ['src/experience/pattern-public.ts', 'lib/experience/pattern-public.js'],
    ['src/feedback/withdrawal-public.ts', 'lib/feedback/withdrawal-public.js'],
    ['src/retrieval.ts', 'lib/retrieval.js'],
    ['src/binding.ts', 'lib/binding.js'],
    ['src/run-binding-file.ts', 'lib/run-binding-file.js'],
    ['src/authority-cli.ts', 'lib/authority-cli.js'],
    ['src/clinicalRoleJudgment.ts', 'lib/clinical-role-judgment.js'],
    ['src/role-cards/index.ts', 'lib/role-cards/index.js'],
    ['src/applicability/index.ts', 'lib/applicability/index.js'],
    ['src/applicability/profile-guard.ts', 'lib/applicability/profile-guard.js'],
    ['src/profile/index.ts', 'lib/profile/index.js'],
    ['src/taxonomy/index.ts', 'lib/taxonomy/index.js'],
    ['src/sources/index.ts', 'lib/sources/index.js'],
    ['src/pg/index.ts', 'lib/pg/index.js'],
    ['src/residency/index.ts', 'lib/residency/index.js'],
  ]) {
    await build({
      entryPoints: [fromHere(entry)], outfile: path.join(stagingDir, outfile.replace(/^lib\//, '')), bundle: true, platform: 'node', format: 'esm',
      target: 'node24', packages: 'external', sourcemap: true,
    });
  }
  execSync(process.execPath + ' ' + fromHere('node_modules/typescript/bin/tsc') + ' -p ' + fromHere('tsconfig.build.json') + ' --outDir ' + stagingDir, { stdio: 'inherit' });

  await mkdir(libDir, { recursive: true });
  const stagedFiles = [];
  const walk = async (dir, rel) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const nextRel = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), nextRel);
      else if (entry.isFile()) stagedFiles.push(nextRel);
    }
  };
  await walk(stagingDir, '');
  for (const rel of stagedFiles) {
    const source = path.join(stagingDir, rel);
    const target = path.join(libDir, rel);
    const data = await readFile(source);
    try {
      const existing = await readFile(target);
      if (existing.equals(data)) continue;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.stage-${process.pid}`;
    try {
      await copyFile(source, temp);
      const maxAttempts = 15;
      for (let attempt = 1; ; attempt += 1) {
        try {
          await rename(temp, target);
          break;
        } catch (err) {
          if (!isTransientFsError(err) || attempt >= maxAttempts) {
            throw new Error(`Failed to publish ${target}: errno=${err?.errno ?? 'n/a'} code=${err?.code ?? 'n/a'} (${err?.message ?? err})`);
          }
          await sleep(100 + Math.floor(Math.random() * 100));
        }
      }
    } catch (err) {
      await unlink(temp).catch(() => {});
      throw err;
    }
  }
  console.log('Platform knowledge bundle built.');
} finally {
  await rm(stagingDir, { recursive: true, force: true });
}
