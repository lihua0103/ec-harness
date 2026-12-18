// These negative tests never start a database. The real owned-cluster test is the
// standalone, registered "selfcheck" operation, separate from Windows qualification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requireLinuxDrillPg, ROOT } from './lib/linux-drill-pg.mjs';

const launcher = fileURLToPath(new URL('./linux-pg-drill.mjs', import.meta.url));
const secret = 'synthetic-no-output-token';
const target = 'postgresql://db:' + secret + '@127.0.0.1:5432/ordinary';
function denied(args, env, reason = 'MODE') {
  const child = spawnSync(process.execPath, [launcher, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 2);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /^Linux PG engineering drill requires a clean Linux test environment/);
  assert.ok(child.stderr.includes('(' + reason + ')'));
  assert.ok(!child.stderr.includes(secret));
}

test('engineering runner accepts no user command, arbitrary argument or supplied output path', () => {
  for (const args of [[], ['arbitrary.js'], ['control', '--out', '/tmp/' + secret], ['golden', 'extra'], ['scenarios', 'extra']]) {
    denied(args, { PG_BIN: '/invalid' });
  }
});

test('engineering guard rejects unowned sessions, production, stale launcher fields and shared endpoints', () => {
  for (const env of [{}, { NODE_ENV: 'production' }, { EC_TEST_PG_RUN: 'abcde0123456' },
    { CLINICAL_DRILL_PG_DATA: '/tmp/dsh-newdb.aaaaaa/data', CLINICAL_DRILL_LEASE_ID: 'abcde0123456',
      CLINICAL_DRILL_OUT: 'linux-drill-abcdef', PGPORT: '5432', KNOWLEDGE_PG_URL: target }]) {
    assert.throws(() => requireLinuxDrillPg(env), { message: 'LINUX_DRILL_PG_IDENTITY_REQUIRED' });
  }
});

test('inherited database targets, startup overrides and production settings are refused before cluster creation', () => {
  for (const extra of [{ PGHOST: '127.0.0.1' }, { PGHOSTADDR: '127.0.0.1' }, { PGSERVICE: 'test' },
    { NODE_ENV: 'production' }, { EC_TEST_PG_RUN: 'abcde0123456' }, { DATABASE_URL: target },
    { KNOWLEDGE_PG_URL: target }, { EC_CLINICAL_PG_URL: target }, { CLINICAL_DRILL_OUT: secret }]) {
    denied(['selfcheck'], { PG_BIN: '/invalid', ...extra }, process.platform === 'linux' && process.getuid() !== 0 ? 'INHERITED_DATABASE_OR_RUNTIME' : 'MODE');
  }
});

test('exited leader with inherited output pipes fails closed and drops only local streams', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { waitForOwnedClose } = await import('./lib/linux-drill-close.mjs');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const done = waitForOwnedClose(child, 10);
  child.emit('exit', 0);
  assert.equal(await done, null);
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
  const normal = new EventEmitter();
  const closed = waitForOwnedClose(normal, 10);
  normal.emit('exit', 0);
  normal.emit('close', 0);
  assert.equal(await closed, 0);
});
