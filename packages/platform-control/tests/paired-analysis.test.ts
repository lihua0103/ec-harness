// EL-16 配对分析：臂快照、主/副表、失败分母、20 对准入、污染整簇阻断、
// 敏感性分析预固化、工程净改善与临床意义判定分离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  ENGINEERING_REVIEW_LABEL,
  MIN_PAIRED_SAMPLES_PER_ARM,
  REQUIRED_SENSITIVITY_METHODS,
  assertClustersNotContaminated,
  checkClusterContamination,
  clinicalSignificanceVerdict,
  createPairedAnalysis,
  engineeringImprovementVerdict,
  sensitivityAnalysis,
  validateArmSnapshots,
  type PairedAnalysis,
  type PairedArmSnapshot,
} from '../src/training/paired-analysis.js';

const code = (expected: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === expected;

const snapshots: PairedArmSnapshot[] = [
  { armId: 'arm-collab', kind: 'collaboration', snapshotDigest: 'snap-collab-v1' },
  { armId: 'arm-single', kind: 'single-run', snapshotDigest: 'snap-single-v1' },
  { armId: 'arm-fixed', kind: 'fixed-script', snapshotDigest: 'snap-fixed-v1' },
];
const ARM_IDS = snapshots.map((snapshot) => snapshot.armId);
const caseId = (index: number): string => `case-${String(index).padStart(2, '0')}`;

function fillAll(analysis: PairedAnalysis, cases = 20): void {
  for (let i = 1; i <= cases; i += 1) {
    for (const armId of ARM_IDS) {
      analysis.applyAttempt({
        caseId: caseId(i), armId, clusterId: `cluster-${String(((i - 1) % 4) + 1)}`,
        attempt: 1, outcome: 'COMPLETE', passed: true,
      });
    }
  }
}

test('臂快照须包含合著/单 Run/固定脚本且每臂独立摘要；缺失按 INSUFFICIENT_EVIDENCE 拒绝', () => {
  assert.equal(MIN_PAIRED_SAMPLES_PER_ARM, 20);
  const valid = validateArmSnapshots(snapshots);
  assert.equal(valid.length, 3);
  assert.throws(
    () => validateArmSnapshots(snapshots.slice(0, 2)),
    code('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => validateArmSnapshots([snapshots[0]!, snapshots[1]!, { ...snapshots[2]!, snapshotDigest: '' }]),
    code('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => createPairedAnalysis({ snapshots: [] }),
    code('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => validateArmSnapshots([snapshots[0]!, snapshots[0]!, snapshots[1]!]),
    code('PAIRED_ANALYSIS_INVALID'),
  );
});

test('主表按 case × 臂取首次结果：首次 PARTIAL 失败记 0，重试成功不回填主表，副表保留全部 attempt', () => {
  const analysis = createPairedAnalysis({ snapshots });
  const firstPartial = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 1, outcome: 'PARTIAL', passed: true,
  });
  assert.equal(firstPartial.applied, true);
  assert.equal(firstPartial.mainRecorded, true);
  assert.equal(firstPartial.mainBackfilled, false);

  const retry = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 2, outcome: 'COMPLETE', passed: true,
  });
  assert.equal(retry.applied, true);
  assert.equal(retry.mainRecorded, false);
  assert.equal(retry.mainBackfilled, false);

  const duplicate = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 2, outcome: 'COMPLETE', passed: true,
  });
  assert.equal(duplicate.applied, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.mainBackfilled, false);

  const main = analysis.mainTable().find((cell) => cell.caseId === 'case-01' && cell.armId === 'arm-collab');
  assert.equal(main?.firstAttempt, 1);
  assert.equal(main?.mainValue, 0);
  assert.equal(main?.failed, true);
  assert.equal(main?.partial, true);
  assert.equal(main?.failureCountsAsZero, true);
  assert.equal(main?.outcome, 'PARTIAL');
  assert.equal(main?.firstAttempt, 1);

  const secondary = analysis.secondaryTable().filter((row) => row.caseId === 'case-01' && row.armId === 'arm-collab');
  assert.equal(secondary.length, 2);
  assert.deepEqual(secondary.map((row) => row.attempt), [1, 2]);
  assert.equal(secondary.every((row) => row.mainBackfilled === false), true);

  const success = analysis.applyAttempt({
    caseId: 'case-02', armId: 'arm-collab', clusterId: 'cluster-2',
    attempt: 1, outcome: 'COMPLETE', passed: true,
  });
  assert.equal(success.mainRecorded, true);
  assert.equal(analysis.mainTable().find((cell) => cell.caseId === 'case-02')?.mainValue, 1);
});

