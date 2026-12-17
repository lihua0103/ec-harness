/** 外部系统交接路由用例：真实交接服务 + 内存库（同 handoff-service.test.ts 的夹具），直接调
 *  handleHandoffRequest，覆盖八条路由各一条成功路径、匹配失败、五阶段链、导入文档四类不符、
 *  阶段乱序、未核验的对账、未授权读写与按 Work 隔离。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { HandoffRecord } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { applyExternalHandoffSchema } from '../src/delivery/handoff-schema.js';
import { handoffGet, handoffUpsert, handoffsForWork } from '../src/delivery/handoff-store.js';
import { createHandoffService } from '../src/delivery/handoff-service.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  HANDOFF_EXPORT_SCHEMA,
  HANDOFF_RECEIPT_SCHEMA,
  handleHandoffRequest,
  matchHandoffRoute,
  type HandoffRouteDeps,
  type HandoffRouteRequest,
  type HandoffRouteResult,
} from '../src/delivery/handoff-routes.js';

const principal: Principal = { actorId: 'op-1', kind: 'operator' };
const blocked: Principal = { actorId: 'blocked', kind: 'operator' };
/** 动作鉴权通过、但对该 Work 无访问权的主体：单条端点必须按不存在处理。 */
const outsider: Principal = { actorId: 'outsider', kind: 'operator' };
const DIGEST = 'sha256:artifact';
const AT = '2026-01-01T00:00:00.000Z';

/** 错误码断言：控制面 PlatformError 带 code。 */
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 一套真实服务 + 内存库 + 路由依赖；now 每次调用前进一秒，newId 顺序编号。 */
const openRig = (t: TestContext) => {
  const db = openFixtureDb(t);
  applyExternalHandoffSchema(db);
  let tick = 0;
  let idSeq = 0;
  const clock = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
  const service = createHandoffService({
    upsert: (row, expectedRevision) => handoffUpsert(db, row, expectedRevision),
    get: (handoffId) => handoffGet(db, handoffId),
    forWork: (workId) => handoffsForWork(db, workId),
    now: clock,
  });
  const deps: HandoffRouteDeps = {
    service,
    get: (handoffId) => {
      const row = handoffGet(db, handoffId);
      return row === undefined ? undefined : (JSON.parse(row.record) as HandoffRecord);
    },
    newId: () => `handoff-${String(++idSeq)}`,
    now: clock,
    authorize: (actor, action) => {
      if (actor.actorId === 'blocked') throw new PlatformError('WORK_NOT_AUTHORIZED', action);
    },
    canAccessWork: (actor, workId) => {
      if (actor.actorId === 'outsider') throw new PlatformError('WORK_NOT_AUTHORIZED', workId);
    },
  };
  return { db, deps, close: () => closeFixtureDb(db) };
};

/** 最小请求描述：路径按 `/` 切段，体直接给对象。 */
const requestOf = (
  method: string,
  path: string,
  body?: unknown,
  actor: Principal = principal,
  query: string = '',
): HandoffRouteRequest => ({
  method,
  segments: path.split('/').filter(Boolean),
  query: new URLSearchParams(query),
  readJsonBody: async () => body,
  principal: actor,
});

/** 调路由并断言命中；未命中直接失败。 */
const call = async (
  deps: HandoffRouteDeps,
  method: string,
  path: string,
  body?: unknown,
  actor: Principal = principal,
): Promise<HandoffRouteResult> => {
  const result = await handleHandoffRequest(deps, requestOf(method, path, body, actor));
  assert.notEqual(result, null);
  return result as HandoffRouteResult;
};

/** 调路由并带 query 串。 */
const callWithQuery = async (
  deps: HandoffRouteDeps,
  method: string,
  path: string,
  query: string,
  actor: Principal = principal,
): Promise<HandoffRouteResult> => {
  const result = await handleHandoffRequest(deps, requestOf(method, path, undefined, actor, query));
  assert.notEqual(result, null);
  return result as HandoffRouteResult;
};

const createBody = (patch: Record<string, unknown> = {}) => ({
  counterpart: 'hospital-a',
  artifactDigest: DIGEST,
  ...patch,
});

const receiptOf = (handoffId: string, stage: string, patch: Record<string, unknown> = {}) => ({
  schema: HANDOFF_RECEIPT_SCHEMA,
  handoffId,
  counterpart: 'hospital-a',
  artifactDigest: DIGEST,
  stage,
  at: AT,
  ...patch,
});

