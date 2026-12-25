/** 2026-12-21 总监审查修复（DEV-01..03 / CR-01..05）的 PG-free 回归用例：
 *  - DEV-01：就绪条件登记与读条件的应用级路径按 Work 行反查的项目域逐项目判权，反查不到项目显式拒绝；
 *  - DEV-02：到 READY 的台账层推进也必须前置闸全过（TRAINING_GATE_UNMET）；
 *  - DEV-03：预算停单只写可再尝试状态的步骤（C-39 同语义）、交付事实分轴列表有扫描页数上限；
 *  - CR-01：配额扣减按全序加锁、PG 死锁 40P01 映射为 QUOTA_LOCK_RETRYABLE；
 *  - CR-03 / CR-04：生产缺钥（脱敏映射密钥 / 恢复纪元 HMAC 密钥）给出显式告警文本；
 *  - CR-05：评论序号竞争重试耗尽转 WORK_COMMENT_SEQUENCE_CONFLICT 平台码。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type { Principal, ResourceScope } from '../src/policy.js';
import { createReadinessService } from '../src/delivery/readiness-service.js';
import {
  DELIVERY_FACTS_SCAN_PAGES_MAX,
  deliveryFactsScanBudgetExceeded,
} from '../src/delivery/delivery-facts-service.js';
import { budgetStopWritable } from '../src/formation-executor/formation-service.js';
import { quotaLockErrorOf, sortedQuotaDemands, type QuotaDemand } from '../src/enterprise/quota-governor.js';
import { productionDataSecurityKeyWarning } from '../src/security/data-security.js';
import { recoveryEpochHmacKeyWarning } from '../src/recovery/recovery-epoch.js';
import { workCommentSequenceConflictOf } from '../src/collaboration/work-comment-store.js';
import { TrainingError, TrainingLedger } from '../src/training.js';

const AT = '2026-12-21T00:00:00.000Z';
const principal: Principal = { actorId: 'op-review', kind: 'operator' };

/** 不触库的假连接：openReadinessStore 见 migratedControlSchema=true 即不再建表；本组用例
 *  只核鉴权序（鉴权先行、拒绝发生在任何落库之前），store 层不被走到。 */
const fakeDb = {
  migratedControlSchema: true,
  exec: () => {},
  prepare: () => ({ run: () => ({ changes: 0 }), get: () => undefined, all: () => [] }),
} as unknown as PgConnection;

// ── DEV-01：就绪条件应用级路径的项目域判权 ────────────────────────────────────────

const openDev01Service = (options: {
  appProjects: readonly string[];
  denyProject?: string;
  allowedProjects?: readonly string[];
}): { scopes: Array<ResourceScope | undefined>; service: ReturnType<typeof createReadinessService> } => {
  const scopes: Array<ResourceScope | undefined> = [];
  const service = createReadinessService({
    db: fakeDb,
    workAppOf: () => null,
    appProjectsOf: () => options.appProjects,
    authorize: (_actor, _action, resource) => {
      scopes.push(resource);
      if (options.denyProject !== undefined && resource?.projectId === options.denyProject) {
        // 拦在指定项目域上，避免走到落库；首个项目域已证明资源形状正确。
        throw new PlatformError('PLATFORM_PROJECT_ACCESS_DENIED', resource.projectId);
      }
      if (options.allowedProjects !== undefined && resource?.projectId !== undefined
        && !options.allowedProjects.includes(resource.projectId)) {
        throw new PlatformError('PLATFORM_PROJECT_ACCESS_DENIED', resource.projectId);
      }
    },
    now: () => AT,
  });
  return { scopes, service };
};

