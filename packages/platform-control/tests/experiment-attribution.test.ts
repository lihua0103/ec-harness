// TRN-01 收益分账与锁版本复算：三类收益各自立项、换模型必换实验、KNOWLEDGE 锁同底座与知识版本、
// 留出集泄漏拒绝立项、按锁定版本只读复算（不重跑训练）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BENEFIT_LANES,
  recomputeWithLockedVersions,
  registerExperiment,
  validateExperiment,
  type EvaluationExperiment,
  type ExperimentResultRecord,
} from '../src/training/experiment-attribution.js';

const digest = (char: string) => char.repeat(64);

const experimentOf = (overrides: Partial<EvaluationExperiment> = {}): EvaluationExperiment => ({
  experimentId: 'exp-knowledge-1',
  lane: 'KNOWLEDGE',
  setId: 'set-r1',
  model: { selectionId: 'model-base-a', runtimeBundleDigest: digest('d') },
  holdout: {
    holdoutId: 'holdout-1',
    samples: [
      { caseId: 'case-h1', visibility: 'HELDOUT', pairWith: 'case-t1' },
      { caseId: 'case-t1', visibility: 'HELDOUT', pairWith: 'case-h1' },
    ],
  },
  scoringMaster: { masterRef: 'master:scoring-1', masterDigest: digest('a') },
  knowledgeLock: { baseVersion: 'model-base-a', knowledgeVersion: 'kn-2026-12-01' },
  ...overrides,
});

const noTraining = { trainingSampleIds: [] as string[] };

test('三类收益分开立项：封闭枚举与 KNOWLEDGE 实验带锁版本通过校验', () => {
  assert.deepEqual(BENEFIT_LANES, ['KNOWLEDGE', 'MODEL', 'COLLABORATION']);
  assert.deepEqual(validateExperiment(experimentOf(), noTraining), { ok: true });
  assert.deepEqual(
    validateExperiment(experimentOf({ lane: 'MODEL', knowledgeLock: undefined }), noTraining),
    { ok: true },
  );
  assert.deepEqual(
    validateExperiment(experimentOf({ lane: 'COLLABORATION', knowledgeLock: undefined }), noTraining),
    { ok: true },
  );
  assert.deepEqual(
    validateExperiment(experimentOf({ lane: 'OTHER' as never }), noTraining),
    { ok: false, code: 'EXPERIMENT_LANE_INVALID' },
  );
});

test('留出集必须非空、标记 HELDOUT 且可配对', () => {
  assert.deepEqual(
    validateExperiment(experimentOf({ holdout: { holdoutId: 'holdout-1', samples: [] } }), noTraining),
    { ok: false, code: 'EXPERIMENT_HOLDOUT_EMPTY' },
  );
  const notMarked = experimentOf({
    holdout: {
      holdoutId: 'holdout-1',
      samples: [
        { caseId: 'case-h1', visibility: 'TRAINED' as never, pairWith: 'case-t1' },
        { caseId: 'case-t1', visibility: 'HELDOUT', pairWith: 'case-h1' },
      ],
    },
  });
  assert.deepEqual(validateExperiment(notMarked, noTraining), {
    ok: false,
    code: 'EXPERIMENT_HOLDOUT_NOT_MARKED',
  });
  const unpaired = experimentOf({
    holdout: {
      holdoutId: 'holdout-1',
      samples: [
        { caseId: 'case-h1', visibility: 'HELDOUT', pairWith: 'case-gone' },
        { caseId: 'case-t1', visibility: 'HELDOUT', pairWith: 'case-h1' },
      ],
    },
  });
  assert.deepEqual(validateExperiment(unpaired, noTraining), {
    ok: false,
    code: 'EXPERIMENT_HOLDOUT_UNPAIRED',
  });
});

