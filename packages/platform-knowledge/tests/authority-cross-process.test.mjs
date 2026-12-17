// WP-A 收口验收：隔离 PG 跨进程一致性测试（统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库，记账延迟删库）。
// ① 子进程 A：权威工厂建 PG service → 激活（既有 seed/suite 惯例：capture + 最小套件 validate）→ 发布，输出修订号 JSON；
// ② 主进程与子进程 B 各自新建 service 实例（新连接）→ bindKnowledge → getBinding 断言同修订 → 检索命中；
// ③ 关闭再重建连接（close 后重开）→ 数据仍在；④ withdrawRelease → 新绑定被拒/不可用，在途已取快照（optionalSnapshot 语义）不受影响；
// ⑤ 跨组织隔离：另一 orgId 检索/绑定不可见。
// 子进程以内联脚本写入 os.tmpdir（不留仓库文件），失败时把 stderr 带回断言消息。
// 未宣称隔离（EC_TEST_PG_RUN 缺失）时真实用例显式 skip（绝不探测/连接既有实例）；
// 宣称了 run 但环境不完整 → 抛错不吞成 skip（校验集中在 deferred-drop.mjs）。
// 运行（仓库根）：node scripts/lib/isolated-pg.cjs node --test packages/platform-knowledge/tests/authority-cross-process.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createKnowledgeAuthorityStore } from '../src/authority-store.ts';
import { KnowledgeService } from '../src/index.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
// 统一建库入口在本进程建库：先判隔离 env（PG_READY）再调用，缺 env 时保持 skip；库名 ecpknw_ 族随机，
// 连接串由入口返回（host/port/口令与运行配方同源），记账延迟删库在入口内完成。
let DATABASE = null;
let CONNECTION = null;

const PKG_URL = pathToFileURL(PACKAGE_ROOT).href;
// 与 scripts/run-tests.mjs 同一 tsx 解析口径：子进程也要加载 TS 源。
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');

