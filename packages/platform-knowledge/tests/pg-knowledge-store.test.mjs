// PgKnowledgeStore 合同测试：连真实 PostgreSQL（库 ecpgknw_test，测试前 drop/create 并应用 knowledge-schema.sql）。
// 并发用例（审计链锁链头、releasePointerSwitch CAS）用独立子进程各自开一条连接，按同一时刻起跑。
// 夹具全部为合成数据。运行：node scripts/run-tests.mjs tests/pg-knowledge-store.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
const DATABASE = 'ecpgknw_test';
const CONNECTION = `postgresql://postgres:123456@127.0.0.1:5432/${DATABASE}`;
const STORE_URL = pathToFileURL(join(PACKAGE_ROOT, 'src', 'pg', 'pg-knowledge-store.ts')).href;
const TSX_ENTRY = pathToFileURL(createRequire(join(PACKAGE_ROOT, 'package.json')).resolve('tsx')).href;
const env = { ...process.env, PGPASSWORD: '123456' };

function psql(args) {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function applySchema() {
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
  psql(['-d', 'postgres', '-c', `CREATE DATABASE ${DATABASE}`]);
  psql(['-d', DATABASE, '-f', SCHEMA]);
}

function draft(knowledgeId, overrides = {}) {
  return {
    knowledgeId,
    scope: 'shared',
    kind: 'technical_method',
    title: `${knowledgeId} 标题`,
    problemSignal: '问题信号',
    cause: '原因',
    method: '方法',
    scenarios: ['场景A'],
    edc: ['EDC-A'],
    topics: ['主题A'],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
    ...overrides,
  };
}

function open() {
  return new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
}

let store;

test.before(() => {
  applySchema();
  store = open();
});

test.after(() => {
  store?.close();
});

test('建表后 store 可实例化并读到 41 张表', () => {
  const tables = psql(['-d', DATABASE, '-tAc', "SELECT count(*) FROM pg_tables WHERE schemaname='public'"]);
  assert.ok(Number(tables.trim()) >= 41, `tables=${tables.trim()}`);
});

test('insert + get 回读（details/created_at 保持 TEXT 原字节）', () => {
  const body = draft('knw-basic');
  const record = store.insert(body, 0);
  assert.equal(record.revision, 1);
  assert.equal(record.state, 'CANDIDATE');
  const read = store.get('knw-basic');
  assert.deepEqual(read, record);
  const columnTypes = psql([
    '-d', DATABASE, '-tAc',
    "SELECT attname || ':' || format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid='knowledge_events'::regclass AND attname IN ('details','created_at') ORDER BY attname",
  ]);
  assert.match(columnTypes, /created_at:text/);
  assert.match(columnTypes, /details:text/);
});

test('transaction 提交与回滚', () => {
  store.transaction(() => store.insert(draft('knw-commit'), 0));
  assert.equal(store.get('knw-commit')?.revision, 1);
  assert.throws(() => store.transaction(() => {
    store.insert(draft('knw-rollback'), 0);
    throw new Error('boom');
  }), /boom/);
  assert.equal(store.get('knw-rollback'), undefined);
});

test('嵌套 savepoint 内层回滚外层保留', () => {
  store.transaction(() => {
    store.insert(draft('knw-outer'), 0);
    assert.throws(() => store.transaction(() => {
      store.insert(draft('knw-inner'), 0);
      throw new Error('inner-fail');
    }), /inner-fail/);
    assert.equal(store.get('knw-inner'), undefined);
    store.insert(draft('knw-after-inner'), 0);
  });
  assert.equal(store.get('knw-outer')?.revision, 1);
  assert.equal(store.get('knw-inner'), undefined);
  assert.equal(store.get('knw-after-inner')?.revision, 1);
});

test('event 追加后链有效', () => {
  const report = store.verifyAuditChain();
  assert.equal(report.chainValid, true, JSON.stringify(report.breaks));
  assert.equal(report.problems.length, 0);
  assert.ok(report.total > 0);
  const exported = store.auditExport();
  assert.equal(exported.length, report.total);
  assert.ok(exported.every((row) => row.ok));
  assert.equal(store.get('knw-basic')?.revision, 1);
});

test('event 幂等：同 (id,revision,operation,details) 两次只落 1 行', () => {
  store.event('knw-idem', 1, 'DUP_OP', { a: 1, b: 'x' });
  const before = store.countEvents('knw-idem');
  store.event('knw-idem', 1, 'DUP_OP', { b: 'x', a: 1 });
  assert.equal(store.countEvents('knw-idem'), before);
  assert.equal(before, 1);
  assert.equal(store.verifyAuditChain().chainValid, true);
});

test('审计链并发：两连接同时 event，FOR UPDATE 不分叉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgk-race-'));
  try {
    const script = join(dir, 'race.mjs');
    writeFileSync(script, `
import { PgKnowledgeStore } from ${JSON.stringify(STORE_URL)};
const store = new PgKnowledgeStore({ connectionString: process.env.KPG_URL, pgModulePath: process.env.KPG_PG, auditRetryLimit: 10 });
const startAt = Number(process.argv[2]);
const prefix = process.argv[3];
while (Date.now() < startAt) { /* spin to line up */ }
const results = [];
for (let i = 0; i < 3; i++) {
  try { store.event(prefix + '-' + i, 1, 'CONCURRENT_WRITE', { prefix, index: i }); results.push('ok'); }
  catch (error) { results.push('err:' + (error.code || error.message)); }
}
let cas;
try { store.releasePointerSwitch('race-plugin', {}, prefix + '-release', 'digest-' + prefix, 1); cas = 'ok'; }
catch (error) { cas = error.message; }
store.close();
process.stdout.write(JSON.stringify({ results, cas }));
`);
    const startAt = String(Date.now() + 1500);
    // 并行 spawn：两个子进程各自持一条连接，按同一 startAt 起跑，才能真正压在 FOR UPDATE 上。
    const spawnChild = (prefix) => new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [
        '--import', TSX_ENTRY,
        '--loader', pathToFileURL(join(PACKAGE_ROOT, 'tests', 'src-loader.mjs')).href,
        script, startAt, prefix,
      ], { env: { ...env, KPG_URL: CONNECTION, KPG_PG: PG_MODULE } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk });
      child.stderr.on('data', (chunk) => { stderr += chunk });
      child.on('error', reject);
      child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
    });
    // 两条连接已在父进程里先建好发布清单与版本 1 指针，CAS 才有竞争对象。
    for (const prefix of ['race-a', 'race-b']) {
      store.releaseInsert({
        releaseId: `${prefix}-release`, pluginId: 'race-plugin', orgId: '', region: '', audience: 'org:demo',
        entries: [], manifestDigest: `digest-${prefix}`, approver: 'operator', state: 'CURRENT', stage: 'STAGED',
        createdAt: new Date().toISOString(),
      });
    }
    store.releasePointerSwitch('race-plugin', {}, 'bootstrap-release', 'digest-bootstrap', 0);
    const children = await Promise.all(['race-a', 'race-b'].map(spawnChild));
    const outputs = children.map((child) => {
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    });
    for (const output of outputs) assert.deepEqual(output.results, ['ok', 'ok', 'ok'], JSON.stringify(output));
    const casCount = outputs.filter((output) => output.cas === 'ok').length;
    assert.equal(casCount, 1, JSON.stringify(outputs.map((output) => output.cas)));
    assert.ok(outputs.some((output) => output.cas === 'RELEASE_VERSION_STALE'));
    const report = store.verifyAuditChain();
    assert.equal(report.chainValid, true, JSON.stringify(report.breaks));
    assert.equal(report.problems.length, 0);
    assert.equal(store.countEvents('race-a-0'), 1);
    assert.equal(store.countEvents('race-b-2'), 1);
    const pointer = store.releasePointer('race-plugin', {});
    assert.equal(pointer?.version, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('验证任务/结局、反馈、发布与撤回往返', () => {
  const now = new Date().toISOString();
  const task = {
    taskId: 'task-1', idempotencyKey: 'task-key-1', pluginId: 'plg', orgId: '', region: '', knowledgeId: 'knw-basic',
    revision: 1, candidateDigest: 'd1', validatorId: 'validator', state: 'QUEUED', attempt: 0, executionEpoch: 1,
    nextAttemptAt: now, createdAt: now, updatedAt: now,
  };
  assert.equal(store.validationTaskInsert(task), true);
  assert.equal(store.validationTaskInsert(task), false);
  const claimed = store.validationTaskClaim('exec-1', now, new Date(Date.now() + 60000).toISOString());
  assert.equal(claimed?.taskId, 'task-1');
  assert.equal(store.validationTaskUpdateLease('task-1', 'exec-1', claimed.executionEpoch, new Date(Date.now() + 120000).toISOString(), now), true);
  assert.equal(store.validationTaskUpdateLease('task-1', 'exec-2', claimed.executionEpoch, now, now), false);
  assert.equal(store.validationTaskComplete('task-1', 'exec-1', claimed.executionEpoch, 'req-1', 'PASSED', { ok: true }, now), true);
  assert.equal(store.validationTasks(10).length, 1);

  const outcome = {
    idempotencyKey: 'outcome-key-1', pluginId: 'plg', knowledgeId: 'knw-basic', revision: 1, candidateDigest: 'd1',
    kind: 'ANALYSED', detail: { passed: true }, recordedAt: now,
  };
  assert.equal(store.validationOutcomeAppend(outcome), true);
  assert.equal(store.validationOutcomeAppend(outcome), false);
  const outcomes = store.validationOutcomes('knw-basic', 1);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].detail, { passed: true });

  const feedback = {
    feedbackId: 'fb-1', orgId: '', region: '', pluginId: 'plg', knowledgeId: 'knw-basic', revision: 1,
    kind: 'USED', runId: 'run-1', recordedBy: 'operator', recordedAt: now,
  };
  assert.equal(store.feedbackInsert(feedback).duplicate, false);
  assert.equal(store.feedbackInsert(feedback).duplicate, true);

  store.saveSnapshot('snap-1', { value: 1 });
  assert.throws(() => store.saveSnapshot('snap-1', { value: 2 }), /KNOWLEDGE_SNAPSHOT_IMMUTABLE/);

  const release = {
    releaseId: 'rel-1', pluginId: 'plg', orgId: '', region: '', audience: 'org:demo',
    entries: [{ knowledgeId: 'knw-basic', revision: 1, contentDigest: store.get('knw-basic').contentDigest }],
    manifestDigest: 'manifest-1', approver: 'operator', state: 'CURRENT', stage: 'STAGED', createdAt: now,
  };
  store.releaseInsert(release);
  assert.equal(store.releaseGet('rel-1')?.manifestDigest, 'manifest-1');
  assert.equal(store.releasePointerSwitch('plg', {}, 'rel-1', 'manifest-1', 0).version, 1);
  assert.throws(() => store.releasePointerSwitch('plg', {}, 'rel-1', 'manifest-1', 5), /RELEASE_VERSION_STALE/);
  store.releaseWithdraw('rel-1', release.entries, '合成撤回', 'SAFETY');
  assert.equal(store.releaseGet('rel-1')?.state, 'WITHDRAWN');
  assert.deepEqual(store.releaseWithdrawal('knw-basic', 1), { releaseId: 'rel-1', reason: '合成撤回', code: 'SAFETY' });
  assert.equal(store.verifyAuditChain().chainValid, true);
});