test('matchHandoffRoute：八条路由各按方法与路径命中，形状不符返回 null', (t) => {
  assert.deepEqual(matchHandoffRoute('GET', ['api', 'works', 'work-1', 'handoffs']), {
    op: 'handoff.list', params: { workId: 'work-1' },
  });
  assert.deepEqual(matchHandoffRoute('POST', ['api', 'works', 'work-1', 'handoffs']), {
    op: 'handoff.create', params: { workId: 'work-1' },
  });
  assert.deepEqual(matchHandoffRoute('GET', ['api', 'handoffs', 'h-1']), {
    op: 'handoff.get', params: { handoffId: 'h-1' },
  });
  assert.deepEqual(matchHandoffRoute('POST', ['api', 'handoffs', 'h-1', 'stages']), {
    op: 'handoff.stage.record', params: { handoffId: 'h-1' },
  });
  assert.deepEqual(matchHandoffRoute('POST', ['api', 'handoffs', 'h-1', 'return-verification']), {
    op: 'handoff.return.verify', params: { handoffId: 'h-1' },
  });
  assert.deepEqual(matchHandoffRoute('GET', ['api', 'handoffs', 'h-1', 'reconciliation']), {
    op: 'handoff.reconcile', params: { handoffId: 'h-1' },
  });
  assert.deepEqual(matchHandoffRoute('POST', ['api', 'handoffs', 'h-1', 'export']), {
    op: 'handoff.export', params: { handoffId: 'h-1' },
  });
  assert.deepEqual(matchHandoffRoute('POST', ['api', 'handoffs', 'h-1', 'import']), {
    op: 'handoff.import', params: { handoffId: 'h-1' },
  });

  // 带不带 api 前缀都认；方法与路径形状不符一律不匹配。
  assert.deepEqual(matchHandoffRoute('GET', ['handoffs', 'h-1']), { op: 'handoff.get', params: { handoffId: 'h-1' } });
  assert.equal(matchHandoffRoute('PUT', ['api', 'works', 'work-1', 'handoffs']), null);
  assert.equal(matchHandoffRoute('POST', ['api', 'handoffs', 'h-1']), null);
  assert.equal(matchHandoffRoute('GET', ['api', 'handoffs', 'h-1', 'stages']), null);
  // 导出是写动作，只认 POST：GET 不匹配。
  assert.equal(matchHandoffRoute('GET', ['api', 'handoffs', 'h-1', 'export']), null);
  assert.equal(matchHandoffRoute('GET', ['api', 'works', 'work-1']), null);
  assert.equal(matchHandoffRoute('GET', ['api', 'handoffs']), null);
  assert.equal(matchHandoffRoute('GET', ['api', 'training', 'projects']), null);
});

test('八条路由各一条成功路径：状态码、响应形状与阶段推进', async (t) => {
  const rig = openRig(t);
  try {
    const created = await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    assert.equal(created.status, 201);
    const createdView = created.body as { handoffId: string; workId: string; stages: Record<string, unknown>; reconciliation: unknown };
    assert.equal(createdView.handoffId, 'handoff-1');
    assert.equal(createdView.workId, 'work-1');
    assert.deepEqual(Object.keys(createdView.stages), ['GENERATED']);

    const listed = await call(rig.deps, 'GET', '/api/works/work-1/handoffs');
    assert.equal(listed.status, 200);
    assert.equal((listed.body as { items: unknown[] }).items.length, 1);

    const got = await call(rig.deps, 'GET', '/api/handoffs/handoff-1');
    assert.equal(got.status, 200);
    assert.equal((got.body as { handoffId: string }).handoffId, 'handoff-1');

    // 第二条交接走单阶段路由：SENT 由本方的发送证据留痕。
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody({ counterpart: 'hospital-b' }));
    const staged = await call(rig.deps, 'POST', '/api/handoffs/handoff-2/stages', {
      stage: 'SENT', evidence: { at: AT, evidenceRef: 'mail:1' },
    });
    assert.equal(staged.status, 200);
    assert.deepEqual(Object.keys((staged.body as { stages: Record<string, unknown> }).stages), ['GENERATED', 'SENT']);

    const exported = await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    assert.equal(exported.status, 200);
    const document = exported.body as { schema: string; handoff: HandoffRecord; exportedAt: string };
    assert.equal(document.schema, HANDOFF_EXPORT_SCHEMA);
    assert.equal(document.handoff.handoffId, 'handoff-1');
    assert.equal(typeof document.exportedAt, 'string');
    assert.deepEqual(Object.keys(document.handoff.stages), ['GENERATED', 'SENT']);

    const received = await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED'));
    assert.equal(received.status, 200);
    const processed = await call(
      rig.deps, 'POST', '/api/handoffs/handoff-1/import',
      receiptOf('handoff-1', 'COUNTERPARTY_PROCESSED', { note: '对方已入库' }),
    );
    assert.equal(processed.status, 200);
    assert.equal(
      (processed.body as { stages: Record<string, { note?: string }> }).stages.COUNTERPARTY_PROCESSED.note,
      '对方已入库',
    );

    const verified = await call(
      rig.deps, 'POST', '/api/handoffs/handoff-1/return-verification',
      { artifactDigest: DIGEST, evidenceRef: 'return:receipt-1' },
    );
    assert.equal(verified.status, 200);
    assert.deepEqual((verified.body as { verdict: unknown }).verdict, { ok: true });

    const reconciled = await call(rig.deps, 'GET', '/api/handoffs/handoff-1/reconciliation');
    assert.equal(reconciled.status, 200);
    assert.deepEqual((reconciled.body as { complete: string[] }).complete, ['handoff-1']);
  } finally {
    rig.close();
  }
});

