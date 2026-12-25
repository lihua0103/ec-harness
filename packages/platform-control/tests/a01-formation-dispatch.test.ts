import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:a01-dispatch', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:a01-dispatch', kind: 'service' };

class RecordingExecutor implements RunExecutor {
  readonly kind = 'recording';
  launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** A01-W1b 夹具：登记合成应用，建 QUEUED Run，落 lead+summary 两步队形，并把 summary 步骤
 *  认领到该 Run（formation_attempt 行 outcome=null + 步骤 activeRunId=Run）。leadState 可设
 *  RUNNING / DEGRADED（降级供稿终态上游）等，验证主责非 DONE 即阻断。 */
const setupWithFormation = async (
  leadState: FormationStepRecord['state'],
  options?: { injectServiceStore?: boolean },
) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-a01-dispatch-'));
  const executor = new RecordingExecutor();
  // injectServiceStore：自备 store 经构造第4参 options.store 注入，真实创建链与受控 runInsert 包装同实例；未注入行为不变。
  const serviceStore = options?.injectServiceStore === true ? new PlatformStore(join(root, 'control.sqlite')) : undefined;
  const service = serviceStore !== undefined
    ? new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, { store: serviceStore })
    : new PlatformControlService(join(root, 'control.sqlite'), executor);
  service.registerApp(draft(), operator);
  const run = service.createRun('listing', '1.0.0', { goal: 'summary' }, operator);
  const probePath = join(root, 'control.sqlite');
  const probe = new PlatformStore(probePath);
  const now = new Date().toISOString();
  const formationId = `formation-${run.runId}`;
  const formation: FormationRecord = {
    formationId,
    workId: `work-${formationId}`,
    runId: run.runId,
    scenarioId: 'default',
    formationKind: 'collab',
    planRevision: 1,
    state: 'ACTIVE',
    planId: 'plan-1',
    planVersion: 1,
    maxConcurrency: 1,
    degradable: 'true',
    degradations: '[]',
    resolutions: '[]',
    cancelRequested: 0,
    createdAt: now,
    updatedAt: now,
  };
  const steps: FormationStepRecord[] = [
    {
      formationId, stepId: 'lead', roleId: 'lead', kind: 'lead', dependsOn: [], position: 0,
      state: leadState, attempts: 0, updatedAt: now,
    },
    {
      formationId, stepId: 'summary', roleId: 'report', kind: 'summary', dependsOn: ['lead'],
      position: 1, state: 'PENDING', attempts: 0, updatedAt: now,
    },
  ];
  probe.formationInsert(formation, steps);
  probe.formationAttemptInsert({
    formationId, stepId: 'summary', attempt: 1, runId: run.runId,
    outcome: null, claimedAt: now, settledAt: null,
  });
  probe.formationStepUpdate(formationId, 'summary', { activeRunId: run.runId, updatedAt: now });
  probe.close();
  return { root, executor, service, probePath, formationId, run, serviceStore };
};

const markLeadDone = (probePath: string, formationId: string): void => {
  const probe = new PlatformStore(probePath);
  try {
    probe.formationStepUpdate(formationId, 'lead', { state: 'DONE', updatedAt: new Date().toISOString() });
  } finally {
    probe.close();
  }
};

const teardown = async (root: string, service: PlatformControlService): Promise<void> => {
  service.close();
  await rm(root, { recursive: true, force: true });
};

/** 冻结队形身份形状（与 service 真实冻结链 override.formation 同形）。 */
type FrozenFormationIdentity = { formationId: string; planId: string; stepId: string; roleId: string; attempt: number };

/** 实例级受控故障注入：只包装经 options.store 注入给本实例的 store 的真实 runInsert（不改原型/全局）；
 *  armed 后下一次首次入库前写入冻结队形身份，用例只模拟冻结结果；真实 runId/outbox/权限/同ID创建审计/
 *  同事务自治决策与全部校验保留，不伪造审批、不改已冻结 Run、不绕闸；this 与返回透传，finally 还原。 */