test('技术失败率与临床语义退化率分列且技术失败保留分母；每臂 20 对仅为准入', () => {
  const analysis = createPairedAnalysis({ snapshots });
  for (let i = 1; i <= 20; i += 1) {
    const clusterId = `cluster-${String(((i - 1) % 4) + 1)}`;
    // 合著与固定脚本全部首次成功。
    analysis.applyAttempt({ caseId: caseId(i), armId: 'arm-collab', clusterId, attempt: 1, outcome: 'COMPLETE', passed: true });
    analysis.applyAttempt({ caseId: caseId(i), armId: 'arm-fixed', clusterId, attempt: 1, outcome: 'COMPLETE', passed: true });
    if (i <= 2) {
      analysis.applyAttempt({
        caseId: caseId(i), armId: 'arm-single', clusterId, attempt: 1,
        outcome: 'TIMEOUT', passed: false, technicalFailure: true,
      });
      // 重试成功也不回填主表。
      analysis.applyAttempt({ caseId: caseId(i), armId: 'arm-single', clusterId, attempt: 2, outcome: 'COMPLETE', passed: true });
    } else if (i === 3) {
      analysis.applyAttempt({
        caseId: caseId(i), armId: 'arm-single', clusterId, attempt: 1,
        outcome: 'COMPLETE', passed: false, clinicalDegradation: true,
      });
    } else {
      analysis.applyAttempt({ caseId: caseId(i), armId: 'arm-single', clusterId, attempt: 1, outcome: 'COMPLETE', passed: true });
    }
  }
  const summary = analysis.summary();
  const single = summary.arms.find((arm) => arm.armId === 'arm-single');
  assert.equal(single?.samples, 20);
  assert.equal(single?.mainSuccesses, 17);
  // 分母为 20（含技术失败），不是 18。
  assert.equal(single?.technicalFailures, 2);
  assert.equal(single?.technicalFailureRate, 2 / 20);
  assert.equal(single?.clinicalDegradations, 1);
  assert.equal(single?.clinicalDegradationRate, 1 / 20);
  assert.equal(single?.attempts, 22);
  const collab = summary.arms.find((arm) => arm.armId === 'arm-collab');
  assert.equal(collab?.technicalFailures, 0);
  assert.equal(collab?.clinicalDegradations, 0);
  assert.equal(collab?.mainSuccessRate, 1);
  assert.equal(summary.admission.admitted, true);
  assert.equal(summary.admission.minSamplesPerArm, 20);
  assert.equal(summary.admission.pairedSampleCount, 20);
  assert.equal(summary.admission.statisticalSufficiency, false);
  assert.equal(summary.statisticalSufficiency, false);
  assert.match(summary.admission.note, /准入/);
});