test('五阶段链：create → export → import 两次 → 回流核验 → 对账 complete 且五阶段都有记录', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED'));
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'COUNTERPARTY_PROCESSED'));
    const verified = await call(
      rig.deps, 'POST', '/api/handoffs/handoff-1/return-verification',
      { artifactDigest: DIGEST, evidenceRef: 'return:receipt-1' },
    );
    const record = (verified.body as { record: HandoffRecord }).record;
    assert.deepEqual(Object.keys(record.stages), [
      'GENERATED', 'SENT', 'RECEIVED', 'COUNTERPARTY_PROCESSED', 'RETURN_VERIFIED',
    ]);

    const reconciled = await call(rig.deps, 'GET', '/api/handoffs/handoff-1/reconciliation');
    assert.deepEqual((reconciled.body as { complete: string[] }).complete, ['handoff-1']);
    assert.equal((reconciled.body as { awaitingCounterparty: string[] }).awaitingCounterparty.length, 0);
    assert.equal((reconciled.body as { lostReceipt: string[] }).lostReceipt.length, 0);
    assert.equal(handoffGet(rig.db, 'handoff-1')?.stage, 'RETURN_VERIFIED');
  } finally {
    rig.close();
  }
});

test('导入文档四类不符各自被拒 HANDOFF_IMPORT_INVALID，且阶段没有增加', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    const before = handoffGet(rig.db, 'handoff-1');
    assert.equal(before?.stage, 'SENT');

    const cases: Array<[string, Record<string, unknown>]> = [
      ['schema', receiptOf('handoff-1', 'RECEIVED', { schema: 'dsh.external-handoff-receipt/2' })],
      ['handoffId', receiptOf('handoff-other', 'RECEIVED')],
      ['counterpart', receiptOf('handoff-1', 'RECEIVED', { counterpart: 'hospital-z' })],
      ['artifactDigest', receiptOf('handoff-1', 'RECEIVED', { artifactDigest: 'sha256:other' })],
    ];
    for (const [field, body] of cases) {
      await assert.rejects(
        call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', body),
        isPlatformError('HANDOFF_IMPORT_INVALID'),
        `${field} 不符必须被拒`,
      );
    }

    const after = handoffGet(rig.db, 'handoff-1');
    assert.equal(after?.stage, 'SENT');
    assert.equal(after?.record, before?.record);
    assert.equal(after?.revision, before?.revision);
  } finally {
    rig.close();
  }
});

test('阶段乱序抛服务原有的 HANDOFF_STAGE_OUT_OF_ORDER', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await assert.rejects(
      call(rig.deps, 'POST', '/api/handoffs/handoff-1/stages', { stage: 'RECEIVED', evidence: { at: AT, evidenceRef: 'ack:1' } }),
      isPlatformError('HANDOFF_STAGE_OUT_OF_ORDER'),
    );
    await assert.rejects(
      call(rig.deps, 'POST', '/api/handoffs/handoff-1/stages', { stage: 'RETURN_VERIFIED', evidence: { at: AT, evidenceRef: 'ret:1' } }),
      isPlatformError('HANDOFF_STAGE_OUT_OF_ORDER'),
    );
    assert.equal(handoffGet(rig.db, 'handoff-1')?.stage, 'GENERATED');
  } finally {
    rig.close();
  }
});

