// Exercise the same child-process boundary as the engineering adapters.
// Invalid evidence is exercised on the disposable lease, never on another instance.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { requireLinuxDrillPg } from './linux-drill-pg.mjs';
const env = process.env;
const check = patch => requireLinuxDrillPg({ ...env, ...patch });
const valid = check({});
assert.equal(valid.mode, 'LINUX_ENGINEERING_ONLY');
assert.equal(env.EC_TEST_PG_RUN, undefined);
const reject = (patch = {}) => assert.throws(() => check(patch), { message: 'LINUX_DRILL_PG_IDENTITY_REQUIRED' });
const negatives = [
  { NODE_ENV: 'production' }, { PGPORT: '5432' }, { PGPORT: '65000', KNOWLEDGE_PG_URL: 'invalid' },
  { PGHOST: 'localhost' }, { EC_TEST_PG_RUN: valid.runId }, { PGHOSTADDR: '127.0.0.1' },
  { PGOPTIONS: '-c search_path=public' }, { PGSERVICE: 'ignored' }, { KNOWLEDGE_PG_DB_MAP: '{}' },
  { CLINICAL_DRILL_PG_DATA: '/tmp/alternate/data' }, { CLINICAL_DRILL_OUT: '../' },
  { CLINICAL_DRILL_LEASE_ID: valid.runId + '0' }, { PGSERVICEFILE: 'ignored' },
  { PGPASSWORD: 'a'.repeat(52), KNOWLEDGE_PG_URL: valid.url.replace(valid.password, 'a'.repeat(52)) },
];
for (const patch of negatives) reject(patch);
const marker = join(dirname(valid.dataDir), 'lease.json');
const contents = readFileSync(marker, 'utf8');
const lease = JSON.parse(contents);
const changes = [
  { created: 1 }, { created: Date.now() + 86_400_000 }, { data: '/tmp/other' },
  { owner: { ...lease.owner, start: '0' } }, { daemon: { ...lease.daemon, pid: process.pid } },
  { daemon: { ...lease.daemon, start: '0' } }, { port: '5432' }, { systemId: '0' }, { outId: '0:0' },
];
try {
  for (const change of changes) {
    writeFileSync(marker, JSON.stringify({ ...lease, ...change }));
    reject();
  }
} finally { writeFileSync(marker, contents); }
assert.equal(check({}).runId, valid.runId);
console.log('PostgreSQL isolated engineering selfcheck passed. Rejected mismatches: ' + (negatives.length + changes.length));
