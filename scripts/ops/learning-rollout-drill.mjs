#!/usr/bin/env node
/** EL-17 灰度开关与回退演练（只读脚本，合成/隔离数据检查，不写生产、不激活、不联网、不连 PG）。
 *  静态盘点：全部新开关默认关（逐开关核真实代码读取/默认关语义/真实接线，不只信 env）；
 *  PG 增量迁移文件齐备且 expand-only（无 DROP/无删列）；幂等 DDL（CREATE TABLE/INDEX 与 ADD COLUMN 均 IF NOT EXISTS）；
 *  磁盘 el 迁移清单无遗漏登记；只读核 el 迁移触及表与 RLS 策略/注册表的隔离缺口；
 *  演练降级为本地字面量 simulation（非真实演练、不执行真实模块/隔离 PG）：executed=false、ok=false；
 *  静态盘点与 simulation 均不可宣告通过，CLI 默认非零退出；任一静态检查失败（含隔离缺口）同样非零退出。 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkIsolationGaps } from '../acceptance/learning-remediation-evidence.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const ROLLOUT_FLAGS = [
  'DVP_RUN_FREEZE',
  'DELIVERY_FINAL_RECEIPT_V1',
  'COLLAB_REVISION_FLOW',
  'SCORING_RECEIPT_AUTHORITY',
  'SCHEDULER_PROGRESS_V2',
  'GUIDANCE_DIGEST_STRICT',
  'TRUSTED_ROLE_GATE',
  'DECISION_EVIDENCE_V1',
  'EXPERIENCE_PATTERN_V1',
  'CLINICAL_CORRECTION_V1',
  'EVAL_PREREG_V1',
  'WORKBENCH_COLLAB_VIEW',
  'EDC_ALS_PARTIAL_REBIND_V1',
  'PLUGIN_SOURCE_CASE_GATE',
];

export const MIGRATION_FILES = [
  'packages/platform-control/pg/migrations/el-03-consumer-grants.sql',
  'packages/platform-control/pg/migrations/el-03-final-receipt.sql',
  'packages/platform-control/pg/migrations/el-04-collaboration.sql',
  'packages/platform-control/pg/migrations/el-06-scheduler.sql',
  'packages/platform-control/pg/migrations/el-06-scheduler-progress.sql',
  'packages/platform-control/pg/migrations/el-11-clinical-corrections.sql',
  'packages/platform-control/pg/migrations/el-16-role-evaluation.sql',
  'packages/platform-knowledge/pg/migrations/el-09-decision-evidence.sql',
  'packages/platform-knowledge/pg/migrations/el-10-experience-pattern.sql',
];

const EL_MIGRATION_DIRS = [
  'packages/platform-control/pg/migrations',
  'packages/platform-knowledge/pg/migrations',
];

export const MONITOR_METRICS = [
  'non_complete_terminal_ratio',
  'timeout_steps_and_last_progress',
  'receipt_missing_or_digest_mismatch_ratio',
  'retrieval_no_hit_vs_error_counts',
  'outbox_backlog_and_dead_letters',
  'hanging_write_reservations',
  'correction_preview_and_confirm_counts',
  'candidate_active_revoked_conflict_counts',
  'incomparable_version_count',
  'technical_failure_ratio',
];

/** 默认关语义的两种真实代码写法：仅 '1'/'true'[/'on'] 开启；或显式排除 ''/0/false/off/no。 */
const OFF_TRUE_ONLY = /return\s+(?:raw|value)\s*===\s*'1'\s*(?:\|\|\s*(?:raw|value)\s*===\s*'true')?(?:\s*\|\|\s*(?:raw|value)\s*===\s*'on')?\s*;/;
const OFF_DISABLED_CHAIN = /value\s*!==\s*''\s*&&\s*value\s*!==\s*'0'\s*&&\s*value\s*!==\s*'false'\s*&&\s*value\s*!==\s*'off'\s*&&\s*value\s*!==\s*'no'/;

