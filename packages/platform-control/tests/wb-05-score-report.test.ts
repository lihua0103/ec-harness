/** WB-05 / U-06 评分报告：三列对照（基线/回归/盲测）、分层 precision/recall、三类误报、
 *  70% 阶段门与 90% 泛化门判定（需求书 FR-012/U-06）。
 *  钉死：无评分数据全 null 且 missing 列出；多臂同键取中位数（奇偶两种）；三列分别聚合；
 *  门通过/未通过各一例；缺轮次 404；bind/score 可指定 column。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TrainingLedger,
  scoreReportOf,
  SCORE_GATE_THRESHOLDS,
} from '../src/training.js';
import type { RunArm, ScoreColumn, TrainingRound } from '../src/training.js';
import { createTrainingService, type ArmBinding } from '../src/training/training-http-service.js';
import { handleTrainingRequest, matchTrainingRoute } from '../src/training/training-routes.js';
import { typedErrorCodeStatus } from '../src/http-error-status.js';
import type { Principal } from '../src/policy.js';

const sha = (c: string) => c.repeat(64);
const principal: Principal = { actorId: 'op-1', kind: 'operator' };
const baseline = () => Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((k) => [k, { hash: sha('b'), value: k }]));
const bindingOf = (runId: string): ArmBinding => ({
  runId,
  inputManifestDigest: sha('c'),
  taskBookHash: sha('d'),
  modelSelectionId: 'sel-1',
  modelRuntimeBundleDigest: sha('e'),
  scorerVersion: sha('f'),
});

/** 一条合成臂：column 省略即按回归列计（旧记录口径）。 */
const armOf = (
  armId: string,
  column: ScoreColumn | undefined,
  score: Record<string, number | null> | undefined,
): RunArm => ({
  armId,
  roundId: 'tr-synth',
  knowledgeMode: 'ON',
  state: score === undefined ? 'TERMINATED' : 'SCORED',
  ...(column === undefined ? {} : { column }),
  ...(score === undefined ? {} : { score }),
});

/** 一条合成轮次：只带评分报告要用的字段。 */
const roundOf = (arms: RunArm[], baselineVersion = 2): TrainingRound => ({
  roundId: 'tr-synth',
  projectId: 'tp-synth',
  kind: 'R5',
  state: 'REVIEW',
  baselineVersion,
  arms,
  acceptance: {},
  stopEvents: [],
  createdAt: '2026-12-11T00:00:00Z',
});

/** 三层双指标同值 + 三类误报的完整评分。 */
const fullScore = (precision: number, recall: number): Record<string, number | null> => ({
  'precision.EC': precision,
  'recall.EC': recall,
  'precision.MR': precision,
  'recall.MR': recall,
  'precision.Dynamic': precision,
  'recall.Dynamic': recall,
  'fp.omission': 1,
  'fp.fabrication': 0,
  'fp.duplication': 2,
});

/** 服务层错误码 → HTTP 状态码（与路由挂接方同一映射表）。 */
const statusOf = (error: unknown): number => typedErrorCodeStatus((error as { code?: string }).code ?? '');