test('没做回流核验时对账 awaitingCounterparty 为真，记录里没有 RETURN_VERIFIED', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    const reconciled = await call(rig.deps, 'GET', '/api/handoffs/handoff-1/reconciliation');
    assert.deepEqual((reconciled.body as { awaitingCounterparty: string[] }).awaitingCounterparty, ['handoff-1']);
    assert.equal((reconciled.body as { complete: string[] }).complete.length, 0);

    const got = await call(rig.deps, 'GET', '/api/handoffs/handoff-1');
    const view = got.body as { stages: Record<string, unknown>; reconciliation: { complete: string[] } };
    assert.equal('RETURN_VERIFIED' in view.stages, false);
    assert.equal(view.reconciliation.complete.length, 0);
  } finally {
    rig.close();
  }
});

test('未授权读与未授权写各被拒，且台账不因拒绝而变化', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await assert.rejects(
      call(rig.deps, 'GET', '/api/works/work-1/handoffs', undefined, blocked),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    await assert.rejects(
      call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody({ counterpart: 'hospital-b' }), blocked),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    assert.equal(handoffsForWork(rig.db, 'work-1').length, 1);
  } finally {
    rig.close();
  }
});

test('listForWork 只列该 Work 的交接', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await call(rig.deps, 'POST', '/api/works/work-2/handoffs', createBody({ counterpart: 'hospital-b' }));
    const one = await call(rig.deps, 'GET', '/api/works/work-1/handoffs');
    const two = await call(rig.deps, 'GET', '/api/works/work-2/handoffs');
    assert.deepEqual(
      (one.body as { items: Array<{ workId: string }> }).items.map((item) => item.workId),
      ['work-1'],
    );
    assert.deepEqual(
      (two.body as { items: Array<{ workId: string }> }).items.map((item) => item.workId),
      ['work-2'],
    );
    const none = await call(rig.deps, 'GET', '/api/works/work-none/handoffs');
    assert.equal((none.body as { items: unknown[] }).items.length, 0);
  } finally {
    rig.close();
  }
});

test('六条单条端点与两条 Work 端点：动作无权时被拒，且台账不变化', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    const before = handoffGet(rig.db, 'handoff-1');
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', '/api/works/work-1/handoffs'],
      ['POST', '/api/works/work-1/handoffs', createBody({ counterpart: 'hospital-b' })],
      ['GET', '/api/handoffs/handoff-1'],
      ['POST', '/api/handoffs/handoff-1/stages', { stage: 'SENT', evidence: { at: AT, evidenceRef: 'mail:1' } }],
      ['POST', '/api/handoffs/handoff-1/return-verification', { artifactDigest: DIGEST, evidenceRef: 'ret:1' }],
      ['GET', '/api/handoffs/handoff-1/reconciliation'],
      ['POST', '/api/handoffs/handoff-1/export'],
      ['POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED')],
    ];
    for (const [method, path, body] of attempts) {
      await assert.rejects(
        call(rig.deps, method, path, body, blocked),
        isPlatformError('WORK_NOT_AUTHORIZED'),
        `${method} ${path} 未授权必须被拒`,
      );
    }
    const after = handoffGet(rig.db, 'handoff-1');
    assert.equal(after?.revision, before?.revision);
    assert.equal(after?.stage, 'GENERATED');
  } finally {
    rig.close();
  }
});

test('动作鉴权过了但无权访问该 Work：列表与六条单条端点一律 HANDOFF_NOT_FOUND，不泄露存在性', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await assert.rejects(
      call(rig.deps, 'GET', '/api/works/work-1/handoffs', undefined, outsider),
      isPlatformError('HANDOFF_NOT_FOUND'),
    );
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', '/api/handoffs/handoff-1'],
      ['POST', '/api/handoffs/handoff-1/stages', { stage: 'SENT', evidence: { at: AT, evidenceRef: 'mail:1' } }],
      ['POST', '/api/handoffs/handoff-1/return-verification', { artifactDigest: DIGEST, evidenceRef: 'ret:1' }],
      ['GET', '/api/handoffs/handoff-1/reconciliation'],
      ['POST', '/api/handoffs/handoff-1/export'],
      ['POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED')],
    ];
    for (const [method, path, body] of attempts) {
      await assert.rejects(
        call(rig.deps, method, path, body, outsider),
        isPlatformError('HANDOFF_NOT_FOUND'),
        `${method} ${path} 跨 Work 访问必须按不存在处理`,
      );
    }
    assert.equal(handoffGet(rig.db, 'handoff-1')?.stage, 'GENERATED');
  } finally {
    rig.close();
  }
});