test('评分母本只记引用与摘要，缺摘要即不立项', () => {
  const missingDigest = experimentOf({ scoringMaster: { masterRef: 'master:scoring-1', masterDigest: '' } });
  assert.deepEqual(validateExperiment(missingDigest, noTraining), {
    ok: false,
    code: 'EXPERIMENT_MASTER_REF_MISSING',
  });
  const missingRef = experimentOf({ scoringMaster: { masterRef: ' ', masterDigest: digest('a') } });
  assert.deepEqual(validateExperiment(missingRef, noTraining), {
    ok: false,
    code: 'EXPERIMENT_MASTER_REF_MISSING',
  });
});

test('KNOWLEDGE 实验必须锁同底座与知识版本', () => {
  assert.deepEqual(validateExperiment(experimentOf({ knowledgeLock: undefined }), noTraining), {
    ok: false,
    code: 'EXPERIMENT_KNOWLEDGE_LOCK_MISSING',
  });
  const blankKnowledge = experimentOf({
    knowledgeLock: { baseVersion: 'model-base-a', knowledgeVersion: '' },
  });
  assert.deepEqual(validateExperiment(blankKnowledge, noTraining), {
    ok: false,
    code: 'EXPERIMENT_KNOWLEDGE_LOCK_MISSING',
  });
  const otherBase = experimentOf({
    knowledgeLock: { baseVersion: 'model-base-b', knowledgeVersion: 'kn-2026-12-01' },
  });
  assert.deepEqual(validateExperiment(otherBase, noTraining), {
    ok: false,
    code: 'EXPERIMENT_KNOWLEDGE_LOCK_BASE_MISMATCH',
  });
});

test('训练/开发看过的样本进入留出集：拒绝立项并列出泄漏项', () => {
  const verdict = validateExperiment(experimentOf(), { trainingSampleIds: ['case-x', 'case-h1'] });
  assert.deepEqual(verdict, { ok: false, code: 'TRAINING_HELDOUT_LEAKED', details: ['case-h1'] });
  const modelLane = experimentOf({ lane: 'MODEL', knowledgeLock: undefined });
  assert.deepEqual(validateExperiment(modelLane, { trainingSampleIds: ['case-t1'] }), {
    ok: false,
    code: 'TRAINING_HELDOUT_LEAKED',
    details: ['case-t1'],
  });
});

test('换模型必须另开实验：同一实验改底座被拒，新实验可换底座', () => {
  const registry = [experimentOf()];
  const sameBase = registerExperiment(registry, experimentOf({ setId: 'set-r2' }), noTraining);
  assert.equal(sameBase.ok, true);
  assert.equal(sameBase.ok && sameBase.registry.length, 1, '同实验原位替换，不新增登记');
  assert.equal(sameBase.ok && sameBase.registry[0].setId, 'set-r2');

  const switched = registerExperiment(
    registry,
    experimentOf({
      model: { selectionId: 'model-base-b', runtimeBundleDigest: digest('e') },
      knowledgeLock: { baseVersion: 'model-base-b', knowledgeVersion: 'kn-2026-12-01' },
    }),
    noTraining,
  );
  assert.deepEqual(switched, { ok: false, code: 'EXPERIMENT_MODEL_SWITCHED' });

  const newExperiment = registerExperiment(
    registry,
    experimentOf({
      experimentId: 'exp-model-2',
      lane: 'MODEL',
      knowledgeLock: undefined,
      model: { selectionId: 'model-base-b', runtimeBundleDigest: digest('e') },
    }),
    noTraining,
  );
  assert.equal(newExperiment.ok, true);
  assert.equal(newExperiment.ok && newExperiment.registry.length, 2, '换底座另开实验');
});

