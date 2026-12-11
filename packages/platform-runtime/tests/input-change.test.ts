import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InputChangeKind, InputChangeEvent, InputChangeResult, InputChangeEffects, InputChangeState,
  InputChangeCheck, InputReleaseCheck, InputChangeError,
  openInputGeneration, applyInputChange, canConsumeHandoff, canProceedStep, canMergeResult,
  releaseCasToken, assertReleaseCas, inputChangeNotices, newRunReference, recordInputSpend,
} from '../src/input-change/index.js';

const expectOk = (result: InputChangeResult): { state: InputChangeState; effects: InputChangeEffects } => {
  assert.equal(result.ok, true, `期望成功，实际 ${JSON.stringify(result)}`);
  return result;
};

const expectCode = (result: InputChangeResult | InputChangeCheck | InputReleaseCheck, expected: string): void => {
  assert.equal(result.ok, false, `期望 ${expected}，实际成功`);
  assert.equal(result.code, expected);
};

/** 断言抛出的是指定 code 的 InputChangeError。 */
const expectInputChangeError = (action: () => void, code: string): void => {
  assert.throws(action, (error: unknown) => error instanceof InputChangeError && error.code === code);
};

const event = (kind: InputChangeKind, effectiveSeq: number, overrides: Partial<InputChangeEvent> = {}): InputChangeEvent => ({
  eventId: `evt-${effectiveSeq}`,
  kind,
  sourceRevision: `rev-${effectiveSeq}`,
  targetWorkId: 'work-1',
  generation: 1,
  effectiveSeq,
  at: `t${effectiveSeq}`,
  actorId: 'actor-1',
  ...overrides,
});

const open = (): InputChangeState => openInputGeneration({ workId: 'work-1', baselineDigest: 'digest-1', at: 't0' });

test('来源新版不改变冻结代次，步骤与交接件照常可用并给出提示', () => {
  const base = open();
  const { state, effects } = expectOk(applyInputChange(base, event('SOURCE_NEW_VERSION', 1)));
  assert.equal(state.activeGeneration, 1);
  assert.equal(state.lastEffectiveSeq, 1);
  assert.deepEqual([...state.generations], [...base.generations]);
  assert.equal(effects.generationChanged, false);
  assert.deepEqual([...effects.consumptionBlockedGenerations], []);
  assert.deepEqual([...effects.pausedSteps], []);
  assert.deepEqual(effects.budgetRefunded, 0);
  assert.deepEqual([...effects.notices], ['SOURCE_NEW_VERSION_AVAILABLE']);
  assert.equal(canProceedStep(state, { generation: 1, stepId: 'draft' }).ok, true);
  assert.equal(canConsumeHandoff(state, { generation: 1 }).ok, true);
  assert.deepEqual([...inputChangeNotices(state)], ['SOURCE_NEW_VERSION_AVAILABLE']);
});

test('显式替换建新基线代次并封存旧代', () => {
  const { state, effects } = expectOk(applyInputChange(open(), event('EXPLICIT_REPLACE', 1)));
  assert.equal(state.activeGeneration, 2);
  assert.equal(effects.generationChanged, true);
  assert.equal(effects.sealedGeneration, 1);
  const oldGeneration = state.generations.find((record) => record.generation === 1);
  const newGeneration = state.generations.find((record) => record.generation === 2);
  assert.equal(oldGeneration?.state, 'SEALED');
  assert.equal(oldGeneration?.supersededBy, 2);
  assert.equal(oldGeneration?.sealedAt, 't1');
  assert.equal(newGeneration?.state, 'ACTIVE');
  assert.equal(newGeneration?.baselineDigest, 'rev-1');
});

test('旧代交接件不能被消费，但事件与代次记录仍可查（审计引用保留）', () => {
  const { state } = expectOk(applyInputChange(open(), event('EXPLICIT_REPLACE', 1)));
  expectCode(canConsumeHandoff(state, { generation: 1 }), 'INPUT_GENERATION_INACTIVE');
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0]?.kind, 'EXPLICIT_REPLACE');
  assert.equal(state.generations.some((record) => record.generation === 1), true);
});

