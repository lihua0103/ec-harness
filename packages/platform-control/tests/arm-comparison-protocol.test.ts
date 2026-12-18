// TRN-05 合著 vs 单 Run 对照协议：臂数 < 2 被拒、缺任一类 AI 臂被拒、每臂 < 20 轮被拒、合规通过；
// 五类锁定字段缺项拒绝开轮；预写固定脚本参照臂单独报告且不进 AI 臂分母；
// 按臂汇总只给事实指标，样本不足或证据缺失不得宣称改善。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  AI_ARM_KINDS,
  ARM_KINDS,
  ARM_PROTOCOL_LOCK_FIELDS,
  FIXED_SCRIPT_ARM_KIND,
  MIN_ROUNDS_PER_ARM,
  buildArmComparisonReport,
  insufficientEvidenceReasons,
  summarizeArms,
  validateArmLocks,
  validateArmProtocol,
  type ArmDeclaration,
  type ArmProtocolLocks,
  type ArmRoundRecord,
} from '../src/training/arm-comparison-protocol.js';

const locks: ArmProtocolLocks = {
  dataVersion: 'data:synthetic-2026-12',
  appVersion: 'app:0.1.0',
  budget: 'budget:40-rounds',
  modelPolicy: 'policy:same-model-bundle',
  knowledgeVersion: 'kn-2026-12-01',
};

const arms: ArmDeclaration[] = [
  { armId: 'arm-coauthor', kind: 'coauthor', rounds: 20 },
  { armId: 'arm-single', kind: 'single-run', rounds: 20 },
];

const withReference: ArmDeclaration[] = [...arms, { armId: 'arm-fixed', kind: 'fixed-script', rounds: 20 }];