test('回流核验：evidenceRef 缺失、纯空白、超长或非文本都按入参非法拒绝，阶段停在原处', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED'));
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'COUNTERPARTY_PROCESSED'));
    const before = handoffGet(rig.db, 'handoff-1');

    for (const body of [
      { artifactDigest: DIGEST },
      { artifactDigest: DIGEST, evidenceRef: '   ' },
      { artifactDigest: DIGEST, evidenceRef: 'x'.repeat(501) },
      { artifactDigest: DIGEST, evidenceRef: 42 },
    ]) {
      await assert.rejects(
        call(rig.deps, 'POST', '/api/handoffs/handoff-1/return-verification', body),
        isPlatformError('HANDOFF_INPUT_INVALID'),
      );
    }
    const after = handoffGet(rig.db, 'handoff-1');
    assert.equal(after?.stage, 'COUNTERPARTY_PROCESSED');
    assert.equal(after?.record, before?.record);
    assert.equal(after?.revision, before?.revision);
  } finally {
    rig.close();
  }
});

test('回流核验：阶段证据记调用方给的 evidenceRef；未记 COUNTERPARTY_PROCESSED 时按乱序拒绝', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED'));
    await assert.rejects(
      call(rig.deps, 'POST', '/api/handoffs/handoff-1/return-verification', { artifactDigest: DIGEST, evidenceRef: 'ret:1' }),
      isPlatformError('HANDOFF_STAGE_OUT_OF_ORDER'),
    );
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'COUNTERPARTY_PROCESSED'));
    const verified = await call(
      rig.deps, 'POST', '/api/handoffs/handoff-1/return-verification',
      { artifactDigest: DIGEST, evidenceRef: 'return:audit-2026-01' },
    );
    const record = (verified.body as { record: HandoffRecord }).record;
    assert.equal(record.stages.RETURN_VERIFIED?.evidenceRef, 'return:audit-2026-01');
    assert.equal(record.stages.RETURN_VERIFIED?.evidenceRef.includes(DIGEST), false);
  } finally {
    rig.close();
  }
});

test('重复 create 同 Work 同对方同摘要：复用已有交接回 200 且带 reused，不新建第二条', async (t) => {
  const rig = openRig(t);
  try {
    const first = await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    assert.equal(first.status, 201);
    assert.equal((first.body as { reused?: boolean }).reused, undefined);

    const again = await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    assert.equal(again.status, 200);
    assert.equal((again.body as { reused?: boolean }).reused, true);
    assert.equal((again.body as { handoffId: string }).handoffId, 'handoff-1');
    assert.equal(handoffsForWork(rig.db, 'work-1').length, 1);

    // 已到 RETURN_VERIFIED 的交接不再复用：同一份事实重新交接时新建一条。
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED'));
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'COUNTERPARTY_PROCESSED'));
    await call(
      rig.deps, 'POST', '/api/handoffs/handoff-1/return-verification',
      { artifactDigest: DIGEST, evidenceRef: 'ret:1' },
    );
    const fresh = await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    assert.equal(fresh.status, 201);
    assert.equal(handoffsForWork(rig.db, 'work-1').length, 2);
  } finally {
    rig.close();
  }
});

