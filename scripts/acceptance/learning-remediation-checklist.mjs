#!/usr/bin/env node
/** EL-18 验收证据清单（只读）：区分 静态存在 / 真实执行 / 独立审计与人工签核 三层，不再把文件存在当成交付完成。
 *  - `--inventory`：只读静态盘点（staticPresent 只表示文件存在，不推定已执行或已验收、不输出 verdict）；
 *  - 默认严验模式：按包核对实际运行证据（对应当前指纹修订、退出码 0、executed=true、无失败/跳过/未跑）
 *    + 独立总监同版 diff / 独立 QA / 真实临床签核审计 + 必需层 NOT_RUN（从有效同版证据计算，非空即拒）
 *    + 只读隔离缺口（el 迁移触及表与 RLS tenant_tables/registry 差集）；任一必要证据缺失/错版/失败/跳过/
 *    未实际执行/自述签核/缺独立审计源/隔离缺口即 BLOCKED 非零退出；禁止自动拼签核；
 *  - 不自动提交、不激活知识、不改生产/权限/注册表、不执行演练、不连 PG。 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_RUN_LAYERS,
  checkIsolationGaps,
  computeCurrentRevisions,
  computeRequiredNotRun,
  deriveTicketPackages,
  loadEvidenceFile,
  validateEvidence,
  validateIndependentAudit,
} from './learning-remediation-evidence.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 每票：wired 只描述代码交付/接线现状（静态事实），不代表已真实执行或已通过验收。 */
export const CHECKLIST = [
  { id: 'EL-01', area: '基线冻结与时间轴', files: [
    'scripts/lib/dvp-observation/run-freeze.mjs',
    'scripts/lib/dvp-observation/run-freeze.test.mjs',
    'scripts/dvp-freeze-run.mjs',
    'packages/platform-control/src/observation/run-freeze-route.ts',
    'packages/platform-control/tests/run-freeze-route.test.ts',
  ], wired: 'project.mjs 在 DVP_RUN_FREEZE 打开时写冻结包；http.ts 已接线 GET /api/runs/:runId/run-freeze 只读路由（授权先于状态输出）' },
  { id: 'EL-02', area: '终态隔离与退出码', files: [
    'scripts/lib/dvp-generation-round/terminal-state.mjs',
    'scripts/lib/dvp-learning-round/formal-input-guard.mjs',
    'scripts/lib/dvp-generation-round/terminal-state.test.mjs',
    'scripts/lib/dvp-learning-round/formal-input-guard.test.mjs',
  ], wired: 'project.mjs/learning project.mjs 在 SCORING_RECEIPT_AUTHORITY 打开时硬拦；findLeadRunId 不再回退 scoring' },
  { id: 'EL-03', area: 'FinalReceipt v1 与修订分配', files: [
    'packages/platform-control/src/delivery/final-receipt.ts',
    'packages/platform-control/src/delivery/revision-allocator.ts',
    'packages/platform-control/src/delivery/provenance-check.ts',
    'packages/platform-control/src/delivery/receipt-reconciler.ts',
    'packages/platform-control/pg/migrations/el-03-final-receipt.sql',
    'packages/platform-control/tests/final-receipt.test.ts',
    'packages/platform-control/tests/revision-allocator.test.ts',
  ], wired: '契约与内存实现已交付；PG 适配与服务层签发/消费未接线' },
  { id: 'EL-04', area: '协作修订与正式链写簿', files: [
    'packages/platform-control/src/collaboration/revision-service.ts',
    'packages/platform-control/src/collaboration/write-reservation.ts',
    'packages/platform-control/src/collaboration/partial-draft-view.ts',
    'packages/platform-control/pg/migrations/el-04-collaboration.sql',
    'plugins/dm-dvp/src/write.ts',
    'plugins/dm-dvp/tests/write-formal-chain.test.ts',
  ], wired: '协作状态机与预留为内存实现；dm-dvp formalChain 参数已接入写簿入口' },
  { id: 'EL-05', area: '评分/学习只认权威回执', files: [
    'scripts/lib/delivery/authoritative-artifact.mjs',
    'scripts/lib/delivery/authoritative-artifact.test.mjs',
  ], wired: '评分与学习入口在 SCORING_RECEIPT_AUTHORITY 打开时复验回执与摘要' },
  { id: 'EL-06', area: '调度进展/租约/死信', files: [
    'packages/platform-control/src/scheduling/progress-lease.ts',
    'packages/platform-control/src/scheduling/dead-letter.ts',
    'packages/platform-control/pg/migrations/el-06-scheduler.sql',
    'packages/platform-runtime/src/formation/scheduling.ts',
  ], wired: 'formation-executor 在 SCHEDULER_PROGRESS_V2 打开时识别 DEGRADED；worker/outbox 生产循环未接线' },
  { id: 'EL-07', area: '指引快照一致', files: [
    'packages/platform-runtime/src/knowledge/guidance-snapshot.ts',
    'packages/platform-runtime/tests/guidance-snapshot.test.ts',
  ], wired: '模块与测试已交付；plan.ts 接线待后续（避免改动 planDigest 期望）' },
  { id: 'EL-08', area: '受信岗位检索网关', files: [
    'packages/platform-knowledge/src/retrieval/trusted-role.ts',
    'packages/platform-knowledge/src/retrieval/outcome-codes.ts',
    'packages/platform-knowledge/tests/trusted-role.test.ts',
    'packages/platform-knowledge/tests/retrieval-outcome-codes.test.ts',
  ], wired: '模块与测试已交付；cordis/service 主链路接线未做' },
  { id: 'EL-09', area: 'DecisionEvidence v1', files: [
    'packages/platform-knowledge/src/feedback/decision-evidence-v1.ts',
    'packages/platform-knowledge/pg/migrations/el-09-decision-evidence.sql',
    'packages/platform-knowledge/tests/decision-evidence-v1.test.ts',
  ], wired: '契约、内存账本与迁移已交付；服务写入入口未接线' },
  { id: 'EL-10', area: 'ExperiencePattern v1', files: [
    'packages/platform-knowledge/src/experience/pattern-v1.ts',
    'packages/platform-knowledge/pg/migrations/el-10-experience-pattern.sql',
    'packages/platform-knowledge/tests/pattern-v1.test.ts',
  ], wired: '封闭校验与冲突检查已交付；安全校验服务接线未做' },
  { id: 'EL-11', area: '临床纠错预览与守卫', files: [
    'packages/platform-control/src/learning/correction-preview.ts',
    'packages/platform-control/src/learning/capture-guard.ts',
    'packages/platform-control/src/learning/correction-intake.ts',
    'packages/platform-control/pg/migrations/el-11-clinical-corrections.sql',
    'packages/platform-control/tests/clinical-correction-preview.test.ts',
  ], wired: '模块与测试已交付；http.ts 路由接线未做' },
  { id: 'EL-12', area: '学习验收证据绑定与 ADR-0015', files: [
    'scripts/lib/learning-acceptance/evidence-binder.mjs',
    'scripts/lib/learning-acceptance/evidence-binder.test.mjs',
  ], wired: '验收证据绑定与路由判定已交付；acceptance.mjs 主流程接线未做' },
  { id: 'EL-13', area: '工作台协作视图', files: [
    'packages/platform-control/src/collaboration/collab-view.ts',
    'packages/platform-workbench/src/client/collaboration/collab-copy.ts',
  ], wired: '只读投影与中文文案模块已交付；WorkbenchPage 渲染未接线' },
  { id: 'EL-14', area: 'edc-build 角色与 ALS 部分重绑', files: [
    'packages/platform-control/src/scenarios/edc-build-roles.ts',
    'packages/platform-control/tests/edc-build-roles-als.test.ts',
  ], wired: '控制面校验模块与测试已交付；edc-build 插件本地守卫（EDC_ALS_PARTIAL_REBIND_V1，shared-dictionary.ts，默认关）已存在；控制面场景注册/入口接线未做' },
  { id: 'EL-15', area: 'listing/participants/viz 来源场景', files: [
    'packages/platform-control/src/scenarios/plugin-source-cases.ts',
    'packages/platform-control/tests/plugin-source-cases.test.ts',
  ], wired: '控制面来源校验模块与测试已交付；dm-listing/dm-participants/dm-viz 插件本地 source-guard（PLUGIN_SOURCE_CASE_GATE，默认关）已接线；控制面三插件场景注册未接线' },
  { id: 'EL-16', area: '预登记评测与配对统计', files: [
    'packages/platform-control/src/training/preregistration.ts',
    'packages/platform-control/src/training/paired-analysis.ts',
    'scripts/lib/statistics/cluster-bootstrap.mjs',
    'scripts/lib/statistics/cluster-bootstrap.test.mjs',
  ], wired: '预登记、配对判据与簇 bootstrap 已交付；训练服务接线未做' },
  { id: 'EL-17', area: '灰度与回退演练', files: [
    'scripts/ops/learning-rollout-drill.mjs',
    'scripts/tests/learning-rollout-drill.test.mjs',
  ], wired: '静态盘点与合成故障注入/恢复演练已交付；生产灰度与隔离 PG 演练未执行' },
  { id: 'EL-18', area: '全量门禁与签核', files: [
    'scripts/acceptance/learning-remediation-checklist.mjs',
    'scripts/acceptance/learning-remediation-evidence.mjs',
    'scripts/tests/learning-remediation-checklist.test.mjs',
  ], wired: '本清单与证据契约脚本；全量门禁、浏览器真测、独立审计与人工签核未执行' },
];