const code = (expected: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === expected;

/** 造 n 轮记录（全部成功、无纠正）。 */
const rounds = (armId: string, count: number, overrides: Partial<ArmRoundRecord> = {}): ArmRoundRecord[] =>
  Array.from({ length: count }, (_, index) => ({
    runId: armId + '-' + index,
    caseId: 'sample-' + index,
    receiptId: 'score-' + armId + '-' + index,
    armId,
    qcDefects: 1,
    humanCorrected: false,
    tokens: 100,
    elapsedMs: 1000,
    failed: false,
    ...overrides,
  }));

function independentEvidence() {
  const evaluationSetId = 'locked-set';
  const groups = withReference.flatMap(({ armId }) => rounds(armId, 20, armId === 'arm-fixed' ? { qcDefects: 0 } : {}));
  return {
    evaluationSetId, locks,
    caseIds: Array.from({ length: 20 }, (_, i) => 'sample-' + i),
    receipts: groups.map((row) => ({
      ...row, runId: row.runId!, caseId: row.caseId!, receiptId: row.receiptId!,
      evaluationSetId, blind: true, heldOut: true, locks,
    })),
  };
}

test('两臂各 20 轮通过协议校验，门槛常量与需求一致', () => {
  assert.equal(MIN_ROUNDS_PER_ARM, 20);
  assert.deepEqual(ARM_KINDS, ['coauthor', 'single-run', 'fixed-script']);
  assert.deepEqual(AI_ARM_KINDS, ['coauthor', 'single-run']);
  assert.equal(FIXED_SCRIPT_ARM_KIND, 'fixed-script');
  const accepted = validateArmProtocol({ arms, roundsPerArm: 20, locks });
  assert.equal(accepted.length, 2);
});

test('臂数不足两臂被拒', () => {
  assert.throws(
    () => validateArmProtocol({ arms: [arms[0]], roundsPerArm: 20, locks }),
    code('ARM_COMPARISON_TOO_FEW_ARMS'),
  );
});

test('缺合著或单 Run 臂被拒，重复臂标识被拒', () => {
  assert.throws(
    () => validateArmProtocol({ arms: [arms[0], { ...arms[0], armId: 'arm-coauthor-2' }], roundsPerArm: 20, locks }),
    code('ARM_COMPARISON_MISSING_KIND'),
  );
  assert.throws(
    () => validateArmProtocol({ arms: [arms[0], { ...arms[1], armId: 'arm-coauthor' }], roundsPerArm: 20, locks }),
    code('ARM_COMPARISON_DUPLICATE_ARM'),
  );
});

test('每臂轮次低于 20 被拒；入参给更小的门槛也不放宽', () => {
  assert.throws(
    () => validateArmProtocol({ arms: [{ ...arms[0], rounds: 19 }, arms[1]], roundsPerArm: 20, locks }),
    code('ARM_COMPARISON_TOO_FEW_ROUNDS'),
  );
  assert.throws(
    () => validateArmProtocol({ arms: [{ ...arms[0], rounds: 10 }, { ...arms[1], rounds: 10 }], roundsPerArm: 5, locks }),
    code('ARM_COMPARISON_TOO_FEW_ROUNDS'),
  );
});

test('五类锁定字段缺任一项即拒绝开轮，多缺项一次列全', () => {
  assert.deepEqual(ARM_PROTOCOL_LOCK_FIELDS, ['dataVersion', 'appVersion', 'budget', 'modelPolicy', 'knowledgeVersion']);
  for (const field of ARM_PROTOCOL_LOCK_FIELDS) {
    const partial = { ...locks, [field]: '  ' };
    assert.throws(
      () => validateArmProtocol({ arms, roundsPerArm: 20, locks: partial }),
      code(`ARM_COMPARISON_LOCK_MISSING:${field}`),
      field,
    );
  }
  assert.throws(
    () => validateArmProtocol({ arms, roundsPerArm: 20, locks: { ...locks, appVersion: '', budget: '' } }),
    code('ARM_COMPARISON_LOCK_MISSING:appVersion,budget'),
  );
  assert.deepEqual(validateArmLocks(locks), locks);
});

test('预写固定脚本参照臂可作第三臂；参照臂同样受 ≥20 轮门槛约束', () => {
  assert.equal(validateArmProtocol({ arms: withReference, roundsPerArm: 20, locks }).length, 3);
  assert.throws(
    () => validateArmProtocol({ arms: [...arms, { armId: 'arm-fixed', kind: 'fixed-script', rounds: 19 }], roundsPerArm: 20, locks }),
    code('ARM_COMPARISON_TOO_FEW_ROUNDS'),
  );
});

test('按臂汇总：样本、失败数、QC 缺陷、纠正率、token 与耗时', () => {
  const records: ArmRoundRecord[] = [
    { armId: 'arm-coauthor', qcDefects: 1, humanCorrected: false, tokens: 100, elapsedMs: 1000, failed: false },
    { armId: 'arm-coauthor', qcDefects: 3, humanCorrected: true, tokens: 300, elapsedMs: 3000, failed: true },
    { armId: 'arm-single', qcDefects: 2, humanCorrected: true, tokens: 200, elapsedMs: 2000, failed: false },
  ];
  const summaries = summarizeArms(records);
  assert.equal(summaries.length, 2);
  const coauthor = summaries.find((summary) => summary.armId === 'arm-coauthor');
  assert.equal(coauthor?.samples, 2);
  assert.equal(coauthor?.failures, 1);
  assert.equal(coauthor?.meanQcDefects, 2);
  assert.equal(coauthor?.humanCorrectionRate, 0.5);
  assert.equal(coauthor?.meanTokens, 200);
  assert.equal(coauthor?.meanElapsedMs, 2000);
  assert.equal(summarizeArms([]).length, 0);
});

test('样本不足不得宣称改善：返回原因清单', () => {
  const records: ArmRoundRecord[] = [
    { armId: 'arm-coauthor', qcDefects: 0, humanCorrected: false, tokens: 1, elapsedMs: 1, failed: false },
  ];
  const summaries = summarizeArms(records);
  const reasons = insufficientEvidenceReasons(summaries, 20);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /arm-coauthor 样本 1 低于 20/);
  assert.deepEqual(insufficientEvidenceReasons(summarizeArms(new Array(40).fill(0).map((_, index) => ({
    armId: index < 20 ? 'arm-coauthor' : 'arm-single',
    qcDefects: 0, humanCorrected: false, tokens: 1, elapsedMs: 1, failed: false,
  }))), 20), []);
});

