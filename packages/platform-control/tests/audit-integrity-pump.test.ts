/** OPS-02 审计链完整性增量校验（只读 worker + 检查点）用例：增量/全量/同步等价、空表、链断裂、
 *  并发写缺口边界、worker 重建恢复、检查点接线与 ?full=1 异步全量、DDL 幂等、大表缺检查点 fail-closed。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { ensureAuditIntegritySchema } from '../src/schema-tables.js';
import { GENESIS_HEAD, auditIntegrityOf } from '../src/autonomy/audit-integrity.js';
import {
  readAuditIntegrity,
  readAuditIntegrityCheckpoint,
} from '../src/autonomy/audit-integrity-checkpoint.js';
import {
  createAuditIntegrityPump,
  type AuditIntegrityAdvanceOutcome,
  type AuditIntegrityPump,
} from '../src/autonomy/audit-integrity-pump.js';
import { createAuditWiring } from '../src/wiring/audit-wiring.js';

const operator: Principal = { actorId: 'session:audit-integrity-pump', kind: 'operator' };
const GENESIS = '0'.repeat(64);

/** 临时库夹具：PlatformStore 建表 + 幂等检查点表 DDL；用例结束关连接删目录。 */
const fixture = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-audit-pump-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  ensureAuditIntegritySchema(store.db);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, db: store.db };
};

/** 指定序号追加一条审计行（并发缺口/断裂用例用显式序号）。 */
const appendAt = (db: PgConnection, sequence: number): void => {
  db.prepare('INSERT INTO audit_events(sequence,actor,action,target,details,created_at) VALUES(?,?,?,?,?,?)')
    .run(sequence, 'clinical.dm', 'PROJECT_CREATED', `project-${sequence}`, JSON.stringify({ sequence }), '2026-12-10T00:00:00.000Z');
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (condition: () => boolean, timeoutMs = 8000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(25);
  }
};

const pumpOf = (t: TestContext, db: PgConnection, batchSize: number): AuditIntegrityPump => {
  const pump = createAuditIntegrityPump({ connectionString: db.connectionUrl, batchSize });
  t.after(() => pump.close());
  return pump;
};

test('增量分批校验与全量/同步实现口径一致（空表起步、追加续算、DDL 幂等）', async (t) => {
  const { db } = fixture(t);
  const pump = pumpOf(t, db, 2);

  const empty = await pump.advance();
  assert.equal(empty.skipped, false);
  assert.equal(empty.count, 0);
  assert.equal(empty.headDigest, GENESIS_HEAD);
  assert.equal(empty.chainConsistent, true);
  assert.equal(empty.complete, true);

  for (let sequence = 1; sequence <= 5; sequence += 1) appendAt(db, sequence);
  const first = await pump.advance();
  assert.equal(first.skipped, false);
  assert.equal(first.count, 5);
  assert.equal(first.advancedRows, 5);
  assert.equal(first.complete, true);
  const expectedFive = auditIntegrityOf(db);
  assert.equal(first.headDigest, expectedFive.headDigest);
  const readFive = readAuditIntegrity(db);
  assert.deepEqual(
    { ...readFive, asOf: null },
    { ...expectedFive, verifiedThroughSequence: 5, asOf: null, pending: false },
  );
  assert.equal(readFive.asOf, readAuditIntegrityCheckpoint(db)?.verifiedAt);

  // 续算：只校验新增行，链头承接检查点。
  appendAt(db, 6);
  const second = await pump.advance();
  assert.equal(second.count, 6);
  assert.equal(second.advancedRows, 1);
  const expectedSix = auditIntegrityOf(db);
  assert.equal(second.headDigest, expectedSix.headDigest);
  const readSix = readAuditIntegrity(db);
  assert.deepEqual(
    { ...readSix, asOf: null },
    { ...expectedSix, verifiedThroughSequence: 6, asOf: null, pending: false },
  );
  assert.equal(readSix.asOf, readAuditIntegrityCheckpoint(db)?.verifiedAt);

  // 全量重算结果与增量一致。
  const full = await pump.full();
  assert.equal(full.skipped, false);
  assert.equal(full.count, 6);
  assert.equal(full.headDigest, expectedSix.headDigest);
  assert.equal(full.chainConsistent, true);
  assert.deepEqual(full.breaks, []);

  // DDL 幂等：重复建表/建索引不报错、不清检查点。
  ensureAuditIntegritySchema(db);
  ensureAuditIntegritySchema(db);
  const checkpoint = readAuditIntegrityCheckpoint(db);
  assert.equal(checkpoint?.count, 6);
  assert.equal(checkpoint?.mode, 'full');
});

