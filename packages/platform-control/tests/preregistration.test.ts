// EL-16 预登记评测：运行前冻结摘要可复算、B≥2000、封存后不可改、逐项对账与配对键规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  DEFAULT_PAIRING_KEY_SPEC,
  EVAL_PREREG_FLAG,
  MIN_BOOTSTRAP_RESAMPLES,
  PAIRING_KEY_FIELDS,
  PREREGISTRATION_SCHEMA_VERSION,
  canonicalJson,
  computePreregistrationDigest,
  createPreregistration,
  evalPreregV1Enabled,
  expandChain,
  extractSamplePairings,
  verifyPreregistration,
  type Preregistration,
  type PreregistrationActual,
  type PreregistrationInput,
} from '../src/training/preregistration.js';

const code = (expected: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === expected;

const ARMS = [
  { armId: 'arm-collab', kind: 'collaboration' },
  { armId: 'arm-single', kind: 'single-run' },
  { armId: 'arm-fixed', kind: 'fixed-script' },
] as const;

const LOCKS = {
  lockedData: 'data:syn-2026-12',
  lockedApp: 'app:1.2.3',
  lockedBudget: 'budget:40-runs',
  lockedModelPolicy: 'policy:same-model',
  lockedKnowledgeVersion: 'kn:2026-12-01',
  lockedRoleVersions: [{ roleId: 'clinical.dm', version: 'v2' }, { roleId: 'clinical.dbd', version: 'v2' }],
};

function input(patch: Partial<PreregistrationInput> = {}): PreregistrationInput {
  return {
    evaluationSet: { setId: 'eval-syn-1', version: 1, caseIds: ['case-1', 'case-2'] },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: [...ARMS],
    strata: ['sheet:dm', 'sheet:dbd'],
    primaryMetric: { name: 'clinical_case_pass_rate', direction: 'higher-is-better' },
    delta: 0.1,
    stoppingRule: 'fixed-cluster-budget',
    power: { target: 0.8, alpha: 0.05 },
    seed: 42,
    B: 2000,
    minClusters: { dm: 12, dbd: 12 },
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    ...LOCKS,
    now: '2026-12-22T09:00:00.000Z',
    ...patch,
  } as PreregistrationInput;
}

function sealedPrereg(patch: Partial<PreregistrationInput> = {}): Preregistration {
  return createPreregistration(input(patch)).seal();
}

/** S5/r2 逐 (sample,arm) 唯一 Run 事实 id：一个 Run 不得复用到多样本/多臂评分回执。 */
const receiptRunIdOf = (sampleId: string, armId: string): string => `run-${sampleId}-${armId}`;

function actual(prereg: Preregistration, patch: Partial<PreregistrationActual> = {}): PreregistrationActual {
  const armIds = ['arm-collab', 'arm-single', 'arm-fixed'];
  const receipts = ['case-1', 'case-2'].flatMap((sampleId) =>
    armIds.map((armId) => ({
      receiptId: `r-${sampleId}-${armId}`, sampleId, armId,
      runId: receiptRunIdOf(sampleId, armId), score: 0.9,
    })));
  return {
    runIds: receipts.map((receipt) => receipt.runId),
    sampleIds: ['case-1', 'case-2'],
    scoringReceipts: receipts,
    ...LOCKS,
    ...patch,
  };
}

test('开关 EVAL_PREREG_V1 默认关闭', () => {
  assert.equal(EVAL_PREREG_FLAG, 'EVAL_PREREG_V1');
  assert.equal(evalPreregV1Enabled({}), false);
  assert.equal(evalPreregV1Enabled({ EVAL_PREREG_V1: '0' }), false);
  assert.equal(evalPreregV1Enabled({ EVAL_PREREG_V1: '1' }), true);
  assert.equal(evalPreregV1Enabled({ EVAL_PREREG_V1: 'true' }), true);
});

test('预登记摘要可复算（规范化排序 JSON + sha256），封存前可读', () => {
  const prereg = createPreregistration(input());
  assert.equal(prereg.schemaVersion, PREREGISTRATION_SCHEMA_VERSION);
  assert.equal(prereg.B, MIN_BOOTSTRAP_RESAMPLES);
  assert.equal(prereg.sealed, false);
  assert.equal(prereg.delta, 0.1);
  assert.match(prereg.preregistrationDigest, /^[a-f0-9]{64}$/);
  assert.equal(computePreregistrationDigest(prereg), prereg.preregistrationDigest);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  // 重新用同一输入创建应得到同一摘要。
  const again = createPreregistration(input());
  assert.equal(again.preregistrationDigest, prereg.preregistrationDigest);
  assert.equal(again.preregistrationId, prereg.preregistrationId);
});

test('B < 2000 或最小簇数无效按 INSUFFICIENT_EVIDENCE 拒绝', () => {
  assert.throws(() => createPreregistration(input({ B: 1999 })), code('INSUFFICIENT_EVIDENCE'));
  assert.throws(() => createPreregistration(input({ B: 0 })), code('INSUFFICIENT_EVIDENCE'));
  assert.throws(() => createPreregistration(input({ minClusters: 0 })), code('INSUFFICIENT_EVIDENCE'));
  assert.throws(() => createPreregistration(input({ minClusters: { dm: 0 } })), code('INSUFFICIENT_EVIDENCE'));
  const ok = createPreregistration(input({ B: 2500 }));
  assert.equal(ok.B, 2500);
});

test('缺少必备臂/锁定字段/配对键或敏感性计划不合规被拒', () => {
  assert.throws(
    () => createPreregistration(input({ arms: ARMS.slice(0, 2) })),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({ lockedData: '' })),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({ lockedRoleVersions: [] })),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({ pairingKeySpec: { fields: [...PAIRING_KEY_FIELDS, 'armId'] } })),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({ sensitivityPlan: ['exclude', 'best-case'] })),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({ seed: -1 })),
    code('PREREGISTRATION_INVALID'),
  );
});

