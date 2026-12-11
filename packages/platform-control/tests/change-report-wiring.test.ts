/** 差异报告接线层（DLV-06）用例：临时库 + 合成 Run 记录上验证工厂装配与路由转调。
 *  覆盖：未匹配路径返回 null；匹配路径返回 { status, body } 且鉴权动作是 run.read；
 *  缺 against 抛 CHANGE_REPORT_TARGET_REQUIRED；Run 不存在抛 RUN_NOT_FOUND；
 *  structure 一律 null；environment 取放行回执，无回执时为 null（不伪造）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { RunRecord } from '../src/store.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { releaseReceiptInsert } from '../src/release-receipt-store.js';
import { createChangeReportWiring, type ChangeReportWiring } from '../src/wiring/change-report-wiring.js';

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

/** 临时目录里自建库 + 两条合成 Run；鉴权动作记下来备查。 */
const openWiring = (runs: Record<string, RunRecord> = {}): {
  wiring: ChangeReportWiring;
  db: DatabaseSync;
  root: string;
  actions: string[];
  close(): void;
} => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-change-report-wiring-'));
  const db = new DatabaseSync(join(root, 'report.sqlite'));
  applyAutonomySchema(db);
  const table = new Map<string, RunRecord>(
    Object.entries(runs).length === 0
      ? [['run-1', runRecord()], ['run-2', runRecord({ runId: 'run-2', releaseDigest: 'release-2' })]]
      : Object.entries(runs),
  );
  const actions: string[] = [];
  const wiring = createChangeReportWiring({
    runGet: (runId) => table.get(runId),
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
    root,
    actions,
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const bodyOf = (value: unknown) => async () => value;

test('未匹配路径返回 null', async () => {
  const opened = openWiring();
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

test('匹配路径返回 200 视图，鉴权动作是 run.read，structure 一律 null', async () => {
  const opened = openWiring();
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

test('environment 取放行回执的最新一条', async () => {
  const opened = openWiring();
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

test('缺 against 抛 CHANGE_REPORT_TARGET_REQUIRED，Run 不存在抛 RUN_NOT_FOUND', async () => {
  const opened = openWiring();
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
  } finally {
    opened.close();
  }
});
