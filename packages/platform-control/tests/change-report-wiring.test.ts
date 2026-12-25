/** 差异报告接线层（DLV-06）用例：临时库 + 合成 Run 记录上验证工厂装配与路由转调。
 *  覆盖：未匹配路径返回 null；匹配路径返回 { status, body } 且鉴权动作是 run.read；
 *  缺 against 抛 CHANGE_REPORT_TARGET_REQUIRED；Run 不存在抛 RUN_NOT_FOUND；
 *  structure 一律 null；environment 取放行回执，无回执时为 null（不伪造）。
 *  C-01 修复后：runGet 按主体取 Run（模拟 service.getRun 的 Run 归属鉴权），接线层把
 *  principal 原样带进每次取数——主体被丢弃再读库的回归在这里拦下。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import type { RunRecord } from '../src/store.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { releaseReceiptInsert } from '../src/release-receipt-store.js';
import { createChangeReportWiring, type ChangeReportWiring } from '../src/wiring/change-report-wiring.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const principal: Principal = { actorId: 'op-report', kind: 'operator' };

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 合成 Run：只带取数用到的字段，其余按类型断言补齐。 */
const runRecord = (overrides: Partial<RunRecord> = {}): RunRecord =>
  ({
    runId: 'run-1',
    workId: null,
    appId: 'app-1',
    appVersion: '1.0.0',
    releaseDigest: 'release-1',
    planDigest: 'plan-1',
    inputDigest: 'input-1',
    input: {},
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { state: 'SUCCEEDED', revision: 1 },
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  }) as unknown as RunRecord;

/** 临时目录里自建库 + 两条合成 Run；鉴权动作记下来备查。
 *  runGet 模拟 service.getRun 的归属口径：run-1 属 PRJ-1、run-2 属 PRJ-2；按 actorId 查
 *  可见项目集合，受限主体跨项目读取按 PLATFORM_PROJECT_ACCESS_DENIED 拒（fail-closed）。
 *  每次取数把收到的主体记进 seen：主体被丢弃再读库的回归在这里拦下。 */
const openWiring = (t: TestContext, runs: Record<string, RunRecord> = {}, options: {
  visibleProjectsByActor?: Record<string, string[]>;
} = {}): {
  wiring: ChangeReportWiring;
  db: PgConnection;
  actions: string[];
  seen: string[];
  close(): void;
} => {
  const db = openFixtureDb(t, 'crw');
  applyAutonomySchema(db);
  const table = new Map<string, RunRecord>(
    Object.entries(runs).length === 0
      ? [['run-1', runRecord()], ['run-2', runRecord({ runId: 'run-2', releaseDigest: 'release-2' })]]
      : Object.entries(runs),
  );
  const projectOf = (runId: string): string | undefined =>
    runId === 'run-1' ? 'PRJ-1' : runId === 'run-2' ? 'PRJ-2' : undefined;
  const actions: string[] = [];
  const seen: string[] = [];
  const wiring = createChangeReportWiring({
    runGet: (runId, principal) => {
      seen.push(`${runId}:${principal.actorId}`);
      const projectId = projectOf(runId);
      const visible = options.visibleProjectsByActor?.[principal.actorId];
      if (visible !== undefined && (projectId === undefined || !visible.includes(projectId))) {
        throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', projectId ?? '(no project)');
      }
      return table.get(runId);
    },
    findings: () => [],
    db,
    authorize: (_principal, action) => {
      actions.push(action);
    },
    now: () => '2026-12-10T00:00:00.000Z',
  });
  return {
    wiring,
    db,
    actions,
    seen,
    close: () => {
      closeFixtureDb(db);
    },
  };
};

const bodyOf = (value: unknown) => async () => value;