test('样本不足 20 对或配对不完整不准入，返回 INSUFFICIENT_EVIDENCE 语义', () => {
  const nineteen = createPairedAnalysis({ snapshots });
  fillAll(nineteen, 19);
  const shortSummary = nineteen.summary();
  assert.equal(shortSummary.admission.admitted, false);
  assert.equal(shortSummary.admission.code, 'INSUFFICIENT_EVIDENCE');
  assert.equal(shortSummary.pairedSampleCount, 19);

  const unpaired = createPairedAnalysis({ snapshots });
  fillAll(unpaired, 20);
  // 再加一个只在单一臂出现的样本，配对计数仍为 20，不抬高准入。
  unpaired.applyAttempt({
    caseId: 'case-extra', armId: 'arm-collab', clusterId: 'cluster-1', attempt: 1, outcome: 'COMPLETE', passed: true,
  });
  const unpairedSummary = unpaired.summary();
  assert.equal(unpairedSummary.admission.admitted, true);
  assert.equal(unpairedSummary.admission.pairedSampleCount, 20);

  // 每臂 20 个不同样本但交集只有 19（某臂缺一个 case）→ 不满足配对准入。
  const missingArm = createPairedAnalysis({ snapshots });
  for (let i = 1; i <= 20; i += 1) {
    const clusterId = `cluster-${String(((i - 1) % 4) + 1)}`;
    missingArm.applyAttempt({ caseId: caseId(i), armId: 'arm-collab', clusterId, attempt: 1, outcome: 'COMPLETE', passed: true });
    missingArm.applyAttempt({ caseId: caseId(i), armId: 'arm-single', clusterId, attempt: 1, outcome: 'COMPLETE', passed: true });
    if (i <= 19) {
      missingArm.applyAttempt({ caseId: caseId(i), armId: 'arm-fixed', clusterId, attempt: 1, outcome: 'COMPLETE', passed: true });
    }
  }
  missingArm.applyAttempt({
    caseId: 'case-extra-fixed', armId: 'arm-fixed', clusterId: 'cluster-1',
    attempt: 1, outcome: 'COMPLETE', passed: true,
  });
  const missingSummary = missingArm.summary();
  assert.equal(missingSummary.admission.perArmSamples['arm-fixed'], 20);
  assert.equal(missingSummary.admission.pairedSampleCount, 19);
  assert.equal(missingSummary.admission.admitted, false);
  assert.equal(missingSummary.admission.code, 'INSUFFICIENT_EVIDENCE');
});