test('DEV-01：登记条件按应用的项目归属逐项目判域（资源带 {appId, projectId}）', () => {
  // 应用域资源先判（{appId}），项目域逐项目判；拦在第二个项目域上避免走到落库。
  const opened = openDev01Service({ appProjects: ['PRJ-1', 'PRJ-2'], denyProject: 'PRJ-2' });
  assert.throws(
    () => opened.service.registerCondition('app-1', { required: ['item'] }, principal),
    (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
  assert.deepEqual(opened.scopes[1], { appId: 'app-1' }, '先按应用域判权（动作级在前，资源为 undefined）');
  assert.deepEqual(opened.scopes[2], { appId: 'app-1', projectId: 'PRJ-1' }, '再按项目域逐项目判权');
});

test('DEV-01：应用反查不到任何项目时登记与读条件都显式拒绝（fail-closed）', () => {
  const opened = openDev01Service({ appProjects: [] });
  assert.throws(
    () => opened.service.registerCondition('app-x', { required: ['item'] }, principal),
    (error: unknown) => error instanceof PlatformError && error.code === 'READINESS_SCOPE_UNKNOWN',
  );
  assert.throws(
    () => opened.service.conditionOf('app-x', principal),
    (error: unknown) => error instanceof PlatformError && error.code === 'READINESS_SCOPE_UNKNOWN',
  );
  // 应用域动作鉴权仍先发生（动作级 undefined + {appId}），拒绝发生在项目域解析处。
  assert.equal(opened.scopes[0], undefined);
  assert.deepEqual(opened.scopes[1], { appId: 'app-x' });
});

test('DEV-01：受限主体跨项目读条件被拒', () => {
  const opened = openDev01Service({ appProjects: ['PRJ-1', 'PRJ-2'], allowedProjects: ['PRJ-1'] });
  assert.throws(
    () => opened.service.conditionOf('app-1', principal),
    (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
  assert.deepEqual(opened.scopes.at(-1), { appId: 'app-1', projectId: 'PRJ-2' });
});

// ── DEV-02：台账层到 READY 的推进必须前置闸全过 ─────────────────────────────────

test('DEV-02：roundTransition 直推 READY 未过闸抛 TRAINING_GATE_UNMET，过闸后放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev02-training-'));
  try {
    const ledger = new TrainingLedger(join(dir, 'ledger.json'), () => AT);
    const project = ledger.projectRegister({
      codeName: 'DEV02', controlledDir: 'D:/fixture/dev02',
      inputs: [{ logicalName: 'in1', sha256: 'aa'.repeat(32), type: 'CRF' }],
    });
    // 建轮前须冻结基线（R0..C-9 九项齐备）。
    ledger.baselineFreeze(
      project.projectId,
      Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9']
        .map((k) => [k, { hash: 'aa'.repeat(32), value: `v-${k}` }])),
    );
    const round = ledger.roundCreate(project.projectId, 'R0');
    // R0 的唯一前置闸 PRE_R0_ENV 未过：台账层直推 READY 必须被拒（不再只靠 HTTP 层）。
    assert.throws(
      () => ledger.roundTransition(round.roundId, 'READY'),
      (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_GATE_UNMET:PRE_R0_ENV',
    );
    ledger.acceptanceSet(round.roundId, 'PRE_R0_ENV', 'PASS');
    assert.equal(ledger.roundTransition(round.roundId, 'READY').state, 'READY');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── DEV-03：预算停单可写性与交付事实扫描上限 ────────────────────────────────────

test('DEV-03：预算停单只写可再尝试或持认领在跑的步骤，终态与无主在跑不覆写', () => {
  assert.equal(budgetStopWritable('PENDING'), true);
  assert.equal(budgetStopWritable('FAILED'), true);
  // C-38：仍持有认领的在跑步骤可写（清 activeRunId 并取消 Run）。
  assert.equal(budgetStopWritable('RUNNING', 'run-queued'), true);
  assert.equal(budgetStopWritable('UNKNOWN', 'run-1'), true);
  // 无主在跑与终态不得覆写。
  assert.equal(budgetStopWritable('RUNNING'), false);
  assert.equal(budgetStopWritable('UNKNOWN'), false);
  assert.equal(budgetStopWritable('DONE', 'run-1'), false);
  assert.equal(budgetStopWritable('SKIPPED'), false);
  assert.equal(budgetStopWritable(undefined), false);
});

test('DEV-03：交付事实分轴列表扫描页数上限 fail-closed（50 页封顶）', () => {
  assert.equal(DELIVERY_FACTS_SCAN_PAGES_MAX, 50);
  assert.equal(deliveryFactsScanBudgetExceeded(0), false);
  assert.equal(deliveryFactsScanBudgetExceeded(DELIVERY_FACTS_SCAN_PAGES_MAX - 1), false);
  assert.equal(deliveryFactsScanBudgetExceeded(DELIVERY_FACTS_SCAN_PAGES_MAX), true);
});

// ── CR-01：配额锁序与死锁映射 ──────────────────────────────────────────────────

test('CR-01：demands 按 (scopeKind, scopeId, dimension) 全序排序，输出保持入参原序', () => {
  const demands: QuotaDemand[] = [
    { scopeKind: 'WORKLOAD', scopeId: 'w2', dimension: 'TOKENS', amount: 1 },
    { scopeKind: 'TENANT', scopeId: 't1', dimension: 'RUNS', amount: 1 },
    { scopeKind: 'WORKLOAD', scopeId: 'w1', dimension: 'RUNS', amount: 1 },
    { scopeKind: 'TENANT', scopeId: 't1', dimension: 'TOKENS', amount: 1 },
  ];
  const ordered = sortedQuotaDemands(demands);
  assert.deepEqual(ordered.map((d) => [d.scopeKind, d.scopeId, d.dimension]), [
    ['TENANT', 't1', 'RUNS'],
    ['TENANT', 't1', 'TOKENS'],
    ['WORKLOAD', 'w1', 'RUNS'],
    ['WORKLOAD', 'w2', 'TOKENS'],
  ]);
  // 原数组与入参顺序不被破坏：charged 输出仍按调用方顺序。
  assert.deepEqual(demands[0]?.scopeId, 'w2');
});

test('CR-01：40P01 映射为 QUOTA_LOCK_RETRYABLE，其余错误不映射', () => {
  const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
  const mapped = quotaLockErrorOf(deadlock);
  assert.ok(mapped instanceof PlatformError);
  assert.equal(mapped?.code, 'QUOTA_LOCK_RETRYABLE');
  assert.equal(quotaLockErrorOf(Object.assign(new Error('x'), { code: '40001' })), null);
  assert.equal(quotaLockErrorOf(new Error('no code')), null);
});

// ── CR-03 / CR-04：生产缺钥显式告警文本 ────────────────────────────────────────

test('CR-03：生产且未注入脱敏映射密钥时给出告警文本，其余情况为 null', () => {
  const warning = productionDataSecurityKeyWarning({ NODE_ENV: 'production' });
  assert.ok(warning !== null);
  assert.match(warning, /PLATFORM_DATA_SECURITY_KEY/);
  assert.equal(productionDataSecurityKeyWarning({ NODE_ENV: 'production', PLATFORM_DATA_SECURITY_KEY: 'k' }), null);
  assert.equal(productionDataSecurityKeyWarning({ NODE_ENV: 'development' }), null);
});

test('CR-04：生产且未注入恢复纪元 HMAC 密钥时给出告警文本，其余情况为 null', () => {
  const warning = recoveryEpochHmacKeyWarning({ NODE_ENV: 'production' });
  assert.ok(warning !== null);
  assert.match(warning, /DSH_RECOVERY_EPOCH_HMAC_KEY/);
  assert.equal(recoveryEpochHmacKeyWarning({ NODE_ENV: 'production', DSH_RECOVERY_EPOCH_HMAC_KEY: 'k' }), null);
  assert.equal(recoveryEpochHmacKeyWarning({ NODE_ENV: 'test' }), null);
});

// ── CR-05：评论序号竞争的平台码 ────────────────────────────────────────────────

test('CR-05：序号竞争重试耗尽转 WORK_COMMENT_SEQUENCE_CONFLICT，细节带定位', () => {
  const error = workCommentSequenceConflictOf({
    commentId: 'c-1', workId: 'w-1', author: 'op', body: 'text', createdAt: AT,
  });
  assert.ok(error instanceof PlatformError);
  assert.equal(error.code, 'WORK_COMMENT_SEQUENCE_CONFLICT');
  assert.match(error.message, /c-1/);
  assert.match(error.message, /w-1/);
});