test('strata 映射：校验层/用例并映射到 case→strata；与评测集用例不一致拒绝；旧版字符串数组仍可封存', () => {
  const mapping = {
    layers: [
      { layer: 'sheet:dm', caseIds: ['case-1'] },
      { layer: 'sheet:dbd', caseIds: ['case-2'] },
    ],
  };
  const sealed = sealedPrereg({ strata: mapping as never, minClusters: 12 });
  assert.deepEqual(sealed.strata, mapping);
  assert.equal(computePreregistrationDigest(sealed), sealed.preregistrationDigest);
  // 换映射必然改变摘要（防事后改分层）。
  const other = sealedPrereg({
    strata: { layers: [{ layer: 'sheet:all', caseIds: ['case-1', 'case-2'] }] } as never,
    minClusters: 12,
  });
  assert.notEqual(other.preregistrationDigest, sealed.preregistrationDigest);
  assert.throws(
    () => createPreregistration(input({ strata: { layers: [{ layer: 'sheet:dm', caseIds: ['case-1'] }] } as never })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => createPreregistration(input({
      evaluationSet: { setId: 'eval-syn-1', caseIds: ['case-1', 'case-2', 'case-3'] },
      strata: mapping as never,
    })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => createPreregistration(input({
      strata: { layers: [
        { layer: 'sheet:dm', caseIds: ['case-1', 'case-2'] },
        { layer: 'sheet:dm', caseIds: ['case-2'] },
      ] } as never,
    })),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({
      strata: { layers: [
        { layer: 'sheet:dm', caseIds: ['case-1', 'case-2'] },
        { layer: 'sheet:dbd', caseIds: ['case-2'] },
      ] } as never,
    })),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({
      strata: mapping as never,
      minClusters: { 'sheet:dm': 12 } as never,
    })),
    code('INSUFFICIENT_EVIDENCE'),
  );
  // 旧版字符串数组仍接受（无 case 映射，评测闸按证据不足拒绝，兼容已有封存）。
  assert.deepEqual(sealedPrereg({ strata: ['sheet:dm', 'sheet:dbd'] }).strata, ['sheet:dm', 'sheet:dbd']);
});