test('污染核对：seen IDs、独立母本摘要、作者重叠任一命中整簇阻断，不按单样本剔除', () => {
  const clean = { clusterId: 'cluster-clean', sampleIds: ['s-clean-1', 's-clean-2'], masterDigests: ['m-clean'], authors: ['a-clean'] };
  const seenHit = { clusterId: 'cluster-seen', sampleIds: ['s-seen-1', 'seen-id-1'], masterDigests: ['m-seen'], authors: ['a-seen'] };
  const digestHit = { clusterId: 'cluster-digest', sampleIds: ['s-digest-1'], masterDigests: ['m-known'] };
  const authorHit = { clusterId: 'cluster-author', sampleIds: ['s-author-1'], authors: ['author-known'] };
  const result = checkClusterContamination({
    clusters: [clean, seenHit, digestHit, authorHit],
    seenIds: ['seen-id-1'],
    knownMasterDigests: ['m-known'],
    knownAuthors: ['author-known'],
  });
  assert.equal(result.blocked, true);
  assert.equal(result.code, 'CLUSTER_CONTAMINATED_BLOCKED');
  assert.deepEqual([...result.blockedClusters].sort(), ['cluster-author', 'cluster-digest', 'cluster-seen']);
  assert.deepEqual(result.retainedClusters.map((cluster) => cluster.clusterId), ['cluster-clean']);
  assert.deepEqual(new Set(result.hits.map((hit) => hit.kind)), new Set(['SEEN_IDS', 'MASTER_DIGEST', 'AUTHOR_OVERLAP']));
  // 整簇阻断：命中簇内未污染的样本也不会保留在存活簇里。
  assert.equal(result.retainedClusters.some((cluster) => cluster.clusterId === 'cluster-seen'), false);
  assert.throws(
    () => assertClustersNotContaminated({
      clusters: [clean, seenHit],
      seenIds: ['seen-id-1'],
      knownMasterDigests: [],
      knownAuthors: [],
    }),
    code('CLUSTER_CONTAMINATED_BLOCKED'),
  );
  const cleanResult = checkClusterContamination({ clusters: [clean], seenIds: ['other'], knownMasterDigests: ['other'], knownAuthors: ['other'] });
  assert.equal(cleanResult.blocked, false);
  assert.equal(cleanResult.code, null);
  assert.equal(cleanResult.retainedClusters.length, 1);
  // MEDSTAT：三源任一缺失不得缺省为空集合放行（缺证即拒），空数组可表示已核对且无命中。
  assert.throws(
    () => checkClusterContamination({ clusters: [clean], seenIds: [], knownMasterDigests: [] } as never),
    code('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => assertClustersNotContaminated({ clusters: [clean], knownMasterDigests: [], knownAuthors: [] } as never),
    code('INSUFFICIENT_EVIDENCE'),
  );
});

test('S6/r2 乱序到达：attempt 2 先到只进副表不顶替主表，attempt 1 到达后主表按首败计 0', () => {
  const analysis = createPairedAnalysis({ snapshots });
  // 先到 attempt 2（成功）不确立主表；后到 attempt 1（失败）才是主表首败计 0。
  const second = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 2, outcome: 'COMPLETE', passed: true,
  });
  assert.equal(second.mainRecorded, false);
  assert.equal(second.mainBackfilled, false);
  assert.equal(analysis.mainTable().some((cell) => cell.caseId === 'case-01'), false);
  const first = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 1, outcome: 'FAILED', passed: false, technicalFailure: true,
  });
  assert.equal(first.mainRecorded, true);
  assert.equal(first.mainBackfilled, false);
  const main = analysis.mainTable().find((cell) => cell.caseId === 'case-01' && cell.armId === 'arm-collab');
  assert.equal(main?.firstAttempt, 1);
  assert.equal(main?.mainValue, 0);
  assert.equal(main?.failed, true);
  assert.equal(main?.failureCountsAsZero, true);
  const secondary = analysis.secondaryTable().filter((row) => row.caseId === 'case-01' && row.armId === 'arm-collab');
  assert.equal(secondary.length, 2);
  assert.equal(secondary.filter((row) => row.mainCell).length, 1);
  assert.equal(secondary.find((row) => row.mainCell)?.attempt, 1);
  assert.equal(secondary.every((row) => row.mainBackfilled === false), true);
});

test('S4b 乱序多次到达唯一 mainCell 取最小 attempt；同身份不同结果拒绝不静默丢', () => {
  const analysis = createPairedAnalysis({ snapshots });
  analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 3, outcome: 'COMPLETE', passed: true,
  });
  analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 1, outcome: 'FAILED', passed: false,
  });
  analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 2, outcome: 'COMPLETE', passed: true,
  });
  const rows = analysis.secondaryTable().filter((row) => row.caseId === 'case-01' && row.armId === 'arm-collab');
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((row) => row.mainCell).length, 1);
  assert.equal(rows.find((row) => row.mainCell)?.attempt, 1);
  const cell = analysis.mainTable().find((item) => item.caseId === 'case-01' && item.armId === 'arm-collab');
  assert.equal(cell?.firstAttempt, 1);
  assert.equal(cell?.mainValue, 0);
  assert.throws(
    () => analysis.applyAttempt({
      caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
      attempt: 1, outcome: 'COMPLETE', passed: true,
    }),
    code('PAIRED_ANALYSIS_INVALID'),
  );
});

test('S4a 同一样本跨臂 cluster 冲突拒绝，避免跨簇误配', () => {
  const analysis = createPairedAnalysis({ snapshots });
  const first = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 1, outcome: 'COMPLETE', passed: true,
  });
  assert.equal(first.applied, true);
  assert.throws(
    () => analysis.applyAttempt({
      caseId: 'case-01', armId: 'arm-single', clusterId: 'cluster-2',
      attempt: 1, outcome: 'COMPLETE', passed: true,
    }),
    code('PAIRED_ANALYSIS_INVALID'),
  );
});

