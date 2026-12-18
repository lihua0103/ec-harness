import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { requireDrillPg } from './lib/clinical-drill-pg.mjs';

test('a URL alone or untrusted data directory cannot enable a clinical drill or expose credentials', () => {
  for (const env of [{}, { KNOWLEDGE_PG_URL: 'postgres://u:synthetic@127.0.0.1:30000/postgres' },
    { CLINICAL_DRILL_PG_DATA: 'untrusted' }, { CLINICAL_DRILL_PG_DATA: 'untrusted', EC_TEST_PG_RUN: 'bad' },
    { NODE_ENV: 'production' }, { KNOWLEDGE_PG_DB_MAP: '{}' }]) {
    assert.throws(() => requireDrillPg(env), { message: 'CLINICAL_DRILL_ISOLATED_PG_REQUIRED' });
  }
});

test('both drill entrypoints fail before connecting to an unidentified server', () => {
  for (const name of ['clinical-qc-readiness', 'release-staging-drill']) {
    const entry = fileURLToPath(new URL('./' + name + '.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [entry], {
      encoding: 'utf8', env: { KNOWLEDGE_PG_URL: 'postgres://u:synthetic@127.0.0.1:30000/postgres' },
    });
    assert.equal(child.status, 2);
    assert.equal(child.stderr.trim(), 'CLINICAL_DRILL_ISOLATED_PG_REQUIRED');
  }
});

test('storage contract entrypoints reject shared settings before loading a probe', () => {
  for (const domain of ['control', 'knowledge']) {
    const entry = fileURLToPath(new URL('./storage-contract/adapters/' + domain + '-pg.ts', import.meta.url));
    const cwd = fileURLToPath(new URL('../packages/platform-' + domain, import.meta.url));
    const child = spawnSync(process.execPath, ['--import', 'tsx', entry], {
      cwd, encoding: 'utf8',
      env: { PGHOST: '127.0.0.1', PGPORT: '5432', PGUSER: 'postgres', PGPASSWORD: 'synthetic-guard-token' },
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Error: CLINICAL_DRILL_ISOLATED_PG_REQUIRED/);
    assert.doesNotMatch(child.stderr + child.stdout, /synthetic-guard-token/);
  }
});
