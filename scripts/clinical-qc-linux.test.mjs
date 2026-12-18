import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = (argv) => spawnSync(process.execPath, argv, {
  cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, KNOWLEDGE_PG_URL: 'postgres://u:not-real@127.0.0.1:5432/postgres' },
});
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clinical-qc-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Linux QC is opt-in. Formal commands, frozen D31 and default golden guard are preserved', () => {
  const formal = cli(['scripts/clinical-qc-readiness.mjs', '--list-tools']);
  assert.equal(formal.status, 0);
  assert.match(formal.stdout, /fixtures\/s1-listing-rerun\/verify\.mjs/);
  assert.doesNotMatch(formal.stdout, /--linux-drill|verify-listing-linux/);
  const original = cli(['scripts/verify-knowledge-golden.mjs']);
  assert.notEqual(original.status, 0);
  const installed = existsSync(join(root, 'packages/platform-knowledge/node_modules/tsx'));
  assert.match(original.stderr, installed ? /EC_TEST_PG_RUN/ : /tsx is not installed/);
  const portable = cli(['scripts/clinical-qc-readiness.mjs', '--linux-drill', '--list-tools']);
  assert.equal(portable.status, 0);
  assert.match(portable.stdout, /verify-knowledge-golden\.mjs --linux-drill/);
  assert.match(portable.stdout, /verify-listing-linux\.mjs/);
});

test('unverified CLI must reject both SQL entrypoints before connecting or writing', (t) => {
  const dest = scratch(t);
  for (const argv of [
    ['scripts/verify-knowledge-golden.mjs', '--linux-drill'],
    ['scripts/clinical-qc-readiness.mjs', '--linux-drill', '--evidence', dest],
  ]) {
    const run = cli(argv);
    assert.equal(run.status, 2);
    assert.doesNotMatch(run.stdout + run.stderr, /not-real|KA15 golden|PASS TOOL/);
  }
  assert.throws(() => readFileSync(join(dest, 'qc-readiness.json')), { code: 'ENOENT' });
});

test('D31 Linux executable is identical to frozen checks apart from location and node loader', async () => {
  const { checkedListingRoot } = await import('./lib/clinical-qc-linux.mjs');
  const mirror = join(root, 'scripts/verify-listing-linux.mjs');
  assert.equal(checkedListingRoot(pathToFileURL(mirror)), join(root, 'fixtures/s1-listing-rerun'));
  const original = readFileSync(join(root, 'fixtures/s1-listing-rerun/verify.mjs'), 'utf8');
  const source = readFileSync(mirror, 'utf8');
  const old = original.split('\n');
  const mismatches = source.split('\n').filter((line, i) => line !== old[i]);
  assert.equal(mismatches.length, 3);
  assert.match(mismatches[0], /^const ROOT = .*checkedListingRoot/);
  assert.match(mismatches[1], /^const tsx = .*loader\.mjs/);
  assert.match(mismatches[2], /spawnSync\(process.execPath, \['--import', pathToFileURL\(tsx\).href, runner\]/);
});

test('refuse D31 script, suite, verifier, engine or manifest drift before execution', async (t) => {
  const { checkedListingRoot } = await import('./lib/clinical-qc-linux.mjs');
  const dir = scratch(t);
  const mirror = join(dir, 'scripts/verify-listing-linux.mjs');
  for (const name of ['scripts/verify-listing-linux.mjs', 'fixtures/s1-listing-rerun', 'fixtures/s1-pilot/MANIFEST.json',
    'plugins/dm-listing/src/knowledge-validators.ts', 'plugins/dm-listing/src/comparison.ts', 'plugins/dm-listing/src/comparison-methods.ts']) {
    cpSync(join(root, name), join(dir, name), { recursive: true });
  }
  assert.equal(checkedListingRoot(pathToFileURL(mirror)), join(dir, 'fixtures/s1-listing-rerun'));
  for (const name of ['scripts/verify-listing-linux.mjs', 'fixtures/s1-listing-rerun/MANIFEST.json',
    'fixtures/s1-listing-rerun/run-suite.mts', 'fixtures/s1-listing-rerun/verify.mjs',
    'plugins/dm-listing/src/knowledge-validators.ts', 'plugins/dm-listing/src/comparison.ts']) {
    const target = join(dir, name);
    const bytes = readFileSync(target);
    writeFileSync(target, Buffer.concat([bytes, Buffer.from(' ')]));
    assert.throws(() => checkedListingRoot(pathToFileURL(mirror)), /D31/);
    writeFileSync(target, bytes);
  }
});

test('Linux QC can write new evidence only in a private fresh run directory', { skip: process.platform !== 'linux' }, async (t) => {
  const { createLinuxQcDirectory, writeLinuxEvidence, cleanLinuxEvidence } = await import('./lib/clinical-qc-linux.mjs');
  const dir = scratch(t);
  const base = 'linux-drill-abc123';
  const failure = JSON.stringify({ output: ['postgresql://login:temporary@localhost:5432/db', 'temporary'] });
  assert.deepEqual(JSON.parse(cleanLinuxEvidence(failure, 'temporary')), { output: ['[connection]', '[redacted]'] });
  mkdirSync(join(dir, base), { mode: 0o700 });
  const output = join(dir, base, 'qc');
  for (const dest of [dir, join(dir, 'evidence/h07-01'), join(dir, base, 'other')]) {
    assert.throws(() => createLinuxQcDirectory(dir, base, dest));
  }
  assert.throws(() => createLinuxQcDirectory(dir, '../x', output));
  symlinkSync(join(dir, base), join(dir, 'linux-drill-abc124'));
  assert.throws(() => createLinuxQcDirectory(dir, 'linux-drill-abc124', join(dir, 'linux-drill-abc124/qc')));
  createLinuxQcDirectory(dir, base, output);
  writeLinuxEvidence(dir, base, output, 'qc-readiness.json', '{}');
  assert.throws(() => writeLinuxEvidence(dir, base, output, 'qc-readiness.json', 'overwrite'));
  assert.throws(() => writeLinuxEvidence(dir, base, output, '../raw.json', 'outside'));
  symlinkSync(join(output, 'qc-readiness.json'), join(output, 'tool-runs.json'));
  assert.throws(() => writeLinuxEvidence(dir, base, output, 'tool-runs.json', 'overwrite'));
  assert.equal(readFileSync(join(output, 'qc-readiness.json'), 'utf8'), '{}');
  assert.throws(() => createLinuxQcDirectory(dir, base, output));
});

test('passing summaries cannot hide missing, skipped or inconsistent tool checks', async () => {
  const { validD31Output, validGoldenOutput } = await import('./lib/clinical-qc-linux.mjs');
  const d31 = ['  [PASS] 实装验证套件 9/9 通过', ...Array(64).fill('  [PASS] ok'), 'RESULT: PASS (65 项检查全绿)'];
  assert.equal(validD31Output(d31), true);
  assert.equal(validD31Output(d31.slice(1)), false);
  assert.equal(validD31Output(d31.concat('[FAIL] fixture')), false);
  const golden = ['# tests 2', '# suites 0', '# pass 2', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0'];
  assert.equal(validGoldenOutput(golden), true);
  assert.equal(validGoldenOutput(golden.slice(1)), false);
  assert.equal(validGoldenOutput(golden.concat('# skipped 1')), false);
  assert.equal(validGoldenOutput(golden.map(line => line.replace('pass 2', 'pass 1'))), false);
});
