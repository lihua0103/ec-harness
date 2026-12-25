/** 交付四轴事实接线层（DLV-03）用例：临时库 + 合成交付包上验证工厂装配、路由转调与
 *  存在性适配器。覆盖：未匹配路径返回 null；匹配路径返回 { status, body }；
 *  facts.get 的逐轴完备性与响应无总体结论字段；byAxis 缺 state 抛 DELIVERY_FACT_QUERY_INVALID；
 *  fromPackageGet 只映射 packageId 与 state。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { DeliveryPackageState } from '../src/store.js';
import { applyDeliveryFactsSchema } from '../src/delivery/delivery-facts-schema.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  createDeliveryFactsWiring,
  fromPackageGet,
  type DeliveryFactsWiring,
} from '../src/wiring/delivery-facts-wiring.js';

const principal: Principal = { actorId: 'op-delivery', kind: 'operator' };

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 临时目录里自建库 + 两个合成交付包；now 每次前进一秒，鉴权动作记下来备查。
 *  C-02 修复后的装配口径：包归属（appId/workId/projectId）由 fromPackageGet 从交付包与
 *  Work 行反查补齐；visibleProjectIds 缺省全域读取。 */
const openWiring = (t: TestContext, states: Record<string, DeliveryPackageState> = {}): {
  wiring: DeliveryFactsWiring;
  actions: string[];
  close(): void;
} => {
  const db = openFixtureDb(t, 'dfw');
  applyDeliveryFactsSchema(db);
  const packages = new Map<string, DeliveryPackageState>([
    ['pkg-1', states['pkg-1'] ?? 'SEALED'],
    ['pkg-2', states['pkg-2'] ?? 'SEALED'],
  ]);
  const actions: string[] = [];
  let tick = 0;
  const wiring = createDeliveryFactsWiring({
    db,
    packageOf: fromPackageGet(
      (packageId) => {
        const state = packages.get(packageId);
        return state === undefined ? undefined : { packageId, state, appId: `app-${packageId}`, workId: `work-${packageId}` };
      },
      (workId) => (workId === 'work-pkg-1' ? 'PRJ-1' : workId === 'work-pkg-2' ? 'PRJ-2' : undefined),
    ),
    authorize: (_principal, action) => {
      actions.push(action);
    },
    visibleProjectIds: () => null,
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  return {
    wiring,
    actions,
    close: () => {
      closeFixtureDb(db);
    },
  };
};

const bodyOf = (value: unknown) => async () => value;

test('未匹配路径返回 null，匹配路径返回 { status, body }', async (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    // 不是交付事实路由：方法与路径都不匹配，返回 null 交回挂接方。
    assert.equal(
      await wiring.handle('GET', ['api', 'delivery-packages', 'pkg-1'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );
    assert.equal(
      await wiring.handle('POST', ['api', 'delivery-facts'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );

    const put = await wiring.handle(
      'PUT',
      ['api', 'delivery-packages', 'pkg-1', 'facts', 'qcUat'],
      new URLSearchParams(),
      bodyOf({ state: 'PASSED' }),
      principal,
    );
    assert.equal(put?.status, 200);
    const view = put?.body as { packageId: string; facts: unknown; completeness: unknown; records: unknown[] };
    assert.equal(view.packageId, 'pkg-1');
    assert.deepEqual(view.facts, { qcUat: 'PASSED' });
    assert.deepEqual(view.completeness, {
      knowledgeState: false, audienceRelease: false, qcUat: true, clinicalApproval: false,
    });
    assert.equal(view.records.length, 1);
    // C-02：动作级与资源域鉴权各一次。
    assert.deepEqual(opened.actions, ['delivery.facts.record', 'delivery.facts.record']);
  } finally {
    opened.close();
  }
});

test('facts.get 逐轴完备性，响应不含总体结论字段', async (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    await wiring.handle(
      'PUT', ['api', 'delivery-packages', 'pkg-1', 'facts', 'knowledgeState'],
      new URLSearchParams(), bodyOf({ state: 'ACTIVE' }), principal,
    );
    await wiring.handle(
      'PUT', ['api', 'delivery-packages', 'pkg-1', 'facts', 'audienceRelease'],
      new URLSearchParams(), bodyOf({ released: true, revision: 2 }), principal,
    );

    const result = await wiring.handle(
      'GET', ['api', 'delivery-packages', 'pkg-1', 'facts'],
      new URLSearchParams(), bodyOf(undefined), principal,
    );
    assert.equal(result?.status, 200);
    const view = result?.body as {
      packageId: string;
      facts: Record<string, unknown>;
      completeness: Record<string, boolean>;
      records: unknown[];
    };
    assert.equal(view.packageId, 'pkg-1');
    assert.deepEqual(view.facts, { knowledgeState: 'ACTIVE', audienceRelease: { released: true, revision: 2 } });
    // 逐轴完备性：只对已录的两轴为 true，缺的轴如实为 false。
    assert.deepEqual(view.completeness, {
      knowledgeState: true, audienceRelease: true, qcUat: false, clinicalApproval: false,
    });
    for (const forbidden of ['overall', 'conclusion', 'verdict', 'releasable', 'green']) {
      assert.equal(forbidden in view, false, `视图不得带 ${forbidden}`);
      assert.equal(forbidden in view.facts, false, `四轴事实不得带 ${forbidden}`);
    }
    assert.deepEqual(
      opened.actions,
      Array(4).fill('delivery.facts.record').concat(Array(2).fill('delivery.facts.read')),
    );
  } finally {
    opened.close();
  }
});

test('byAxis 缺 state 抛 DELIVERY_FACT_QUERY_INVALID，给 state 时返回分页', async (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    await wiring.handle(
      'PUT', ['api', 'delivery-packages', 'pkg-2', 'facts', 'clinicalApproval'],
      new URLSearchParams(), bodyOf({ state: 'APPROVED' }), principal,
    );

    await assert.rejects(
      wiring.handle('GET', ['api', 'delivery-facts'], new URLSearchParams('axis=clinicalApproval'), bodyOf(undefined), principal),
      isPlatformError('DELIVERY_FACT_QUERY_INVALID'),
    );

    const listed = await wiring.handle(
      'GET', ['api', 'delivery-facts'],
      new URLSearchParams('axis=clinicalApproval&state=APPROVED'), bodyOf(undefined), principal,
    );
    assert.equal(listed?.status, 200);
    const page = listed?.body as { items: Array<{ packageId: string }>; total: number };
    assert.equal(page.total, 1);
    assert.deepEqual(page.items.map((item) => item.packageId), ['pkg-2']);
  } finally {
    opened.close();
  }
});

test('fromPackageGet 保留包归属（appId/workId + Work 行反查的 projectId），未命中保持 undefined', (t) => {
  // 记录带其余列（store 的 packageGet 形状），适配器保留鉴权用的归属列（C-02）。
  const records: Record<string, { packageId: string; state: DeliveryPackageState; appId: string; workId: string }> = {
    'pkg-1': { packageId: 'pkg-1', state: 'WITHDRAWN', appId: 'app-1', workId: 'w-1' },
    'pkg-2': { packageId: 'pkg-2', state: 'SEALED', appId: 'app-2', workId: 'w-orphan' },
  };
  const packageOf = fromPackageGet((packageId) => records[packageId], (workId) => (workId === 'w-1' ? 'PRJ-1' : undefined));
  assert.deepEqual(packageOf('pkg-1'), { packageId: 'pkg-1', state: 'WITHDRAWN', appId: 'app-1', workId: 'w-1', projectId: 'PRJ-1' });
  // Work 反查不到项目时归属如实缺：projectId 键不带（不落 undefined 键），服务按不可见处理（fail-closed）。
  assert.deepEqual(packageOf('pkg-2'), { packageId: 'pkg-2', state: 'SEALED', appId: 'app-2', workId: 'w-orphan' });
  assert.equal(packageOf('pkg-missing'), undefined);
});