test('参照臂样本不进 AI 臂分母：三臂各 20 轮时 AI 臂样本仍为 20，参照臂单独报告', () => {
  const report = buildArmComparisonReport({
    evidence: independentEvidence(),
    arms: withReference,
    records: [...rounds('arm-coauthor', 20), ...rounds('arm-single', 20), ...rounds('arm-fixed', 20, { qcDefects: 0 })],
    roundsPerArm: 20,
  });
  assert.equal(report.referenceInAiDenominator, false);
  assert.equal(report.aiArms.length, 2, 'AI 臂只报 coauthor 与 single-run');
  assert.deepEqual(report.aiArms.map((summary) => summary.armId), ['arm-coauthor', 'arm-single']);
  for (const summary of report.aiArms) assert.equal(summary.samples, 20, '每臂样本量不因参照臂而改变');
  assert.deepEqual(report.referenceArms.map((summary) => summary.armId), ['arm-fixed']);
  assert.equal(report.referenceArms[0].samples, 20);
  assert.equal(report.referenceArms[0].meanQcDefects, 0);
  assert.deepEqual(report.improvementBlockers, []);
  assert.equal(report.conclusion, 'ELIGIBLE');
});

test('不足 20 轮或缺参照臂时结论只能是不得宣称改善', () => {
  const short = buildArmComparisonReport({
    evidence: independentEvidence(),
    arms: withReference,
    records: [...rounds('arm-coauthor', 20), ...rounds('arm-single', 19), ...rounds('arm-fixed', 20, { qcDefects: 0 })],
    roundsPerArm: 20,
  });
  assert.equal(short.conclusion, 'NO_IMPROVEMENT_CLAIM');
  assert.equal(short.improvementBlockers.length, 1);
  assert.match(short.improvementBlockers[0], /arm-single 样本 19 低于 20/);

  const noReference = buildArmComparisonReport({
    evidence: independentEvidence(),
    arms,
    records: [...rounds('arm-coauthor', 20), ...rounds('arm-single', 20)],
    roundsPerArm: 20,
  });
  assert.equal(noReference.conclusion, 'NO_IMPROVEMENT_CLAIM');
  assert.match(noReference.improvementBlockers[0], /缺少 fixed-script 参照臂/);
});

test('证据缺失（某臂无记录）时不得宣称改善，未声明臂的记录不并入任何分母', () => {
  const report = buildArmComparisonReport({
    evidence: independentEvidence(),
    arms: withReference,
    records: [
      ...rounds('arm-coauthor', 20),
      ...rounds('arm-fixed', 20, { qcDefects: 0 }),
      ...rounds('arm-undeclared', 30),
    ],
    roundsPerArm: 20,
  });
  assert.equal(report.conclusion, 'NO_IMPROVEMENT_CLAIM');
  assert.ok(report.improvementBlockers.some((reason) => /arm-single 无联验记录/.test(reason)));
  assert.equal(report.aiArms.length, 1, '未声明的臂既不进 AI 臂也不进参照臂');
  assert.equal(report.aiArms[0].samples, 20);
  assert.equal(report.referenceArms[0].samples, 20);
});

test('独立运行、独立回执、预登记样本与盲评条件任一不符均不得进入联验', () => {
  const evidence = independentEvidence();
  const records = evidence.receipts;
  const valid = { arms: withReference, roundsPerArm: 20, evidence, records };
  assert.equal(buildArmComparisonReport(valid).conclusion, 'ELIGIBLE');
  const bad = [
    { ...valid, records: [...records, records[0]] },
    { ...valid, records: records.map((row) => ({ ...row, runId: 'reused' })) },
    { ...valid, records: records.slice(1) },
    { ...valid, records: records.map((row) => ({ ...row, qcDefects: -1 })) },
    { ...valid, evidence: { ...evidence, receipts: records.map((row) => ({ ...row, blind: false })) } },
    { ...valid, evidence: { ...evidence, receipts: records.map((row) => ({ ...row, heldOut: false })) } },
    { ...valid, evidence: { ...evidence, evaluationSetId: 'wrong' } },
    { ...valid, evidence: { ...evidence, locks: { ...locks, modelPolicy: 'changed' } } },
    { ...valid, arms: withReference.slice(2) },
  ];
  for (const item of bad) assert.equal(buildArmComparisonReport(item).conclusion, 'NO_IMPROVEMENT_CLAIM');
  const legacy = withReference.flatMap(({ armId }) => Array(20).fill(rounds(armId, 1)[0]));
  assert.equal(buildArmComparisonReport({ arms: withReference, roundsPerArm: 20, records: legacy }).conclusion, 'NO_IMPROVEMENT_CLAIM');
});