/** 一套真实台账 + 服务：项目已冻结基线并激活，另建一轮 R5。 */
const setup = (t: import('node:test').TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-wb05-score-'));
  const ledger = new TrainingLedger(join(dir, 'training-ledger.json'), () => '2026-12-11T00:00:00Z');
  const project = ledger.projectRegister({
    codeName: 'SYNTH-WB05',
    controlledDir: 'D:/synthetic/controlled',
    inputs: [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx' }],
  });
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const round = ledger.roundCreate(project.projectId, 'R5');
  const service = createTrainingService({ ledger, authorize: () => undefined, now: () => '2026-12-11T00:00:00Z' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { ledger, service, project, round };
};

test('① 无评分数据：三列全 null、missing 逐项列出、两个门均未通过', () => {
  const report = scoreReportOf(roundOf([armOf('ta-1', undefined, undefined), armOf('ta-2', 'blind', undefined)]));
  for (const column of ['baseline', 'regression', 'blind'] as const) {
    for (const layer of ['EC', 'MR', 'Dynamic'] as const) {
      assert.equal(report.columns[column].layers[layer].precision, null, `${column}/${layer} precision 应为 null`);
      assert.equal(report.columns[column].layers[layer].recall, null, `${column}/${layer} recall 应为 null`);
    }
  }
  assert.equal(report.columns.regression.armCount, 1, '无 column 的旧臂归回归列');
  assert.equal(report.columns.regression.scoredArmCount, 0);
  assert.equal(report.missing.length, 18, '三列 × 三层 × 双指标全部缺数');
  assert.ok(report.missing.includes('regression:precision.EC'));
  assert.ok(report.missing.includes('blind:recall.Dynamic'));
  assert.equal(report.gate.passed, false, '缺数不预填达标');
  assert.equal(report.generalizationGate.passed, false);
  assert.deepEqual(report.gate.failures, ['precision.EC', 'recall.EC', 'precision.MR', 'recall.MR', 'precision.Dynamic', 'recall.Dynamic']);
});

test('② 单列多臂同键取中位数：奇数取中位、偶数取中间两数均值', () => {
  const report = scoreReportOf(roundOf([
    armOf('ta-1', 'regression', { 'precision.EC': 0.6, 'recall.EC': 0.5, 'precision.MR': 0.6 }),
    armOf('ta-2', 'regression', { 'precision.EC': 0.8, 'recall.EC': 0.7, 'precision.MR': 0.9 }),
    armOf('ta-3', 'regression', { 'precision.EC': 0.7, 'recall.EC': 0.9 }),
  ]));
  const regression = report.columns.regression;
  assert.equal(regression.layers.EC.precision, 0.7, '三个值 0.6/0.7/0.8 → 0.7');
  assert.equal(regression.layers.EC.recall, 0.7, '三个值 0.5/0.7/0.9 → 0.7');
  assert.equal(regression.layers.MR.precision, 0.75, '两个值 0.6/0.9 → 0.75');
  assert.equal(regression.layers.MR.recall, null, '缺数据置 null，不伪装 0');
  assert.equal(regression.falsePositives.omission, null);
});

test('③ 三列分别聚合：基线/回归/盲测互不混算，列元信息各自带基线 hash 与评分器版本', () => {
  const report = scoreReportOf(roundOf([
    armOf('ta-base', 'baseline', { 'precision.EC': 0.95, 'recall.EC': 0.94 }),
    armOf('ta-reg', 'regression', { 'precision.EC': 0.8, 'recall.EC': 0.79 }),
    armOf('ta-blind', 'blind', { 'precision.EC': 0.91, 'recall.EC': 0.9 }),
  ]));
  assert.equal(report.columns.baseline.layers.EC.precision, 0.95);
  assert.equal(report.columns.regression.layers.EC.precision, 0.8);
  assert.equal(report.columns.blind.layers.EC.precision, 0.91);
  for (const column of ['baseline', 'regression', 'blind'] as const) {
    assert.equal(report.columns[column].armCount, 1, `${column} 各一臂`);
    assert.equal(report.columns[column].baselineVersion, 2);
  }
  assert.deepEqual(report.columns.baseline.baselineHashes, [], '合成臂未带输入清单摘要 → 空清单');
});

test('④ 门判定：回归列三层双指标 ≥70% 通过；任一指标未达标即未通过并列出差距', () => {
  const passed = scoreReportOf(roundOf([armOf('ta-1', 'regression', fullScore(0.8, 0.75))]));
  assert.equal(passed.gate.precisionThreshold, SCORE_GATE_THRESHOLDS.stage.precision);
  assert.equal(passed.gate.recallThreshold, SCORE_GATE_THRESHOLDS.stage.recall);
  assert.equal(passed.gate.passed, true);
  assert.deepEqual(passed.gate.failures, []);

  const failed = scoreReportOf(roundOf([armOf('ta-1', 'regression', { ...fullScore(0.8, 0.8), 'recall.MR': 0.69 })]));
  assert.equal(failed.gate.passed, false, '一层一指标 0.69 < 0.7');
  assert.deepEqual(failed.gate.failures, ['recall.MR']);
  assert.equal(failed.gate.precisionThreshold, 0.7);
  assert.equal(failed.generalizationGate.precisionThreshold, 0.9, '泛化门阈值 90%');
});

test('⑤ 不存在的轮次按 TRAINING_NOT_FOUND → 404；路由匹配 score-report', async (t) => {
  const { service } = setup(t);
  assert.throws(() => service.getScoreReport('tr-missing', principal), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'TRAINING_NOT_FOUND');
    assert.equal(statusOf(error), 404);
    return true;
  });
  await assert.rejects(handleTrainingRequest(service, {
    method: 'GET',
    segments: ['api', 'training', 'rounds', 'tr-missing', 'score-report'],
    query: new URLSearchParams(),
    readJsonBody: async () => undefined,
    principal,
  }), (error: unknown) => statusOf(error) === 404);
  assert.deepEqual(
    matchTrainingRoute('GET', ['api', 'training', 'rounds', 'tr-1', 'score-report']),
    { op: 'round.scoreReport', params: { roundId: 'tr-1' } },
  );
  assert.equal(matchTrainingRoute('POST', ['api', 'training', 'rounds', 'tr-1', 'score-report']), null);
});

test('⑥ bind/score 指定 column 后按列聚合：基线列与盲测列分开出数，泛化门判盲测列', (t) => {
  const { service, round } = setup(t);
  const off = service.planArms(round.roundId, 'OFF', {}, principal);
  const on = service.planArms(round.roundId, 'ON', {}, principal);
  const offBound = service.bindArm(off.armId, { ...bindingOf('run-off'), column: 'baseline' }, principal);
  const onBound = service.bindArm(on.armId, { ...bindingOf('run-on'), snapshotDigest: sha('1'), column: 'blind' }, principal);
  assert.equal(offBound.column, 'baseline');
  assert.equal(onBound.column, 'blind');

  const terminate = (armId: string, revision: string) => {
    const dispatched = service.transitionArm(armId, 'DISPATCHED', revision, principal);
    return service.transitionArm(armId, 'TERMINATED', dispatched.revision, principal);
  };
  terminate(offBound.armId, offBound.revision);
  terminate(onBound.armId, onBound.revision);
  // 绑定时已归列，评分不再传 column 也应落在各自列。
  service.scoreArm(offBound.armId, fullScore(0.95, 0.95), principal);
  service.scoreArm(onBound.armId, fullScore(0.91, 0.9), principal);

  const report = service.getScoreReport(round.roundId, principal);
  assert.equal(report.columns.baseline.armCount, 1);
  assert.equal(report.columns.blind.armCount, 1);
  assert.equal(report.columns.regression.armCount, 0);
  assert.equal(report.columns.blind.layers.EC.precision, 0.91);
  assert.equal(report.columns.baseline.scorerVersions.length, 1, '列显示评分器版本');
  assert.equal(report.generalizationGate.passed, true, '盲测列三层双指标 ≥90%');
  assert.equal(report.gate.passed, false, '回归列无数据 → 阶段门未过');

  // score 入参也可带 column（覆盖绑定时的列）。
  assert.throws(
    () => service.scoreArm(onBound.armId, fullScore(0.9, 0.9), principal, { column: 'not-a-column' as never }),
    (error: unknown) => (error as { code?: string }).code === 'TRAINING_INPUT_INVALID',
  );
});
