/** TRN-03 轮次交证与 NOT_RUN：交证齐备 → PASS；缺任一项 → NOT_RUN 并阻断验收；
 *  NOT_RUN 既不是通过也不是失败（不写 FAIL、不设 excludedFromCurve、不改变既有 PASS/FAIL 语义）；
 *  臂未执行/缺证同样落 NOT_RUN 且不得评分。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ROUND_ATTESTATION_FIELDS,
  ROUND_ATTESTATION_INCOMPLETE,
  TrainingError,
  TrainingLedger,
  type RoundAttestation,
} from '../src/training.js';

const sha = (char: string) => char.repeat(64);
const baseline = () => Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((key) => [key, { hash: sha('b'), value: key }]));

/** 齐备的交证：两臂输入摘要、执行环境、母本隔离、评分分母与结论。 */
const completeAttestation = (overrides: RoundAttestation = {}): RoundAttestation => ({
  armInputDigests: { off: sha('c'), on: sha('d') },
  executionEnvironment: 'env:local-synthetic',
  masterIsolation: 'ISOLATED',
  scoreDenominator: 40,
  conclusion: 'R4 实跑两臂各 20 轮，按原票判据出结论',
  ...overrides,
});

/** 建项目 + 冻结基线 + 激活，返回台账。 */
const activeLedger = (t: import('node:test').TestContext): { ledger: TrainingLedger; projectId: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-training-attest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = new TrainingLedger(join(dir, 'training-ledger.json'), () => '2026-12-12T00:00:00Z');
  const project = ledger.projectRegister({
    codeName: 'SYNTH-2020',
    controlledDir: 'D:/synthetic/controlled',
    inputs: [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx' }],
  });
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  return { ledger, projectId: project.projectId };
};

/** 建一轮并推进到 REVIEW（前置闸用验收项补齐）。 */
const roundInReview = (ledger: TrainingLedger, projectId: string, kind: 'R0' | 'R4') => {
  const round = ledger.roundCreate(projectId, kind);
  for (const gate of kind === 'R0' ? ['PRE_R0_ENV'] : ['GATE_R3_CLASSIFIED_100', 'H-09']) {
    ledger.acceptanceSet(round.roundId, gate, 'PASS');
  }
  if (kind === 'R4') {
    const r3 = ledger.roundCreate(projectId, 'R3');
    ledger.classificationCoverageSet(r3.roundId, 1);
  }
  ledger.roundReadinessSet(round.roundId);
  ledger.roundTransition(round.roundId, 'RUNNING');
  return ledger.roundTransition(round.roundId, 'REVIEW');
};

test('交证齐备 → PASS，轮次状态不变，验收记 PASS', (t) => {
  const { ledger, projectId } = activeLedger(t);
  const round = roundInReview(ledger, projectId, 'R4');
  const verdict = ledger.roundAttest(round.roundId, completeAttestation());
  assert.equal(verdict.verdict, 'PASS');
  assert.deepEqual(verdict.missing, []);
  assert.equal(verdict.reasonCode, undefined, 'PASS 不给原因码');
  assert.equal(verdict.state, 'REVIEW', 'PASS 不擅自推进状态，由验收推进');
  const stored = ledger.roundGet(round.roundId);
  assert.equal(stored.acceptance.attestation, 'PASS');
  assert.deepEqual(ledger.roundAttestationMissing(round.roundId), []);
  assert.equal(stored.notRunReason, undefined, 'PASS 轮不写 NOT_RUN 原因');
});

test('缺一项 → NOT_RUN 并阻断：缺项清单、原因码、终态不可 ACCEPTED', (t) => {
  const { ledger, projectId } = activeLedger(t);
  const round = roundInReview(ledger, projectId, 'R4');
  const { conclusion, ...withoutConclusion } = completeAttestation();
  const verdict = ledger.roundAttest(round.roundId, withoutConclusion);
  assert.equal(verdict.verdict, 'NOT_RUN');
  assert.deepEqual(verdict.missing, ['conclusion']);
  assert.equal(verdict.reasonCode, ROUND_ATTESTATION_INCOMPLETE);
  assert.equal(verdict.state, 'NOT_RUN');

  const stored = ledger.roundGet(round.roundId);
  assert.equal(stored.state, 'NOT_RUN');
  assert.equal(stored.acceptance.attestation, 'NOT_RUN', '不得把 NOT_RUN 记成 PASS 或 FAIL');
  assert.equal(stored.excludedFromCurve, undefined, 'NOT_RUN 不套用 INVALID 的收敛曲线口径');
  assert.match(String(stored.notRunReason), /^TRAINING_ROUND_ATTESTATION_INCOMPLETE:conclusion$/);
  assert.equal(typeof conclusion, 'string', '被剔除项确实是结论字段');

  assert.throws(
    () => ledger.roundTransition(round.roundId, 'ACCEPTED'),
    (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ROUND_TRANSITION_INVALID:NOT_RUN->ACCEPTED',
    'NOT_RUN 为终态，阻断验收推进',
  );
  assert.throws(
    () => ledger.roundAttest(round.roundId, completeAttestation()),
    (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ROUND_ATTESTATION_CLOSED:NOT_RUN',
    'NOT_RUN 轮不得事后补成 PASS',
  );
  assert.equal(ledger.roundGet(round.roundId).state, 'NOT_RUN', '拒判时零写入，状态不被改回');
});

test('六项逐条可缺：缺项清单按固定顺序全列', (t) => {
  const { ledger, projectId } = activeLedger(t);
  const round = roundInReview(ledger, projectId, 'R0');
  const verdict = ledger.roundAttest(round.roundId, {});
  assert.deepEqual(verdict.missing, [...ROUND_ATTESTATION_FIELDS]);
  assert.equal(verdict.verdict, 'NOT_RUN');
  assert.equal(verdict.reasonCode, ROUND_ATTESTATION_INCOMPLETE);
});

test('母本未隔离与评分分母非法按缺项计', (t) => {
  const { ledger, projectId } = activeLedger(t);
  const shared = roundInReview(ledger, projectId, 'R0');
  assert.deepEqual(
    ledger.roundAttest(shared.roundId, completeAttestation({ masterIsolation: 'SHARED' })).missing,
    ['masterIsolation'],
  );
  const zeroDenominator = roundInReview(ledger, projectId, 'R4');
  assert.deepEqual(
    ledger.roundAttest(zeroDenominator.roundId, completeAttestation({ scoreDenominator: 0 })).missing,
    ['scoreDenominator'],
  );
});

test('NOT_RUN 不改变既有 PASS/FAIL 语义：已验收轮重判被拒、既有失败结论原样保留', (t) => {
  const { ledger, projectId } = activeLedger(t);
  const round = roundInReview(ledger, projectId, 'R0');
  ledger.acceptanceSet(round.roundId, 'structure', 'FAIL');
  ledger.roundAttest(round.roundId, completeAttestation());
  ledger.roundTransition(round.roundId, 'ACCEPTED');
  const accepted = ledger.roundGet(round.roundId);
  assert.equal(accepted.acceptance.structure, 'FAIL', '原有 FAIL 结论不被交证改写');
  assert.equal(accepted.acceptance.attestation, 'PASS');
  assert.throws(
    () => ledger.roundAttest(round.roundId, completeAttestation({ conclusion: '' })),
    (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ROUND_ATTESTATION_CLOSED:ACCEPTED',
    '已 ACCEPTED 的轮不得改判 NOT_RUN',
  );
});

test('未执行轮按 NOT_RUN 落库，并阻断下游前置闸', (t) => {
  const { ledger, projectId } = activeLedger(t);
  const r0 = roundInReview(ledger, projectId, 'R0');
  const marked = ledger.roundMarkNotRun(r0.roundId, 'NOT_RUN:未执行');
  assert.equal(marked.state, 'NOT_RUN');
  assert.equal(marked.notRunReason, 'NOT_RUN:未执行');
  assert.equal(marked.excludedFromCurve, undefined);
  const r1 = ledger.roundCreate(projectId, 'R1');
  ledger.acceptanceSet(r1.roundId, 'H-12', 'PASS');
  assert.ok(ledger.roundMissingGates(r1.roundId).includes('GATE_R0_ACCEPTED'), 'R0 未 ACCEPTED 即阻断 R1');
  assert.throws(() => ledger.roundReadinessSet(r1.roundId), /TRAINING_GATE_UNMET/);
  assert.throws(
    () => ledger.roundTransition(r0.roundId, 'READY'),
    (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ROUND_TRANSITION_INVALID:NOT_RUN->READY',
  );
});

test('臂未执行/缺证落 NOT_RUN 终态且不得评分', (t) => {
  const { ledger, projectId } = activeLedger(t);
  const round = ledger.roundCreate(projectId, 'R5');
  const off = ledger.armPlan(round.roundId, 'OFF');
  const on = ledger.armPlan(round.roundId, 'ON');
  const marked = ledger.armMarkNotRun(on.armId, 'NOT_RUN:缺证（无执行环境）');
  assert.equal(marked.state, 'NOT_RUN');
  assert.equal(marked.notRunReason, 'NOT_RUN:缺证（无执行环境）');
  assert.throws(
    () => ledger.armScore(on.armId, { 'precision.EC': 1 }),
    (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ARM_SCORE_NOT_ALLOWED',
    'NOT_RUN 臂不得评分（既不算通过也不算失败）',
  );
  assert.throws(
    () => ledger.armTransition(on.armId, 'TERMINATED'),
    (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ARM_TRANSITION_INVALID:NOT_RUN->TERMINATED',
  );
  assert.equal(ledger.armGet(off.armId)?.state, 'PLANNED', '同轮另一臂不受影响');
});