// C-12：序号跳号（并发回滚留下的 IDENTITY 永久空洞）可解释且不断链——全量只记 gaps，
// 检查点 chain_consistent 保持 true、first_broken_* 不落，结论不再长期误报断链。
test('序号空洞：全量只记 gaps 不断链，检查点 chain_consistent=true 且不落断点', async (t) => {
  const { db } = fixture(t);
  appendAt(db, 1);
  appendAt(db, 2);
  appendAt(db, 4);
  const pump = pumpOf(t, db, 2);

  const full = await pump.full();
  assert.equal(full.skipped, false);
  assert.equal(full.count, 3);
  assert.equal(full.chainConsistent, true, '跳号不算断链');
  assert.deepEqual(full.breaks, []);
  assert.deepEqual(full.gaps, [{ expectedSequence: 3, foundSequence: 4 }]);
  const checkpoint = readAuditIntegrityCheckpoint(db);
  assert.equal(checkpoint?.chainConsistent, true);
  assert.equal(checkpoint?.firstBrokenSequence, undefined);
  assert.equal(checkpoint?.firstBrokenReason, undefined);
  const conclusion = readAuditIntegrity(db);
  assert.equal(conclusion.chainConsistent, true);
  assert.deepEqual(conclusion.breaks, []);
  assert.equal(conclusion.count, 3);
  assert.equal(conclusion.verifiedThroughSequence, 4);
  assert.equal(conclusion.pending, false, '全量已覆盖全部行，pending 为 false');
  assert.equal(conclusion.asOf, checkpoint?.verifiedAt);
  assert.equal(conclusion.headDigest, full.headDigest, '链头与全量重算一致（空洞吸收后续算）');
});

// C-12：增量遇到序号缺口（并发事务已分配序号未提交，回滚后成永久空洞）不再卡死——
// 吸收空洞续算并记入 gaps；事后回填的低位行由全量重算覆盖（增量只向 >lastSequence 前进）。
test('并发写边界：增量吸收序号空洞续算不卡死，回填低位行由全量覆盖', async (t) => {
  const { db } = fixture(t);
  appendAt(db, 1);
  appendAt(db, 2);
  appendAt(db, 4); // 3 尚未提交（序号已分配未提交的并发场景模拟）
  const pump = pumpOf(t, db, 2);

  const advanced = await pump.advance();
  assert.equal(advanced.skipped, false);
  assert.equal(advanced.complete, true, '可解释空洞不再令增量停住');
  assert.equal(advanced.count, 3);
  assert.deepEqual(advanced.gaps, [{ expectedSequence: 3, foundSequence: 4 }]);
  const expectedHeadOf = auditIntegrityOf(db);
  assert.equal(advanced.headDigest, expectedHeadOf.headDigest, '链头承接空洞后链节');
  assert.equal(advanced.chainConsistent, true);
  const atGap = readAuditIntegrityCheckpoint(db);
  assert.equal(atGap?.lastSequence, 4);
  assert.equal(atGap?.chainConsistent, true, '缺口不是断链，不得写入 false');

  // 序号 3 事后才提交（回填在检查点之下）：增量只向 >4 前进，如实不再推进；
  // 全量重算从创世扫全表把它纳入链头。
  appendAt(db, 3);
  const resumed = await pump.advance();
  assert.equal(resumed.skipped, false);
  assert.equal(resumed.complete, true);
  assert.equal(resumed.advancedRows, 0, '检查点之下的回填行不在增量窗口内');
  const full = await pump.full();
  assert.equal(full.skipped, false);
  assert.equal(full.count, 4);
  assert.deepEqual(full.breaks, []);
  assert.deepEqual(full.gaps, [], '回填后序号连续，全量无空洞');
  const expected = auditIntegrityOf(db);
  assert.equal(full.headDigest, expected.headDigest);
  assert.equal(expected.chainConsistent, true);
});