test('未匹配路径返回 null', async (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    assert.equal(
      await wiring.handle('GET', ['api', 'runs', 'run-1'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );
    assert.equal(
      await wiring.handle('POST', ['api', 'runs', 'run-1', 'change-report'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );
    assert.equal(opened.actions.length, 0);
  } finally {
    opened.close();
  }
});

test('匹配路径返回 200 视图，鉴权动作是 run.read，structure 一律 null', async (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    const query = new URLSearchParams({ against: 'run-2' });
    const result = await wiring.handle('GET', ['api', 'runs', 'run-1', 'change-report'], query, bodyOf(undefined), principal);
    assert.notEqual(result, null);
    assert.equal(result?.status, 200);
    const body = result?.body as {
      fromRunId: string;
      toRunId: string;
      facts: { before: { structure: unknown; environment: unknown; code: unknown }; after: { structure: unknown } };
      report: unknown;
    };
    assert.equal(body.fromRunId, 'run-1');
    assert.equal(body.toRunId, 'run-2');
    // structure 无数据源：两侧都必须是 null，不得由其他类推导。
    assert.equal(body.facts.before.structure, null);
    assert.equal(body.facts.after.structure, null);
    // 没有放行回执：environment 如实为 null。
    assert.equal(body.facts.before.environment, null);
    // code 取发布摘要。
    assert.equal(body.facts.before.code, 'release-1');
    assert.deepEqual(opened.actions, ['run.read', 'run.read']);
  } finally {
    opened.close();
  }
});

test('environment 取放行回执的最新一条', async (t) => {
  const opened = openWiring(t);
  try {
    releaseReceiptInsert(opened.db, {
      receiptId: 'receipt-1',
      appId: 'app-1',
      appVersion: '1.0.0',
      releaseDigest: 'release-1',
      tier: 'A1',
      autoReleasable: true,
      environment: 'staging',
      dataClass: 'internal',
      independence: 'independent',
      decidedAt: '2026-12-09T00:00:00.000Z',
      actor: 'op-release',
      document: '{}',
    });
    releaseReceiptInsert(opened.db, {
      receiptId: 'receipt-2',
      appId: 'app-1',
      appVersion: '1.0.0',
      releaseDigest: 'release-1',
      tier: 'A2',
      autoReleasable: false,
      environment: 'production',
      dataClass: 'internal',
      independence: 'independent',
      decidedAt: '2026-12-10T00:00:00.000Z',
      actor: 'op-release',
      document: '{}',
    });
    const query = new URLSearchParams({ against: 'run-2' });
    const result = await opened.wiring.handle(
      'GET', ['api', 'runs', 'run-1', 'change-report'], query, bodyOf(undefined), principal,
    );
    const body = result?.body as { facts: { before: { environment: unknown } } };
    // 按 decided_at 取最新一条：production 覆盖 staging。
    assert.equal(body.facts.before.environment, 'production');
  } finally {
    opened.close();
  }
});

test('缺 against 抛 CHANGE_REPORT_TARGET_REQUIRED，Run 不存在抛 RUN_NOT_FOUND', async (t) => {
  const opened = openWiring(t);
  try {
    const { wiring } = opened;
    await assert.rejects(
      () => wiring.handle('GET', ['api', 'runs', 'run-1', 'change-report'], new URLSearchParams(), bodyOf(undefined), principal),
      isPlatformError('CHANGE_REPORT_TARGET_REQUIRED'),
    );
    const query = new URLSearchParams({ against: 'run-missing' });
    await assert.rejects(
      () => wiring.handle('GET', ['api', 'runs', 'run-1', 'change-report'], query, bodyOf(undefined), principal),
      isPlatformError('RUN_NOT_FOUND'),
    );
    // C-01：取数把请求主体原样带进 runGet（模拟 service.getRun 的归属鉴权依赖它）。
    // 缺 against 时路由先拒、不取数；对侧不存在时先取本侧（run-1）成功、再取 run-missing
    // 得 undefined 抛 RUN_NOT_FOUND——fake 在返回前已记录这次取数尝试。
    assert.deepEqual(opened.seen, ['run-1:op-report', 'run-missing:op-report']);
  } finally {
    opened.close();
  }
});

test('C-01: 受限主体跨项目读 Run 被 runGet 的归属鉴权拒绝，且主体确实随取数传入', async (t) => {
  const opened = openWiring(t, {}, { visibleProjectsByActor: { 'op-report': ['PRJ-1'] } });
  try {
    const { wiring } = opened;
    // 对侧 run-2 属 PRJ-2：受限主体读不到，按平台项目越权拒绝（fail-closed）。
    const query = new URLSearchParams({ against: 'run-2' });
    await assert.rejects(
      () => wiring.handle('GET', ['api', 'runs', 'run-1', 'change-report'], query, bodyOf(undefined), principal),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    // 取数收到了请求主体（runId:actorId）：主体不再被接线层丢弃。fake 先记录取数尝试、
    // 再按归属拒绝 run-2（PRJ-2），两次尝试都带主体。
    assert.deepEqual(opened.seen, ['run-1:op-report', 'run-2:op-report']);
  } finally {
    opened.close();
  }
});