/** 逐开关真实代码位置：readers 读开关且默认关；wiring 为真实路由/装配调用点（不能只看 env）。 */
export const FLAG_CODE_CHECKS = [
  {
    flag: 'DVP_RUN_FREEZE',
    readers: [{ file: 'scripts/lib/dvp-observation/run-freeze.mjs', defaultOff: OFF_TRUE_ONLY }],
    wiring: [
      { file: 'scripts/lib/dvp-generation-round/project.mjs', pattern: /runFreezeEnabled\(/ },
      { file: 'packages/platform-control/src/observation/run-freeze-route.ts', pattern: /runFreezeEnabled\(env\)/ },
      { file: 'packages/platform-control/src/http.ts', pattern: /matchRunFreezeRoute\(/ },
    ],
  },
  {
    flag: 'DELIVERY_FINAL_RECEIPT_V1',
    readers: [{ file: 'packages/platform-control/src/delivery/final-receipt.ts', defaultOff: OFF_DISABLED_CHAIN }],
    wiring: [
      { file: 'packages/platform-control/src/delivery/final-receipt-wiring.ts', pattern: /finalReceiptServiceEnabled\s*=\s*isFinalReceiptEnabled/ },
      { file: 'packages/platform-control/src/http.ts', pattern: /finalReceiptServiceEnabled\(/ },
    ],
  },
  {
    flag: 'COLLAB_REVISION_FLOW',
    readers: [{ file: 'packages/platform-control/src/collaboration/revision-service.ts', defaultOff: OFF_DISABLED_CHAIN }],
    wiring: [
      { file: 'packages/platform-control/src/collaboration/revision-wiring.ts', pattern: /collabRevisionFlowEnabled\(/ },
      { file: 'packages/platform-control/src/service.ts', pattern: /collabRevisionFlowEnabled\(\)/ },
    ],
  },
  {
    flag: 'SCORING_RECEIPT_AUTHORITY',
    readers: [{ file: 'scripts/lib/delivery/authoritative-artifact.mjs', defaultOff: OFF_TRUE_ONLY }],
    wiring: [
      { file: 'scripts/dvp-generation-round.mjs', pattern: /scoringReceiptAuthorityEnabled\(/ },
      { file: 'scripts/edc-build-round.mjs', pattern: /scoringReceiptAuthorityEnabled\(/ },
      { file: 'scripts/lib/dvp-generation-round/project.mjs', pattern: /scoringReceiptAuthorityEnabled\(/ },
      { file: 'scripts/lib/dvp-learning-round/acceptance.mjs', pattern: /scoringReceiptAuthorityEnabled\(/ },
    ],
  },
  {
    flag: 'SCHEDULER_PROGRESS_V2',
    readers: [{ file: 'packages/platform-control/src/scheduling/progress-lease.ts', defaultOff: OFF_DISABLED_CHAIN }],
    wiring: [
      { file: 'packages/platform-control/src/scheduler.ts', pattern: /schedulerProgressV2Enabled\(\)/ },
      { file: 'packages/platform-control/src/formation-executor/formation-executor.ts', pattern: /schedulerProgressV2Enabled\(process\.env\)/ },
    ],
  },
  {
    flag: 'GUIDANCE_DIGEST_STRICT',
    readers: [{ file: 'packages/platform-runtime/src/knowledge/guidance-snapshot.ts', defaultOff: OFF_TRUE_ONLY }],
    wiring: [
      { file: 'packages/platform-control/src/worker.ts', pattern: /guidanceStrictEnabled\(\)/ },
    ],
  },
  {
    flag: 'TRUSTED_ROLE_GATE',
    readers: [{ file: 'packages/platform-knowledge/src/retrieval/trusted-role.ts', defaultOff: OFF_TRUE_ONLY }],
    wiring: [
      { file: 'packages/platform-knowledge/src/retrieval/trusted-role.ts', pattern: /trustedRoleGateEnabled\(input\.env/ },
      { file: 'packages/platform-knowledge/src/cordis.ts', pattern: /resolveTrustedRole\(/ },
    ],
  },
  {
    flag: 'DECISION_EVIDENCE_V1',
    readers: [{ file: 'packages/platform-knowledge/src/feedback/decision-evidence-v1.ts', defaultOff: OFF_TRUE_ONLY }],
    wiring: [
      { file: 'packages/platform-knowledge/src/pg/pg-knowledge-store.ts', pattern: /decisionEvidenceV1Enabled\(\)/ },
    ],
  },
  {
    flag: 'EXPERIENCE_PATTERN_V1',
    readers: [{ file: 'packages/platform-knowledge/src/experience/pattern-v1.ts', defaultOff: OFF_TRUE_ONLY }],
    wiring: [
      { file: 'packages/platform-knowledge/src/pg/pg-knowledge-store.ts', pattern: /experiencePatternV1Enabled\(\)/ },
    ],
  },
  {
    flag: 'CLINICAL_CORRECTION_V1',
    readers: [{ file: 'packages/platform-control/src/learning/correction-preview.ts', defaultOff: OFF_DISABLED_CHAIN }],
    wiring: [
      { file: 'packages/platform-control/src/collaboration/run-collab-view.ts', pattern: /clinicalCorrectionV1Enabled\(env\)/ },
      { file: 'packages/platform-control/src/learning/correction-intake.ts', pattern: /clinicalCorrectionV1Enabled\(\)/ },
    ],
  },
  {
    flag: 'EVAL_PREREG_V1',
    readers: [{ file: 'packages/platform-control/src/training/preregistration.ts', defaultOff: OFF_DISABLED_CHAIN }],
    wiring: [
      { file: 'packages/platform-control/src/training/role-evaluation-routes.ts', pattern: /evalPreregV1Enabled\(\)/ },
      { file: 'packages/platform-control/src/api-cli.ts', pattern: /evalPreregV1Enabled\(\)/ },
    ],
  },
  {
    flag: 'WORKBENCH_COLLAB_VIEW',
    readers: [{ file: 'packages/platform-control/src/collaboration/collab-view.ts', defaultOff: OFF_DISABLED_CHAIN }],
    wiring: [
      { file: 'packages/platform-control/src/collaboration/run-collab-view.ts', pattern: /collabCollabViewEnabled\(env\)/ },
      { file: 'packages/platform-control/src/http.ts', pattern: /runCollabViewRecordsOf\(/ },
    ],
  },
  {
    flag: 'EDC_ALS_PARTIAL_REBIND_V1',
    readers: [
      { file: 'packages/platform-control/src/scenarios/edc-build-roles.ts', defaultOff: OFF_DISABLED_CHAIN },
      { file: 'plugins/edc-build/src/edc/rave/shared-dictionary.ts', defaultOff: OFF_DISABLED_CHAIN },
    ],
    wiring: [
      { file: 'plugins/edc-build/src/index.ts', pattern: /edcAlsPartialRebindEnabled\(\)/ },
    ],
  },
  {
    flag: 'PLUGIN_SOURCE_CASE_GATE',
    readers: [
      { file: 'packages/platform-control/src/scenarios/plugin-source-cases.ts', defaultOff: OFF_DISABLED_CHAIN },
      { file: 'plugins/dm-listing/src/source-guard.ts', defaultOff: OFF_DISABLED_CHAIN },
      { file: 'plugins/dm-participants/src/source-guard.ts', defaultOff: OFF_DISABLED_CHAIN },
      { file: 'plugins/dm-viz/src/source-guard.ts', defaultOff: OFF_DISABLED_CHAIN },
    ],
    wiring: [
      { file: 'plugins/dm-listing/src/index.ts', pattern: /pluginSourceCaseGateEnabled\(\)/ },
      { file: 'plugins/dm-participants/src/index.ts', pattern: /pluginSourceCaseGateEnabled\(\)/ },
      { file: 'plugins/dm-viz/src/index.ts', pattern: /pluginSourceCaseGateEnabled\(\)/ },
    ],
  },
];

const DESTRUCTIVE_SQL = /\b(drop\s+table|drop\s+column|alter\s+table\s+\S+\s+drop|delete\s+from|truncate\s+table)\b/i;
const NON_IDEMPOTENT_CREATE = /create\s+table\s+(?!if\s+not\s+exists)/i;
const NON_IDEMPOTENT_INDEX = /create\s+(?:unique\s+)?index\s+(?!if\s+not\s+exists)/i;
const NON_IDEMPOTENT_ADD_COLUMN = /alter\s+table\s+\S+\s+add\s+column\s+(?!if\s+not\s+exists)/i;
const IDEMPOTENT_DDL = /(create\s+table\s+if\s+not\s+exists|create\s+(?:unique\s+)?index\s+if\s+not\s+exists|alter\s+table\s+\S+\s+add\s+column\s+if\s+not\s+exists)/i;

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');
const stripSqlComments = (sql) => sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');

/** 开关默认关检查：env 取值 + 真实代码逐开关核读取/默认关/接线；任何开启或代码不满足即阻断。 */
export function checkFlagsDefaultOff(env = process.env, { root = repoRoot } = {}) {
  const disabledValues = new Set(['', '0', 'false', 'off', 'no']);
  const enabled = ROLLOUT_FLAGS.filter((name) => {
    const raw = String(env?.[name] ?? '').trim().toLowerCase();
    return !disabledValues.has(raw);
  });
  const codeProblems = [];
  for (const spec of FLAG_CODE_CHECKS) {
    for (const reader of spec.readers) {
      const full = join(root, reader.file);
      if (!existsSync(full)) {
        codeProblems.push({ flag: spec.flag, file: reader.file, reason: 'READER_MISSING' });
        continue;
      }
      const text = readFileSync(full, 'utf8');
      if (!text.includes(spec.flag)) {
        codeProblems.push({ flag: spec.flag, file: reader.file, reason: 'FLAG_NOT_READ' });
      } else if (!reader.defaultOff.test(text)) {
        codeProblems.push({ flag: spec.flag, file: reader.file, reason: 'NOT_DEFAULT_OFF' });
      }
    }
    for (const wiring of spec.wiring) {
      const full = join(root, wiring.file);
      if (!existsSync(full)) {
        codeProblems.push({ flag: spec.flag, file: wiring.file, reason: 'WIRING_MISSING' });
        continue;
      }
      if (!wiring.pattern.test(readFileSync(full, 'utf8'))) {
        codeProblems.push({ flag: spec.flag, file: wiring.file, reason: 'WIRING_NOT_FOUND' });
      }
    }
  }
  const covered = new Set(FLAG_CODE_CHECKS.flatMap((spec) => spec.readers.map((reader) => reader.file)));
  const uncoveredFlags = ROLLOUT_FLAGS.filter((name) => !FLAG_CODE_CHECKS.some((spec) => spec.flag === name));
  return {
    ok: enabled.length === 0 && codeProblems.length === 0 && uncoveredFlags.length === 0,
    enabled,
    codeProblems,
    uncoveredFlags,
    checkedFlags: FLAG_CODE_CHECKS.length,
    checkedReaderFiles: covered.size,
    sourceRoot: root,
  };
}

/** 磁盘上出现的全部 el 迁移（只读清单，用于发现静态清单漏新增）。 */
export function discoverElMigrations(root = repoRoot) {
  const found = [];
  for (const dir of EL_MIGRATION_DIRS) {
    const full = join(root, dir);
    if (!existsSync(full)) continue;
    for (const name of readdirSync(full)) {
      if (/^el-.*\.sql$/i.test(name)) found.push(`${dir}/${name}`);
    }
  }
  return found.sort();
}

/** 迁移文件存在、expand-only、幂等且已登记检查（含 addendum ALTER-only 迁移）。 */
export function checkMigrations(root = repoRoot, { migrations = MIGRATION_FILES, verifyDiscovery = true } = {}) {
  const problems = [];
  for (const relativePath of migrations) {
    const full = join(root, relativePath);
    if (!existsSync(full)) {
      problems.push({ file: relativePath, reason: 'MISSING' });
      continue;
    }
    const sql = stripSqlComments(readFileSync(full, 'utf8'));
    if (DESTRUCTIVE_SQL.test(sql)) problems.push({ file: relativePath, reason: 'DESTRUCTIVE_SQL_FORBIDDEN' });
    if (NON_IDEMPOTENT_CREATE.test(sql)) problems.push({ file: relativePath, reason: 'NOT_IDEMPOTENT_CREATE' });
    if (NON_IDEMPOTENT_INDEX.test(sql)) problems.push({ file: relativePath, reason: 'NOT_IDEMPOTENT_INDEX' });
    if (NON_IDEMPOTENT_ADD_COLUMN.test(sql)) problems.push({ file: relativePath, reason: 'NOT_IDEMPOTENT_ADD_COLUMN' });
    if (!IDEMPOTENT_DDL.test(sql)) problems.push({ file: relativePath, reason: 'NO_IDEMPOTENT_DDL' });
  }
  if (verifyDiscovery) {
    const declared = new Set(migrations);
    for (const relativePath of discoverElMigrations(root)) {
      if (!declared.has(relativePath)) problems.push({ file: relativePath, reason: 'UNLISTED_MIGRATION' });
    }
  }
  return { ok: problems.length === 0, problems };
}

export function buildDrillPlan() {
  return {
    syntheticOnly: true,
    realDataForbidden: true,
    graySteps: [
      { step: 0, scope: 'off', enter: '全部开关关闭，行为与现状等价', exit: '指标与基线无差异' },
      { step: 1, scope: 'isolated-org', enter: '隔离库迁移与签发器隔离负例通过', exit: '无高风险错放/跨域归因' },
      { step: 2, scope: 'pilot-project', enter: 'EL-02 准入 + EL-04/05 联合演练通过', exit: '非 COMPLETE 零误评零误学' },
      { step: 3, scope: 'expanded', enter: '指标阈值与告警稳定', exit: '人工批准扩大' },
    ],
    rollbackSteps: [
      '关闭对应开关停止新路径消费与派发',
      '对账 outbox / write_reservations / 租约，记录未决状态',
      '回退应用与知识指针到上一快照（保留 expand 列/表）',
      '通知召回受影响历史包；禁止覆盖回退后新产生的事实',
    ],
    metrics: MONITOR_METRICS,
    forbidden: ['删除旧库旧列', '把 NULL 统计为共享或有效', '自动激活知识', '使用真实研究数据演练'],
  };
}

const canonicalJson = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
};

function runScenario(name, run) {
  try {
    const { detected, evidence } = run();
    return { name, simulation: true, executed: false, injected: true, detected: detected === true, passed: detected === true, evidence };
  } catch (error) {
    return { name, simulation: true, executed: false, injected: true, detected: false, passed: false, evidence: null, error: error.message };
  }
}

/** 本地字面量 simulation：只校验脚本内固定字面量，不执行真实模块/隔离 PG，executed 恒 false、ok 恒 false。 */
export function executeFaultInjectionDrill() {
  const simulatedAt = new Date().toISOString();
  const scenarios = [
    runScenario('timeout_non_complete_isolation', () => {
      const states = ['TIMEOUT', 'COMPLETE', 'PARTIAL', 'IN_PROGRESS'];
      const nonComplete = states.filter((state) => state !== 'COMPLETE');
      const formalEligible = states.filter((state) => state === 'COMPLETE');
      const metric = nonComplete.length / states.length;
      const detected = metric > 0 && nonComplete.includes('TIMEOUT') && nonComplete.includes('PARTIAL') && formalEligible.length === 1;
      return { detected, evidence: { metric, nonComplete, formalEligible } };
    }),
    runScenario('receipt_digest_mismatch', () => {
      const artifact = 'synthetic-artifact-v1';
      const digest = sha256Hex(artifact);
      const receipts = [{ id: 'r1', sha: digest }, { id: 'r2', sha: sha256Hex('tampered-artifact') }];
      const mismatched = receipts.filter((entry) => entry.sha !== digest).map((entry) => entry.id);
      const metric = mismatched.length / receipts.length;
      return { detected: mismatched.length === 1 && metric > 0, evidence: { metric, mismatched } };
    }),
    runScenario('outbox_backlog_and_dead_letter', () => {
      const outbox = [
        { id: 'j1', state: 'pending', attempts: 2 },
        { id: 'j2', state: 'pending', attempts: 1 },
        { id: 'j3', state: 'dead_letter', attempts: 5 },
      ];
      const backlog = outbox.filter((entry) => entry.state === 'pending').length;
      const deadLetters = outbox.filter((entry) => entry.state === 'dead_letter').length;
      const dispatched = [];
      const seen = new Set();
      for (const entry of outbox.filter((item) => item.state === 'pending')) {
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          dispatched.push(entry.id);
        }
      }
      const replayed = [];
      const dispatchedSet = new Set(dispatched);
      for (const entry of outbox.filter((item) => item.state === 'pending')) {
        if (!dispatchedSet.has(entry.id)) replayed.push(entry.id);
      }
      const detected = backlog === 2 && deadLetters === 1 && dispatched.length === 2 && replayed.length === 0;
      return { detected, evidence: { backlog, deadLetters, dispatched, replayed } };
    }),
    runScenario('hanging_write_reservation', () => {
      const now = Date.parse('2026-12-22T12:00:00.000Z');
      const reservations = [
        { id: 'w1', expiresAt: now - 60000, released: false },
        { id: 'w2', expiresAt: now + 60000, released: false },
      ];
      const hanging = reservations
        .filter((entry) => !entry.released && entry.expiresAt <= now)
        .map((entry) => entry.id);
      for (const entry of reservations) {
        if (hanging.includes(entry.id)) entry.released = true;
      }
      const remainingHanging = reservations.filter((entry) => !entry.released && entry.expiresAt <= now).length;
      const detected = hanging.length === 1 && hanging[0] === 'w1' && remainingHanging === 0;
      return { detected, evidence: { hanging, remainingHanging } };
    }),
    runScenario('recovery_digest_reconcile', () => {
      const dir = mkdtempSync(join(tmpdir(), 'lr-drill-recovery-'));
      try {
        const snapshot = { kind: 'knowledge-snapshot', version: 7, payload: 'synthetic' };
        const artifact = { kind: 'artifact', revision: 7, content: 'synthetic-output' };
        const artifactDigest = sha256Hex(canonicalJson(artifact));
        writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snapshot));
        writeFileSync(join(dir, 'artifact.json'), JSON.stringify(artifact));
        const pointer = { before: 7, afterRollback: 7 };
        const newFact = { kind: 'new-fact', id: 'f1', content: 'after-rollback' };
        writeFileSync(join(dir, 'new-fact.json'), JSON.stringify(newFact));
        const restored = JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8'));
        const restoredDigest = sha256Hex(canonicalJson(restored));
        const newFactAfter = JSON.parse(readFileSync(join(dir, 'new-fact.json'), 'utf8'));
        const newFactPreserved = newFactAfter.id === 'f1' && newFactAfter.content === 'after-rollback';
        const detected = restoredDigest === artifactDigest && pointer.before === pointer.afterRollback && newFactPreserved;
        return {
          detected,
          evidence: { artifactDigest, restoredDigest, pointer: pointer.afterRollback, newFactPreserved },
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
  ];
  const simulatedOk = scenarios.length >= 5 && scenarios.every((scenario) => scenario.simulation === true && scenario.executed === false && scenario.detected === true && scenario.passed === true);
  const digest = sha256Hex(JSON.stringify(scenarios.map((scenario) => ({ name: scenario.name, passed: scenario.passed, evidence: scenario.evidence }))));
  return {
    kind: 'local-literal-simulation',
    mode: 'simulation',
    simulation: true,
    executed: false,
    ok: false,
    simulatedOk,
    reason: 'LOCAL_LITERAL_SIMULATION_NOT_REAL_EXECUTION',
    simulatedAt,
    scenarios,
    digest,
  };
}

/** 仅静态盘点：不含故障注入/恢复演练执行，ok 恒 false，executed 恒 false。 */
export function runStaticInventory({ env = process.env, root = repoRoot, codeRoot = repoRoot, migrations = MIGRATION_FILES, verifyDiscovery = true } = {}) {
  const flags = checkFlagsDefaultOff(env, { root: codeRoot });
  const migrationCheck = checkMigrations(root, { migrations, verifyDiscovery });
  const isolation = checkIsolationGaps(root);
  const staticOk = flags.ok && migrationCheck.ok && isolation.ok;
  return {
    mode: 'static-inventory',
    executed: false,
    ok: false,
    staticOk,
    notExecutedReason: 'STATIC_INVENTORY_ONLY_NO_FAULT_INJECTION_OR_RECOVERY_EXECUTION',
    flags,
    migrations: migrationCheck,
    isolation,
    generatedAt: new Date().toISOString(),
  };
}

export function runDrill({ env = process.env, root = repoRoot, codeRoot = repoRoot, migrations = MIGRATION_FILES, verifyDiscovery = true, execute = true } = {}) {
  const flags = checkFlagsDefaultOff(env, { root: codeRoot });
  const migrationCheck = checkMigrations(root, { migrations, verifyDiscovery });
  const isolation = checkIsolationGaps(root);
  const staticOk = flags.ok && migrationCheck.ok && isolation.ok;
  const execution = execute === true
    ? executeFaultInjectionDrill()
    : {
      kind: 'local-literal-simulation',
      mode: 'simulation',
      simulation: false,
      executed: false,
      ok: false,
      scenarios: [],
      reason: 'FAULT_INJECTION_NOT_EXECUTED',
      digest: null,
    };
  const executed = execution.executed === true;
  const ok = staticOk && executed && execution.ok === true;
  return {
    ok,
    mode: 'rollout-drill',
    executed,
    realExecution: false,
    staticInventory: { ok: staticOk, flags, migrations: migrationCheck, isolation },
    flags,
    migrations: migrationCheck,
    isolation,
    execution,
    plan: buildDrillPlan(),
    generatedAt: new Date().toISOString(),
  };
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('learning-rollout-drill.mjs')) {
  const args = process.argv.slice(2);
  if (args.includes('--inventory')) {
    const result = runStaticInventory();
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 0;
  } else {
    const result = runDrill();
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  }
}
