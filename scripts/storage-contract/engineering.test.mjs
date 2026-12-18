import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONTRACTS } from './contracts/control.mjs';
import { CONTRACTS as knowledge } from './contracts/knowledge.mjs';
import {
  allControlContractsPassed, allKnowledgeContractsPassed, checkDrillArgs, validateDrillArgs,
  KNOWLEDGE_CONTRACT_SCHEMA, CONTRACT_SCHEMA,
} from './lib/engineering.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pin = join(root, 'evidence/wp-01/upstream-pin.json');
const args = ['--adapter', 'control-pg', '--out', 'control.json'];

test('ordinary calls keep their arguments and never select an engineering lease implicitly', () => {
  if (process.env.CLINICAL_DRILL_LEASE_ID !== undefined) {
    assert.throws(() => checkDrillArgs(args, 'contract'), /工程租约/);
  } else {
    assert.deepEqual(checkDrillArgs(args, 'contract'), { args });
    assert.deepEqual(checkDrillArgs([], 'upgrade'), { args: [] });
  }
});

test('a control rehearsal requires all declared contracts with distinct, measured PASS results', () => {
  const rows = CONTRACTS.map(({ id }) => ({ id, status: 'PASS' }));
  assert.equal(rows.length, 26);
  assert.ok(allControlContractsPassed(rows));
  assert.ok(!allControlContractsPassed(rows.slice(1)));
  assert.ok(!allControlContractsPassed([rows[1], ...rows.slice(1)]));
  for (const patch of [{ synthetic: true }, { status: 'FAIL' }, { status: 'GAP' }, { status: 'NOT_RUN' }, { id: 'wrong' }])
    assert.ok(!allControlContractsPassed([{ ...rows[0], ...patch }, ...rows.slice(1)]));
});

test('knowledge lease binds one adapter, one path and one schema, and cannot update reference data', () => {
  const scope = { runId: '0123456789ab', operation: 'knowledge', dir: join(root, 'linux-drill-XXXXXX') };
  const target = join(scope.dir, 'knowledge.json');
  const invocation = ['--adapter', 'knowledge-pg', '--engineering-pg', '--out', target];
  const checked = validateDrillArgs(invocation, 'contract', scope);
  assert.deepEqual(checked.args, ['--adapter', 'knowledge-pg', '--out', target]);
  const launcher = [...invocation.slice(0, -1), 'linux-drill-XXXXXX/knowledge.json'];
  const relativeCheck = () => validateDrillArgs(launcher, 'contract', scope).drill;
  if (join(process.cwd(), 'linux-drill-XXXXXX') === scope.dir) assert.deepEqual(relativeCheck(), checked.drill);
  else assert.throws(relativeCheck, /独立输出/);
  assert.equal(checked.drill.schema, 'dsh.engineering-knowledge-pg/1');
  assert.equal(checked.drill.schema, KNOWLEDGE_CONTRACT_SCHEMA);
  assert.notEqual(checked.drill.schema, CONTRACT_SCHEMA);
  for (const invalid of [
    invocation.filter(x => x !== '--engineering-pg'), [...invocation, '--engineering-pg'],
    [...invocation, '--update-reference'], [...invocation, '--reference-dir', scope.dir],
    [...invocation, '--adapter', 'control-pg'], [...invocation.slice(0, -1), join(scope.dir, 'control.json')],
    [...invocation.slice(0, -1), join(root, 'knowledge.json')], [...invocation.slice(0, -1), 'knowledge.json'],
    ...['control-pg', 'all'].map(name => invocation.map(x => x === 'knowledge-pg' ? name : x)),
  ]) assert.throws(() => validateDrillArgs(invalid, 'contract', scope), /独立输出/);
  for (const operation of ['control', 'upgrade', 'rollback', 'golden', 'scenarios'])
    assert.throws(() => validateDrillArgs(invocation, 'contract', { ...scope, operation }), /独立输出/);
  assert.throws(() => validateDrillArgs(invocation, 'upgrade', scope), /独立输出/);
});

test('knowledge requires the 19 declared measured passes exactly once each, before and after judging', () => {
  const rows = knowledge.map(({ id }) => ({ id, status: 'PASS' }));
  assert.equal(rows.length, 19);
  assert.ok(allKnowledgeContractsPassed(rows));
  assert.ok(!allKnowledgeContractsPassed(rows.slice(1)));
  assert.ok(!allKnowledgeContractsPassed([...rows, rows[0]]));
  assert.ok(!allKnowledgeContractsPassed([rows[1], ...rows.slice(1)]));
  assert.ok(!allControlContractsPassed(rows));
  for (const patch of [{ synthetic: true }, { status: 'FAIL' }, { status: 'GAP' }, { status: 'NOT_RUN' }, { id: 'wrong' }])
    assert.ok(!allKnowledgeContractsPassed([{ ...rows[0], ...patch }, ...rows.slice(1)]));
});

const runWithoutLease = (script, argv) => spawnSync(process.execPath, [join(root, 'scripts', script), ...argv], {
  cwd: root, encoding: 'utf8', timeout: 10_000,
  env: {
    PGHOST: '127.0.0.1', PGPORT: '5432', PGUSER: 'postgres', PGPASSWORD: 'synthetic-guard-token',
    CLINICAL_DRILL_LEASE_ID: '0123456789ab',
  },
});

for (const [name, script, buildArgs] of [
  ['knowledge contracts', 'storage-contract/run.mjs', out => ['--adapter', 'knowledge-pg', '--out', out]],
  ['control contracts', 'storage-contract/run.mjs', out => ['--adapter', 'control-pg', '--out', out]],
  ['upgrade', 'upgrade-gate.mjs', out => ['--receipt', out]],
  ['rollback', 'upgrade-gate.mjs', out => ['--receipt', out, '--rollback-contract']],
]) {
  test(name + ' refuses unverified engineering claims, including attempts to downgrade', t => {
    const temp = mkdtempSync(join(tmpdir(), 'probe-refusal-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const out = join(temp, 'blocked.json');
    const original = readFileSync(pin);
    for (const flags of [['--engineering-pg'], []]) {
      const child = runWithoutLease(script, [...buildArgs(out), ...flags]);
      assert.equal(child.status, 1);
      assert.match(child.stderr, flags.length ? /LINUX_DRILL_PG_IDENTITY_REQUIRED/ : /工程租约/);
      assert.doesNotMatch(child.stdout + child.stderr, /synthetic-guard-token/);
      assert.equal(existsSync(out), false);
      assert.deepEqual(readFileSync(pin), original);
    }
  });
}
