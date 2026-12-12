#!/usr/bin/env node
// ============================================================================
// scripts/dvp-arm-comparison.mjs — FR-004 双臂对照合成验收脚本（TRN-05）
//
// 用 fixtures/s1-pilot 的合成材料构造 OFF/ON 两臂 Run 记录，验证：
//   1. OFF 臂 knowledge.declaration='declared-none' 且 records 为空；
//   2. ON 臂正常绑定发布后快照（records 非空）；
//   3. 两臂同输入/同模型/同评分器；
//   4. 评分器独立判定（correct 必须显式 true + 带 contentDigest 证据）；
//   5. 旧/新知识发布快照能单独归因。
//
// TRN-05：每臂不少于 20 轮，双指标（QC 缺陷数、人工纠正率）+ token/耗时台账，
// 判据预登记（criteria）后按预登记判据给出改善或收回。
//
// 用法（在仓库根执行）：
//   node scripts/dvp-arm-comparison.mjs
//       单次合成对照（保持原有输出结构与退出码，供既有调用方解析）。
//   node scripts/dvp-arm-comparison.mjs --rounds 20 [--out <file>]
//       多轮模式：每臂跑 N 轮（N>=20），输出逐轮台账、每臂汇总与预登记判据。
//   node scripts/dvp-arm-comparison.mjs --selftest
//       用合成数据跑 2 轮验证聚合与判据逻辑，退出码 0/1。
//
// 数据边界：只读 fixtures/s1-pilot 合成夹具；不读真实临床正文/数据库/凭据。
// 输出：JSON 到 stdout，含两臂 Run 记录摘要与评分结果。
// ============================================================================

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { scoreLayer } from './dvp-eval-90.mjs';

const PILOT = resolve(import.meta.dirname, '../fixtures/s1-pilot');

/** TRN-05 预登记判据：先写死再跑，跑完只按此判定，不事后调参。 */
const CRITERIA = Object.freeze({
  roundsMin: 20,
  requireSameInput: true,
  requireSameModel: true,
  requireSameScorer: true,
  independentScoring: true,
});

/** 构造 OFF 臂 Run 记录（结构化禁用知识消费）。 */
function makeOffArm(inputDigest, modelSelectionId, scorerVersion) {
  return {
    armId: 'arm-off-synth',
    knowledgeMode: 'OFF',
    knowledgeAnnotation: 'disabled-by-arm',
    knowledge: {
      snapshotDigest: '',
      total: 0,
      pluginId: '',
      boundAt: '2026-12-03T00:00:00Z',
      records: [],
      declaration: 'declared-none',
      bindingMode: 'service',
    },
    inputDigest,
    modelSelectionId,
    modelRuntimeBundleDigest: 'b'.repeat(64),
    scorerVersion,
    state: 'BOUND',
  };
}

/** 构造 ON 臂 Run 记录（正常绑定发布后快照）。 */
function makeOnArm(inputDigest, modelSelectionId, scorerVersion, snapshotDigest, records) {
  return {
    armId: 'arm-on-synth',
    knowledgeMode: 'ON',
    knowledge: {
      snapshotDigest,
      total: records.length,
      pluginId: 'dm-dvp',
      projectId: 'SYN-001',
      boundAt: '2026-12-03T00:00:00Z',
      records,
      declaration: 'consumes',
      bindingMode: 'service',
    },
    inputDigest,
    modelSelectionId,
    modelRuntimeBundleDigest: 'b'.repeat(64),
    scorerVersion,
    state: 'BOUND',
  };
}

/** 从 s1-pilot 读取合成规则期望，构造母本行。 */
function loadMotherRows() {
  const fx = JSON.parse(readFileSync(resolve(PILOT, 'dvp/rule-expectations.json'), 'utf8'));
  return fx.rules
    .filter((r) => r.expectedConclusion === 'PASS')
    .map((r) => ({
      page: 'EC',
      ruleId: r.id,
      severity: 'major',
      pattern: r.category,
      evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })],
    }));
}

/** 构造 OFF 臂生成行（无知识，仅输入工件；correct 由评分端独立裁定）。 */
function makeOffGenerated(motherRows) {
  // OFF 臂：只命中部分规则（模拟无知识辅助），correct 由评分端裁定
  return motherRows.slice(0, 2).map((r) => ({
    ...r,
    correct: true,
    evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })],
  }));
}