const injectFrozenFormationOnce = (store: PlatformStore) => {
  const port = store as unknown as { runInsert: (...args: unknown[]) => unknown };
  if (typeof port.runInsert !== 'function') throw new Error('注入端口不存在：store.runInsert');
  const originalRunInsert = port.runInsert;
  let armed: FrozenFormationIdentity | null = null;
  port.runInsert = function (this: unknown, ...args: unknown[]) {
    const requested = armed;
    armed = null;
    if (requested !== null) {
      const record = args[0] as { context?: Record<string, unknown> } | undefined;
      if (record === undefined) throw new Error('受控注入失败：runInsert 未携带待持久化 Run 记录');
      const raw = record.context as unknown;
      if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
        throw new Error('受控注入失败：runInsert 携带非法 context（null/数组/非对象）');
      }
      // context 缺省合法（普通 createRun 不嵌套 context，runs.ts 仅在有值时落 record.context）：从空对象起合成，
      // 已有真实对象上下文保留原字段，且不覆盖已有真实 formation；null/数组/非对象仍明确失败。
      const base: Record<string, unknown> = raw === undefined ? {} : { ...(raw as Record<string, unknown>) };
      if (!Object.prototype.hasOwnProperty.call(base, 'formation')) {
        base.formation = Object.freeze({ ...requested });
      }
      record.context = Object.freeze(base);
    }
    return originalRunInsert.apply(this, args);
  };
  return {
    arm: (formation: FrozenFormationIdentity): void => { armed = formation; },
    restore: (): void => { port.runInsert = originalRunInsert; },
  };
};

test('A1 已认领QUEUED汇总：主责未DONE（降级供稿上游）时 outbox 派发围栏暂缓，不耗尝试、不建 attempt、Run 仍 QUEUED', async () => {
  const { root, executor, service, run } = await setupWithFormation('DEGRADED');
  try {
    const tick = await service.dispatchOutbox(supervisor, { limit: 1 });
    assert.equal(tick.claimed, 1);
    assert.equal(tick.skipped, 1);
    assert.equal(tick.dispatched, 0);
    assert.equal(executor.launches.length, 0);
    const message = service.outboxForRun(run.runId, operator);
    assert.equal(message?.state, 'PENDING');
    assert.equal(message?.attempts, 0, 'park 围栏退款，不扣尝试预算');
    assert.match(message?.lastError ?? '', /RUN_FORMATION_LEAD_PENDING/);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(service.attempts(run.runId, operator).length, 0, '事务回滚，不建派发 attempt');
  } finally {
    await teardown(root, service);
  }
});

test('A2 主责DONE解锁：主责完成后同一认领的汇总在下一 outbox 拍即派发', async () => {
  const { root, executor, service, probePath, formationId, run } = await setupWithFormation('RUNNING');
  try {
    const first = await service.dispatchOutbox(supervisor, { limit: 1, now: new Date() });
    assert.equal(first.skipped, 1);
    assert.equal(executor.launches.length, 0);
    markLeadDone(probePath, formationId);
    const second = await service.dispatchOutbox(supervisor, {
      limit: 1,
      now: new Date(Date.now() + 86_400_000),
    });
    assert.equal(second.dispatched, 1);
    assert.equal(executor.launches.length, 1);
    assert.equal(service.outboxForRun(run.runId, operator)?.state, 'DONE');
  } finally {
    await teardown(root, service);
  }
});

test('A3 直派入口：主责未DONE以 RUN_FORMATION_LEAD_PENDING 显式拒绝，DONE 后放行', async () => {
  const { root, executor, service, probePath, formationId, run } = await setupWithFormation('RUNNING');
  try {
    await assert.rejects(
      service.dispatchFormationStepRun(run.runId, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'RUN_FORMATION_LEAD_PENDING',
    );
    assert.equal(executor.launches.length, 0);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    markLeadDone(probePath, formationId);
    await service.dispatchFormationStepRun(run.runId, supervisor);
    assert.equal(executor.launches.length, 1);
  } finally {
    await teardown(root, service);
  }
});

test('A4 队列拍：主责未DONE只暂缓队形Run且不刷重复审计，无关普通任务（含队形伪context）照常派发', async () => {
  const { root, executor, service, run } = await setupWithFormation('RUNNING');
  try {
    const plain = service.createRun(
      'listing', '1.0.0', { formationHint: { formationId: 'pseudo-context-not-claimed' } }, operator,
    );
    const dispatched = await service.dispatchQueued(5, supervisor);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.runId, plain.runId);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(executor.launches.length, 1);
    assert.equal(service.attempts(run.runId, operator).length, 0);
  } finally {
    await teardown(root, service);
  }
});