test('worker 重建恢复：强杀 worker 后重建并从持久化检查点续算', async (t) => {
  const { db } = fixture(t);
  for (let sequence = 1; sequence <= 5; sequence += 1) appendAt(db, sequence);
  const pump = pumpOf(t, db, 2);
  const first = await pump.advance();
  assert.equal(first.count, 5);

  pump.killWorkerForTest();
  appendAt(db, 6);
  let resumed: AuditIntegrityAdvanceOutcome | undefined;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = await pump.advance();
    if (result.skipped !== true) {
      resumed = result;
      break;
    }
    await sleep(50); // 旧连接关闭释放咨询锁的窗口
  }
  assert.ok(resumed, '重建后的 worker 应完成续算');
  assert.equal(resumed.complete, true);
  assert.equal(resumed.count, 6);
  assert.equal(resumed.advancedRows, 1, '只续算持久化检查点之后的新增行');
  const expected = auditIntegrityOf(db);
  assert.equal(resumed.headDigest, expected.headDigest);
  assert.equal(readAuditIntegrityCheckpoint(db)?.lastSequence, 6);
});

test('接线：缺省读检查点/小表同步首验，?full=1 异步全量重算且响应形状不变', async (t) => {
  const { db } = fixture(t);
  appendAt(db, 1);
  appendAt(db, 2);
  appendAt(db, 3);
  const pump = pumpOf(t, db, 2);
  const policy = new LocalOperatorPolicy();
  const wiring = createAuditWiring({
    db,
    authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
    now: () => '2026-12-10T00:00:00.000Z',
    integrityPump: pump,
  });
  const params = new URLSearchParams();
  const first = await wiring.handle('GET', ['api', 'audit', 'integrity'], params, operator);
  assert.equal(first?.status, 200);
  const firstBody = first?.body as Record<string, unknown>;
  const integrityKeys = [
    'anchorConfirmed', 'asOf', 'continuous', 'entries', 'firstBrokenSequence', 'headDigest', 'pending', 'verifiedThroughSequence',
  ];
  assert.deepEqual(Object.keys(firstBody).sort(), integrityKeys);
  assert.equal(firstBody.entries, 3);
  assert.equal(firstBody.continuous, true);
  assert.equal(firstBody.headDigest, auditIntegrityOf(db).headDigest);
  assert.equal(firstBody.verifiedThroughSequence, 3);
  assert.equal(firstBody.asOf, '2026-12-10T00:00:00.000Z');
  assert.equal(firstBody.pending, false);
  assert.equal(readAuditIntegrityCheckpoint(db), undefined, '小表同步首验不在 GET 写检查点');

  const fullParams = new URL('http://127.0.0.1/api/audit/integrity?full=1').searchParams;
  const triggered = await wiring.handle('GET', ['api', 'audit', 'integrity'], fullParams, operator);
  assert.equal(triggered?.status, 200);
  assert.deepEqual(Object.keys(triggered?.body as Record<string, unknown>).sort(), integrityKeys);
  await waitFor(() => readAuditIntegrityCheckpoint(db) !== undefined);
  const checkpoint = readAuditIntegrityCheckpoint(db);
  assert.equal(checkpoint?.mode, 'full');
  assert.equal(checkpoint?.count, 3);
  assert.equal(checkpoint?.headDigest, auditIntegrityOf(db).headDigest);

  const after = await wiring.handle('GET', ['api', 'audit', 'integrity'], params, operator);
  const afterBody = after?.body as Record<string, unknown>;
  assert.equal(afterBody.entries, 3);
  assert.equal(afterBody.continuous, true);
  assert.equal(afterBody.verifiedThroughSequence, 3);
  assert.equal(afterBody.asOf, checkpoint?.verifiedAt);
  assert.equal(afterBody.pending, false);
});