const PLUGIN = 'demo-xp';
const WRITE_CTX = { pluginId: PLUGIN, orgId: 'acme', region: 'eu' };
const CTX = () => ({ pluginId: PLUGIN, projectId: 'P-1', orgId: 'acme', region: 'eu' });
const CTX_OTHER = () => ({ pluginId: PLUGIN, projectId: 'P-1', orgId: 'other-org', region: 'eu' });
const validator = () => ({ actorId: 'exec:validator-1', kind: 'validator', orgId: 'acme', region: 'eu' });
const manager = () => ({ actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' });
const dispatcher = () => ({ actorId: 'control:dispatcher', kind: 'service', orgId: 'acme', region: 'eu' });
const dispatcherOther = () => ({ actorId: 'control:other', kind: 'service', orgId: 'other-org', region: 'eu' });
const bindInput = (over = {}) => ({
  pluginId: PLUGIN, projectId: 'P-1', appId: 'app-xproc', appVersion: '1.0.0',
  releaseDigest: 'release-digest-xproc', ...over,
});

/** 子进程 A：工厂建 PG service → captureSafeAbstract 候选 → drain V-01/V-02 激活 → 发布 → 输出修订号 JSON。
 *  同时以 LEASED 探针逐条行使补缺的 V-01/V-02 写面转发（validationTaskRetry 契约）。 */
const CHILD_A = `
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createKnowledgeAuthorityStore } from '${PKG_URL}/src/authority-store.ts';
import { KnowledgeService } from '${PKG_URL}/src/index.ts';
import { safeChecker, SAFE_ABSTRACTIONS } from '${PKG_URL}/tests/fixtures/safe-catalogue.mjs';

const pluginId = ${JSON.stringify(PLUGIN)};
const ctx = { pluginId, projectId: 'P-1', orgId: 'acme', region: 'eu' };
const store = createKnowledgeAuthorityStore({ connectionString: process.env.XPROC_PG_URL });
const service = new KnowledgeService(store, { safetyChecker: safeChecker });
try {
  // 已安装插件代码提供工厂套件：按候选运行时绑定内容摘要与全部 claims（与 tests/validation-task.test.mjs 同惯例）。
  service.registerValidatorFactory(pluginId, 'auto-suite-xproc', (record) => ({
    id: 'auto-suite-xproc', version: '1.0.0', knowledgeIds: [record.knowledgeId],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
    coverage: [{
      knowledgeId: record.knowledgeId, candidateDigest: record.contentDigest, claims: [...record.claims],
      evidence: [{ suiteId: 'auto-suite-xproc', suiteVersion: '1.0.0', caseIds: ['pos', 'neg', 'bnd'] }],
      claimChecks: record.claims.map((claim, index) => ({ claimId: 'claim-' + index, claim, checkType: 'equals', caseIds: ['pos', 'neg', 'bnd'] })),
    }],
  }));

  const caseId = service.learningCaseOpen(ctx, {
    sourceEvent: { eventId: 'run-xproc', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-xproc' },
    hypothesisKey: 'PENDING_ANALYSIS',
  }).case.caseId;
  const delivered = service.captureSafeAbstract(ctx, {
    schemaVersion: 1, idempotencyKey: randomUUID(), sourceCaseId: caseId, abstraction: SAFE_ABSTRACTIONS.generic,
  });
  assert.equal(delivered.status, 'DELIVERED', '子进程 A：captureSafeAbstract 落候选');
  assert.equal(service.get(ctx, delivered.knowledgeId, delivered.revision).state, 'CANDIDATE', '候选止于 CANDIDATE 并入验证队');

  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drained, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 }, '子进程 A：drain V-01→V-02 激活');
  assert.equal(service.get(ctx, delivered.knowledgeId, delivered.revision).state, 'ACTIVE', '子进程 A：激活后必须 ACTIVE');

  // 补缺转发面探针（LEASED 行逐条行使 validationTaskRetry 契约：租约+epoch 匹配才改写）。
  const now = new Date();
  const probe = {
    taskId: 'xproc-retry-probe', idempotencyKey: 'xproc-retry-probe', pluginId, orgId: 'acme', region: 'eu',
    knowledgeId: 'xproc-probe.k', revision: 1, candidateDigest: 'probe-digest', validatorId: 'auto-suite-xproc',
    state: 'QUEUED', attempt: 0, executionEpoch: 0, nextAttemptAt: new Date(0).toISOString(),
    createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  assert.equal(store.validationTaskInsert(probe), true, '探针任务入队');
  const claimed = store.validationTaskClaim('probe-executor', now.toISOString(), new Date(now.getTime() + 60_000).toISOString());
  assert.equal(claimed.taskId, 'xproc-retry-probe', '探针任务被认领');
  assert.equal(
    store.validationTaskRetry(probe.taskId, 'probe-executor', claimed.executionEpoch, new Date(now.getTime() + 120_000).toISOString(), 'probe-retry', false, now.toISOString()),
    true, 'validationTaskRetry：持有租约的执行者可改 RETRY',
  );
  assert.equal(
    store.validationTaskRetry(probe.taskId, 'probe-executor', claimed.executionEpoch, new Date(now.getTime() + 120_000).toISOString(), 'probe-retry', false, now.toISOString()),
    false, 'validationTaskRetry：RETRY 态不再命中 LEASED 条件',
  );
  assert.equal(
    store.validationTaskRetry(probe.taskId, 'other-executor', claimed.executionEpoch, new Date(now.getTime() + 120_000).toISOString(), 'probe-retry', false, now.toISOString()),
    false, 'validationTaskRetry：执行者不匹配不改写',
  );

  const published = service.publishRelease({
    actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu',
  }, {
    pluginId, audience: 'org:acme',
    entries: [{ knowledgeId: delivered.knowledgeId, revision: delivered.revision }],
    expectedVersion: 0,
  });
  console.log('XPROC-A ' + JSON.stringify({
    knowledgeId: delivered.knowledgeId, revision: delivered.revision,
    releaseId: published.release.releaseId, releaseVersion: published.pointer.version,
  }));
} finally {
  service.close();
}
`;

/** 子进程 B：新进程新连接 → 绑定 → getBinding 同修订 → 检索命中 → 输出绑定读数 JSON。 */
const CHILD_B = `
import assert from 'node:assert/strict';
import { createKnowledgeAuthorityStore } from '${PKG_URL}/src/authority-store.ts';
import { KnowledgeService } from '${PKG_URL}/src/index.ts';

const expected = JSON.parse(process.env.XPROC_EXPECT);
const pluginId = ${JSON.stringify(PLUGIN)};
const ctx = { pluginId, projectId: 'P-1', orgId: 'acme', region: 'eu' };
const dispatcher = { actorId: 'control:dispatcher', kind: 'service', orgId: 'acme', region: 'eu' };
const service = new KnowledgeService(createKnowledgeAuthorityStore({ connectionString: process.env.XPROC_PG_URL }), {});
try {
  const bind = service.bindKnowledge(dispatcher, {
    ...${JSON.stringify(bindInput())},
    idempotencyKey: 'run-B', expectedReleaseVersion: expected.releaseVersion,
  });
  assert.equal(bind.snapshot.records.length, 1, '子进程 B：新任务绑定取到激活修订');
  assert.equal(bind.snapshot.records[0].knowledgeId, expected.knowledgeId);
  assert.equal(bind.snapshot.records[0].revision, expected.revision, '子进程 B：绑定读取同修订');
  const got = service.getBinding(dispatcher, { bindId: bind.bindId });
  assert.equal(got.snapshot.snapshotDigest, bind.snapshot.snapshotDigest, '子进程 B：getBinding 同快照');
  const hits = service.search(ctx, { states: ['ACTIVE'] });
  assert.equal(hits.total, 1, '子进程 B：ACTIVE 检索命中');
  assert.equal(hits.items[0].knowledgeId, expected.knowledgeId);
  assert.equal(hits.items[0].revision, expected.revision, '子进程 B：检索命中同修订');
  console.log('XPROC-B ' + JSON.stringify({
    bindId: bind.bindId, bindDigest: bind.bindDigest, snapshotDigest: bind.snapshot.snapshotDigest,
    revision: bind.snapshot.records[0].revision,
  }));
} finally {
  service.close();
}
`;

let childDir;
let activated = null; // 子进程 A 输出 { knowledgeId, revision, releaseId, releaseVersion }
let bindB = null; // 子进程 B 输出 { bindId, bindDigest, snapshotDigest, revision }
let mainService = null; // 主进程第三视角实例（②③④⑤ 依次复用/重连）

function writeChild(name, source) {
  const path = join(childDir, `${name}.mjs`);
  writeFileSync(path, source, 'utf8');
  return path;
}

function runChild(name, source, extraEnv = {}) {
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(TSX_LOADER).href, writeChild(name, source)],
    { cwd: PACKAGE_ROOT, env: { ...process.env, XPROC_PG_URL: CONNECTION, ...extraEnv }, encoding: 'utf8' },
  );
  const marker = `XPROC-${name} `;
  const line = result.stdout.split('\n').find((l) => l.startsWith(marker));
  if (result.status !== 0 || !line) {
    assert.fail(
      `子进程 ${name} 失败（exit=${result.status}）\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return JSON.parse(line.slice(marker.length));
}

test.before(() => {
  if (!PG_READY) return;
  ({ database: DATABASE, url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  childDir = mkdtempSync(join(tmpdir(), 'knwxproc-child-'));
});

test.after(() => {
  try { mainService?.close(); } catch { /* 已关闭 */ }
  if (childDir) rmSync(childDir, { recursive: true, force: true });
});

test('① A 进程写入：工厂建 PG service → 激活 ACTIVE → 发布，输出修订号', (t) => {
  if (!PG_READY) {
    t.skip(SKIP_REASON);
    return;
  }
  activated = runChild('A', CHILD_A);
  assert.match(activated.knowledgeId, /^[0-9a-f-]{36}$/, 'captureSafeAbstract 候选 id 为 UUID');
  assert.ok(Number.isSafeInteger(activated.revision) && activated.revision >= 1, '子进程 A 输出激活修订号');
  assert.equal(activated.releaseVersion, 1, '子进程 A 发布版本 1');
  assert.match(activated.releaseId, /^[0-9a-f-]{36}$/, '子进程 A 输出发布 id');
});

test('② B 进程与主进程各自新连接：绑定读取同修订、getBinding 同快照、检索命中', (t) => {
  if (!PG_READY) {
    t.skip(SKIP_REASON);
    return;
  }
  bindB = runChild('B', CHILD_B, { XPROC_EXPECT: JSON.stringify(activated) });
  assert.equal(bindB.revision, activated.revision, 'B 进程绑定修订 = A 进程激活修订');

  // 主进程第三视角：再起一个独立实例（新连接）做同一读取，并复核 B 进程绑定可跨进程读到。
  mainService = new KnowledgeService(createKnowledgeAuthorityStore({ connectionString: CONNECTION }), {});
  const bindMain = mainService.bindKnowledge(dispatcher(), bindInput({ idempotencyKey: 'run-main', expectedReleaseVersion: activated.releaseVersion }));
  assert.deepEqual(
    bindMain.snapshot.records.map((ref) => ({ knowledgeId: ref.knowledgeId, revision: ref.revision })),
    [{ knowledgeId: activated.knowledgeId, revision: activated.revision }],
    '主进程绑定读取同修订',
  );
  const gotMain = mainService.getBinding(dispatcher(), { bindId: bindMain.bindId });
  assert.equal(gotMain.snapshot.snapshotDigest, bindMain.snapshot.snapshotDigest, '主进程 getBinding 同快照');
  const gotB = mainService.getBinding(dispatcher(), { bindId: bindB.bindId });
  assert.equal(gotB.snapshot.snapshotDigest, bindB.snapshotDigest, '跨进程读到的 B 绑定同快照（同修订）');
  const hits = mainService.search(CTX(), { states: ['ACTIVE'] });
  assert.equal(hits.total, 1, '主进程 ACTIVE 检索命中');
  assert.equal(hits.items[0].revision, activated.revision, '主进程检索命中同修订');
});

test('③ C 视角重连：close 后重建连接，激活修订与在途绑定仍在', (t) => {
  if (!PG_READY) {
    t.skip(SKIP_REASON);
    return;
  }
  mainService.close();
  mainService = new KnowledgeService(createKnowledgeAuthorityStore({ connectionString: CONNECTION }), {});
  const record = mainService.get(CTX(), activated.knowledgeId, activated.revision);
  assert.equal(record.state, 'ACTIVE', '重连后激活修订仍 ACTIVE');
  const gotB = mainService.getBinding(dispatcher(), { bindId: bindB.bindId });
  assert.equal(gotB.snapshot.snapshotDigest, bindB.snapshotDigest, '重连后在途绑定快照仍在（原字节）');
  const hits = mainService.search(CTX(), { states: ['ACTIVE'] });
  assert.equal(hits.total, 1, '重连后检索仍命中');
});

test('④ withdrawRelease：新绑定被拒（BIND_STALE）/不可用（EMPTY_PINNED），在途快照不改写', (t) => {
  if (!PG_READY) {
    t.skip(SKIP_REASON);
    return;
  }
  const withdrawal = mainService.withdrawRelease(manager(), activated.releaseId, '合成退化：跨进程撤回', 'SAFETY');
  assert.equal(withdrawal.entries.length, 1, '撤回返回影响条目');
  assert.equal(withdrawal.code, 'SAFETY');
  assert.throws(
    () => mainService.bindKnowledge(dispatcher(), bindInput({ idempotencyKey: 'run-post', expectedReleaseVersion: activated.releaseVersion + 1 })),
    /KNOWLEDGE_BIND_STALE/,
    '撤回后期待新发布版本的新绑定被拒（KNOWLEDGE_BIND_STALE）',
  );
  const bindAfter = mainService.bindKnowledge(dispatcher(), bindInput({ idempotencyKey: 'run-post-empty' }));
  assert.deepEqual(bindAfter.snapshot.records, [], '撤回后不带期望版本的新绑定不含撤回条目');
  assert.equal(bindAfter.policy.mode, 'EMPTY_PINNED', '撤回后新绑定如实 EMPTY_PINNED');
  // 在途已取快照（optionalSnapshot 语义）不受影响：B 进程撤回前取的绑定不被改写。
  const keptB = mainService.getBinding(dispatcher(), { bindId: bindB.bindId });
  assert.equal(keptB.snapshot.snapshotDigest, bindB.snapshotDigest, '在途绑定快照不被撤回改写');
  assert.deepEqual(keptB.snapshot.records.map((ref) => ref.revision), [activated.revision], '在途绑定仍指原修订');
  const revalidated = mainService.revalidateBinding(dispatcher(), { bindId: bindB.bindId, bindDigest: bindB.bindDigest });
  assert.equal(revalidated.valid, false, '在途绑定复核如实报告失效');
  assert.equal(revalidated.reason, 'WITHDRAWN_ENTRIES');
});

test('⑤ 跨组织隔离：另一 orgId 检索不可见、他人绑定 404 掩蔽、新绑定空集合', (t) => {
  if (!PG_READY) {
    t.skip(SKIP_REASON);
    return;
  }
  const otherHits = mainService.search(CTX_OTHER(), { states: ['ACTIVE'] });
  assert.equal(otherHits.total, 0, '另一 orgId 检索不可见');
  assert.throws(
    () => mainService.getBinding(dispatcherOther(), { bindId: bindB.bindId }),
    /KNOWLEDGE_BIND_NOT_FOUND/,
    '另一 orgId 读 acme 绑定按 404 掩蔽',
  );
  const bindOther = mainService.bindKnowledge(dispatcherOther(), bindInput({ idempotencyKey: 'run-other' }));
  assert.deepEqual(bindOther.snapshot.records, [], '另一 orgId 新绑定无 acme 内容');
  assert.equal(bindOther.release, undefined, '另一 orgId 无发布指针');
});