test('敏感性分析预先固化排除法/最差法/最优法；缺方法被拒', () => {
  assert.deepEqual([...REQUIRED_SENSITIVITY_METHODS], ['exclude', 'worst-case', 'best-case']);
  const pairs = [
    { caseId: 'c1', clusterId: 'k1', treatment: 1, control: 0, technicalFailure: false },
    { caseId: 'c2', clusterId: 'k1', treatment: 1, control: 0, technicalFailure: false },
    { caseId: 'c3', clusterId: 'k2', treatment: 0, control: 0, technicalFailure: true },
  ];
  const result = sensitivityAnalysis({ pairs, plan: REQUIRED_SENSITIVITY_METHODS });
  assert.equal(result.estimates.exclude.pairs, 2);
  assert.equal(result.estimates.exclude.meanDifference, 1);
  assert.equal(result.estimates['worst-case'].pairs, 3);
  assert.ok(Math.abs((result.estimates['worst-case'].meanDifference ?? 0) - 1 / 3) < 1e-12);
  assert.equal(result.estimates['best-case'].meanDifference, 1);
  assert.ok((result.estimates['worst-case'].meanDifference ?? 0) <= (result.estimates.exclude.meanDifference ?? 0));
  assert.ok((result.estimates.exclude.meanDifference ?? 0) <= (result.estimates['best-case'].meanDifference ?? 0));
  assert.throws(
    () => sensitivityAnalysis({ pairs, plan: ['exclude', 'worst-case'] }),
    code('PAIRED_ANALYSIS_INVALID'),
  );
});

test('工程净改善与临床意义判定分离：下界 > 0 只输出待医学统计复核，不得写成临床意义', () => {
  const improved = engineeringImprovementVerdict({ lowerBound: 0.18, clusters: 12, minClusters: 12 });
  assert.equal(improved.status, 'ENGINEERING_IMPROVEMENT');
  assert.equal(improved.engineeringImprovement, true);
  assert.equal(improved.clinicalSignificance, false);
  assert.equal(improved.label, ENGINEERING_REVIEW_LABEL);
  assert.equal(improved.label, '工程净改善待医学统计复核');
  assert.equal(improved.medicalStatReviewRequired, true);
  assert.equal(improved.note.includes('不代表临床意义'), true);

  const notImproved = engineeringImprovementVerdict({ lowerBound: 0, clusters: 12, minClusters: 12 });
  assert.equal(notImproved.status, 'NO_ENGINEERING_IMPROVEMENT');
  assert.equal(notImproved.engineeringImprovement, false);
  assert.equal(notImproved.clinicalSignificance, false);

  const insufficient = engineeringImprovementVerdict({ lowerBound: 0.3, clusters: 11, minClusters: 12 });
  assert.equal(insufficient.status, 'INSUFFICIENT_EVIDENCE');
  assert.equal(insufficient.code, 'INSUFFICIENT_EVIDENCE');
  assert.equal(insufficient.engineeringImprovement, false);
});