test('A5 事务外锁拒绝：formationGet(lockSteps=true) 必须在事务内，事务外显式报错；无锁读取照常可用', async () => {
  const { root, service, probePath, formationId } = await setupWithFormation('RUNNING');
  try {
    const probe = new PlatformStore(probePath);
    try {
      assert.throws(
        () => probe.formationGet(formationId, { lockSteps: true }),
        /requires an active transaction/,
      );
      assert.equal(probe.formationGet(formationId)?.steps.length, 2);
    } finally {
      probe.close();
    }
  } finally {
    await teardown(root, service);
  }
});

test('A6 异常认领已结算：独立原因 RUN_FORMATION_CLAIM_SETTLED 暂缓，首次审计一次、重复拍不刷、不建 attempt、不进自动处置', async () => {
  const { root, executor, service, probePath, formationId, run } = await setupWithFormation('RUNNING');
  try {
    const auditSnapshot = (): Array<{ action: string; target: string; details: unknown }> => {
      const p = new PlatformStore(probePath);
      try {
        return p.auditList(0, 200).items.map((entry) => ({ action: entry.action, target: entry.target, details: entry.details }));
      } finally {
        p.close();
      }
    };
    const settle = new PlatformStore(probePath);
    try {
      const auditsBeforeSettle = auditSnapshot();
      const settled = settle.formationAttemptSettle(formationId, 'summary', 1, 'DONE', new Date().toISOString());
      assert.equal(settled, true, '异常认领结算必须成功（生产映射唯一成功值 DONE）');
      assert.deepEqual(auditSnapshot().slice(0, auditsBeforeSettle.length), auditsBeforeSettle, '结算不得改写既有审计（只允许追加新条目）');
    } finally {
      settle.close();
    }
    const deferredAudits = (): Array<{ action: string; reason: string }> => {
      const probe = new PlatformStore(probePath);
      try {
        return probe
          .auditList(0, 200)
          .items.filter((entry) => entry.action === 'RUN_DISPATCH_DEFERRED' && entry.target === run.runId)
          .map((entry) => ({
            action: entry.action,
            reason: String((entry.details as { reason?: unknown } | null)?.reason ?? ''),
          }));
      } finally {
        probe.close();
      }
    };
    const first = await service.dispatchOutbox(supervisor, { limit: 1 });
    assert.equal(first.skipped, 1);
    assert.equal(first.dispatched, 0);
    assert.equal(executor.launches.length, 0);
    const message = service.outboxForRun(run.runId, operator);
    assert.equal(message?.state, 'PENDING');
    assert.equal(message?.attempts, 0, 'park 围栏退款，不扣尝试预算');
    assert.match(message?.lastError ?? '', /RUN_FORMATION_CLAIM_SETTLED/);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(service.attempts(run.runId, operator).length, 0, '不建派发 attempt');
    assert.equal(deferredAudits().length, 1, '异常认领首次挂起审计一次');
    assert.equal(deferredAudits()[0]?.reason, 'RUN_FORMATION_CLAIM_SETTLED');
    const autoDisposition = (() => {
      const probe = new PlatformStore(probePath);
      try {
        return probe.auditList(0, 200).items.filter(
          (entry) =>
            entry.target === run.runId &&
            String((entry.details as { code?: unknown } | null)?.code ?? '') === 'RUN_DECISION_PARKED',
        ).length;
      } finally {
        probe.close();
      }
    })();
    assert.equal(autoDisposition, 0, '队形认领异常不进自动处置');
    const second = await service.dispatchOutbox(supervisor, { limit: 1, now: new Date(Date.now() + 86_400_000) });
    assert.equal(second.skipped, 1);
    assert.equal(deferredAudits().length, 1, '同原因重复挂起不刷审计');
  } finally {
    await teardown(root, service);
  }
});

