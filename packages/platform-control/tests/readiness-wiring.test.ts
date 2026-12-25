/** 就绪接线层用例：内存库上装真实就绪服务，经 createReadinessWiring 的 handle 调路由，覆盖
 *  未命中返回 null、条件登记与读取的成功路径、动作鉴权失败、以及 workGet 取不到 Work 时按
 *  READY_WORK_NOT_FOUND 拒绝。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { createReadinessWiring, fromWorkGet } from '../src/wiring/readiness-wiring.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const principal: Principal = { actorId: 'op-delivery', kind: 'operator' };
const blocked: Principal = { actorId: 'blocked', kind: 'operator' };
const AT = '2026-01-01T00:00:00.000Z';

/** 错误码断言：控制面 PlatformError 带 code。 */
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 一套内存库 + 两个合成 Work + 接线；workGet 给 { appId, projectId }（QA-01 口径）。 */
const openWiring = (t: TestContext) => {
  const db = openFixtureDb(t);
  const works = new Map([['work-1', 'app-1'], ['work-2', 'app-2']]);
  const wiring = createReadinessWiring({
    db,
    workGet: (workId) => {
      const appId = works.get(workId);
      // Work 行带项目归属（QA-01 口径）；接线 fromWorkGet 保留 { appId, projectId }。
      return appId === undefined ? undefined : { appId, projectId: 'PRJ-WIRING' };
    },
    // DEV-01：接线把 appId→项目归属透传给服务；本夹具授权不判资源域，给固定项目即可。
    appProjectsOf: (appId) => (appId === 'app-1' || appId === 'app-2' ? ['PRJ-WIRING'] : []),
    authorize: (actor, action) => {
      if (actor.actorId === 'blocked') throw new PlatformError('WORK_NOT_AUTHORIZED', action);
    },
    now: () => AT,
  });
  return { wiring, db, close: () => closeFixtureDb(db) };
};

test('不是就绪路由时返回 null', async (t) => {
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

test('登记条件回 201，按应用读取回 200，Work 就绪评估结构正确', async (t) => {
  const opened = openWiring(t);
  try {
    const registered = await opened.wiring.handle(
      'POST',
      ['api', 'apps', 'app-1', 'ready-conditions'],
      new URLSearchParams(),
      async () => ({ required: ['a', 'b'] }),
      principal,
    );
    assert.equal(registered?.status, 201);
    const condition = (registered?.body as { condition: { appId: string; version: number; required: string[] } })
      .condition;
    assert.equal(condition.appId, 'app-1');
    assert.equal(condition.version, 1);
    assert.deepEqual(condition.required, ['a', 'b']);

    const read = await opened.wiring.handle(
      'GET', ['api', 'apps', 'app-1', 'ready-conditions'], new URLSearchParams(), async () => undefined, principal,
    );
    assert.equal(read?.status, 200);
    assert.equal((read?.body as { condition: { version: number } }).condition.version, 1);

    const readiness = await opened.wiring.handle(
      'GET', ['api', 'works', 'work-1', 'readiness'], new URLSearchParams(), async () => undefined, principal,
    );
    assert.equal(readiness?.status, 200);
    const view = readiness?.body as { workId: string; expected: number; denominatorKnown: boolean };
    assert.equal(view.workId, 'work-1');
    assert.equal(view.expected, 2);
    assert.equal(view.denominatorKnown, true);
  } finally {
    opened.close();
  }
});

test('动作鉴权失败原样抛出', async (t) => {
  const opened = openWiring(t);
  try {
    await assert.rejects(
      opened.wiring.handle(
        'POST',
        ['api', 'apps', 'app-1', 'ready-conditions'],
        new URLSearchParams(),
        async () => ({ required: ['a'] }),
        blocked,
      ),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
  } finally {
    opened.close();
  }
});

test('workGet 取不到 Work 时按 READY_WORK_NOT_FOUND 拒绝', async (t) => {
  const opened = openWiring(t);
  try {
    await assert.rejects(
      opened.wiring.handle(
        'GET', ['api', 'works', 'work-9', 'readiness'], new URLSearchParams(), async () => undefined, principal,
      ),
      isPlatformError('READY_WORK_NOT_FOUND'),
    );
  } finally {
    opened.close();
  }
});

test('fromWorkGet 把记录收窄成 appId，未命中返回 null', (t) => {
  const workAppOf = fromWorkGet((workId) => (workId === 'work-1' ? { appId: 'app-1', title: 't' } : undefined));
  assert.deepEqual(workAppOf('work-1'), { appId: 'app-1' });
  assert.equal(workAppOf('work-9'), null);
});