test('污染基准声明：空集合须显式 noHistory；三源齐备且不得与空/非空矛盾；缺失声明不进入摘要', () => {
  const declared = {
    seenIds: [], knownMasterDigests: [], knownAuthors: [],
    noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
  };
  const sealed = sealedPrereg({ contaminationDeclaration: declared } as never);
  assert.deepEqual(sealed.contaminationDeclaration, declared);
  assert.equal(computePreregistrationDigest(sealed), sealed.preregistrationDigest);
  const withSeen = sealedPrereg({
    contaminationDeclaration: {
      seenIds: ['seen-1'], knownMasterDigests: [], knownAuthors: [],
      noHistory: { knownMasterDigests: true, knownAuthors: true },
    },
  } as never);
  assert.deepEqual(withSeen.contaminationDeclaration?.seenIds, ['seen-1']);
  // 空集合未声明无历史 → 拒绝封存。
  assert.throws(
    () => createPreregistration(input({
      contaminationDeclaration: { seenIds: [], knownMasterDigests: [], knownAuthors: [] },
    } as never)),
    code('PREREGISTRATION_INVALID'),
  );
  // 非空来源同时声明无历史 / 缺少来源 / 未知字段 → 拒绝。
  assert.throws(
    () => createPreregistration(input({
      contaminationDeclaration: {
        seenIds: ['seen-1'], knownMasterDigests: [], knownAuthors: [],
        noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
      },
    } as never)),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({
      contaminationDeclaration: { seenIds: [], noHistory: { seenIds: true } },
    } as never)),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({
      contaminationDeclaration: { seenIds: [], knownMasterDigests: [], knownAuthors: [], extra: true },
    } as never)),
    code('PREREGISTRATION_INVALID'),
  );
  // 未提供声明时兼容旧版封存，不写入摘要字段。
  assert.equal(Object.prototype.hasOwnProperty.call(sealedPrereg(), 'contaminationDeclaration'), false);
});

test('seal() 后顶层与嵌套修改均抛 PREREGISTRATION_SEALED，摘要保持可复算', () => {
  const prereg = createPreregistration(input());
  const digestBefore = prereg.preregistrationDigest;
  const sealed = prereg.seal();
  assert.equal(sealed.sealed, true);
  assert.equal(sealed.preregistrationDigest, digestBefore);
  assert.equal(computePreregistrationDigest(sealed), digestBefore);
  assert.throws(() => { sealed.delta = 0.9; }, code('PREREGISTRATION_SEALED'));
  assert.throws(() => { (sealed.arms as { armId: string }[]).push({ armId: 'x' }); }, code('PREREGISTRATION_SEALED'));
  assert.throws(() => { delete (sealed as unknown as Record<string, unknown>).lockedData; }, code('PREREGISTRATION_SEALED'));
  assert.equal(sealed.delta, 0.1);
  assert.equal(sealed.preregistrationDigest, digestBefore);
});

test('verifyPreregistration 逐项对账 Run ID、样本 ID、评分回执通过', () => {
  const prereg = sealedPrereg();
  const result = verifyPreregistration(prereg, actual(prereg));
  assert.equal(result.ok, true);
  assert.equal(result.reconciled.runIdCount, 6);
  assert.equal(result.reconciled.sampleIdCount, 2);
  assert.equal(result.reconciled.receiptCount, 6);
  assert.equal(result.reconciled.armCount, 3);
  assert.equal(result.reconciled.preregistrationDigest, prereg.preregistrationDigest);
});

