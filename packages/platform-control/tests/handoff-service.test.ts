import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { applyExternalHandoffSchema } from '../src/delivery/handoff-schema.js';
import { handoffGet, handoffUpsert, handoffsForWork } from '../src/delivery/handoff-store.js';
import { createHandoffService, type HandoffService } from '../src/delivery/handoff-service.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 内存库起一张 external_handoffs，服务依赖直接接到存储函数上；now 每次调用前进一秒。 */
const openService = (t: TestContext): { service: HandoffService; db: PgConnection; close(): void } => {
  const db = openFixtureDb(t);
  applyExternalHandoffSchema(db);
  let tick = 0;
  const service = createHandoffService({
    upsert: (row, expectedRevision) => handoffUpsert(db, row, expectedRevision),
    get: (handoffId) => handoffGet(db, handoffId),
    forWork: (workId) => handoffsForWork(db, workId),
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  return { service, db, close: () => closeFixtureDb(db) };
};

const init = (handoffId: string, patch: Partial<Parameters<HandoffService['create']>[0]> = {}) => ({
  handoffId,
  workId: 'work-1',
  counterpart: 'hospital-a',
  artifactDigest: 'sha256:artifact',
  at: '2026-01-01T00:00:00.000Z',
  evidenceRef: 'export:batch-1',
  ...patch,
});

test('五个阶段按生成到回流核验的顺序逐段推进', (t) => {
  const opened = openService(t);
  try {
    const created = opened.service.create(init('handoff-1')).record;
    assert.deepEqual(Object.keys(created.stages), ['GENERATED']);
    assert.equal(handoffGet(opened.db, 'handoff-1')?.stage, 'GENERATED');

    opened.service.recordStage('handoff-1', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1' });
    assert.equal(handoffGet(opened.db, 'handoff-1')?.stage, 'SENT');
    opened.service.recordStage('handoff-1', 'RECEIVED', { at: '2026-01-01T00:00:20.000Z', evidenceRef: 'ack:1' });
    opened.service.recordStage('handoff-1', 'COUNTERPARTY_PROCESSED', {
      at: '2026-01-01T00:00:30.000Z', evidenceRef: 'import:1', note: '对方已入库',
    });
    assert.equal(handoffGet(opened.db, 'handoff-1')?.stage, 'COUNTERPARTY_PROCESSED');

    const verification = opened.service.verifyReturn('handoff-1', { artifactDigest: 'sha256:artifact', evidenceRef: 'return:verify-1' });
    assert.deepEqual(verification.verdict, { ok: true });
    assert.deepEqual(Object.keys(verification.record.stages), [
      'GENERATED', 'SENT', 'RECEIVED', 'COUNTERPARTY_PROCESSED', 'RETURN_VERIFIED',
    ]);
    assert.equal(handoffGet(opened.db, 'handoff-1')?.stage, 'RETURN_VERIFIED');
  } finally {
    opened.close();
  }
});

test('跳阶段被拒且台账停在原阶段', (t) => {
  const opened = openService(t);
  try {
    opened.service.create(init('handoff-2'));
    assert.throws(
      () => opened.service.recordStage('handoff-2', 'RECEIVED', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'ack:1' }),
      isPlatformError('HANDOFF_STAGE_OUT_OF_ORDER'),
    );
    assert.throws(
      () => opened.service.recordStage('handoff-2', 'RETURN_VERIFIED', { at: '2026-01-01T00:00:11.000Z', evidenceRef: 'ret:1' }),
      isPlatformError('HANDOFF_STAGE_OUT_OF_ORDER'),
    );
    assert.equal(handoffGet(opened.db, 'handoff-2')?.stage, 'GENERATED');
    assert.throws(
      () => opened.service.recordStage('handoff-missing', 'SENT', { at: '2026-01-01T00:00:12.000Z', evidenceRef: 'mail:1' }),
      isPlatformError('HANDOFF_NOT_FOUND'),
    );
  } finally {
    opened.close();
  }
});

test('回流摘要不一致不推进，摘要一致才得到 RETURN_VERIFIED', (t) => {
  const opened = openService(t);
  try {
    opened.service.create(init('handoff-3'));
    opened.service.recordStage('handoff-3', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1' });
    opened.service.recordStage('handoff-3', 'RECEIVED', { at: '2026-01-01T00:00:20.000Z', evidenceRef: 'ack:1' });
    opened.service.recordStage('handoff-3', 'COUNTERPARTY_PROCESSED', { at: '2026-01-01T00:00:30.000Z', evidenceRef: 'import:1' });

    const mismatch = opened.service.verifyReturn('handoff-3', { artifactDigest: 'sha256:other', evidenceRef: 'return:verify-2' });
    assert.deepEqual(mismatch.verdict, { ok: false, code: 'EXTERNAL_HANDOFF_RETURN_DIGEST_MISMATCH' });
    assert.equal(handoffGet(opened.db, 'handoff-3')?.stage, 'COUNTERPARTY_PROCESSED');

    const verified = opened.service.verifyReturn('handoff-3', { artifactDigest: 'sha256:artifact', evidenceRef: 'return:verify-3' });
    assert.deepEqual(verified.verdict, { ok: true });
    assert.equal(handoffGet(opened.db, 'handoff-3')?.stage, 'RETURN_VERIFIED');
  } finally {
    opened.close();
  }
});

test('按 Work 列出台账，其他 Work 不混入', (t) => {
  const opened = openService(t);
  try {
    // 排序键是业务时刻（GENERATED 的 at），不是录入顺序：后录的更早交接排在前面。
    opened.service.create(init('handoff-b', { counterpart: 'hospital-b', at: '2026-01-02T00:00:00.000Z' }));
    opened.service.create(init('handoff-a', { at: '2026-01-01T00:00:00.000Z' }));
    opened.service.create(init('handoff-c', { workId: 'work-2', at: '2026-01-03T00:00:00.000Z' }));

    const listed = opened.service.listForWork('work-1');
    assert.deepEqual(listed.map((record) => record.handoffId), ['handoff-a', 'handoff-b']);
    assert.deepEqual(listed.map((record) => record.workId), ['work-1', 'work-1']);
    assert.deepEqual(opened.service.listForWork('work-none'), []);
  } finally {
    opened.close();
  }
});

test('重复 create 内容全等时幂等返回已推进的记录，台账不被重置', (t) => {
  const opened = openService(t);
  try {
    opened.service.create(init('handoff-idempotent'));
    opened.service.recordStage('handoff-idempotent', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1' });
    opened.service.recordStage('handoff-idempotent', 'RECEIVED', { at: '2026-01-01T00:00:20.000Z', evidenceRef: 'ack:1' });
    const before = handoffGet(opened.db, 'handoff-idempotent');
    assert.equal(before?.stage, 'RECEIVED');

    const again = opened.service.create(init('handoff-idempotent')).record;
    assert.deepEqual(Object.keys(again.stages), ['GENERATED', 'SENT', 'RECEIVED']);
    const after = handoffGet(opened.db, 'handoff-idempotent');
    assert.equal(after?.stage, 'RECEIVED');
    assert.equal(after?.record, before?.record);
    assert.equal(after?.revision, before?.revision);
  } finally {
    opened.close();
  }
});

test('重复 create 内容不同时抛 HANDOFF_ALREADY_EXISTS 且台账保持原样', (t) => {
  const opened = openService(t);
  try {
    opened.service.create(init('handoff-conflict'));
    opened.service.recordStage('handoff-conflict', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1' });
    const before = handoffGet(opened.db, 'handoff-conflict');

    assert.throws(
      () => opened.service.create(init('handoff-conflict', { counterpart: 'hospital-b' })),
      isPlatformError('HANDOFF_ALREADY_EXISTS'),
    );
    assert.throws(
      () => opened.service.create(init('handoff-conflict', { artifactDigest: 'sha256:other' })),
      isPlatformError('HANDOFF_ALREADY_EXISTS'),
    );
    const after = handoffGet(opened.db, 'handoff-conflict');
    assert.equal(after?.stage, 'SENT');
    assert.equal(after?.counterpart, 'hospital-a');
    assert.equal(after?.record, before?.record);
    assert.equal(after?.revision, before?.revision);
  } finally {
    opened.close();
  }
});

test('两个操作员基于同一版本记录不同证据：后者抛 HANDOFF_REVISION_STALE 且前者证据保留', (t) => {
  const opened = openService(t);
  try {
    opened.service.create(init('handoff-race'));
    // 第二个操作员读到的是任何一方写入之前的同一版本。
    const snapshot = handoffGet(opened.db, 'handoff-race');
    assert.equal(snapshot?.revision, 0);
    opened.service.recordStage('handoff-race', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:first' });

    const behind = createHandoffService({
      upsert: (row, expectedRevision) => handoffUpsert(opened.db, row, expectedRevision),
      get: () => snapshot,
      forWork: () => [],
      now: () => '2026-01-01T00:00:20.000Z',
    });
    assert.throws(
      () => behind.recordStage('handoff-race', 'SENT', { at: '2026-01-01T00:00:20.000Z', evidenceRef: 'mail:second' }),
      isPlatformError('HANDOFF_REVISION_STALE'),
    );

    const stored = handoffGet(opened.db, 'handoff-race');
    assert.equal(stored?.revision, 1);
    const record = JSON.parse(String(stored?.record)) as { stages: Record<string, { evidenceRef: string }> };
    assert.equal(record.stages.SENT.evidenceRef, 'mail:first');
  } finally {
    opened.close();
  }
});

test('换 id 重试同一创建请求：同 Work 同对方同摘要复用已有未完成交接，不新建第二条', (t) => {
  const opened = openService(t);
  try {
    const first = opened.service.create(init('handoff-retry-1'));
    assert.equal(first.reused, false);
    assert.equal(first.record.handoffId, 'handoff-retry-1');
    opened.service.recordStage('handoff-retry-1', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1' });

    const retried = opened.service.create(init('handoff-retry-2'));
    assert.equal(retried.reused, true);
    assert.equal(retried.record.handoffId, 'handoff-retry-1');
    assert.deepEqual(Object.keys(retried.record.stages), ['GENERATED', 'SENT']);
    assert.equal(opened.service.listForWork('work-1').length, 1);

    // 对方系统或摘要不同就是另一条交接，不复用。
    const other = opened.service.create(init('handoff-other', { counterpart: 'hospital-b' }));
    assert.equal(other.reused, false);
    assert.equal(opened.service.listForWork('work-1').length, 2);
  } finally {
    opened.close();
  }
});

test('回流核验的阶段证据记调用方给的 evidenceRef，不再从摘要合成', (t) => {
  const opened = openService(t);
  try {
    opened.service.create(init('handoff-evidence'));
    opened.service.recordStage('handoff-evidence', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1' });
    opened.service.recordStage('handoff-evidence', 'RECEIVED', { at: '2026-01-01T00:00:20.000Z', evidenceRef: 'ack:1' });
    opened.service.recordStage('handoff-evidence', 'COUNTERPARTY_PROCESSED', {
      at: '2026-01-01T00:00:30.000Z', evidenceRef: 'import:1',
    });
    const verified = opened.service.verifyReturn('handoff-evidence', {
      artifactDigest: 'sha256:artifact', evidenceRef: 'return:audit-7',
    });
    assert.deepEqual(verified.verdict, { ok: true });
    assert.equal(verified.record.stages.RETURN_VERIFIED?.evidenceRef, 'return:audit-7');
  } finally {
    opened.close();
  }
});

test('回流核验前必须已记 COUNTERPARTY_PROCESSED：跳步抛 HANDOFF_STAGE_OUT_OF_ORDER 且不落库', (t) => {
  const opened = openService(t);
  try {
    opened.service.create(init('handoff-order'));
    opened.service.recordStage('handoff-order', 'SENT', { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1' });
    opened.service.recordStage('handoff-order', 'RECEIVED', { at: '2026-01-01T00:00:20.000Z', evidenceRef: 'ack:1' });
    const before = handoffGet(opened.db, 'handoff-order');
    assert.throws(
      () => opened.service.verifyReturn('handoff-order', { artifactDigest: 'sha256:artifact', evidenceRef: 'return:1' }),
      isPlatformError('HANDOFF_STAGE_OUT_OF_ORDER'),
    );
    const after = handoffGet(opened.db, 'handoff-order');
    assert.equal(after?.stage, 'RECEIVED');
    assert.equal(after?.revision, before?.revision);
  } finally {
    opened.close();
  }
});

test('存储层：行已存在时漏传 expectedRevision 抛 HANDOFF_REVISION_REQUIRED，新行仍可无版本号插入', (t) => {
  const opened = openService(t);
  try {
    const row = {
      handoffId: 'handoff-store', workId: 'work-1', counterpart: 'hospital-a', artifactDigest: 'sha256:artifact',
      stage: 'GENERATED' as const, record: '{}', revision: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    assert.equal(handoffUpsert(opened.db, row), 0);
    assert.throws(
      () => handoffUpsert(opened.db, { ...row, record: '{\"tampered\":true}' }),
      isPlatformError('HANDOFF_REVISION_REQUIRED'),
    );
    assert.equal(handoffGet(opened.db, 'handoff-store')?.record, '{}');
    assert.equal(handoffUpsert(opened.db, { ...row, record: '{}' }, 0), 1);
  } finally {
    opened.close();
  }
});

test('补录历史交接时 created_at 取 GENERATED 阶段时刻，listForWork 按业务时刻升序', (t) => {
  const opened = openService(t);
  try {
    // 后录的交接业务时刻更早：created_at 若取录入时刻就会排错。
    opened.service.create(init('handoff-late', { counterpart: 'hospital-b', at: '2026-02-01T00:00:00.000Z' }));
    opened.service.create(init('handoff-early', { at: '2026-01-01T00:00:00.000Z' }));

    assert.equal(handoffGet(opened.db, 'handoff-early')?.createdAt, '2026-01-01T00:00:00.000Z');
    assert.equal(handoffGet(opened.db, 'handoff-late')?.createdAt, '2026-02-01T00:00:00.000Z');
    assert.deepEqual(
      opened.service.listForWork('work-1').map((record) => record.handoffId),
      ['handoff-early', 'handoff-late'],
    );
  } finally {
    opened.close();
  }
});