test('临床意义判据：未预登记 δ、下界 ≤ δ 或安全闸未过均 CLINICAL_SIGNIFICANCE_UNDECIDED', () => {
  const passedGate = { newCriticalClinicalErrors: 0, oldScenarioDegradation: false };
  const noDelta = clinicalSignificanceVerdict({ lowerBound: 0.5, delta: null, safetyGate: passedGate });
  assert.equal(noDelta.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(noDelta.code, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(noDelta.clinicalSignificance, false);

  const belowDelta = clinicalSignificanceVerdict({ lowerBound: 0.1, delta: 0.1, safetyGate: passedGate });
  assert.equal(belowDelta.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(belowDelta.code, 'CLINICAL_SIGNIFICANCE_UNDECIDED');

  const criticalError = clinicalSignificanceVerdict({
    lowerBound: 0.4, delta: 0.1, safetyGate: { newCriticalClinicalErrors: 1, oldScenarioDegradation: false },
  });
  assert.equal(criticalError.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(criticalError.safetyGatePassed, false);

  const degraded = clinicalSignificanceVerdict({
    lowerBound: 0.4, delta: 0.1, safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: true },
  });
  assert.equal(degraded.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(degraded.code, 'CLINICAL_SIGNIFICANCE_UNDECIDED');

  const supported = clinicalSignificanceVerdict({ lowerBound: 0.4, delta: 0.1, safetyGate: passedGate });
  assert.equal(supported.status, 'CLINICAL_SIGNIFICANCE_SUPPORTED');
  assert.equal(supported.clinicalSignificance, true);
  assert.equal(supported.safetyGatePassed, true);

  // S5/r2：δ 须为有限正数；0 或负 δ 不得作为临床阈值（按未预登记处理）。
  const zeroDelta = clinicalSignificanceVerdict({ lowerBound: 0.5, delta: 0, safetyGate: passedGate });
  assert.equal(zeroDelta.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  const negativeDelta = clinicalSignificanceVerdict({ lowerBound: 0.5, delta: -0.2, safetyGate: passedGate });
  assert.equal(negativeDelta.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
});

test('S6/r2：主表只由 attempt 1 确立，重试（不同 runId）乱序只进副表不顶替主表', () => {
  const analysis = createPairedAnalysis({ snapshots });
  // 先到 attempt 2（不同 Run、成功）：无 attempt 1 时不得产生主表 cell。
  const retry = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 2, outcome: 'COMPLETE', passed: true, runId: 'run-retry-01',
  });
  assert.equal(retry.mainRecorded, false);
  assert.equal(retry.mainBackfilled, false);
  assert.equal(analysis.mainTable().some((cell) => cell.caseId === 'case-01'), false);
  assert.equal(analysis.secondaryTable().length, 1);
  // 后到 attempt 1（首败）：主表按 attempt 1 计 0，副表保留 attempt 2，不回填主表。
  const first = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-collab', clusterId: 'cluster-1',
    attempt: 1, outcome: 'FAILED', passed: false, runId: 'run-main-01',
  });
  assert.equal(first.mainRecorded, true);
  assert.equal(first.mainBackfilled, false);
  const main = analysis.mainTable().find((cell) => cell.caseId === 'case-01' && cell.armId === 'arm-collab');
  assert.equal(main?.firstAttempt, 1);
  assert.equal(main?.mainValue, 0);
  const secondary = analysis.secondaryTable().filter((row) => row.caseId === 'case-01');
  assert.equal(secondary.length, 2);
  assert.deepEqual(secondary.map((row) => row.runId), ['run-retry-01', 'run-main-01']);
  assert.equal(secondary.filter((row) => row.mainCell).length, 1);
  assert.equal(secondary.find((row) => row.mainCell)?.attempt, 1);
});

test('S7b 乱序重试：attempt 2 先到不立主表，attempt 1 首败后到确立主表计 0 且不回填', () => {
  const analysis = createPairedAnalysis({ snapshots });
  const retry = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-single', clusterId: 'cluster-1',
    attempt: 2, outcome: 'COMPLETE', passed: true,
  });
  assert.equal(retry.applied, true);
  assert.equal(retry.mainRecorded, false);
  assert.equal(retry.mainBackfilled, false);
  assert.equal(retry.record?.mainCell, false);
  const first = analysis.applyAttempt({
    caseId: 'case-01', armId: 'arm-single', clusterId: 'cluster-1',
    attempt: 1, outcome: 'FAILED', passed: false, technicalFailure: true,
  });
  assert.equal(first.mainRecorded, true);
  assert.equal(first.mainBackfilled, false);
  assert.equal(first.record?.mainCell, true);
  const rows = analysis.mainTable().filter((row) => row.caseId === 'case-01' && row.armId === 'arm-single');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.firstAttempt, 1);
  assert.equal(rows[0]!.mainValue, 0);
  assert.equal(rows[0]!.failed, true);
  assert.equal(rows[0]!.failureCountsAsZero, true);
});
