import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertCleanUpstream } from '../../scripts/assert-clean-upstream.cjs';
const fromHere = (path) => fileURLToPath(new URL(path, import.meta.url));
// ENG-05：坏检出（upstream/download-*、upstream/commit-response.json）不得参与构建。
assertCleanUpstream({ allowMissing: true });
await mkdir(new URL('./lib', import.meta.url), { recursive: true });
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
  ['src/retrieval.ts', 'lib/retrieval.js'],
  ['src/binding.ts', 'lib/binding.js'],
  ['src/run-binding-file.ts', 'lib/run-binding-file.js'],
  ['src/authority-cli.ts', 'lib/authority-cli.js'],
  ['src/clinicalRoleJudgment.ts', 'lib/clinical-role-judgment.js'],
  ['src/role-cards/index.ts', 'lib/role-cards/index.js'],
  ['src/applicability/index.ts', 'lib/applicability/index.js'],
  ['src/applicability/profile-guard.ts', 'lib/applicability/profile-guard.js'],
  ['src/schema-governance.ts', 'lib/schema-governance.js'],
  ['src/schema-profile.ts', 'lib/schema-profile.js'],
  ['src/profile/index.ts', 'lib/profile/index.js'],
  ['src/taxonomy/index.ts', 'lib/taxonomy/index.js'],
  ['src/sources/index.ts', 'lib/sources/index.js'],
  ['src/pg/index.ts', 'lib/pg/index.js'],
]) {
  await build({
    entryPoints: [fromHere(entry)], outfile: fromHere(outfile), bundle: true, platform: 'node', format: 'esm',
    target: 'node24', packages: 'external', sourcemap: true,
  });
}
execSync(process.execPath + ' ' + fromHere('node_modules/typescript/bin/tsc') + ' -p ' + fromHere('tsconfig.build.json'), { stdio: 'inherit' });
console.log('Platform knowledge bundle built.');