// EL-14 冻结角色上下文：生成/校验分离、JSON 往返、旧无件兼容、篡改与错配拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ORCHESTRATION_PLAN_SCHEMA, parseOrchestrationPlan } from '../src/orchestration/plan-schema.js';
import {
  createFrozenRoleContext,
  parseFrozenRoleContext,
  verifyFrozenRoleContext,
  FrozenRoleContextError,
  FROZEN_ROLE_CONTEXT_SCHEMA,
  FROZEN_ROLE_SOURCE,
  FROZEN_ROLE_CONTEXT_ERROR,
} from '../src/orchestration/frozen-role-context.js';

const SCENARIO_DIGEST = 'a'.repeat(64);

const stepOf = (stepId: string, roleId: string) => ({
  stepId,
  roleId,
  dependsOn: [],
  inputs: [],
  outputs: [`${stepId}-out`],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { tokens: 1000, durationMs: 60000 },
  started: false,
});

const basePlan = (): Record<string, unknown> => ({
  schema: ORCHESTRATION_PLAN_SCHEMA,
  planId: 'plan.edc.build',
  version: 1,
  scenarioId: 'edc.build',
  predicateRegistryRevision: 'control-generated/1',
  steps: [stepOf('lead', 'clinical.dbd'), stepOf('review', 'clinical.qc')],
  budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
});

const withContext = (
  plan: Record<string, unknown>,
  supplierRoles: readonly string[] = ['edc-builder'],
): Record<string, unknown> => {
  const steps = plan.steps as Record<string, unknown>[];
  const executionRoles = [...new Set(steps.map((step) => String(step.roleId)))];
  return {
    ...plan,
    frozenRoleContext: createFrozenRoleContext({
      scenarioId: 'edc.build',
      scenarioDigest: SCENARIO_DIGEST,
      supplierRoles,
      executionRoles,
      planWithoutContext: plan,
    }),
  };
};

const throwsCode = (action: () => unknown, code: string): void => {
  assert.throws(action, (error: unknown) => {
    const candidate = error as { code?: unknown; message?: unknown };
    return candidate.code === code || String(candidate.message ?? '').includes(code);
  });
};

const clone = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value));