test('旧代结果不能并入新代，当前代结果可以并入', () => {
  const { state } = expectOk(applyInputChange(open(), event('EXPLICIT_REPLACE', 1)));
  expectCode(canMergeResult(state, { fromGeneration: 1 }), 'INPUT_RESULT_MERGE_BLOCKED');
  assert.equal(canMergeResult(state, { fromGeneration: 2 }).ok, true);
});

test('封存代令牌不能放行，当前代令牌能放行', () => {
  const base = open();
  const staleToken = releaseCasToken(base);
  const { state } = expectOk(applyInputChange(base, event('EXPLICIT_REPLACE', 1)));
  expectCode(assertReleaseCas(state, staleToken), 'INPUT_RELEASE_CAS_STALE');
  const approval = assertReleaseCas(state, releaseCasToken(state));
  assert.equal(approval.ok, true);
  if (approval.ok) {
    assert.equal(approval.generation, 2);
    assert.equal(approval.effectiveSeq, 1);
  }
});

test('改范围与显式替换是不同种类，但效果同为换代并封存旧代', () => {
  const kinds: InputChangeKind[] = ['EXPLICIT_REPLACE', 'SCOPE_CHANGE'];
  assert.notEqual(kinds[0], kinds[1]);
  for (const kind of kinds) {
    const { state, effects } = expectOk(applyInputChange(open(), event(kind, 1)));
    assert.equal(state.activeGeneration, 2);
    assert.equal(effects.generationChanged, true);
    assert.equal(effects.sealedGeneration, 1);
    assert.equal(state.generations.find((record) => record.generation === 1)?.state, 'SEALED');
  }
});

test('强制失效围堵消费、暂停指定步骤、登记已交付影响且预算不退', () => {
  const base = open();
  const { state, effects } = expectOk(applyInputChange(base, event('FORCE_INVALIDATE', 1, {
    reason: '撤权',
    affectedStepIds: ['draft', 'feed-a'],
    delivered: [{ packageId: 'pkg-a', version: '1.0.0' }, { packageId: 'pkg-b', version: '2.0.0' }],
  })));
  assert.equal(state.activeGeneration, 1);
  assert.equal(state.generations[0]?.state, 'INVALIDATED');
  expectCode(canConsumeHandoff(state, { generation: 1 }), 'INPUT_GENERATION_INACTIVE');
  expectCode(canProceedStep(state, { generation: 1, stepId: 'draft' }), 'INPUT_STEP_PAUSED');
  expectCode(canProceedStep(state, { generation: 1, stepId: 'feed-a' }), 'INPUT_STEP_PAUSED');
  expectCode(canProceedStep(state, { generation: 1, stepId: 'integrate' }), 'INPUT_GENERATION_INACTIVE');
  assert.equal(state.pausedSteps.length, 2);
  assert.equal(state.deliveredImpact.length, 2);
  assert.deepEqual([...state.deliveredImpact.map((item) => item.trace)], ['PENDING', 'PENDING']);
  assert.deepEqual([...effects.pausedSteps.map((step) => step.stepId)], ['draft', 'feed-a']);
  assert.equal(effects.budgetRefunded, 0);
  assert.equal(state.spentBudget, base.spentBudget);
  assert.deepEqual([...effects.notices], ['INPUT_INVALIDATED', 'STEPS_PAUSED', 'DELIVERED_IMPACT_PENDING']);
});

test('取令牌后注入强制失效再放行：旧令牌过期，当前新令牌也被围堵', () => {
  const base = open();
  const token = releaseCasToken(base);
  const { state } = expectOk(applyInputChange(base, event('FORCE_INVALIDATE', 1, { affectedStepIds: [] })));
  expectCode(assertReleaseCas(state, token), 'INPUT_RELEASE_CAS_STALE');
  expectCode(assertReleaseCas(state, releaseCasToken(state)), 'INPUT_RELEASE_BLOCKED');
});

test('生效序号跳号被拒且状态不变', () => {
  const base = open();
  const result = applyInputChange(base, event('SOURCE_NEW_VERSION', 2));
  expectCode(result, 'INPUT_CHANGE_EVENT_OUT_OF_ORDER');
  assert.equal(base.events.length, 0);
});

test('目标 Work 不符被拒', () => {
  const result = applyInputChange(open(), event('SOURCE_NEW_VERSION', 1, { targetWorkId: 'work-2' }));
  expectCode(result, 'INPUT_CHANGE_TARGET_MISMATCH');
});