test('A7 冻结身份无认领孤儿：RUN_FORMATION_CLAIM_MISSING 禁派发，补齐真实认领+主责DONE后下一拍放行', async () => {
  const { root, executor, service, probePath, formationId, serviceStore } = await setupWithFormation('RUNNING', { injectServiceStore: true });
  if (serviceStore === undefined) throw new Error('受控注入前置失败：注入 store 未创建');
  const injection = injectFrozenFormationOnce(serviceStore);
  try {
    // 受控故障注入：本用例只模拟冻结结果——正常 service.createRun 真实建单（真实 runId/outbox/权限/同ID创建审计/同事务自治决策与全部校验保留），
    // 仅在目标 Run 首次入库前经注入 store 的 runInsert 写入冻结 context.formation；普通 input.formation 不进 context。
    injection.arm({ formationId, planId: 'plan-1', stepId: 'summary', roleId: 'report', attempt: 2 });
    const orphanRun = service.createRun('listing', '1.0.0', { goal: 'summary' }, operator);
    const orphanId = orphanRun.runId;
    // 派发前核验：真实持久化的冻结身份与真实同ID创建审批依据都已落库。
    const check = new PlatformStore(probePath);
    try {
      const stored = check.runGet(orphanId);
      assert.ok(stored, '受控注入 Run 已真实创建落库');
      assert.equal(stored.snapshot.state, 'QUEUED');
      assert.equal((stored.context as { formation?: { formationId: string; attempt: number } } | null)?.formation?.formationId, formationId, '冻结身份必须在 context.formation');
      assert.equal((stored.context as { formation?: { attempt: number } } | null)?.formation?.attempt, 2);
      assert.ok(check.auditList(0, 200).items.some((entry) => entry.action === 'RUN_CREATED' && entry.target === orphanId), '同ID真实创建审计必须存在（合法审批依据）');
    } finally {
      check.close();
    }
    assert.ok(service.outboxForRun(orphanId, operator), '派发消息就绪');
    const tick = await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(tick.dispatched, 0);
    assert.equal(executor.launches.length, 0);
    assert.match(service.outboxForRun(orphanId, operator)?.lastError ?? '', /RUN_FORMATION_CLAIM_MISSING/);
    assert.equal(service.getRun(orphanId, operator).snapshot.state, 'QUEUED');
    assert.equal(service.attempts(orphanId, operator).length, 0, '不建派发 attempt');
    // 补齐与冻结身份 attempt 匹配的真实认领 + 步骤活动认领指回本 Run，主责置 DONE。
    const probe = new PlatformStore(probePath);
    try {
      probe.formationAttemptInsert({
        formationId, stepId: 'summary', attempt: 2, runId: orphanId,
        outcome: null, claimedAt: new Date().toISOString(), settledAt: null,
      });
      probe.formationStepUpdate(formationId, 'summary', { activeRunId: orphanId, updatedAt: new Date().toISOString() });
      probe.formationStepUpdate(formationId, 'lead', { state: 'DONE', updatedAt: new Date().toISOString() });
    } finally {
      probe.close();
    }
    const second = await service.dispatchOutbox(supervisor, { limit: 5, now: new Date(Date.now() + 86_400_000) });
    assert.equal(second.dispatched, 1);
    assert.equal(executor.launches.length, 1);
  } finally {
    injection.restore();
    service.close();
    try {
      serviceStore.close();
    } catch {
      // 注入 store 可能已被 service.close 一并关闭：仅忽略重复关闭，其余错误照常上抛。
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('A7 负对照：新ID克隆绕过真实创建、缺同ID创建审计——AUTONOMY_HUMAN_APPROVAL_REQUIRED 合法拒绝在先，不派发不建 attempt', async () => {
  const { root, executor, service, probePath, formationId, run } = await setupWithFormation('RUNNING');
  try {
    // 独立负对照：保留原克隆造数（直接 runInsert 的新 ID 无同ID创建审计），只断言真实拒绝与不启动；不伪造审计、不放宽断言。
    const build = new PlatformStore(probePath);
    let orphanId: string;
    try {
      const template = build.runGet(run.runId);
      assert.ok(template, '模板 Run 行必须存在');
      const orphan = JSON.parse(JSON.stringify(template)) as NonNullable<typeof template>;
      orphanId = `fs-orphan-${run.runId.slice(-8)}`;
      orphan.runId = orphanId;
      delete (orphan as { idempotencyKey?: unknown }).idempotencyKey;
      orphan.context = {
        ...(orphan.context ?? {}),
        formation: { formationId, planId: 'plan-1', stepId: 'summary', roleId: 'report', attempt: 2 },
      } as typeof orphan.context;
      build.runInsert(orphan);
      build.outboxEnqueue(orphanId, new Date().toISOString());
    } finally {
      build.close();
    }
    assert.ok(service.outboxForRun(orphanId, operator), '派发消息就绪');
    const tick = await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(tick.dispatched, 0);
    assert.equal(executor.launches.length, 0, '合法拒绝在先，不启动');
    const lastError = service.outboxForRun(orphanId, operator)?.lastError ?? '';
    assert.match(lastError, /AUTONOMY_HUMAN_APPROVAL_REQUIRED/);
    assert.match(lastError, /INDEPENDENT_EVIDENCE_MISSING/);
    assert.match(lastError, /HUMAN_APPROVAL_ABSENT/);
    assert.equal(service.getRun(orphanId, operator).snapshot.state, 'QUEUED');
    assert.equal(service.attempts(orphanId, operator).length, 0, '不建派发 attempt');
  } finally {
    await teardown(root, service);
  }
});

test('A8 冻结身份与认领只错 attempt：RUN_FORMATION_CLAIM_BINDING_MISMATCH 暂缓、直派入口可辨；普通 input.formation 不可信照常派发', async () => {
  const { root, executor, service, probePath, formationId, serviceStore } = await setupWithFormation('RUNNING', { injectServiceStore: true });
  if (serviceStore === undefined) throw new Error('受控注入前置失败：注入 store 未创建');
  const injection = injectFrozenFormationOnce(serviceStore);
  try {
    // 不可信对照：input.formation 不进 context（不被当冻结身份），无认领 → 照常派发。
    const plain = service.createRun('listing', '1.0.0', {
      formation: { formationId, planId: 'plan-1', stepId: 'summary', roleId: 'report', attempt: 9 },
    }, operator);
    // 可信身份：受控注入只模拟冻结结果（真实创建链同ID审计/outbox/决策全保留），冻结 attempt=9；认领只错 attempt=3，活动认领指回 ghost。
    injection.arm({ formationId, planId: 'plan-1', stepId: 'summary', roleId: 'report', attempt: 9 });
    const ghostRun = service.createRun('listing', '1.0.0', { goal: 'summary' }, operator);
    const ghostId = ghostRun.runId;
    const probe = new PlatformStore(probePath);
    try {
      probe.formationAttemptInsert({
        formationId, stepId: 'summary', attempt: 3, runId: ghostId,
        outcome: null, claimedAt: new Date().toISOString(), settledAt: null,
      });
      probe.formationStepUpdate(formationId, 'summary', { activeRunId: ghostId, updatedAt: new Date().toISOString() });
    } finally {
      probe.close();
    }
    const check = new PlatformStore(probePath);
    try {
      const stored = check.runGet(ghostId);
      assert.ok(stored, '错绑 Run 已真实创建落库');
      assert.equal(stored.snapshot.state, 'QUEUED');
      assert.equal((stored.context as { formation?: { attempt: number } } | null)?.formation?.attempt, 9, '冻结身份 attempt=9');
      assert.ok(check.auditList(0, 200).items.some((entry) => entry.action === 'RUN_CREATED' && entry.target === ghostId), '同ID真实创建审计必须存在（合法审批依据）');
    } finally {
      check.close();
    }
    assert.ok(service.outboxForRun(ghostId, operator), '派发消息就绪');
    const tick = await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(tick.dispatched, 1, '只有不可信 input.formation 的普通 Run 照常派发');
    assert.equal(executor.launches.length, 1);
    assert.equal(service.outboxForRun(plain.runId, operator)?.state, 'DONE');
    assert.match(service.outboxForRun(ghostId, operator)?.lastError ?? '', /RUN_FORMATION_CLAIM_BINDING_MISMATCH/);
    assert.equal(service.getRun(ghostId, operator).snapshot.state, 'QUEUED');
    await assert.rejects(
      service.dispatchFormationStepRun(ghostId, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'RUN_FORMATION_CLAIM_BINDING_MISMATCH',
    );
  } finally {
    injection.restore();
    service.close();
    try {
      serviceStore.close();
    } catch {
      // 注入 store 可能已被 service.close 一并关闭：仅忽略重复关闭，其余错误照常上抛。
    }
    await rm(root, { recursive: true, force: true });
  }
});