test('生成后可经封闭解析与 JSON 往返，校验分离，旧无件计划解析不变', () => {
  const plan = withContext(basePlan());
  const parsed = parseOrchestrationPlan(plan);
  const roundTrip = parseOrchestrationPlan(JSON.parse(JSON.stringify(plan)));
  assert.deepEqual(roundTrip, parsed);
  const context = parsed.frozenRoleContext;
  assert.ok(context);
  assert.equal(context.schema, FROZEN_ROLE_CONTEXT_SCHEMA);
  assert.equal(context.roleSource, FROZEN_ROLE_SOURCE);
  assert.equal(context.scenarioId, 'edc.build');
  assert.equal(context.scenarioDigest, SCENARIO_DIGEST);
  assert.deepEqual(context.supplierRoles, ['edc-builder']);
  assert.deepEqual(context.executionRoles, ['clinical.dbd', 'clinical.qc']);
  assert.match(context.bindingDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(parseFrozenRoleContext(context), context);
  assert.deepEqual(verifyFrozenRoleContext(roundTrip), context);
  // 旧无件计划不补不改，解析与校验保持原行为。
  const legacy = basePlan();
  assert.equal(verifyFrozenRoleContext(legacy), undefined);
  const legacyParsed = parseOrchestrationPlan(legacy);
  assert.equal('frozenRoleContext' in legacyParsed, false);
  assert.deepEqual(legacyParsed.steps, parseOrchestrationPlan(roundTrip).steps);
});

test('改派式重绑：新版本重新生成上下文，旧绑定随版本/步骤失效', () => {
  const original = withContext(basePlan());
  const oldContext = parseOrchestrationPlan(original).frozenRoleContext;
  assert.ok(oldContext);
  const nextBase = clone(original);
  delete nextBase.frozenRoleContext;
  nextBase.version = 2;
  nextBase.parentVersion = 1;
  nextBase.steps = [stepOf('lead', 'clinical.qa'), stepOf('review', 'clinical.qc')];
  const rebound = withContext(nextBase);
  const parsedRebound = parseOrchestrationPlan(rebound);
  assert.deepEqual(parsedRebound.frozenRoleContext?.executionRoles, ['clinical.qa', 'clinical.qc']);
  assert.deepEqual(parsedRebound.frozenRoleContext?.supplierRoles, ['edc-builder']);
  assert.notEqual(parsedRebound.frozenRoleContext?.bindingDigest, oldContext.bindingDigest);
  // 旧上下文套到新版计划上：步骤与版本都被绑定摘要拒绝。
  const stale = { ...nextBase, frozenRoleContext: oldContext };
  throwsCode(() => parseOrchestrationPlan(stale), 'ORCHESTRATION_PLAN_INVALID');
  throwsCode(() => verifyFrozenRoleContext(stale), FROZEN_ROLE_CONTEXT_ERROR);
});

test('篡改计划字段或冻结件：budget、版本、步骤、摘要、未知键一律拒绝', () => {
  const frozen = withContext(basePlan());
  const budgetTampered = clone(frozen);
  (budgetTampered.budget as Record<string, unknown>).maxTokens = 999999;
  throwsCode(() => parseOrchestrationPlan(budgetTampered), 'ORCHESTRATION_PLAN_INVALID');

  const versionTampered = clone(frozen);
  versionTampered.version = 2;
  throwsCode(() => parseOrchestrationPlan(versionTampered), 'ORCHESTRATION_PLAN_INVALID');

  const stepTampered = clone(frozen);
  (stepTampered.steps as Record<string, unknown>[])[1].roleId = 'clinical.dm';
  throwsCode(() => parseOrchestrationPlan(stepTampered), 'ORCHESTRATION_PLAN_INVALID');

  const digestTampered = clone(frozen);
  const context = digestTampered.frozenRoleContext as Record<string, unknown>;
  context.bindingDigest = `${String(context.bindingDigest).slice(0, 63)}${String(context.bindingDigest).endsWith('0') ? '1' : '0'}`;
  throwsCode(() => parseOrchestrationPlan(digestTampered), 'ORCHESTRATION_PLAN_INVALID');

  const unknownKey = clone(frozen);
  (unknownKey.frozenRoleContext as Record<string, unknown>).extra = 'x';
  throwsCode(() => parseOrchestrationPlan(unknownKey), 'ORCHESTRATION_PLAN_INVALID');
});

test('生成与校验严拒空值、重复、别名混岗、错配与缺绑定摘要', () => {
  const plan = basePlan();
  const input = {
    scenarioId: 'edc.build',
    scenarioDigest: SCENARIO_DIGEST,
    supplierRoles: ['edc-builder'],
    executionRoles: ['clinical.dbd', 'clinical.qc'],
    planWithoutContext: plan,
  };
  throwsCode(() => createFrozenRoleContext({ ...input, supplierRoles: [] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, supplierRoles: ['edc-builder', 'edc-builder'] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, supplierRoles: ['clinical.dbd'] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, supplierRoles: ['edc-builder', 'clinical.dbd'] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, executionRoles: ['clinical.dbd', 'clinical.dbd'] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, executionRoles: ['edc-builder'] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, executionRoles: ['clinical.edc-builder'] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, executionRoles: ['clinical.dbd'] }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, scenarioId: 'dvp.distill' }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, scenarioDigest: 'not-a-digest' }), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => createFrozenRoleContext({ ...input, planWithoutContext: withContext(plan) }), FROZEN_ROLE_CONTEXT_ERROR);

  // 别名清单本身允许 clinical.edc-builder；别名与规范名分列于供材/执行两侧即混岗拒绝。
  const aliasContext = createFrozenRoleContext({ ...input, supplierRoles: ['clinical.edc-builder'] });
  assert.deepEqual(aliasContext.supplierRoles, ['clinical.edc-builder']);
  const aliasPlan = { ...plan, frozenRoleContext: aliasContext };
  assert.deepEqual(verifyFrozenRoleContext(aliasPlan), aliasContext);
  const mixedStepsPlan = {
    ...aliasPlan,
    steps: [stepOf('lead', 'clinical.edc-builder'), stepOf('review', 'clinical.qc')],
  };
  throwsCode(() => parseOrchestrationPlan(mixedStepsPlan), 'ORCHESTRATION_PLAN_INVALID');
  throwsCode(() => verifyFrozenRoleContext(mixedStepsPlan), FROZEN_ROLE_CONTEXT_ERROR);

  const missingDigest = clone(withContext(plan));
  delete (missingDigest.frozenRoleContext as Record<string, unknown>).bindingDigest;
  throwsCode(() => parseOrchestrationPlan(missingDigest), 'ORCHESTRATION_PLAN_INVALID');
  throwsCode(() => parseFrozenRoleContext(null), FROZEN_ROLE_CONTEXT_ERROR);
  throwsCode(() => parseFrozenRoleContext({}), FROZEN_ROLE_CONTEXT_ERROR);

  const error = new FrozenRoleContextError(FROZEN_ROLE_CONTEXT_ERROR, 'detail');
  assert.equal(error.code, FROZEN_ROLE_CONTEXT_ERROR);
  assert.equal(error.name, 'FrozenRoleContextError');
});