test('verifyPreregistration 拒绝未封存、锁定字段不一致、事后改判据、样本/回执不符与证据缺失', () => {
  const unsealed = createPreregistration(input());
  assert.throws(() => verifyPreregistration(unsealed, actual(unsealed)), code('PREREGISTRATION_INVALID'));

  const prereg = sealedPrereg();
  // 摘要字段缺失不得绕过验签。
  const missingDigest = { ...prereg } as Record<string, unknown>;
  delete missingDigest.preregistrationDigest;
  assert.throws(
    () => verifyPreregistration(missingDigest, actual(prereg)),
    code('PREREGISTRATION_DIGEST_INVALID'),
  );
  // 摘要字段改成非字符串不得绕过验签。
  const nonStringDigest = { ...prereg, preregistrationDigest: 123 } as unknown as Preregistration;
  assert.throws(
    () => verifyPreregistration(nonStringDigest, actual(prereg)),
    code('PREREGISTRATION_DIGEST_INVALID'),
  );
  // 摘要字符串被篡改同样拒绝。
  const tamperedDigest = { ...prereg, preregistrationDigest: 'f'.repeat(64) } as unknown as Preregistration;
  assert.throws(
    () => verifyPreregistration(tamperedDigest, actual(prereg)),
    code('PREREGISTRATION_DIGEST_INVALID'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { lockedData: 'data:other' })),
    code('INCOMPARABLE_VERSION'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { lockedKnowledgeVersion: 'kn:other' })),
    code('INCOMPARABLE_VERSION'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { criteria: { delta: 0.2 } })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { criteria: { sensitivityPlan: ['best-case'] } })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { criteria: { primaryMetric: 'other-metric' } })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { sampleIds: ['case-1', 'case-other'] })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { runIds: ['run-1', 'run-1'] })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { runIds: [] })),
    code('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { scoringReceipts: [] })),
    code('INSUFFICIENT_EVIDENCE'),
  );
  const receipts = actual(prereg).scoringReceipts;
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, { scoringReceipts: receipts.slice(0, 5) })),
    code('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, {
      scoringReceipts: [...receipts, { ...receipts[0]!, receiptId: 'r-dup-pair' }],
    })),
    code('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, {
      scoringReceipts: receipts.map((receipt, index) => index === 0 ? { ...receipt, armId: 'arm-unknown' } : receipt),
    })),
    code('PREREGISTRATION_MISMATCH'),
  );
});

test('S5/r2：δ 须为有限正数；≤0/非有限拒绝，未登记（null）允许', () => {
  for (const bad of [0, -0.05, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createPreregistration(input({ delta: bad })), code('PREREGISTRATION_INVALID'));
  }
  assert.equal(createPreregistration(input({ delta: null })).delta, null);
});

test('S5/r2 评分回执：缺/空 runId 按缺证拒绝；复用或未登记 runId 按错配拒绝', () => {
  const prereg = sealedPrereg();
  const base = actual(prereg);
  const receipts = base.scoringReceipts as unknown as Array<Record<string, unknown>>;
  const { runId: _missingRunId, ...missing } = receipts[0]!;
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, {
      scoringReceipts: [missing, ...receipts.slice(1)] as never,
    })),
    code('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, {
      scoringReceipts: receipts.map((receipt, index) => index === 0 ? { ...receipt, runId: '' } : receipt) as never,
    })),
    code('INSUFFICIENT_EVIDENCE'),
  );
  // 复用：两个不同 (sample,arm) 共用同一 runId → PREREGISTRATION_MISMATCH
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, {
      scoringReceipts: receipts.map((receipt, index) => index === 1 ? { ...receipt, runId: receipts[0]!.runId } : receipt) as never,
    })),
    code('PREREGISTRATION_MISMATCH'),
  );
  // 未登记 runId → PREREGISTRATION_MISMATCH
  assert.throws(
    () => verifyPreregistration(prereg, actual(prereg, {
      scoringReceipts: receipts.map((receipt, index) => index === 0 ? { ...receipt, runId: 'run-other' } : receipt) as never,
    })),
    code('PREREGISTRATION_MISMATCH'),
  );
});