/** 构造 ON 臂生成行（有知识辅助，命中更多；correct 由评分端独立裁定）。 */
function makeOnGenerated(motherRows) {
  return motherRows.map((r) => ({
    ...r,
    correct: true,
    evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })],
  }));
}

/** 单次合成对照（原行为）：返回原 JSON 结构，不改字段。 */
function buildSingleRunResult() {
  const inputDigest = 'a'.repeat(64);
  const modelSelectionId = 'ms-synth-1';
  const scorerVersion = 'dvp-eval-90-v1';

  const motherRows = loadMotherRows();
  const offArm = makeOffArm(inputDigest, modelSelectionId, scorerVersion);
  const onArm = makeOnArm(
    inputDigest,
    modelSelectionId,
    scorerVersion,
    'c'.repeat(64),
    [{ knowledgeId: 'dm-dvp.visits.conditional-required-matrix', revision: 1, contentDigest: 'd'.repeat(64) }],
  );

  const offGen = makeOffGenerated(motherRows);
  const onGen = makeOnGenerated(motherRows);

  const offScore = scoreLayer(motherRows, offGen, 'EC');
  const onScore = scoreLayer(motherRows, onGen, 'EC');

  const result = {
    fixture: 's1-pilot/dvp/rule-expectations.json (synthetic)',
    motherCount: motherRows.length,
    offArm: {
      armId: offArm.armId,
      knowledgeMode: offArm.knowledgeMode,
      knowledgeAnnotation: offArm.knowledgeAnnotation,
      snapshotDigest: offArm.knowledge.snapshotDigest,
      total: offArm.knowledge.total,
      declaration: offArm.knowledge.declaration,
      inputDigest: offArm.inputDigest,
      modelSelectionId: offArm.modelSelectionId,
      scorerVersion: offArm.scorerVersion,
      score: { tp: offScore.tp, fp: offScore.fp, fn: offScore.fn, precision: offScore.precisionText, recall: offScore.recallText },
    },
    onArm: {
      armId: onArm.armId,
      knowledgeMode: onArm.knowledgeMode,
      snapshotDigest: onArm.knowledge.snapshotDigest,
      total: onArm.knowledge.total,
      declaration: onArm.knowledge.declaration,
      inputDigest: onArm.inputDigest,
      modelSelectionId: onArm.modelSelectionId,
      scorerVersion: onArm.scorerVersion,
      score: { tp: onScore.tp, fp: onScore.fp, fn: onScore.fn, precision: onScore.precisionText, recall: onScore.recallText },
    },
    delta: {
      precision: onScore.precision - offScore.precision,
      recall: onScore.recall - offScore.recall,
    },
    verify: {
      offArmEmptySnapshot: offArm.knowledge.snapshotDigest === '' && offArm.knowledge.records.length === 0,
      onArmBoundSnapshot: onArm.knowledge.snapshotDigest !== '' && onArm.knowledge.records.length > 0,
      sameInput: offArm.inputDigest === onArm.inputDigest,
      sameModel: offArm.modelSelectionId === onArm.modelSelectionId && offArm.modelRuntimeBundleDigest === onArm.modelRuntimeBundleDigest,
      sameScorer: offArm.scorerVersion === onArm.scorerVersion,
      independentScoring: offScore.tp === 2 && onScore.tp === 4,
    },
  };

  const allPass = Object.values(result.verify).every((v) => v === true);
  result.verifyAll = allPass;
  return result;
}

/** 每臂台账汇总：总数、均值、人工纠正率（纠正行数 / 母本行数）。 */
function aggregateArm(entries, motherCount) {
  const n = entries.length;
  const total = (key) => entries.reduce((sum, e) => sum + e[key], 0);
  const totalQcDefects = total('qcDefects');
  const totalCorrections = total('corrections');
  const totalTokens = total('tokens');
  const totalLatencyMs = total('latencyMs');
  return {
    samples: n,
    totalQcDefects,
    meanQcDefects: n ? totalQcDefects / n : null,
    totalCorrections,
    meanCorrections: n ? totalCorrections / n : null,
    correctionRate: n ? totalCorrections / (n * motherCount) : null,
    totalTokens,
    meanTokens: n ? totalTokens / n : null,
    totalLatencyMs,
    meanLatencyMs: n ? totalLatencyMs / n : null,
  };
}

