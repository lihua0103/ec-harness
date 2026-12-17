/** 交接接线层用例：内存库上装真实台账端口与真实服务，经 createHandoffWiring 的 handle 调路由，
 *  覆盖未命中返回 null、新建与按 id 读取的成功路径、动作鉴权失败、以及对 Work 无访问权时按
 *  HANDOFF_NOT_FOUND 拒绝（不泄露存在性）。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { applyExternalHandoffSchema } from '../src/delivery/handoff-schema.js';
import { handoffGet, handoffUpsert, handoffsForWork } from '../src/delivery/handoff-store.js';
import { createHandoffWiring } from '../src/wiring/handoff-wiring.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const principal: Principal = { actorId: 'op-1', kind: 'operator' };
const blocked: Principal = { actorId: 'blocked', kind: 'operator' };
const outsider: Principal = { actorId: 'outsider', kind: 'operator' };
const AT = '2026-01-01T00:00:00.000Z';

/** 错误码断言：控制面 PlatformError 带 code。 */
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 一套内存库 + 真实台账端口 + 接线；now 固定，newId 顺序编号。 */
const openWiring = (t: TestContext) => {
  const db = openFixtureDb(t);
  applyExternalHandoffSchema(db);
  let idSeq = 0;
  const wiring = createHandoffWiring({
    store: {
      handoffUpsert: (row, expectedRevision) => handoffUpsert(db, row, expectedRevision),
      handoffGet: (handoffId) => handoffGet(db, handoffId),
      handoffsForWork: (workId) => handoffsForWork(db, workId),
    },
    newId: () => `handoff-${String(++idSeq)}`,
    now: () => AT,
    authorize: (actor, action) => {
      if (actor.actorId === 'blocked') throw new PlatformError('WORK_NOT_AUTHORIZED', action);
    },
    canAccessWork: (actor, workId) => {
      if (actor.actorId === 'outsider') throw new PlatformError('WORK_NOT_AUTHORIZED', workId);
    },
  });
  return { wiring, db, close: () => closeFixtureDb(db) };
};

test('不是交接路由时返回 null', async (t) => {
  const opened = openWiring(t);
  try {
    const result = await opened.wiring.handle(
      'GET', ['api', 'works'], new URLSearchParams(), async () => undefined, principal,
    );
    assert.equal(result, null);
  } finally {
    opened.close();
  }
});

test('新建交接回 201，按 id 读取回 200 且视图结构正确', async (t) => {
  const opened = openWiring(t);
  try {
    const created = await opened.wiring.handle(
      'POST',
      ['api', 'works', 'work-1', 'handoffs'],
      new URLSearchParams(),
      async () => ({ counterpart: 'vendor-a', artifactDigest: 'sha256:artifact' }),
      principal,
    );
    assert.equal(created?.status, 201);
    const body = created?.body as { handoffId: string; workId: string; counterpart: string; stages: unknown };
    assert.equal(body.handoffId, 'handoff-1');
    assert.equal(body.workId, 'work-1');
    assert.equal(body.counterpart, 'vendor-a');
    assert.equal(typeof body.stages, 'object');

    const got = await opened.wiring.handle(
      'GET', ['api', 'handoffs', 'handoff-1'], new URLSearchParams(), async () => undefined, principal,
    );
    assert.equal(got?.status, 200);
    const view = got?.body as { handoffId: string; workId: string; reconciliation: unknown };
    assert.equal(view.handoffId, 'handoff-1');
    assert.equal(view.workId, 'work-1');
    assert.equal(typeof view.reconciliation, 'object');
  } finally {
    opened.close();
  }
});

test('动作鉴权失败原样抛出，不落库', async (t) => {
  const opened = openWiring(t);
  try {
    await assert.rejects(
      opened.wiring.handle(
        'POST',
        ['api', 'works', 'work-1', 'handoffs'],
        new URLSearchParams(),
        async () => ({ counterpart: 'vendor-a', artifactDigest: 'sha256:artifact' }),
        blocked,
      ),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    assert.deepEqual(handoffsForWork(opened.db, 'work-1'), []);
  } finally {
    opened.close();
  }
});

test('动作鉴权通过但无权访问该 Work：按 HANDOFF_NOT_FOUND 拒绝', async (t) => {
  const opened = openWiring(t);
  try {
    await assert.rejects(
      opened.wiring.handle(
        'GET', ['api', 'works', 'work-1', 'handoffs'], new URLSearchParams(), async () => undefined, outsider,
      ),
      isPlatformError('HANDOFF_NOT_FOUND'),
    );
  } finally {
    opened.close();
  }
});
