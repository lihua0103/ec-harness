// TRN-05 合著 vs 单 Run 对照协议：臂数 < 2 被拒、缺任一类臂被拒、每臂 < 20 轮被拒、合规通过；
// 按臂汇总只给事实指标，样本不足不得宣称改善。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  ARM_KINDS,
  MIN_ROUNDS_PER_ARM,
  insufficientEvidenceReasons,
  summarizeArms,
  validateArmProtocol,
  type ArmDeclaration,
  type ArmRoundRecord,
} from '../src/training/arm-comparison-protocol.js';

const arms: ArmDeclaration[] = [
  { armId: 'arm-coauthor', kind: 'coauthor', rounds: 20 },
  { armId: 'arm-single', kind: 'single-run', rounds: 20 },
];

const code = (expected: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === expected;

test('两臂各 20 轮通过协议校验，门槛常量与需求一致', () => {
  assert.equal(MIN_ROUNDS_PER_ARM, 20);
  assert.deepEqual(ARM_KINDS, ['coauthor', 'single-run']);
  const accepted = validateArmProtocol({ arms, roundsPerArm: 20 });
  assert.equal(accepted.length, 2);
});

test('臂数不足两臂被拒', () => {
  assert.throws(
    () => validateArmProtocol({ arms: [arms[0]], roundsPerArm: 20 }),
    code('ARM_COMPARISON_TOO_FEW_ARMS'),
  );
});

test('缺合著或单 Run 臂被拒，重复臂标识被拒', () => {
  assert.throws(
    () => validateArmProtocol({ arms: [arms[0], { ...arms[0], armId: 'arm-coauthor-2' }], roundsPerArm: 20 }),
    code('ARM_COMPARISON_MISSING_KIND'),
  );
  assert.throws(
    () => validateArmProtocol({ arms: [arms[0], { ...arms[1], armId: 'arm-coauthor' }], roundsPerArm: 20 }),
    code('ARM_COMPARISON_DUPLICATE_ARM'),
  );
});

test('每臂轮次低于 20 被拒；入参给更小的门槛也不放宽', () => {
  assert.throws(
    () => validateArmProtocol({ arms: [{ ...arms[0], rounds: 19 }, arms[1]], roundsPerArm: 20 }),
    code('ARM_COMPARISON_TOO_FEW_ROUNDS'),
  );
  assert.throws(
    () => validateArmProtocol({ arms: [{ ...arms[0], rounds: 10 }, { ...arms[1], rounds: 10 }], roundsPerArm: 5 }),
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