test('按锁定的底座版本与知识版本只读复算：按版本筛、同用例同臂只算一次、不重跑训练', () => {
  const experiment = experimentOf();
  const results: ExperimentResultRecord[] = [
    { experimentId: 'exp-knowledge-1', caseId: 'case-h1', arm: 'treatment', baseVersion: 'model-base-a', knowledgeVersion: 'kn-2026-12-01', passed: true },
    { experimentId: 'exp-knowledge-1', caseId: 'case-h1', arm: 'treatment', baseVersion: 'model-base-a', knowledgeVersion: 'kn-2026-12-01', passed: true },
    { experimentId: 'exp-knowledge-1', caseId: 'case-h1', arm: 'control', baseVersion: 'model-base-a', knowledgeVersion: 'kn-2026-12-01', passed: false },
    { experimentId: 'exp-knowledge-1', caseId: 'case-h1', arm: 'treatment', baseVersion: 'model-base-a', knowledgeVersion: 'kn-2026-12-02', passed: false },
    { experimentId: 'exp-knowledge-1', caseId: 'case-h1', arm: 'treatment', baseVersion: 'model-base-b', knowledgeVersion: 'kn-2026-12-01', passed: false },
    { experimentId: 'exp-other', caseId: 'case-h1', arm: 'treatment', baseVersion: 'model-base-a', knowledgeVersion: 'kn-2026-12-01', passed: false },
  ];
  const verdict = recomputeWithLockedVersions(experiment, results, {
    baseVersion: 'model-base-a',
    knowledgeVersion: 'kn-2026-12-01',
  });
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.ok && verdict.recompute, {
    experimentId: 'exp-knowledge-1',
    setId: 'set-r1',
    baseVersion: 'model-base-a',
    knowledgeVersion: 'kn-2026-12-01',
    samples: 2,
    passRate: 0.5,
  });
});

test('复算入口只对 KNOWLEDGE 锁生效：版本不符与非 KNOWLEDGE 实验各自给码，无样本不伪装 0', () => {
  const experiment = experimentOf();
  assert.deepEqual(
    recomputeWithLockedVersions(experiment, [], {
      baseVersion: 'model-base-a',
      knowledgeVersion: 'kn-2026-12-02',
    }),
    { ok: false, code: 'EXPERIMENT_LOCK_VERSION_MISMATCH' },
  );
  assert.deepEqual(
    recomputeWithLockedVersions(experimentOf({ lane: 'MODEL', knowledgeLock: undefined }), [], {
      baseVersion: 'model-base-a',
      knowledgeVersion: 'kn-2026-12-01',
    }),
    { ok: false, code: 'EXPERIMENT_LOCK_NOT_APPLICABLE' },
  );
  const empty = recomputeWithLockedVersions(experiment, [], {
    baseVersion: 'model-base-a',
    knowledgeVersion: 'kn-2026-12-01',
  });
  assert.equal(empty.ok, true);
  assert.equal(empty.ok && empty.recompute.samples, 0);
  assert.equal(empty.ok && empty.recompute.passRate, null, '无样本给 null，不伪装 0');
});

test('自配、同编号重复登记、单向环配均不能用作独立留出证据',()=>{
  const item=(caseId:string,pairWith:string)=>({caseId,pairWith,visibility:'HELDOUT' as const});
  for (const samples of [
    [item('a','a')], [item('a','b'),item('a','b'),item('b','a')], [item('a','b'),item('b','c'),item('c','a')],
  ]) {
    const exp=experimentOf({holdout:{holdoutId:'h',samples}});
    const rejected={ok:false,code:'EXPERIMENT_HOLDOUT_UNPAIRED'};
    assert.deepEqual(validateExperiment(exp,noTraining),rejected);
    assert.deepEqual(recomputeWithLockedVersions(exp,[],exp.knowledgeLock!),rejected);
  }
});

test('锁版本复算拒绝同臂矛盾、非留出记录与类型不合法的判定',()=>{
  const exp=experimentOf();
  const result:ExperimentResultRecord={experimentId:exp.experimentId,caseId:'case-h1',
    arm:'treatment',...exp.knowledgeLock!,passed:true};
  const negative={...result,passed:false};
  for(const rows of [[result,negative],[negative,result]]) {
    assert.deepEqual(recomputeWithLockedVersions(exp,rows,exp.knowledgeLock!),{ok:false,code:'EXPERIMENT_RESULT_CONFLICT'});
  }
  for(const row of [{...result,caseId:'other'},{...result,arm:'unexpected' as never},{...result,passed:'true' as never}]) {
    assert.deepEqual(recomputeWithLockedVersions(exp,[row],exp.knowledgeLock!),{ok:false,code:'EXPERIMENT_RESULT_INVALID'});
  }
});