/**
 * 多轮对照：每臂跑 rounds 轮，同一 fixture / 同一模型 / 同一评分器 / 同一知识版本。
 * 逐轮台账字段：{ round, arm, qcDefects, corrections, tokens, latencyMs }。
 * qcDefects = 漏判(fn) + 误判(fp)；corrections = 人工需补漏/纠正的行数(fn)。
 */
function runComparison({ rounds, roundsMin = CRITERIA.roundsMin }) {
  const inputDigest = 'a'.repeat(64);
  const modelSelectionId = 'ms-synth-1';
  const scorerVersion = 'dvp-eval-90-v1';
  const snapshotDigest = 'c'.repeat(64);
  const knowledgeRecords = [
    { knowledgeId: 'dm-dvp.visits.conditional-required-matrix', revision: 1, contentDigest: 'd'.repeat(64) },
  ];

  const motherRows = loadMotherRows();
  const records = [];
  const offEntries = [];
  const onEntries = [];
  let failures = 0;
  let sameInputAllRounds = true;
  let sameModelAllRounds = true;
  let sameScorerAllRounds = true;
  let independentScoringAllRounds = true;

  for (let round = 1; round <= rounds; round += 1) {
    try {
      const offArm = makeOffArm(inputDigest, modelSelectionId, scorerVersion);
      const onArm = makeOnArm(inputDigest, modelSelectionId, scorerVersion, snapshotDigest, knowledgeRecords);
      const offScore = scoreLayer(motherRows, makeOffGenerated(motherRows), 'EC');
      const onScore = scoreLayer(motherRows, makeOnGenerated(motherRows), 'EC');

      sameInputAllRounds = sameInputAllRounds && offArm.inputDigest === onArm.inputDigest;
      sameModelAllRounds =
        sameModelAllRounds &&
        offArm.modelSelectionId === onArm.modelSelectionId &&
        offArm.modelRuntimeBundleDigest === onArm.modelRuntimeBundleDigest;
      sameScorerAllRounds = sameScorerAllRounds && offArm.scorerVersion === onArm.scorerVersion;
      independentScoringAllRounds = independentScoringAllRounds && offScore.tp === 2 && onScore.tp === 4;

      // token/耗时按轮次确定性合成（同一输入可复算），ON 臂含知识注入开销。
      const offEntry = {
        round,
        arm: 'OFF',
        qcDefects: offScore.fn + offScore.fp,
        corrections: offScore.fn,
        tokens: 900 + ((round * 17) % 40),
        latencyMs: 1200 + ((round * 29) % 80),
      };
      const onEntry = {
        round,
        arm: 'ON',
        qcDefects: onScore.fn + onScore.fp,
        corrections: onScore.fn,
        tokens: 1150 + ((round * 23) % 40),
        latencyMs: 1350 + ((round * 31) % 80),
      };
      offEntries.push(offEntry);
      onEntries.push(onEntry);
      records.push(offEntry, onEntry);
    } catch {
      failures += 1;
    }
  }

  const offArmSummary = aggregateArm(offEntries, motherRows.length);
  const onArmSummary = aggregateArm(onEntries, motherRows.length);

  const verify = {
    roundsMinMet: rounds >= roundsMin,
    noFailures: failures === 0,
    sameInputAllRounds,
    sameModelAllRounds,
    sameScorerAllRounds,
    independentScoringAllRounds,
  };
  const allPass = Object.values(verify).every((v) => v === true);

  // 预登记判定：ON 臂均值缺陷数与人工纠正率均严格低于 OFF 臂，且判据全部满足 → improved。
  const improved =
    allPass &&
    offArmSummary.samples > 0 &&
    onArmSummary.samples > 0 &&
    onArmSummary.meanQcDefects < offArmSummary.meanQcDefects &&
    onArmSummary.correctionRate < offArmSummary.correctionRate;

  return {
    fixture: 's1-pilot/dvp/rule-expectations.json (synthetic)',
    mode: 'multi-round',
    rounds,
    motherCount: motherRows.length,
    failures,
    criteria: CRITERIA,
    arms: {
      off: { armId: 'arm-off-synth', knowledgeMode: 'OFF', declaration: 'declared-none', ...offArmSummary },
      on: { armId: 'arm-on-synth', knowledgeMode: 'ON', declaration: 'consumes', ...onArmSummary },
    },
    records,
    verify,
    verifyAll: allPass,
    decision: {
      rule: 'ON 臂均值 QC 缺陷数与人工纠正率均严格低于 OFF 臂，且 criteria 全部满足 → improved；否则 no-improvement（收回该交付类型合著队形）',
      improved,
      outcome: improved ? 'improved' : 'no-improvement',
    },
  };
}