test('检查点落后：未验证尾部 pending=true 且 continuous=false，增量追赶后 pending=false', async (t) => {
  const { db } = fixture(t);
  for (let sequence = 1; sequence <= 3; sequence += 1) appendAt(db, sequence);
  const pump = pumpOf(t, db, 2);
  const advanced = await pump.advance();
  assert.equal(advanced.count, 3);
  const checkpoint = readAuditIntegrityCheckpoint(db);
  assert.equal(checkpoint?.lastSequence, 3);

  // 追加新行但 worker 未推进：检查点落后 → pending=true，chainConsistent fail-closed 为 false。
  appendAt(db, 4);
  const lagging = readAuditIntegrity(db);
  assert.equal(lagging.pending, true);
  assert.equal(lagging.chainConsistent, false);
  assert.equal(lagging.verifiedThroughSequence, 3);
  assert.equal(lagging.count, 3);
  assert.equal(lagging.headDigest, checkpoint?.headDigest);
  assert.equal(lagging.asOf, checkpoint?.verifiedAt);

  const policy = new LocalOperatorPolicy();
  const wiring = createAuditWiring({
    db,
    authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
    now: () => '2026-12-10T00:00:00.000Z',
    integrityPump: pump,
  });
  const params = new URL('http://127.0.0.1/api/audit/integrity').searchParams;
  const laggingResponse = await wiring.handle('GET', ['api', 'audit', 'integrity'], params, operator);
  assert.equal(laggingResponse?.status, 200);
  const laggingBody = laggingResponse?.body as Record<string, unknown>;
  assert.equal(laggingBody.pending, true);
  assert.equal(laggingBody.continuous, false, 'pending=true 时接口 continuous 必须 fail-closed 为 false');
  assert.equal(laggingBody.verifiedThroughSequence, 3);
  assert.equal(laggingBody.entries, 3);
  await waitFor(() => (readAuditIntegrityCheckpoint(db)?.lastSequence ?? 0) === 4);
  const caught = await wiring.handle('GET', ['api', 'audit', 'integrity'], params, operator);
  assert.equal(caught?.status, 200);
  const caughtBody = caught?.body as Record<string, unknown>;
  assert.equal(caughtBody.pending, false);
  assert.equal(caughtBody.continuous, true);
  assert.equal(caughtBody.verifiedThroughSequence, 4);
  assert.equal(caughtBody.entries, 4);
  assert.equal(caughtBody.headDigest, auditIntegrityOf(db).headDigest);
});

test('大表缺检查点：fail-closed 返回未验证结论，不在请求线程全表重算也不谎报连续', async (t) => {
  const { db } = fixture(t);
  appendAt(db, 1);
  appendAt(db, 2);
  appendAt(db, 3);
  const previous = process.env.AUDIT_INTEGRITY_SYNC_MAX_ROWS;
  process.env.AUDIT_INTEGRITY_SYNC_MAX_ROWS = '2';
  try {
    const conclusion = readAuditIntegrity(db);
    assert.equal(conclusion.chainConsistent, false);
    assert.equal(conclusion.count, 0);
    assert.equal(conclusion.headDigest, GENESIS);
    assert.equal(conclusion.pending, true, '大表缺检查点：未验证尾部存在，pending 必须为 true');
    assert.equal(conclusion.verifiedThroughSequence, 0);
    assert.equal(conclusion.asOf, null);
    assert.equal(readAuditIntegrityCheckpoint(db), undefined);
  } finally {
    if (previous === undefined) delete process.env.AUDIT_INTEGRITY_SYNC_MAX_ROWS;
    else process.env.AUDIT_INTEGRITY_SYNC_MAX_ROWS = previous;
  }
});


test('受限连接合规：deploymentOrgId 下 worker 复刻 bindControlSession 核验，不合格会话 fail-closed', async (t) => {
  const { db } = fixture(t);
  // 补齐 control-session 查询依赖的集群角色与 app schema；当前测试会话仍是超级用户，必须被拒。
  db.exec(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ec_control_writer') THEN
      CREATE ROLE ec_control_writer NOLOGIN NOSUPERUSER NOBYPASSRLS;
    END IF;
  END $$;`);
  db.exec('CREATE SCHEMA IF NOT EXISTS app');
  const pump = createAuditIntegrityPump({ connectionString: db.connectionUrl, deploymentOrgId: 'org-a' });
  t.after(() => pump.close());
  await assert.rejects(
    () => pump.advance(),
    (error: unknown) => (error as { code?: string }).code === 'CONTROL_STORE_RESTRICTED_WRITER_REQUIRED',
  );
  assert.equal(readAuditIntegrityCheckpoint(db), undefined, '不合格会话不得写入检查点');
});
