/** EL-17/18 N2 清单严验单测：静态存在 ≠ 真实执行 ≠ 独立审计/验收；缺证据、错版、跳过、失败、未实际执行、
 *  必需层 NOT_RUN、缺独立审计源、自述签核、指纹输入（路由/接线/测试/自身/RLS/registry/迁移）错版均阻断；
 *  完整合成证据 PASS；真实仓库清单如实阻断。
 *  纯文件读写合成夹具，不连 PG、不执行迁移/演练、不改注册表与权限。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKLIST, buildChecklist, evaluateChecklist } from '../acceptance/learning-remediation-checklist.mjs';
import {
  EVIDENCE_SCHEMA_VERSION,
  FINGERPRINT_EXTRA_INPUTS,
  REQUIRED_RUN_LAYERS,
  checkIsolationGaps,
  computeCurrentRevisions,
  sha256Hex,
} from '../acceptance/learning-remediation-evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const checklistScript = join(repoRoot, 'scripts', 'acceptance', 'learning-remediation-checklist.mjs');

function writeFile(root, relativePath, content) {
  const full = join(root, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function writeAuditFile(root, relativePath, data) {
  const content = JSON.stringify(data, null, 2);
  writeFile(root, relativePath, content);
  return { file: relativePath, sha256: sha256Hex(content) };
}

function createSyntheticRoot({ gap = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lr-checklist-'));
  for (const entry of CHECKLIST) {
    for (const file of entry.files) writeFile(root, file, `// fixture ${file}\n`);
  }
  for (const files of Object.values(FINGERPRINT_EXTRA_INPUTS)) {
    for (const file of files) writeFile(root, file, `// fingerprint fixture ${file}\n`);
  }
  writeFile(root, 'packages/platform-control/pg/migrations/el-03-final-receipt.sql', [
    'create table if not exists delivery_final_receipts (receipt_id text primary key);',
    'alter table delivery_final_receipts add column if not exists state_changed_at text;',
  ].join('\n'));
  if (gap) {
    writeFile(root, 'packages/platform-control/pg/migrations/el-16-role-evaluation.sql',
      'alter table role_evaluation_preregistrations add column if not exists tenant_id text;\n');
  }
  writeFile(root, 'packages/platform-knowledge/pg/migrations/el-09-decision-evidence.sql',
    'create table if not exists knowledge_decision_evidence (evidence_id text primary key);\n');
  writeFile(root, 'packages/platform-control/pg/rls-policies.sql',
    "do $$\ndeclare\n  tenant_tables text[] := array['delivery_final_receipts'];\nbegin\nend $$;\n");
  writeFile(root, 'packages/platform-knowledge/pg/rls-policies.sql',
    "do $$\ndeclare\n  tenant_tables text[] := array['knowledge_decision_evidence'];\nbegin\nend $$;\n");
  writeFile(root, 'scripts/storage-contract/rls/registry.mjs', [
    'export const RLS_REGISTRY = {',
    '  control: [',
    "    rlsEntry('delivery_final_receipts', 'x'),",
    '  ],',
    '  knowledge: [',
    "    rlsEntry('knowledge_decision_evidence', 'x'),",
    '  ],',
    '};',
  ].join('\n'));
  return root;
}

function withRoot(options, run) {
  const root = createSyntheticRoot(options);
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function completeEvidence(root) {
  const { revisions, candidateDigest } = computeCurrentRevisions(root, CHECKLIST);

  const diffContent = `diff --git a/synthetic b/synthetic\n# candidate ${candidateDigest}\n`;
  const diffPath = 'evidence-synthetic/dev-director.diff';
  writeFile(root, diffPath, diffContent);
  const diffDigest = sha256Hex(diffContent);

  const devRecord = {
    kind: 'dev-director-review',
    reviewer: '开发总监（合成夹具）',
    role: 'clinical-dev-director',
    revision: candidateDigest,
    diffDigest,
    decision: 'PASS',
    reviewedAt: '2026-12-22T10:30:00.000Z',
  };
  const devArtifact = writeAuditFile(root, 'evidence-synthetic/dev-director-audit.json', devRecord);

  const qaRecord = {
    kind: 'qa-audit',
    reviewer: '独立 QA（合成夹具）',
    role: 'clinical-qa',
    revision: candidateDigest,
    command: 'node scripts/verify-all.cjs',
    exitCode: 0,
    decision: 'PASS',
    executedAt: '2026-12-22T10:35:00.000Z',
    tests: { passed: 120, failed: 0, skipped: 0 },
  };
  const qaArtifact = writeAuditFile(root, 'evidence-synthetic/qa-audit.json', qaRecord);

  const clinicalRecord = {
    kind: 'clinical-signoff',
    signedBy: '临床专家（合成夹具）',
    role: 'clinical-expert',
    revision: candidateDigest,
    decision: 'PASS',
    signedAt: '2026-12-22T11:00:00.000Z',
    manual: true,
  };
  const clinicalArtifact = writeAuditFile(root, 'evidence-synthetic/clinical-signoff-audit.json', clinicalRecord);

  const packages = {};
  for (const [pkg, revision] of Object.entries(revisions)) {
    packages[pkg] = {
      status: 'PASS',
      exitCode: 0,
      command: `node --test <${pkg}>`,
      revision,
      tests: { passed: 3, failed: 0, skipped: 0 },
      executedAt: '2026-12-22T10:00:00.000Z',
      executed: true,
      mode: 'real',
    };
  }
  const baseRun = (command) => ({
    status: 'PASS',
    exitCode: 0,
    command,
    revision: candidateDigest,
    tests: { passed: 5, failed: 0, skipped: 0 },
    executedAt: '2026-12-22T10:40:00.000Z',
    executed: true,
    mode: 'real',
  });
  const requiredRuns = Object.fromEntries(REQUIRED_RUN_LAYERS.map((layer) => [layer.id, baseRun(`run ${layer.id}`)]));
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    generatedAt: '2026-12-22T10:05:00.000Z',
    implementedBy: '实现者（合成夹具）',
    packages,
    requiredRuns,
    independentAudit: {
      devDirector: {
        reviewer: devRecord.reviewer,
        role: devRecord.role,
        revision: candidateDigest,
        diffDigest,
        diffFile: diffPath,
        decision: 'PASS',
        reviewedAt: devRecord.reviewedAt,
        auditFile: devArtifact.file,
        auditSha256: devArtifact.sha256,
      },
      qa: {
        reviewer: qaRecord.reviewer,
        role: qaRecord.role,
        revision: candidateDigest,
        status: 'PASS',
        command: qaRecord.command,
        exitCode: 0,
        tests: qaRecord.tests,
        executedAt: qaRecord.executedAt,
        auditFile: qaArtifact.file,
        auditSha256: qaArtifact.sha256,
      },
    },
    clinicalSignoff: {
      signedBy: clinicalRecord.signedBy,
      role: clinicalRecord.role,
      signedAt: clinicalRecord.signedAt,
      decision: 'PASS',
      manual: true,
      revision: candidateDigest,
      auditFile: clinicalArtifact.file,
      auditSha256: clinicalArtifact.sha256,
    },
  };
}

const blockerCodes = (report) => report.blockers.map((blocker) => blocker.code);
const cloneEvidence = (root) => JSON.parse(JSON.stringify(completeEvidence(root)));

test('静态存在不等于执行或验收：inventory 仅报 staticPresent，不输出 verdict，严验无证据阻断', () => {
  withRoot({}, (root) => {
    const inventory = buildChecklist(root);
    assert.equal(inventory.mode, 'inventory');
    assert.equal(inventory.allStaticFilesPresent, true);
    assert.equal(Object.hasOwn(inventory, 'allPresent'), false, '不得再用 allPresent 冒充交付完成');
    assert.equal(Object.hasOwn(inventory, 'verdict'), false, 'inventory 只盘点，不输出 PASS/BLOCKED verdict');
    for (const ticket of inventory.tickets) {
      assert.equal(ticket.staticPresent, true);
      assert.equal(ticket.execution, 'NOT_RUN');
      assert.equal(ticket.acceptance, 'NOT_SIGNED');
    }
    const report = evaluateChecklist({ root, env: {} });
    assert.equal(report.verdict, 'BLOCKED');
    assert.ok(blockerCodes(report).includes('EVIDENCE_MISSING'));
    assert.ok(blockerCodes(report).includes('CLINICAL_SIGNOFF_MISSING'));
    assert.ok(blockerCodes(report).includes('REQUIRED_NOT_RUN'));
    assert.equal(report.notRun.length, REQUIRED_RUN_LAYERS.length, '无证据时必需层全部计入 NOT_RUN');
    assert.equal(report.layers.static.ok, true);
    assert.equal(report.layers.execution.ok, false);
    assert.equal(report.layers.acceptance.ok, false);
    assert.equal(report.layers.notRun.ok, false);
  });
});

test('缺证据：缺任一包运行证据即阻断（未跑永不 PASS）', () => {
  withRoot({}, (root) => {
    const evidence = completeEvidence(root);
    delete evidence.packages['platform-control'];
    const report = evaluateChecklist({ root, evidence });
    assert.equal(report.verdict, 'BLOCKED');
    const missing = report.blockers.find((blocker) => blocker.code === 'EVIDENCE_MISSING' && blocker.package === 'platform-control');
    assert.ok(missing, '应报告 platform-control 缺少运行证据');
    assert.equal(report.layers.execution.packages.find((entry) => entry.package === 'platform-control').ok, false);
  });
});

test('错版：证据修订与当前文件不一致即阻断', () => {
  withRoot({}, (root) => {
    const evidence = completeEvidence(root);
    writeFile(root, 'scripts/ops/learning-rollout-drill.mjs', '// changed after evidence\n');
    const report = evaluateChecklist({ root, evidence });
    assert.equal(report.verdict, 'BLOCKED');
    const mismatch = report.blockers.find((blocker) => blocker.code === 'EVIDENCE_REVISION_MISMATCH');
    assert.ok(mismatch);
    assert.equal(mismatch.package, 'scripts');
  });
});

test('指纹覆盖路由/接线/测试/自身/RLS/registry/迁移：任一输入变更即错版阻断', () => {
  const cases = [
    ['真实路由', 'packages/platform-control/src/http.ts', 'platform-control'],
    ['真实接线', 'scripts/lib/dvp-generation-round/project.mjs', 'scripts'],
    ['测试', 'scripts/tests/learning-rollout-drill.test.mjs', 'scripts'],
    ['脚本自身', 'scripts/acceptance/learning-remediation-evidence.mjs', 'scripts'],
    ['RLS', 'packages/platform-control/pg/rls-policies.sql', 'platform-control'],
    ['registry', 'scripts/storage-contract/rls/registry.mjs', 'scripts'],
    ['迁移', 'packages/platform-control/pg/migrations/el-03-final-receipt.sql', 'platform-control'],
  ];
  for (const [label, relativePath, expectedPackage] of cases) {
    withRoot({}, (root) => {
      const evidence = completeEvidence(root);
      writeFile(root, relativePath, `// tampered ${label}\n`);
      const report = evaluateChecklist({ root, evidence });
      assert.equal(report.verdict, 'BLOCKED', `${label} 指纹输入变更后应阻断`);
      const mismatch = report.blockers.find((blocker) => blocker.code === 'EVIDENCE_REVISION_MISMATCH' && blocker.package === expectedPackage);
      assert.ok(mismatch, `${label} 应命中 ${expectedPackage} 包错版`);
    });
  }
});

test('跳过：SKIPPED 状态或 skipped 计数永不 PASS', () => {
  withRoot({}, (root) => {
    const evidence = completeEvidence(root);
    evidence.packages['platform-knowledge'].status = 'SKIPPED';
    evidence.packages['platform-control'].tests.skipped = 1;
    const report = evaluateChecklist({ root, evidence });
    assert.equal(report.verdict, 'BLOCKED');
    const codes = blockerCodes(report);
    assert.ok(codes.includes('EVIDENCE_NOT_PASSED'));
    assert.ok(codes.includes('EVIDENCE_TESTS_SKIPPED'));
  });
});

test('失败：FAIL 状态、非零退出码、失败用例与未实际执行均阻断', () => {
  withRoot({}, (root) => {
    const evidence = completeEvidence(root);
    evidence.packages['platform-runtime'].status = 'FAIL';
    evidence.packages['platform-runtime'].exitCode = 1;
    evidence.packages['platform-runtime'].tests.failed = 2;
    const report = evaluateChecklist({ root, evidence });
    assert.equal(report.verdict, 'BLOCKED');
    const runtimeBlockers = report.blockers.filter((blocker) => blocker.package === 'platform-runtime').map((blocker) => blocker.code);
    assert.ok(runtimeBlockers.includes('EVIDENCE_NOT_PASSED'));
    assert.ok(runtimeBlockers.includes('EVIDENCE_EXIT_CODE_NONZERO'));
    assert.ok(runtimeBlockers.includes('EVIDENCE_TESTS_FAILED'));

    const notExecuted = completeEvidence(root);
    notExecuted.packages['platform-runtime'].executed = false;
    notExecuted.packages['platform-runtime'].staticOnly = true;
    const second = evaluateChecklist({ root, evidence: notExecuted });
    assert.equal(second.verdict, 'BLOCKED');
    assert.ok(blockerCodes(second).includes('EVIDENCE_NOT_EXECUTED'), '静态盘点不得当真实执行');
  });
});

test('必需层部分失败/未执行/静态盘点：计入 NOT_RUN，非空拒', () => {
  withRoot({}, (root) => {
    const partial = completeEvidence(root);
    partial.requiredRuns['browser-ui'].status = 'FAIL';
    partial.requiredRuns['browser-ui'].exitCode = 1;
    partial.requiredRuns['browser-ui'].tests.failed = 1;
    const report = evaluateChecklist({ root, evidence: partial });
    assert.equal(report.verdict, 'BLOCKED');
    assert.ok(report.notRun.some((entry) => entry.id === 'browser-ui'), '部分失败必需层应进入 NOT_RUN');
    assert.ok(report.blockers.some((blocker) => blocker.code === 'REQUIRED_NOT_RUN' && blocker.item === 'browser-ui'));
    assert.equal(report.layers.notRun.ok, false);

    const inventoryOnly = completeEvidence(root);
    inventoryOnly.requiredRuns['pg-migration-rollback'].executed = false;
    inventoryOnly.requiredRuns['pg-migration-rollback'].mode = 'static-inventory';
    inventoryOnly.requiredRuns['pg-migration-rollback'].staticOnly = true;
    const second = evaluateChecklist({ root, evidence: inventoryOnly });
    assert.equal(second.verdict, 'BLOCKED');
    assert.ok(second.notRun.some((entry) => entry.id === 'pg-migration-rollback'));
    assert.ok(second.blockers.some((blocker) => blocker.code === 'REQUIRED_NOT_RUN' && blocker.item === 'pg-migration-rollback'));
  });
});

test('缺临床签核与自动签核阻断：脚本不自动拼签核', () => {
  withRoot({}, (root) => {
    const missingSignoff = completeEvidence(root);
    delete missingSignoff.clinicalSignoff;
    const noSignoff = evaluateChecklist({ root, evidence: missingSignoff });
    assert.equal(noSignoff.verdict, 'BLOCKED');
    assert.ok(blockerCodes(noSignoff).includes('CLINICAL_SIGNOFF_MISSING'));
    assert.equal(noSignoff.layers.acceptance.clinicalSignoff, null, '不得自动补齐签核对象');
    assert.equal(noSignoff.layers.acceptance.status, 'NOT_VERIFIED');

    const autoSigner = completeEvidence(root);
    autoSigner.clinicalSignoff.signedBy = 'auto';
    assert.ok(blockerCodes(evaluateChecklist({ root, evidence: autoSigner })).includes('SIGNOFF_NOT_MANUAL'));

    const notManual = completeEvidence(root);
    notManual.clinicalSignoff.manual = false;
    assert.ok(blockerCodes(evaluateChecklist({ root, evidence: notManual })).includes('SIGNOFF_NOT_MANUAL'));

    const autoGenerated = completeEvidence(root);
    autoGenerated.clinicalSignoff.autoGenerated = true;
    assert.ok(blockerCodes(evaluateChecklist({ root, evidence: autoGenerated })).includes('SIGNOFF_NOT_MANUAL'));
  });
});

test('自述与独立审计反例：缺独立审计源/同版不符/自述/造假文件一律 NOT_VERIFIED 不 PASS', () => {
  withRoot({}, (root) => {
    const noAudit = completeEvidence(root);
    delete noAudit.independentAudit;
    const noAuditReport = evaluateChecklist({ root, evidence: noAudit });
    assert.equal(noAuditReport.verdict, 'BLOCKED');
    assert.ok(blockerCodes(noAuditReport).includes('INDEPENDENT_AUDIT_MISSING'));
    assert.equal(noAuditReport.layers.acceptance.status, 'NOT_VERIFIED');
    assert.ok(noAuditReport.notRun.some((entry) => entry.id === 'dev-director-review'));

    const manualOnly = completeEvidence(root);
    delete manualOnly.clinicalSignoff.auditFile;
    delete manualOnly.clinicalSignoff.auditSha256;
    const manualOnlyReport = evaluateChecklist({ root, evidence: manualOnly });
    assert.equal(manualOnlyReport.verdict, 'BLOCKED');
    assert.ok(blockerCodes(manualOnlyReport).includes('SIGNOFF_AUDIT_NOT_VERIFIED'), '仅自述 manual=true 无独立审计源不得 PASS');
    assert.equal(manualOnlyReport.layers.acceptance.status, 'NOT_VERIFIED');

    const selfAuthored = completeEvidence(root);
    selfAuthored.implementedBy = selfAuthored.clinicalSignoff.signedBy;
    const selfReport = evaluateChecklist({ root, evidence: selfAuthored });
    assert.equal(selfReport.verdict, 'BLOCKED');
    assert.ok(blockerCodes(selfReport).includes('INDEPENDENT_AUDIT_NOT_INDEPENDENT'));

    const selfReported = completeEvidence(root);
    selfReported.clinicalSignoff.selfReported = true;
    assert.ok(blockerCodes(evaluateChecklist({ root, evidence: selfReported })).includes('SELF_REPORTED_AUDIT'));

    const stale = completeEvidence(root);
    stale.independentAudit.devDirector.revision = '0'.repeat(64);
    const staleReport = evaluateChecklist({ root, evidence: stale });
    assert.equal(staleReport.verdict, 'BLOCKED');
    assert.ok(blockerCodes(staleReport).includes('INDEPENDENT_AUDIT_STALE'), '总监审查非同一版本不得 PASS');

    const tampered = completeEvidence(root);
    writeFile(root, tampered.clinicalSignoff.auditFile, JSON.stringify({ kind: 'clinical-signoff', signedBy: '伪造', role: 'clinical-expert', revision: stale.independentAudit.devDirector.revision, decision: 'PASS', signer: 'x' }));
    const tamperedReport = evaluateChecklist({ root, evidence: tampered });
    assert.equal(tamperedReport.verdict, 'BLOCKED');
    assert.ok(blockerCodes(tamperedReport).includes('SIGNOFF_AUDIT_NOT_VERIFIED'), '独立审计源摘要/内容被改即 NOT_VERIFIED');
  });
});

test('既有自述样本改负例：自填三审 JSON/同目录 hash/命令行自报证据仅本地一致，强制 NOT_VERIFIED/BLOCKED 且 CLI exit 1', () => {
  withRoot({}, (root) => {
    const evidence = completeEvidence(root);
    const report = evaluateChecklist({ root, evidence });
    assert.equal(report.verdict, 'BLOCKED', '无独立权威审计/执行回执核验器时不得 PASS');
    assert.equal(report.layers.acceptance.ok, false);
    assert.equal(report.layers.acceptance.status, 'NOT_VERIFIED');
    assert.equal(report.layers.acceptance.localConsistency.ok, true, '本地字段一致性可报告但不得放行');
    const codes = blockerCodes(report);
    assert.ok(codes.includes('SELF_DECLARED_AUDIT_UNTRUSTED'), '同目录自填审计 JSON/hash 不可作信任根');
    assert.ok(codes.includes('AUTHORITATIVE_AUDIT_VERIFIER_MISSING'));
    assert.equal(report.notRun.length, REQUIRED_RUN_LAYERS.length, '无独立权威核验器时必需层全部 NOT_RUN');
    assert.equal(report.layers.execution.localConsistencyOk, true);
    assert.equal(report.layers.execution.authoritative, false);
    assert.equal(report.layers.execution.ok, false);
    assert.equal(report.layers.notRun.ok, false);

    const evidencePath = join(root, 'synthetic-evidence.json');
    writeFileSync(evidencePath, JSON.stringify(evidence));
    const cli = spawnSync(process.execPath, [checklistScript, '--root', root, '--evidence', evidencePath], { encoding: 'utf8' });
    assert.equal(cli.status, 1, '命令行自报证据也不得 exit 0');
    assert.equal(JSON.parse(cli.stdout).verdict, 'BLOCKED');
    assert.equal(JSON.parse(cli.stdout).layers.acceptance.status, 'NOT_VERIFIED');

    const env = { ...process.env, LEARNING_REMEDIATION_EVIDENCE: evidencePath };
    const envCli = spawnSync(process.execPath, [checklistScript, '--root', root], { encoding: 'utf8', env });
    assert.equal(envCli.status, 1, 'env 自报证据路径不得被信任');
    const envReport = JSON.parse(envCli.stdout);
    assert.equal(envReport.verdict, 'BLOCKED');
    assert.ok(envReport.blockers.some((blocker) => blocker.code === 'ENV_EVIDENCE_UNTRUSTED'));
  });
});

test('隔离缺口：el 迁移触及表未进 RLS tenant_tables/registry → 识别并阻断', () => {
  withRoot({ gap: true }, (root) => {
    const isolation = checkIsolationGaps(root);
    assert.equal(isolation.ok, false);
    assert.equal(isolation.readOnly, true);
    const gap = isolation.gaps.find((entry) => entry.table === 'role_evaluation_preregistrations');
    assert.ok(gap, '应识别 role_evaluation_preregistrations 隔离缺口');
    assert.equal(gap.store, 'control');
    assert.ok(gap.reasons.includes('NOT_IN_RLS_TENANT_TABLES'));
    assert.ok(gap.reasons.includes('NOT_IN_RLS_REGISTRY'));
    assert.equal(gap.registry, 'missing');
    assert.equal(gap.alteredByMigration, true);

    const report = evaluateChecklist({ root, evidence: completeEvidence(root) });
    assert.equal(report.verdict, 'BLOCKED');
    const gapBlocker = report.blockers.find((blocker) => blocker.code === 'ISOLATION_GAP' && blocker.table === 'role_evaluation_preregistrations');
    assert.ok(gapBlocker);
  });
});

test('真清单如实阻断：真实仓库默认严验非零并列出真实隔离缺口，inventory 只读盘点', () => {
  const report = evaluateChecklist({ root: repoRoot, env: {} });
  assert.equal(report.verdict, 'BLOCKED');
  const codes = blockerCodes(report);
  assert.ok(codes.includes('EVIDENCE_MISSING'));
  assert.ok(codes.includes('ISOLATION_GAP'));
  assert.ok(codes.includes('REQUIRED_NOT_RUN'));
  assert.equal(report.notRun.length, REQUIRED_RUN_LAYERS.length);
  assert.equal(report.layers.acceptance.status, 'NOT_VERIFIED');
  const gapTables = new Set(report.layers.isolation.gaps.map((gap) => gap.table));
  assert.ok(gapTables.has('role_evaluation_preregistrations'));
  assert.ok(gapTables.has('delivery_final_receipts'));
  assert.equal(report.layers.isolation.gaps.length, 26, '真实仓库缺隔离表数应为 26（只报告，不改权限）');
  assert.equal(report.layers.isolation.readOnly, true);

  const env = { ...process.env };
  delete env.LEARNING_REMEDIATION_EVIDENCE;
  const strict = spawnSync(process.execPath, [checklistScript], { encoding: 'utf8', env });
  assert.equal(strict.status, 1, '真清单严验应如实阻断');
  assert.equal(JSON.parse(strict.stdout).verdict, 'BLOCKED');
  const inventory = spawnSync(process.execPath, [checklistScript, '--inventory'], { encoding: 'utf8', env });
  assert.equal(inventory.status, 0);
  const parsedInventory = JSON.parse(inventory.stdout);
  assert.equal(parsedInventory.mode, 'inventory');
  assert.equal(Object.hasOwn(parsedInventory, 'verdict'), false);
});

test('EL-01 文件集更新：含真实只读路由与测试，wired 不再称路由未接线', () => {
  const el01 = CHECKLIST.find((entry) => entry.id === 'EL-01');
  assert.ok(el01.files.includes('packages/platform-control/src/observation/run-freeze-route.ts'));
  assert.ok(el01.files.includes('packages/platform-control/tests/run-freeze-route.test.ts'));
  assert.ok(!el01.wired.includes('未接线'), 'EL-01 wired 描述不得再称控制面只读路由未接线');
});