test('expandChain：配对键只含固定五段，处理臂与知识差异不进入配对键', () => {
  const base = {
    sourceFamilyId: 'family-syn-1',
    caseId: 'case-1',
    inputDigest: 'a'.repeat(64),
    template: 'dvp-template-v1',
    scenario: 'dvp.produce',
  };
  const a = expandChain({ ...base, armId: 'arm-collab', knowledgeVersion: 'kn-a' });
  const b = expandChain({ ...base, armId: 'arm-single', knowledgeVersion: 'kn-b' });
  assert.equal(a.pairingKey, b.pairingKey);
  assert.deepEqual(a.parts, base);
  assert.ok(a.pairingKey.includes(base.sourceFamilyId));
  assert.ok(a.pairingKey.includes(base.caseId));
  assert.ok(a.pairingKey.includes(base.inputDigest));
  assert.ok(a.pairingKey.includes(base.template));
  assert.ok(a.pairingKey.includes(base.scenario));
  assert.equal(a.pairingKey.includes('arm-collab'), false);
  assert.equal(a.pairingKey.includes('kn-a'), false);
  assert.deepEqual(a.excludedFields, ['armId', 'knowledgeVersion']);
  const changed = expandChain({ ...base, template: 'dvp-template-v2' });
  assert.notEqual(changed.pairingKey, a.pairingKey);
  const changedFamily = expandChain({ ...base, sourceFamilyId: 'family-syn-2' });
  assert.notEqual(changedFamily.pairingKey, a.pairingKey);
  assert.throws(
    () => expandChain({ ...base, pairingKey: 'wrong-key' }),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => expandChain({ ...base, caseId: '' }),
    code('PREREGISTRATION_INVALID'),
  );
});

test('S4a 样本五字段配对锁：cases 须五字段齐全且无重复/冲突；缺字段、重复与分隔符边界碰撞均拒', () => {
  const cases = [
    { sourceFamilyId: 'family-1', caseId: 'case-1', inputDigest: 'a'.repeat(64), template: 'dvp-v1', scenario: 'dvp.produce' },
    { sourceFamilyId: 'family-1', caseId: 'case-2', inputDigest: 'b'.repeat(64), template: 'dvp-v1', scenario: 'dvp.produce' },
  ];
  const sealed = sealedPrereg({ evaluationSet: { setId: 'eval-syn-1', cases } } as never);
  const pairings = extractSamplePairings(sealed.evaluationSet);
  assert.equal(pairings?.length, 2);
  assert.deepEqual(pairings?.[0], cases[0]);
  assert.equal(extractSamplePairings({ setId: 'eval-syn-1', caseIds: ['case-1', 'case-2'] }), undefined);
  assert.equal(extractSamplePairings({ setId: 'eval-syn-1', cases: [cases[0], cases[0]] }), undefined);
  assert.throws(
    () => createPreregistration(input({
      evaluationSet: { setId: 'eval-syn-1', cases: [{ ...cases[0], scenario: undefined }] },
    }) as never),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({
      evaluationSet: { setId: 'eval-syn-1', cases: [cases[0], cases[1], cases[1]] },
    }) as never),
    code('PREREGISTRATION_INVALID'),
  );
  assert.throws(
    () => createPreregistration(input({
      evaluationSet: { setId: 'eval-syn-1', caseIds: ['case-1', 'case-2'], cases: [cases[0]] },
    }) as never),
    code('PREREGISTRATION_INVALID'),
  );
  // 跨字段边界字符不得造成配对键碰撞（旧分隔符拼接风险）。
  const keyA = expandChain({
    sourceFamilyId: 'fam-a', caseId: 'b-c', inputDigest: 'a'.repeat(64), template: 't', scenario: 's',
  }).pairingKey;
  const keyB = expandChain({
    sourceFamilyId: 'fam-a-b', caseId: 'c', inputDigest: 'a'.repeat(64), template: 't', scenario: 's',
  }).pairingKey;
  assert.notEqual(keyA, keyB);
  // 旧版 caseIds 仍可封存（合法非闸调用兼容），但提取不到五字段配对锁，评测闸按缺锁拒绝。
  const legacy = sealedPrereg();
  assert.equal(extractSamplePairings(legacy.evaluationSet), undefined);
  assert.deepEqual((legacy.evaluationSet as { caseIds: readonly string[] }).caseIds, ['case-1', 'case-2']);
});