test('事件代次不是当前代被拒', () => {
  const result = applyInputChange(open(), event('SOURCE_NEW_VERSION', 1, { generation: 2 }));
  expectCode(result, 'INPUT_CHANGE_GENERATION_STALE');
});

test('依次注入来源新版、显式替换、对新代强制失效后的各项判定', () => {
  let state = open();
  state = expectOk(applyInputChange(state, event('SOURCE_NEW_VERSION', 1))).state;
  state = expectOk(applyInputChange(state, event('EXPLICIT_REPLACE', 2))).state;
  state = expectOk(applyInputChange(state, event('FORCE_INVALIDATE', 3, {
    generation: 2,
    affectedStepIds: ['integrate'],
    delivered: [{ packageId: 'pkg-a', version: '3.0.0' }],
  }))).state;
  assert.equal(state.activeGeneration, 2);
  assert.equal(state.lastEffectiveSeq, 3);
  assert.equal(state.generations.find((record) => record.generation === 1)?.state, 'SEALED');
  assert.equal(state.generations.find((record) => record.generation === 2)?.state, 'INVALIDATED');
  assert.deepEqual([...state.events.map((item) => item.kind)],
    ['SOURCE_NEW_VERSION', 'EXPLICIT_REPLACE', 'FORCE_INVALIDATE']);
  expectCode(canConsumeHandoff(state, { generation: 2 }), 'INPUT_GENERATION_INACTIVE');
  expectCode(canMergeResult(state, { fromGeneration: 2 }), 'INPUT_RESULT_MERGE_BLOCKED');
  expectCode(canMergeResult(state, { fromGeneration: 1 }), 'INPUT_RESULT_MERGE_BLOCKED');
  expectCode(canProceedStep(state, { generation: 2, stepId: 'integrate' }), 'INPUT_STEP_PAUSED');
  expectCode(canProceedStep(state, { generation: 1, stepId: 'integrate' }), 'INPUT_GENERATION_INACTIVE');
  assert.deepEqual([...inputChangeNotices(state)], ['INPUT_INVALIDATED', 'STEPS_PAUSED', 'DELIVERED_IMPACT_PENDING']);
  assert.deepEqual(newRunReference(state), {
    workId: 'work-1', generation: 2, baselineDigest: 'rev-2', afterEffectiveSeq: 3,
  });
});

test('newRunReference 初始输出当前代次、基线摘要与零事件水位', () => {
  assert.deepEqual(newRunReference(open()), {
    workId: 'work-1', generation: 1, baselineDigest: 'digest-1', afterEffectiveSeq: 0,
  });
});

test('inputChangeNotices 按状态分支：初始与换代后均无挂起提示', () => {
  assert.deepEqual([...inputChangeNotices(open())], []);
  const { state } = expectOk(applyInputChange(open(), event('EXPLICIT_REPLACE', 1)));
  assert.deepEqual([...inputChangeNotices(state)], []);
});

test('输入状态不被改动，结果对象全部冻结', () => {
  const base = open();
  const { state } = expectOk(applyInputChange(base, event('EXPLICIT_REPLACE', 1)));
  assert.equal(base.events.length, 0);
  assert.equal(base.activeGeneration, 1);
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.generations), true);
  assert.equal(Object.isFrozen(state.events), true);
});

test('强制失效后再换代：旧代保持 INVALIDATED，不被改写为 SEALED', () => {
  const invalidated = expectOk(applyInputChange(open(), event('FORCE_INVALIDATE', 1, {
    affectedStepIds: ['draft'],
  }))).state;
  assert.equal(invalidated.generations[0]?.state, 'INVALIDATED');
  const { state, effects } = expectOk(applyInputChange(invalidated, event('EXPLICIT_REPLACE', 2)));
  assert.equal(state.activeGeneration, 2);
  assert.equal(state.generations.find((record) => record.generation === 1)?.state, 'INVALIDATED');
  assert.equal(state.generations.find((record) => record.generation === 1)?.supersededBy, undefined);
  assert.equal(state.generations.find((record) => record.generation === 2)?.state, 'ACTIVE');
  assert.equal(effects.sealedGeneration, undefined);
});