test('保留名 trim+lowercase 变体禁入执行清单/步骤/重绑：供材仅规范，其他 ID 精确，历史无冻结不改', () => {
  const plan = basePlan();
  const input = {
    scenarioId: 'edc.build',
    scenarioDigest: SCENARIO_DIGEST,
    supplierRoles: ['edc-builder'],
    executionRoles: ['clinical.dbd', 'clinical.qc'],
    planWithoutContext: plan,
  };
  const reservedVariants = [
    'EDC-Builder', 'EDC-BUILDER', 'eDc-BuIlDeR', 'Clinical.Edc-Builder', 'CLINICAL.EDC-BUILDER',
    'edc-builder', 'clinical.edc-builder', ' edc-builder ', 'clinical.edc-builder ',
  ];
  const nonCanonicalSupply = reservedVariants.filter((roleId) => roleId !== 'edc-builder' && roleId !== 'clinical.edc-builder');
  for (const variant of reservedVariants) {
    // 执行清单与冻结件封闭解析都拒保留名变体（含规范名本身也不得当执行）。
    throwsCode(() => createFrozenRoleContext({ ...input, executionRoles: ['clinical.dbd', variant] }), FROZEN_ROLE_CONTEXT_ERROR);
    throwsCode(() => parseFrozenRoleContext({
      schema: FROZEN_ROLE_CONTEXT_SCHEMA,
      scenarioId: 'edc.build',
      scenarioDigest: SCENARIO_DIGEST,
      supplierRoles: ['edc-builder'],
      executionRoles: ['clinical.dbd', variant],
      roleSource: FROZEN_ROLE_SOURCE,
      bindingDigest: 'a'.repeat(64),
    }), FROZEN_ROLE_CONTEXT_ERROR);
    // 计划步骤混入变体：冻结校验拒绝。
    const frozen = withContext(plan);
    const tampered = clone(frozen);
    (tampered.steps as Record<string, unknown>[])[0].roleId = variant;
    throwsCode(() => parseOrchestrationPlan(tampered), 'ORCHESTRATION_PLAN_INVALID');
    throwsCode(() => verifyFrozenRoleContext(tampered), FROZEN_ROLE_CONTEXT_ERROR);
    // 改派式重绑：新版本步骤/执行清单带变体同样拒。
    const nextBase = clone(frozen);
    delete nextBase.frozenRoleContext;
    nextBase.version = 2;
    nextBase.parentVersion = 1;
    nextBase.steps = [stepOf('lead', variant), stepOf('review', 'clinical.qc')];
    throwsCode(() => withContext(nextBase), FROZEN_ROLE_CONTEXT_ERROR);
  }
  for (const variant of nonCanonicalSupply) {
    // 供材只认规范名，大小写/空白变体一律拒。
    throwsCode(() => createFrozenRoleContext({ ...input, supplierRoles: [variant] }), FROZEN_ROLE_CONTEXT_ERROR);
    throwsCode(() => parseFrozenRoleContext({
      schema: FROZEN_ROLE_CONTEXT_SCHEMA,
      scenarioId: 'edc.build',
      scenarioDigest: SCENARIO_DIGEST,
      supplierRoles: [variant],
      executionRoles: ['clinical.dbd', 'clinical.qc'],
      roleSource: FROZEN_ROLE_SOURCE,
      bindingDigest: 'a'.repeat(64),
    }), FROZEN_ROLE_CONTEXT_ERROR);
  }
  // 规范供材名照旧可声明。
  for (const canonical of ['edc-builder', 'clinical.edc-builder']) {
    assert.deepEqual(createFrozenRoleContext({ ...input, supplierRoles: [canonical] }).supplierRoles, [canonical]);
  }
  // 其他 ID 精确：不改写、不归一，大小写不同视为另一 ID 且重绑可用。
  const exactPlan = {
    ...plan,
    steps: [stepOf('lead', 'Clinical.QA'), stepOf('review', 'clinical.qc')],
  };
  const exactContext = createFrozenRoleContext({ ...input, executionRoles: ['Clinical.QA', 'clinical.qc'], planWithoutContext: exactPlan });
  assert.deepEqual(exactContext.executionRoles, ['Clinical.QA', 'clinical.qc']);
  assert.ok(parseOrchestrationPlan({ ...exactPlan, frozenRoleContext: exactContext }).frozenRoleContext);
  // 历史无冻结计划不追溯：不带 frozenRoleContext 的旧计划校验仍返回 undefined。
  const legacyVariant = { ...plan, steps: [stepOf('lead', 'EDC-Builder'), stepOf('review', 'clinical.qc')] };
  assert.equal(verifyFrozenRoleContext(legacyVariant), undefined);
});