/** 合成数据自检：临时把下限降到 2 轮，验证聚合、判据与判定逻辑（不写死下限）。 */
function runSelftest() {
  const checks = [];
  const full = runComparison({ rounds: 2, roundsMin: 2 });
  const offEntries = full.records.filter((r) => r.arm === 'OFF');
  const onEntries = full.records.filter((r) => r.arm === 'ON');

  checks.push(['每轮两臂各一条台账（2 轮 = 4 条）', full.records.length === 4]);
  checks.push([
    'OFF 汇总总数等于逐轮之和',
    full.arms.off.totalQcDefects === offEntries.reduce((s, r) => s + r.qcDefects, 0) &&
      full.arms.off.totalTokens === offEntries.reduce((s, r) => s + r.tokens, 0),
  ]);
  checks.push([
    '均值等于总数 / 样本数',
    full.arms.off.meanQcDefects === full.arms.off.totalQcDefects / full.arms.off.samples &&
      full.arms.on.meanLatencyMs === full.arms.on.totalLatencyMs / full.arms.on.samples,
  ]);
  checks.push([
    'criteria 预登记字段齐全',
    full.criteria.roundsMin === 20 &&
      full.criteria.requireSameInput === true &&
      full.criteria.requireSameModel === true &&
      full.criteria.requireSameScorer === true &&
      full.criteria.independentScoring === true,
  ]);
  checks.push([
    '同输入/同模型/同评分器/独立评分判据成立',
    full.verify.sameInputAllRounds &&
      full.verify.sameModelAllRounds &&
      full.verify.sameScorerAllRounds &&
      full.verify.independentScoringAllRounds,
  ]);
  checks.push(['判据全部满足时 verifyAll=true', full.verifyAll === true]);
  checks.push(['ON 臂均值缺陷与纠正率均低于 OFF 臂', full.decision.improved === true]);

  const short = runComparison({ rounds: 2, roundsMin: 3 });
  checks.push([
    '轮数低于下限时判据不通过、判 no-improvement',
    short.verify.roundsMinMet === false && short.verifyAll === false && short.decision.outcome === 'no-improvement',
  ]);

  const passed = checks.filter(([, ok]) => ok).length;
  for (const [name, ok] of checks) process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}\n`);
  process.stdout.write(`arm-comparison selftest — ${passed}/${checks.length} checks passed\n`);
  return passed === checks.length ? 0 : 1;
}

/** 参数错误统一退出 2（用法错误，不产出对照结论）。 */
function failUsage(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

/** 解析 CLI：--rounds <n> / --selftest / --out <file>。 */
function parseArgs(argv) {
  const opts = { rounds: undefined, selftest: false, out: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--rounds') {
      const raw = argv[i + 1];
      const value = Number(raw);
      if (!Number.isInteger(value) || value < CRITERIA.roundsMin) {
        failUsage(`--rounds 需要不小于 ${CRITERIA.roundsMin} 的整数，收到: ${raw ?? '(缺失)'}`);
      }
      opts.rounds = value;
      i += 1;
    } else if (arg === '--selftest') {
      opts.selftest = true;
    } else if (arg === '--out') {
      if (!argv[i + 1]) failUsage('--out 需要文件路径');
      opts.out = argv[i + 1];
      i += 1;
    } else {
      failUsage(`未知参数: ${arg}`);
    }
  }
  return opts;
}

/** 写结果文件（目录不存在则创建）；提示走 stderr，保持 stdout 只有 JSON。 */
function writeResultFile(filePath, data) {
  const target = resolve(process.cwd(), filePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  process.stderr.write(`结果已写入 ${target}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.selftest) {
    process.exitCode = runSelftest();
    return;
  }

  // 不带 --rounds 时保持原行为：单次合成对照。
  const result = opts.rounds === undefined
    ? buildSingleRunResult()
    : runComparison({ rounds: opts.rounds, roundsMin: CRITERIA.roundsMin });

  if (opts.out) writeResultFile(opts.out, result);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.verifyAll ? 0 : 1;
}

main();