const LAYER_NOTE = '静态存在（staticPresent）只表示交付文件在磁盘上存在，不等于已真实执行，也不等于已通过验收/独立审计/临床签核；未跑/跳过/错版本/未实际执行/自述签核永不 PASS';

/** 只读静态盘点：逐票文件存在性 + 各票所属包；执行与验收层一律标 NOT_RUN / NOT_SIGNED，不输出 verdict。 */
export function buildChecklist(root = repoRoot) {
  const tickets = CHECKLIST.map((entry) => {
    const missing = entry.files.filter((file) => !existsSync(join(root, file)));
    return {
      ...entry,
      packages: deriveTicketPackages(entry.files),
      staticPresent: missing.length === 0,
      missing,
      execution: 'NOT_RUN',
      acceptance: 'NOT_SIGNED',
    };
  });
  return {
    generatedAt: new Date().toISOString(),
    mode: 'inventory',
    layerNote: LAYER_NOTE,
    allStaticFilesPresent: tickets.every((entry) => entry.staticPresent),
    requiredLayers: REQUIRED_RUN_LAYERS.map(({ id, item }) => ({ id, item })),
    tickets,
  };
}

/** 严验：静态 + 当前指纹修订的逐包执行证据 + 独立审计/临床签核 + 必需层 NOT_RUN + 只读隔离缺口；全满足才 PASS。 */
export function evaluateChecklist({ root = repoRoot, evidence = null, evidencePath = null, env = process.env } = {}) {
  const inventory = buildChecklist(root);
  const blockers = [];

  for (const ticket of inventory.tickets) {
    if (!ticket.staticPresent) {
      blockers.push({
        code: 'STATIC_FILE_MISSING',
        scope: 'static',
        ticket: ticket.id,
        detail: `缺失文件：${ticket.missing.join(', ')}`,
      });
    }
  }

  const revisionsInfo = computeCurrentRevisions(root, CHECKLIST);
  const { revisions, candidateDigest } = revisionsInfo;
  let loaded;
  if (evidence !== null && evidence !== undefined) {
    loaded = { evidence, error: null };
  } else {
    if (evidencePath === null && env?.LEARNING_REMEDIATION_EVIDENCE) {
      blockers.push({
        code: 'ENV_EVIDENCE_UNTRUSTED',
        scope: 'acceptance',
        detail: '环境变量自报证据路径不受信任，已忽略；不得据此放行',
      });
    }
    loaded = loadEvidenceFile(evidencePath ?? null);
  }

  const execution = loaded.error
    ? { ok: false, packages: [], blockers: [{ code: loaded.error.code, scope: 'execution', detail: loaded.error.detail }] }
    : validateEvidence(loaded.evidence, { currentRevisions: revisions });
  blockers.push(...execution.blockers);

  const audit = validateIndependentAudit(loaded.error ? null : loaded.evidence, { root, candidateDigest });
  blockers.push(...audit.blockers);

  const notRun = computeRequiredNotRun(loaded.error ? null : loaded.evidence, { candidateDigest, audit, authoritativeVerifier: false });
  for (const entry of notRun) {
    blockers.push({
      code: 'REQUIRED_NOT_RUN',
      scope: 'notRun',
      item: entry.id,
      detail: `${entry.item}：${entry.reason}`,
    });
  }

  const isolation = checkIsolationGaps(root);
  if (isolation.missingSources.length > 0) {
    blockers.push({
      code: 'ISOLATION_SOURCE_MISSING',
      scope: 'isolation',
      detail: `无法核对隔离清单来源：${isolation.missingSources.join(', ')}`,
    });
  }
  for (const gap of isolation.gaps) {
    blockers.push({
      code: 'ISOLATION_GAP',
      scope: 'isolation',
      detail: `${gap.store}:${gap.table} 未纳入 RLS 登记（${gap.reasons.join('+')}），不得假豁免`,
      table: gap.table,
      store: gap.store,
    });
  }

  const notRunIds = new Set(notRun.map((entry) => entry.id));
  const tickets = inventory.tickets.map((ticket) => ({
    id: ticket.id,
    packages: ticket.packages,
    staticPresent: ticket.staticPresent,
    execution: ticket.packages.every((pkg) => execution.packages.find((entry) => entry.package === pkg)?.ok === true)
      && notRun.length === 0
      ? 'PASS'
      : 'NOT_VERIFIED',
    acceptance: audit.ok && notRun.length === 0 ? 'SIGNED' : 'NOT_SIGNED',
  }));

  return {
    generatedAt: new Date().toISOString(),
    mode: 'strict',
    layerNote: LAYER_NOTE,
    layers: {
      static: {
        ok: inventory.allStaticFilesPresent,
        tickets: inventory.tickets.map(({ id, packages, staticPresent, missing }) => ({ id, packages, staticPresent, missing })),
      },
      execution: {
        ok: execution.ok && false,
        localConsistencyOk: execution.ok,
        authoritative: false,
        candidateDigest,
        packages: execution.packages,
        blockers: execution.blockers,
      },
      notRun: {
        ok: notRun.length === 0,
        items: notRun,
        requiredLayers: REQUIRED_RUN_LAYERS.map(({ id, item }) => ({ id, item })),
        unverifiedLayers: [...notRunIds],
      },
      acceptance: {
        ok: audit.ok,
        status: audit.status,
        localConsistency: audit.localConsistency,
        clinicalSignoff: audit.clinicalSignoff,
        devDirector: audit.devDirector,
        qa: audit.qa,
        blockers: audit.blockers,
      },
      isolation: {
        ok: isolation.ok,
        readOnly: isolation.readOnly,
        scannedMigrations: isolation.scannedMigrations,
        checkedTables: isolation.checkedTables,
        gaps: isolation.gaps,
        missingSources: isolation.missingSources,
      },
    },
    tickets,
    blockers,
    verdict: blockers.length === 0 && notRun.length === 0 ? 'PASS' : 'BLOCKED',
    notRun,
  };
}

export function parseCliArgs(argv) {
  const options = { inventory: false, root: repoRoot, evidencePath: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--inventory') options.inventory = true;
    else if (arg === '--strict') options.inventory = false;
    else if (arg === '--root') {
      const value = argv[index + 1];
      if (!value) throw new Error('--root 缺少路径参数');
      options.root = resolve(value);
      index += 1;
    } else if (arg === '--evidence') {
      const value = argv[index + 1];
      if (!value) throw new Error('--evidence 缺少文件路径参数');
      options.evidencePath = resolve(value);
      index += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('learning-remediation-checklist.mjs')) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.inventory) {
      const inventory = buildChecklist(options.root);
      console.log(JSON.stringify(inventory, null, 2));
      process.exitCode = inventory.allStaticFilesPresent ? 0 : 1;
    } else {
      const report = evaluateChecklist({ root: options.root, evidencePath: options.evidencePath });
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.verdict === 'PASS' ? 0 : 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 2;
  }
}