test('事件内嵌数组深拷贝并冻结：外部改动原数组不影响已登记事件', () => {
  const affectedStepIds: string[] = ['draft', 'feed-a'];
  const delivered: { packageId: string; version: string }[] = [{ packageId: 'pkg-a', version: '1.0.0' }];
  const { state } = expectOk(applyInputChange(open(), event('FORCE_INVALIDATE', 1, { affectedStepIds, delivered })));
  affectedStepIds.push('integrate');
  affectedStepIds[0] = 'mutated';
  delivered.push({ packageId: 'pkg-b', version: '2.0.0' });
  delivered[0] = { packageId: 'mutated', version: '9.9.9' };
  const registered = state.events[0];
  assert.ok(registered);
  assert.deepEqual([...(registered.affectedStepIds ?? [])], ['draft', 'feed-a']);
  assert.deepEqual(registered.delivered?.map((item) => `${item.packageId}@${item.version}`), ['pkg-a@1.0.0']);
  assert.equal(Object.isFrozen(registered.affectedStepIds), true);
  assert.equal(Object.isFrozen(registered.delivered), true);
  assert.equal(Object.isFrozen(registered.delivered?.[0]), true);
  if (registered.affectedStepIds) assert.equal(Reflect.set(registered.affectedStepIds, 0, 'x'), false);
  const firstDelivered = registered.delivered?.[0];
  if (firstDelivered) assert.equal(Reflect.set(firstDelivered, 'packageId', 'x'), false);
  assert.deepEqual([...affectedStepIds], ['mutated', 'feed-a', 'integrate']);
  assert.equal(affectedStepIds[0], 'mutated');
  assert.equal(delivered[0]?.packageId, 'mutated');
});

test('步骤暂停按代次与步骤号成对匹配，新一代同名步骤不被旧代暂停阻挡', () => {
  const invalidated = expectOk(applyInputChange(open(), event('FORCE_INVALIDATE', 1, {
    affectedStepIds: ['draft'],
  }))).state;
  expectCode(canProceedStep(invalidated, { generation: 1, stepId: 'draft' }), 'INPUT_STEP_PAUSED');
  expectCode(canProceedStep(invalidated, { generation: 1, stepId: 'integrate' }), 'INPUT_GENERATION_INACTIVE');
  const { state } = expectOk(applyInputChange(invalidated, event('EXPLICIT_REPLACE', 2)));
  assert.equal(canProceedStep(state, { generation: 2, stepId: 'draft' }).ok, true);
  expectCode(canProceedStep(state, { generation: 1, stepId: 'draft' }), 'INPUT_GENERATION_INACTIVE');
});

test('重复 eventId 登记抛 INPUT_CHANGE_EVENT_DUPLICATE，状态零写入', () => {
  const firstEvent = event('SOURCE_NEW_VERSION', 1);
  const first = expectOk(applyInputChange(open(), firstEvent)).state;
  expectInputChangeError(() => applyInputChange(first, firstEvent), 'INPUT_CHANGE_EVENT_DUPLICATE');
  assert.equal(first.events.length, 1);
  assert.equal(first.lastEffectiveSeq, 1);
  assert.equal(first.activeGeneration, 1);
  assert.equal(first.events[0]?.eventId, 'evt-1');
});

test('recordInputSpend 累加花费且其余字段不变', () => {
  const base = open();
  const afterZero = recordInputSpend(base, 0);
  const afterFirst = recordInputSpend(afterZero, 12.5);
  const afterSecond = recordInputSpend(afterFirst, 7);
  assert.equal(afterZero.spentBudget, 0);
  assert.equal(afterFirst.spentBudget, 12.5);
  assert.equal(afterSecond.spentBudget, 19.5);
  assert.equal(base.spentBudget, 0);
  assert.deepEqual(
    { ...afterSecond, spentBudget: 0 },
    { ...base, spentBudget: 0 },
  );
  assert.equal(Object.isFrozen(afterSecond), true);
});

test('recordInputSpend 拒绝负数与非有限金额，状态零写入', () => {
  const base = open();
  for (const amount of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expectInputChangeError(() => recordInputSpend(base, amount), 'INPUT_CHANGE_SPEND_INVALID');
    assert.equal(base.spentBudget, 0);
  }
});
