/** K14/K15 修订计划复核就绪判定直接测试（生产共用 reviewReadyDecisionOf，非 PG）：
 *  覆盖无计划/禁用/非复核/MATERIALIZED 有无目标/REVISE/FROZEN/非预期错误不吞；
 *  K15 协作形态缺 wiring/缺计划不派发且可追踪、普通无计划队形兼容、已有计划仍校验。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { RevisionPlanView } from '../src/collaboration/revision-service.js';
import {
  requiresCollaborationPlan, reviewReadyDecisionOf, type ReviewReadyBlockReason,
} from '../src/collaboration/revision-wiring.js';
import type { FormationSnapshot } from '../src/formation-store.js';

const planOf = (state: string, materialized: unknown[] = []): RevisionPlanView =>
  ({ state, materialized } as unknown as RevisionPlanView);
const planNotFound = (): PlatformError =>
  new PlatformError('FINAL_RECEIPT_INVALID', 'plan not found: collab-plan-x');
const decide = (over: {
  enabled?: boolean;
  stepKind?: string;
  requiresPlan?: boolean;
  wiringAvailable?: boolean;
  getPlan?: () => RevisionPlanView;
  onBlocked?: (reason: ReviewReadyBlockReason) => void;
} = {}): boolean | undefined => reviewReadyDecisionOf({
  enabled: over.enabled ?? true,
  stepKindOf: () => over.stepKind ?? 'review',
  requiresPlan: over.requiresPlan ?? true,
  ...(over.wiringAvailable === undefined ? {} : { wiringAvailable: over.wiringAvailable }),
  getPlan: over.getPlan ?? (() => planOf('MATERIALIZED', [{ revision: 1 }])),
  ...(over.onBlocked === undefined ? {} : { onBlocked: over.onBlocked }),
});

test('K15 reviewReadyDecisionOf：禁用/非复核不受影响；协作形态缺 wiring/计划不派发且可追踪，普通无计划队形兼容', () => {
  let planCalls = 0;
  const getPlan = (): RevisionPlanView => { planCalls += 1; return planOf('MATERIALIZED', [{ revision: 1 }]); };
  const blockedReasons: ReviewReadyBlockReason[] = [];
  const onBlocked = (reason: ReviewReadyBlockReason): void => { blockedReasons.push(reason); };
  // 开关关：即使协作形态且缺 wiring 也保持 undefined，不查计划、不报阻塞。
  assert.equal(decide({ enabled: false, wiringAvailable: false, getPlan, onBlocked }), undefined);
  // 非复核步骤：缺 wiring 也保持 undefined。
  assert.equal(decide({ stepKind: 'lead', wiringAvailable: false, getPlan, onBlocked }), undefined);
  assert.equal(reviewReadyDecisionOf({
    enabled: true, stepKindOf: () => undefined, requiresPlan: true, wiringAvailable: false, getPlan, onBlocked,
  }), undefined);
  assert.equal(planCalls, 0);
  assert.deepEqual(blockedReasons, []);
  // 协作形态缺 wiring：不派发（false）并回报 WIRING_MISSING；不查计划。
  assert.equal(decide({ wiringAvailable: false, getPlan, onBlocked }), false);
  assert.deepEqual(blockedReasons, ['WIRING_MISSING']);
  assert.equal(planCalls, 0);
  // 协作形态缺计划（含创建失败）：不派发（false）并回报 PLAN_MISSING，不再按普通兼容 undefined 放行。
  blockedReasons.length = 0;
  assert.equal(decide({ getPlan: () => { throw planNotFound(); }, onBlocked }), false);
  assert.deepEqual(blockedReasons, ['PLAN_MISSING']);
  // 普通无计划队形（非协作形态）：缺 wiring 或缺计划均保持 undefined 兼容放行，不误报阻塞。
  blockedReasons.length = 0;
  assert.equal(decide({ requiresPlan: false, wiringAvailable: false, onBlocked }), undefined);
  assert.equal(decide({ requiresPlan: false, getPlan: () => { throw planNotFound(); }, onBlocked }), undefined);
  assert.deepEqual(blockedReasons, []);
});

test('K15 reviewReadyDecisionOf：已有计划仍须校验 MATERIALIZED 与目标；普通/协作同口径', () => {
  for (const requiresPlan of [true, false]) {
    const decideWith = (state: string, materialized: unknown[] = []): boolean | undefined =>
      decide({ requiresPlan, getPlan: () => planOf(state, materialized) });
    assert.equal(decideWith('MATERIALIZED', [{ revision: 1 }]), true);
    assert.equal(decideWith('MATERIALIZED', []), false, 'MATERIALIZED 无当前目标暂不放行');
    assert.equal(decideWith('REVISE', [{ revision: 1 }]), false);
    assert.equal(decideWith('FROZEN', [{ revision: 1 }]), false);
    assert.equal(decideWith('INTEGRATED', [{ revision: 1 }]), false);
    assert.equal(decideWith('APPROVED', [{ revision: 1 }]), false);
  }
});

test('K15 requiresCollaborationPlan：与创建判据同源，只有 lead+contribution+integration+review 齐全才是协作形态', () => {
  const formationOf = (kinds: readonly string[]): FormationSnapshot => ({
    formation: { formationId: 'f-1' },
    steps: kinds.map((kind, index) => ({ stepId: `${kind}-${index}`, kind, roleId: `role.${kind}` })),
  }) as unknown as FormationSnapshot;
  assert.equal(requiresCollaborationPlan(formationOf(['lead', 'contribution', 'integration', 'review'])), true);
  assert.equal(requiresCollaborationPlan(formationOf(['lead', 'review'])), false, '缺贡献/整合不是协作形态');
  assert.equal(requiresCollaborationPlan(formationOf(['lead', 'contribution', 'review'])), false, '缺整合不是协作形态');
  assert.equal(requiresCollaborationPlan(formationOf(['lead', 'integration', 'review'])), false, '缺贡献不是协作形态');
  assert.equal(requiresCollaborationPlan(formationOf(['lead', 'contribution', 'integration'])), false, '缺复核不是协作形态');
});

test('K15 reviewReadyDecisionOf：非 plan-not-found 的 PlatformError 与未知异常原样抛出，不吞错', () => {
  assert.throws(
    () => decide({ getPlan: () => { throw new PlatformError('FINAL_RECEIPT_INVALID', 'receipt digest mismatch'); } }),
    (error: unknown) => error instanceof PlatformError && error.code === 'FINAL_RECEIPT_INVALID'
      && /digest mismatch/.test(error.message),
  );
  assert.throws(
    () => decide({ getPlan: () => { throw new PlatformError('COLLAB_VIEW_INVALID', 'plan not found in view'); } }),
    (error: unknown) => error instanceof PlatformError && error.code === 'COLLAB_VIEW_INVALID',
    '不同错误码即使文案含 plan not found 也不得吞',
  );
  assert.throws(
    () => decide({ getPlan: () => { throw new Error('store offline'); } }),
    /store offline/,
  );
});

test('K16 复核门审计异常不吞：服务层真实判据组合缺 wiring/计划返回 false 并审计，onBlocked 抛出原样上抛；普通队形不触发审计', () => {
  const formationOf = (kinds: readonly string[]): FormationSnapshot => ({
    formation: { formationId: 'f-2' },
    steps: kinds.map((kind, index) => ({ stepId: `${kind}-${index}`, kind, roleId: `role.${kind}` })),
  }) as unknown as FormationSnapshot;
  const collab = formationOf(['lead', 'contribution', 'integration', 'review']);
  const ordinary = formationOf(['lead', 'review']);
  const audited: ReviewReadyBlockReason[] = [];
  const audit = (reason: ReviewReadyBlockReason): void => { audited.push(reason); };
  const serviceReviewReady = (requiresPlan: boolean, over: {
    wiringAvailable?: boolean;
    getPlan?: () => RevisionPlanView | never;
    onBlocked?: (reason: ReviewReadyBlockReason) => void;
  }): boolean | undefined => reviewReadyDecisionOf({
    enabled: true,
    stepKindOf: () => 'review',
    requiresPlan,
    ...(over.wiringAvailable === undefined ? {} : { wiringAvailable: over.wiringAvailable }),
    getPlan: over.getPlan ?? (() => planOf('MATERIALIZED', [{ revision: 1 }])),
    ...(over.onBlocked === undefined ? {} : { onBlocked: over.onBlocked }),
  });
  // 服务层真实组合（requiresCollaborationPlan + reviewReadyDecisionOf）：协作形态缺 wiring/缺计划均返回 false 并留审计。
  assert.equal(serviceReviewReady(requiresCollaborationPlan(collab), { wiringAvailable: false, onBlocked: audit }), false);
  assert.equal(serviceReviewReady(requiresCollaborationPlan(collab), {
    getPlan: () => { throw planNotFound(); }, onBlocked: audit,
  }), false);
  assert.deepEqual(audited, ['WIRING_MISSING', 'PLAN_MISSING']);
  // 审计写失败（onBlocked 抛出）不吞：原样上抛，交执行器整批中止且本批零创建（不返回 false 掩盖）。
  const offline = new Error('audit store offline');
  const failingAudit = (): void => { throw offline; };
  assert.throws(
    () => serviceReviewReady(requiresCollaborationPlan(collab), { wiringAvailable: false, onBlocked: failingAudit }),
    (error: unknown) => error === offline,
  );
  assert.throws(
    () => serviceReviewReady(requiresCollaborationPlan(collab), {
      getPlan: () => { throw planNotFound(); }, onBlocked: failingAudit,
    }),
    (error: unknown) => error === offline,
  );
  // 普通无计划队形反测：缺 wiring/缺计划均返回 undefined 兼容放行，且不触发审计回调。
  const ordinaryAudited: ReviewReadyBlockReason[] = [];
  const ordinaryAudit = (reason: ReviewReadyBlockReason): void => { ordinaryAudited.push(reason); };
  assert.equal(serviceReviewReady(requiresCollaborationPlan(ordinary), {
    wiringAvailable: false, onBlocked: ordinaryAudit,
  }), undefined);
  assert.equal(serviceReviewReady(requiresCollaborationPlan(ordinary), {
    getPlan: () => { throw planNotFound(); }, onBlocked: ordinaryAudit,
  }), undefined);
  assert.deepEqual(ordinaryAudited, []);
});