test('导入回执：阶段时刻取回执里的 at，同一份回执重投幂等', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    const receiptAt = '2026-03-04T05:06:07.000Z';
    const first = await call(
      rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED', { at: receiptAt }),
    );
    assert.equal((first.body as { stages: Record<string, { at: string }> }).stages.RECEIVED.at, receiptAt);
    const stored = handoffGet(rig.db, 'handoff-1');

    // 同一份回执再投一次：不报错、不新增留痕、版本不动。
    const second = await call(
      rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'RECEIVED', { at: receiptAt }),
    );
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, first.body);
    const afterRetry = handoffGet(rig.db, 'handoff-1');
    assert.equal(afterRetry?.revision, stored?.revision);
    assert.equal(afterRetry?.record, stored?.record);

    // 缺 at 或格式非法都要被拒，且不写阶段。
    for (const patch of [{ at: undefined }, { at: '' }, { at: '2026-03-04 05:06:07' }]) {
      await assert.rejects(
        call(rig.deps, 'POST', '/api/handoffs/handoff-1/import', receiptOf('handoff-1', 'COUNTERPARTY_PROCESSED', patch)),
        isPlatformError('HANDOFF_INPUT_INVALID'),
      );
    }
    assert.equal(handoffGet(rig.db, 'handoff-1')?.stage, 'RECEIVED');
  } finally {
    rig.close();
  }
});

test('单阶段端点：stage 不是五个阶段名之一按入参非法拒绝，不落到顺序错误', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    for (const stage of ['SENTIMENT', 'generated', '', null, 3]) {
      await assert.rejects(
        call(rig.deps, 'POST', '/api/handoffs/handoff-1/stages', { stage, evidence: { at: AT, evidenceRef: 'mail:1' } }),
        isPlatformError('HANDOFF_INPUT_INVALID'),
        `stage=${String(stage)} 必须按入参非法拒绝`,
      );
    }
    assert.equal(handoffGet(rig.db, 'handoff-1')?.stage, 'GENERATED');
  } finally {
    rig.close();
  }
});

test('Work 下的列表支持 limit/offset 并回 { items, total }，非法分页按入参非法拒绝', async (t) => {
  const rig = openRig(t);
  try {
    for (const counterpart of ['hospital-a', 'hospital-b', 'hospital-c']) {
      await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody({ counterpart }));
    }
    const all = await call(rig.deps, 'GET', '/api/works/work-1/handoffs');
    assert.equal((all.body as { total: number }).total, 3);
    assert.equal((all.body as { items: unknown[] }).items.length, 3);

    const paged = await callWithQuery(rig.deps, 'GET', '/api/works/work-1/handoffs', 'limit=1&offset=1');
    assert.equal((paged.body as { total: number }).total, 3);
    assert.deepEqual(
      (paged.body as { items: Array<{ counterpart: string }> }).items.map((item) => item.counterpart),
      ['hospital-b'],
    );

    const capped = await callWithQuery(rig.deps, 'GET', '/api/works/work-1/handoffs', 'limit=200');
    assert.equal((capped.body as { items: unknown[] }).items.length, 3);

    for (const query of ['limit=0', 'limit=201', 'offset=-1', 'limit=abc', 'limit=1.5']) {
      await assert.rejects(
        callWithQuery(rig.deps, 'GET', '/api/works/work-1/handoffs', query),
        isPlatformError('HANDOFF_INPUT_INVALID'),
        `${query} 必须按入参非法拒绝`,
      );
    }
  } finally {
    rig.close();
  }
});

test('并发导出：导出途中 SENT 已被另一次导出留痕时重读记录照常返回文档，不报错也不重复推进', async (t) => {
  const rig = openRig(t);
  try {
    await call(rig.deps, 'POST', '/api/works/work-1/handoffs', createBody());
    // 后到者读到的是第一次导出之前的快照（还没有 SENT）。
    const snapshot = JSON.parse(String(handoffGet(rig.db, 'handoff-1')?.record)) as HandoffRecord;
    // 先到者已经留了 SENT，证据时刻与后到者将用的不同。
    const firstExport = await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    const firstSentAt = (firstExport.body as { handoff: HandoffRecord }).handoff.stages.SENT?.at;
    const stored = handoffGet(rig.db, 'handoff-1');

    const realGet = rig.deps.get;
    let reads = 0;
    rig.deps.get = (handoffId) => (++reads === 1 ? snapshot : realGet(handoffId));

    const second = await call(rig.deps, 'POST', '/api/handoffs/handoff-1/export');
    assert.equal(second.status, 200);
    const document = second.body as { schema: string; handoff: HandoffRecord; exportedAt: string };
    assert.equal(document.schema, HANDOFF_EXPORT_SCHEMA);
    assert.equal(document.handoff.stages.SENT?.at, firstSentAt);
    const after = handoffGet(rig.db, 'handoff-1');
    assert.equal(after?.revision, stored?.revision);
    assert.equal(after?.record, stored?.record);
  } finally {
    rig.close();
  }
});
