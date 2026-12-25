#!/usr/bin/env node
/** EL-17/18 N2 学习整改证据契约与严验（只读、纯函数：不写库、不改权限、不执行演练、不自动签核）。
 *  - 把「静态文件存在」「真实执行证据」「独立审计/人工验收签核」三层分开判定，静态存在不得推定执行或验收；
 *  - 严验模式：必要证据缺失 / 不对应当前修订 / 有失败或跳过或未跑 / 未标记实际执行 / 仅静态盘点 /
 *    缺独立审计源或自述签核 → 阻断，缺独立可信源一律标 NOT_VERIFIED 不 PASS；
 *  - 必需层（统一门禁、浏览器真测、真实 PG 迁移回滚、live 五插件、独立 QA、总监同版 diff、临床签核）
 *    从有效同版证据计算 NOT_RUN，非空即阻断；
 *  - 修订指纹覆盖交付文件、真实路由/接线、测试、脚本自身、RLS/registry 与全部 el 迁移；
 *  - 只读核 el 迁移触及的表 与 PG rls-policies tenant_tables、scripts/storage-contract/rls/registry.mjs
 *    的差集（隔离缺口），只报告缺口，不改注册表、不改权限、不连 DB、不补豁免；
 *  - 禁止自动拼签核：本模块只读取证据文件里的独立审计文件与签核字段，缺省一律判定缺失/NOT_VERIFIED。 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const EVIDENCE_SCHEMA_VERSION = 'learning-remediation-evidence/v2';
export const EVIDENCE_STATUSES = ['PASS', 'FAIL', 'SKIPPED', 'BLOCKED'];
export const SIGNOFF_DECISIONS = ['PASS', 'APPROVED'];
export const REQUIRED_EVIDENCE_FIELDS = [
  'schemaVersion',
  'generatedAt',
  'implementedBy',
  'packages',
  'requiredRuns',
  'independentAudit',
  'clinicalSignoff',
];
export const REQUIRED_PACKAGE_FIELDS = ['status', 'exitCode', 'command', 'revision', 'tests', 'executedAt', 'executed'];
export const REQUIRED_SIGNOFF_FIELDS = ['signedBy', 'role', 'signedAt', 'decision', 'manual'];
export const REQUIRED_RUN_FIELDS = ['status', 'exitCode', 'command', 'revision', 'tests', 'executedAt', 'executed'];

/** EL-18 必需层：缺实际同版执行证据即计入 NOT_RUN，非空拒。 */
export const REQUIRED_RUN_LAYERS = [
  { id: 'dev-director-review', item: '独立开发总监同版 diff 审查', audit: 'devDirector' },
  { id: 'independent-qa', item: '独立 QA 复测与审计', audit: 'qa' },
  { id: 'clinical-signoff', item: '临床专家人工签核（独立审计源）', audit: 'clinicalSignoff' },
  { id: 'verify-all', item: 'node scripts/verify-all.cjs 统一全量门禁' },
  { id: 'browser-ui', item: '浏览器 / UI 真测' },
  { id: 'pg-migration-rollback', item: '真实 PG 迁移执行与回滚演练' },
  { id: 'live-workbench-plugins', item: 'live 工作台/五插件真实运行' },
];

/** 占位/自动化签核主体一律拒绝，避免脚本拼签核冒充人工签核。 */
const PLACEHOLDER_SIGNERS = new Set(['', 'auto', 'system', 'script', 'agent', 'bot', 'tool', 'checklist', 'self', 'none', 'unknown']);
const PLACEHOLDER_SIGNOFF_SOURCES = new Set(['auto', 'script', 'tool', 'agent', 'system']);
const SELF_SOURCES = new Set(['self', 'self-report', 'self-reported', 'implementer', 'self-authored']);
const STATIC_ONLY_MODES = new Set(['static', 'static-inventory', 'inventory', 'plan', 'plan-only', 'dry-run', 'static-only']);
const DEV_DIRECTOR_ROLES = new Set(['clinical-dev-director', 'dev-director']);
const QA_ROLES = new Set(['clinical-qa', 'qa', 'independent-qa']);
const CLINICAL_ROLES = new Set(['clinical-expert', 'clinical-specialist', 'clinical-signatory', 'clinical-reviewer', 'clinical']);

export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

/** 交付文件归属包：packages/<name>/ / plugins/<name>/ 取目录名，其余归 scripts。 */
export function packageOfFile(relativePath) {
  const normalized = String(relativePath).replace(/\\/g, '/');
  const match = /^(?:packages|plugins)\/([^/]+)\//.exec(normalized);
  return match ? match[1] : 'scripts';
}

export function deriveTicketPackages(files = []) {
  const packages = new Set();
  for (const file of files) packages.add(packageOfFile(file));
  return [...packages].sort();
}

/** 修订指纹附加输入：真实路由/接线、测试、脚本自身、RLS 策略与 registry；el 迁移另行动态发现。 */
export const FINGERPRINT_EXTRA_INPUTS = {
  scripts: [
    'scripts/acceptance/learning-remediation-checklist.mjs',
    'scripts/acceptance/learning-remediation-evidence.mjs',
    'scripts/tests/learning-remediation-checklist.test.mjs',
    'scripts/tests/learning-rollout-drill.test.mjs',
    'scripts/storage-contract/rls/registry.mjs',
    'scripts/lib/dvp-generation-round/project.mjs',
  ],
  'platform-control': [
    'packages/platform-control/src/http.ts',
    'packages/platform-control/pg/rls-policies.sql',
  ],
  'platform-knowledge': [
    'packages/platform-knowledge/pg/rls-policies.sql',
  ],
};

const FINGERPRINT_MIGRATION_DIRS = [
  { packageName: 'platform-control', dir: 'packages/platform-control/pg/migrations' },
  { packageName: 'platform-knowledge', dir: 'packages/platform-knowledge/pg/migrations' },
];

/** 逐包聚合指纹输入（交付文件 + 路由/接线/测试/自身 + RLS/registry + 全部 el 迁移）。 */
export function buildPackageFiles(checklist, root = repoRoot) {
  const map = new Map();
  for (const entry of checklist) {
    for (const file of entry.files ?? []) {
      const normalized = String(file).replace(/\\/g, '/');
      const pkg = packageOfFile(normalized);
      if (!map.has(pkg)) map.set(pkg, new Set());
      map.get(pkg).add(normalized);
    }
  }
  for (const [pkg, files] of Object.entries(FINGERPRINT_EXTRA_INPUTS)) {
    if (!map.has(pkg)) map.set(pkg, new Set());
    for (const file of files) map.get(pkg).add(file);
  }
  for (const { packageName, dir } of FINGERPRINT_MIGRATION_DIRS) {
    if (!map.has(packageName)) map.set(packageName, new Set());
    const fullDir = join(root, dir);
    if (existsSync(fullDir)) {
      for (const name of readdirSync(fullDir)) {
        if (/^el-.*\.sql$/i.test(name)) map.get(packageName).add(`${dir}/${name}`);
      }
    } else {
      // 迁移目录缺失写入不存在路径，使旧证据失配并暴露漏项。
      map.get(packageName).add(`${dir}/MISSING_DIR`);
    }
  }
  return Object.fromEntries(
    [...map.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([pkg, files]) => [pkg, [...files].sort()]),
  );
}

/** 当前磁盘修订指纹：按包对指纹输入相对路径+内容摘要求 sha256；缺文件写入 MISSING 标记使旧证据失配。 */
export function computeCurrentRevisions(root = repoRoot, checklist) {
  const packageFiles = buildPackageFiles(checklist, root);
  const revisions = {};
  for (const [pkg, files] of Object.entries(packageFiles)) {
    const lines = files.map((relativePath) => {
      const full = join(root, relativePath);
      const digest = existsSync(full) ? sha256Hex(readFileSync(full)) : 'MISSING';
      return `${relativePath}:${digest}`;
    });
    revisions[pkg] = sha256Hex(lines.join('\n'));
  }
  const revisionLines = Object.entries(revisions)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([pkg, revision]) => `${pkg}:${revision}`);
  return { packageFiles, revisions, candidateDigest: sha256Hex(revisionLines.join('\n')) };
}

export function loadEvidenceFile(evidencePath) {
  if (!evidencePath) {
    return {
      evidence: null,
      error: { code: 'EVIDENCE_MISSING', detail: '未提供运行证据文件（--evidence 或 LEARNING_REMEDIATION_EVIDENCE）；未跑不得推定 PASS' },
    };
  }
  const full = resolve(evidencePath);
  if (!existsSync(full)) {
    return { evidence: null, error: { code: 'EVIDENCE_MISSING', detail: `证据文件不存在：${full}` } };
  }
  try {
    return { evidence: JSON.parse(readFileSync(full, 'utf8')), error: null };
  } catch (error) {
    return { evidence: null, error: { code: 'EVIDENCE_INVALID_JSON', detail: `证据文件无法解析：${error.message}` } };
  }
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validDate = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const normIdentity = (value) => String(value ?? '').trim().toLowerCase();
const normalizeRelativePath = (value) => {
  const text = String(value ?? '').replace(/\\/g, '/').trim();
  if (!text || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null;
  if (text.split('/').some((segment) => segment === '..' || segment === '.') || text.includes('\0')) return null;
  return text;
};

function validateTestCounts(entry, { scope, packageOrLayer, push }) {
  const tests = entry.tests && typeof entry.tests === 'object' ? entry.tests : null;
  const passed = Number(tests?.passed ?? NaN);
  const failed = Number(tests?.failed ?? NaN);
  const skipped = Number(tests?.skipped ?? NaN);
  if (!tests || !Number.isFinite(passed) || !Number.isFinite(failed) || !Number.isFinite(skipped)) {
    push('EVIDENCE_FIELD_MISSING', `包/层 ${packageOrLayer ?? ''} tests 缺少可核对计数`.trim());
    return;
  }
  if (failed > 0) push('EVIDENCE_TESTS_FAILED', `${packageOrLayer ?? ''} 有 ${failed} 个失败用例`);
  if (skipped > 0) push('EVIDENCE_TESTS_SKIPPED', `${packageOrLayer ?? ''} 有 ${skipped} 个跳过用例`);
  if (passed <= 0) push('EVIDENCE_NO_TESTS_PASSED', `${packageOrLayer ?? ''} 没有实际通过的用例`);
  if (Array.isArray(entry.skippedTests) && entry.skippedTests.length > 0) {
    push('EVIDENCE_TESTS_SKIPPED', `${packageOrLayer ?? ''} 存在跳过用例清单`);
  }
}

/** 逐包核对实际运行证据：缺失、错版、失败、跳过、非零退出、未实际执行、无用例通过一律阻断。 */
export function validateEvidence(evidence, { currentRevisions } = {}) {
  const blockers = [];
  const packages = [];
  const push = (code, detail, pkg) => blockers.push({ code, scope: 'execution', ...(pkg ? { package: pkg } : {}), detail });

  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    push('EVIDENCE_MISSING', '未提供可解析的运行证据（未跑/未记录）');
    return { ok: false, packages, blockers };
  }
  if (evidence.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    push('EVIDENCE_SCHEMA_MISMATCH', `证据 schemaVersion 期望 ${EVIDENCE_SCHEMA_VERSION}，实际 ${String(evidence.schemaVersion)}`);
  }
  if (!validDate(evidence.generatedAt)) {
    push('EVIDENCE_FIELD_MISSING', '证据缺少合法 generatedAt');
  }
  if (normIdentity(evidence.implementedBy) === '') {
    push('EVIDENCE_FIELD_MISSING', '证据缺少实现者 implementedBy（独立性核对所需）');
  }
  const evidencePackages = isPlainObject(evidence.packages) ? evidence.packages : null;
  if (!evidencePackages) push('EVIDENCE_FIELD_MISSING', '证据缺少按包映射的 packages');
  if (!isPlainObject(evidence.requiredRuns)) push('EVIDENCE_FIELD_MISSING', '证据缺少 requiredRuns 必需层实际执行记录');
  if (!isPlainObject(evidence.independentAudit)) push('EVIDENCE_FIELD_MISSING', '证据缺少 independentAudit 独立审计记录');

  for (const [pkg, currentRevision] of Object.entries(currentRevisions ?? {})) {
    const entry = evidencePackages?.[pkg];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      push('EVIDENCE_MISSING', `包 ${pkg} 缺少实际运行证据（未跑/未记录，不得以静态文件存在推定）`, pkg);
      packages.push({ package: pkg, expectedRevision: currentRevision, ok: false, status: 'MISSING' });
      continue;
    }
    const pkgBlockers = [];
    const pushPkg = (code, detail) => pkgBlockers.push([code, detail]);
    for (const field of REQUIRED_PACKAGE_FIELDS) {
      if (entry[field] === undefined || entry[field] === null || entry[field] === '') {
        pushPkg('EVIDENCE_FIELD_MISSING', `包 ${pkg} 证据缺少字段 ${field}`);
      }
    }
    if (!EVIDENCE_STATUSES.includes(entry.status)) {
      pushPkg('EVIDENCE_STATUS_UNKNOWN', `包 ${pkg} 状态非法：${String(entry.status)}`);
    } else if (entry.status !== 'PASS') {
      pushPkg('EVIDENCE_NOT_PASSED', `包 ${pkg} 状态为 ${entry.status}（失败/跳过/阻断永不 PASS）`);
    }
    if (entry.exitCode !== 0) {
      pushPkg('EVIDENCE_EXIT_CODE_NONZERO', `包 ${pkg} 运行退出码 ${String(entry.exitCode)}（须为 0）`);
    }
    if (entry.revision !== currentRevision) {
      pushPkg('EVIDENCE_REVISION_MISMATCH', `包 ${pkg} 证据修订 ${String(entry.revision)} 不对应当前修订 ${currentRevision}`);
    }
    if (entry.executed !== true || entry.staticOnly === true || STATIC_ONLY_MODES.has(normIdentity(entry.mode))) {
      pushPkg('EVIDENCE_NOT_EXECUTED', `包 ${pkg} 未标记真实执行（executed 必须为 true，静态盘点/计划不得当执行）`);
    }
    validateTestCounts(entry, { scope: 'execution', packageOrLayer: `包 ${pkg}`, push: pushPkg });
    if (!validDate(entry.executedAt)) {
      pushPkg('EVIDENCE_FIELD_MISSING', `包 ${pkg} executedAt 缺失或非法时间`);
    }
    for (const [code, detail] of pkgBlockers) push(code, detail, pkg);
    packages.push({
      package: pkg,
      expectedRevision: currentRevision,
      recordedRevision: entry.revision ?? null,
      status: entry.status ?? null,
      exitCode: entry.exitCode ?? null,
      executed: entry.executed === true,
      tests: entry.tests ?? null,
      ok: pkgBlockers.length === 0,
    });
  }
  return { ok: blockers.length === 0, packages, blockers };
}

function readAuditArtifact(root, entry) {
  const relativePath = normalizeRelativePath(entry?.auditFile);
  if (!relativePath) return { error: 'AUDIT_FILE_MISSING' };
  const full = join(root, relativePath);
  if (!existsSync(full)) return { error: 'AUDIT_FILE_MISSING' };
  const buffer = readFileSync(full);
  const digest = sha256Hex(buffer);
  if (typeof entry.auditSha256 !== 'string' || entry.auditSha256.trim().toLowerCase() !== digest) {
    return { error: 'AUDIT_HASH_MISMATCH' };
  }
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    return { error: 'AUDIT_FILE_INVALID' };
  }
  if (!isPlainObject(parsed)) return { error: 'AUDIT_FILE_INVALID' };
  return { parsed, relativePath };
}

/** 独立审计核对：总监同版 diff / 独立 QA / 真实临床签核；缺独立可信源明确 NOT_VERIFIED 不 PASS。 */
export function validateIndependentAudit(evidence, { root = repoRoot, candidateDigest = null } = {}) {
  const blockers = [];
  const push = (code, section, detail) => blockers.push({ code, scope: 'acceptance', section, detail });
  const sections = {
    devDirector: { ok: false, record: null },
    qa: { ok: false, record: null },
    clinicalSignoff: { ok: false, record: null },
  };
  if (!isPlainObject(evidence)) {
    push('INDEPENDENT_AUDIT_MISSING', 'all', '未提供证据对象，独立审计与临床签核均未验证');
    push('CLINICAL_SIGNOFF_MISSING', 'clinicalSignoff', '缺少人工临床签核（脚本不得自动拼接或代签）');
    push('AUTHORITATIVE_AUDIT_VERIFIER_MISSING', 'all', '无独立权威审计核验器，仅报本地一致性并强制 NOT_VERIFIED/BLOCKED');
    return { ok: false, status: 'NOT_VERIFIED', localConsistency: { ok: false }, sections, clinicalSignoff: null, devDirector: null, qa: null, blockers };
  }

  const implementerRaw = evidence.implementedBy;
  const implementerList = (Array.isArray(implementerRaw) ? implementerRaw : [implementerRaw])
    .map(normIdentity)
    .filter(Boolean);
  if (implementerList.length === 0) {
    push('INDEPENDENT_AUDIT_NOT_VERIFIED', 'all', '缺少实现者 implementedBy，无法核对独立性与自述签核');
  }

  const verifyCommon = ({ section, entry, identityField, kind, allowedRoles, decisionField, revisionField }) => {
    const sectionBlockers = [];
    const pushSection = (code, detail) => sectionBlockers.push([code, detail]);
    if (!isPlainObject(entry)) {
      pushSection('INDEPENDENT_AUDIT_MISSING', `${section} 缺少独立审计记录`);
      return { ok: false, record: null, blockers: sectionBlockers };
    }
    const identity = String(entry[identityField] ?? '').trim();
    const norm = normIdentity(identity);
    const role = String(entry.role ?? '').trim().toLowerCase();
    const decision = entry[decisionField];
    const revision = entry[revisionField];
    if (!identity || !role || !validDate(entry.reviewedAt ?? entry.executedAt ?? entry.signedAt) || !decision || !revision) {
      pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', `${section} 独立审计记录缺少必要字段（主体/角色/时间/结论/同版修订）`);
    }
    if (PLACEHOLDER_SIGNERS.has(norm)) {
      pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', `${section} 审计主体不得为占位/自动主体：${identity}`);
    }
    if (!allowedRoles.has(role)) {
      pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', `${section} 审计角色不独立或非法：${role || '(空)'}`);
    }
    if (entry.selfReported === true || SELF_SOURCES.has(normIdentity(entry.source)) || SELF_SOURCES.has(normIdentity(entry.authoredBy))) {
      pushSection('SELF_REPORTED_AUDIT', `${section} 自述/自证审计不得作为独立证据`);
    }
    if (implementerList.includes(norm)) {
      pushSection('INDEPENDENT_AUDIT_NOT_INDEPENDENT', `${section} 审计主体与实现者相同：${identity}`);
    }
    if (!candidateDigest || revision !== candidateDigest) {
      pushSection('INDEPENDENT_AUDIT_STALE', `${section} 审计修订 ${String(revision)} 不对应当前候选 ${String(candidateDigest)}（非同一版本）`);
    }
    if (!SIGNOFF_DECISIONS.includes(decision)) {
      pushSection(section === 'clinicalSignoff' ? 'CLINICAL_SIGNOFF_NOT_PASSED' : 'INDEPENDENT_AUDIT_NOT_VERIFIED', `${section} 结论须为 PASS/APPROVED，实际 ${String(decision)}`);
    }
    if (section === 'qa') {
      if (entry.exitCode !== 0) pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', `qa 独立审计退出码 ${String(entry.exitCode)}（须为 0）`);
      if (!entry.command) pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', 'qa 独立审计缺少命令');
      const tests = entry.tests;
      if (!isPlainObject(tests) || Number(tests.passed) <= 0 || Number(tests.failed) > 0 || Number(tests.skipped) > 0) {
        pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', 'qa 独立审计缺少通过用例或存在失败/跳过');
      }
    }
    if (section === 'devDirector') {
      if (typeof entry.diffDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.diffDigest)) {
        pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', 'devDirector 独立审计缺少同版 diff 摘要（diffDigest）');
      }
      const diffRel = normalizeRelativePath(entry.diffFile);
      if (!diffRel) {
        pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', 'devDirector 独立审计缺少 diff 源文件（diffFile）');
      } else {
        const full = join(root, diffRel);
        if (!existsSync(full)) {
          pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', `devDirector diff 源文件不存在：${diffRel}`);
        } else {
          const diffBuffer = readFileSync(full);
          if (diffBuffer.length === 0 || sha256Hex(diffBuffer).toLowerCase() !== String(entry.diffDigest).toLowerCase()) {
            pushSection('INDEPENDENT_AUDIT_NOT_VERIFIED', `devDirector diff 源文件摘要不符：${diffRel}`);
          }
        }
      }
    }
    const artifact = readAuditArtifact(root, entry);
    if (artifact.error) {
      const detailMap = {
        AUDIT_FILE_MISSING: `${section} 缺少独立审计源文件（auditFile）`,
        AUDIT_HASH_MISMATCH: `${section} 独立审计源文件摘要不符`,
        AUDIT_FILE_INVALID: `${section} 独立审计源文件不可解析`,
      };
      pushSection(section === 'clinicalSignoff' ? 'SIGNOFF_AUDIT_NOT_VERIFIED' : 'INDEPENDENT_AUDIT_NOT_VERIFIED', detailMap[artifact.error]);
    } else {
      const parsed = artifact.parsed;
      const identityFieldValue = parsed[identityField];
      const contentMismatch =
        parsed.kind !== kind
        || normIdentity(identityFieldValue) !== norm
        || String(parsed.role ?? '').trim().toLowerCase() !== role
        || parsed.revision !== candidateDigest
        || (parsed.decision ?? parsed.status) !== decision
        || (section === 'devDirector' && String(parsed.diffDigest ?? '').toLowerCase() !== String(entry.diffDigest ?? '').toLowerCase())
        || (section === 'qa' && parsed.exitCode !== 0)
        || (section === 'clinicalSignoff' && parsed.manual !== true);
      if (contentMismatch) {
        pushSection(section === 'clinicalSignoff' ? 'SIGNOFF_AUDIT_NOT_VERIFIED' : 'INDEPENDENT_AUDIT_NOT_VERIFIED', `${section} 独立审计源内容与证据不一致（同版/主体/角色/结论/摘要）`);
      }
    }
    if (section === 'clinicalSignoff') {
      if (PLACEHOLDER_SIGNERS.has(norm) || entry.manual !== true || entry.autoGenerated === true || PLACEHOLDER_SIGNOFF_SOURCES.has(normIdentity(entry.source))) {
        pushSection('SIGNOFF_NOT_MANUAL', `临床签核须显式 manual=true、非占位主体且不得标记自动生成/自动来源：${identity || '(空)'}`);
      }
    }
    return { ok: sectionBlockers.length === 0, record: { identity, role, revision: revision ?? null, decision: decision ?? null }, blockers: sectionBlockers };
  };

  const devDirectorResult = verifyCommon({
    section: 'devDirector',
    entry: evidence.independentAudit?.devDirector,
    identityField: 'reviewer',
    kind: 'dev-director-review',
    allowedRoles: DEV_DIRECTOR_ROLES,
    decisionField: 'decision',
    revisionField: 'revision',
  });
  const qaResult = verifyCommon({
    section: 'qa',
    entry: evidence.independentAudit?.qa,
    identityField: 'reviewer',
    kind: 'qa-audit',
    allowedRoles: QA_ROLES,
    decisionField: 'status',
    revisionField: 'revision',
  });
  const clinicalEntry = isPlainObject(evidence.clinicalSignoff) ? evidence.clinicalSignoff : null;
  let clinicalResult;
  if (!clinicalEntry) {
    push('CLINICAL_SIGNOFF_MISSING', 'clinicalSignoff', '缺少人工临床签核（脚本不得自动拼接或代签）');
    clinicalResult = { ok: false, record: null, blockers: [] };
  } else {
    const missingFields = REQUIRED_SIGNOFF_FIELDS.filter((field) => {
      const value = clinicalEntry[field];
      return value === undefined || value === null || String(value).trim() === '';
    });
    for (const field of missingFields) push('CLINICAL_SIGNOFF_MISSING', 'clinicalSignoff', `临床签核缺少字段 ${field}`);
    clinicalResult = verifyCommon({
      section: 'clinicalSignoff',
      entry: clinicalEntry,
      identityField: 'signedBy',
      kind: 'clinical-signoff',
      allowedRoles: CLINICAL_ROLES,
      decisionField: 'decision',
      revisionField: 'revision',
    });
    if (!clinicalEntry.auditFile && !clinicalEntry.auditSha256 && missingFields.length === 0) {
      push('SIGNOFF_AUDIT_NOT_VERIFIED', 'clinicalSignoff', '临床签核仅自述 manual 无独立审计源，不得当真实签核');
    }
  }

  const sectionsResult = {
    devDirector: { ok: devDirectorResult.ok, record: devDirectorResult.record },
    qa: { ok: qaResult.ok, record: qaResult.record },
    clinicalSignoff: { ok: clinicalResult.ok, record: clinicalResult.record },
  };
  for (const [section, result] of [['devDirector', devDirectorResult], ['qa', qaResult], ['clinicalSignoff', clinicalResult]]) {
    for (const [code, detail] of result.blockers) push(code, section, detail);
  }
  // 独立审计主体彼此不得复用同一身份。
  const identities = [
    ['devDirector', devDirectorResult.record],
    ['qa', qaResult.record],
    ['clinicalSignoff', clinicalResult.record],
  ].filter(([, record]) => record && record.identity);
  const seen = new Map(implementerList.map((identity) => [identity, 'implementer']));
  for (const [section, record] of identities) {
    const key = normIdentity(record.identity);
    if (seen.has(key)) {
      push('INDEPENDENT_AUDIT_NOT_INDEPENDENT', section, `${section} 审计主体与其他角色复用同一身份：${record.identity}`);
      sectionsResult[section].ok = false;
    } else {
      seen.set(key, section);
    }
  }

  const localConsistencyOk = blockers.length === 0
    && sectionsResult.devDirector.ok
    && sectionsResult.qa.ok
    && sectionsResult.clinicalSignoff.ok;
  // 无独立权威审计信任根：同文件/同目录审计 JSON 与 hash 只是自述材料，本模块只能报告本地一致性。
  push('SELF_DECLARED_AUDIT_UNTRUSTED', 'all', '证据文件/同目录审计 JSON 与 hash 为自述材料，不能建立独立信任根');
  push('AUTHORITATIVE_AUDIT_VERIFIER_MISSING', 'all', '无独立权威审计核验器，仅报本地一致性并强制 NOT_VERIFIED/BLOCKED');
  const clinicalSummary = clinicalEntry
    ? {
      signedBy: clinicalEntry.signedBy ?? null,
      role: clinicalEntry.role ?? null,
      signedAt: clinicalEntry.signedAt ?? null,
      decision: clinicalEntry.decision ?? null,
      manual: clinicalEntry.manual === true,
      revision: clinicalEntry.revision ?? null,
      auditVerified: false,
      localConsistency: clinicalResult.ok,
    }
    : null;
  return {
    ok: false,
    status: 'NOT_VERIFIED',
    localConsistency: { ok: localConsistencyOk },
    sections: sectionsResult,
    clinicalSignoff: clinicalSummary,
    devDirector: devDirectorResult.record,
    qa: qaResult.record,
    blockers,
  };
}

/** 兼容旧入口：只返回临床签核段；缺独立审计源时明确 NOT_VERIFIED，不做任何默认补签。 */
export function validateClinicalSignoff(evidence, options = {}) {
  const result = validateIndependentAudit(evidence, options);
  return {
    ok: result.sections.clinicalSignoff.ok && result.ok,
    status: result.ok ? 'VALID' : 'NOT_VERIFIED',
    signoff: result.clinicalSignoff,
    blockers: result.blockers.filter((blocker) => blocker.section === 'clinicalSignoff' || blocker.section === 'all'),
  };
}

function validateRequiredRunEntry(entry, candidateDigest) {
  const reasons = [];
  if (!isPlainObject(entry)) return ['缺少该必需层的实际执行证据'];
  for (const field of REQUIRED_RUN_FIELDS) {
    if (entry[field] === undefined || entry[field] === null || entry[field] === '') reasons.push(`缺少字段 ${field}`);
  }
  if (!EVIDENCE_STATUSES.includes(entry.status)) reasons.push(`状态非法：${String(entry.status)}`);
  else if (entry.status !== 'PASS') reasons.push(`状态为 ${entry.status}（失败/跳过/阻断不算已执行通过）`);
  if (entry.exitCode !== 0) reasons.push(`退出码 ${String(entry.exitCode)}（须为 0）`);
  if (!candidateDigest || entry.revision !== candidateDigest) reasons.push('修订与当前候选不一致（错版）');
  if (entry.executed !== true) reasons.push('未实际执行（executed 必须为 true）');
  if (entry.staticOnly === true || STATIC_ONLY_MODES.has(normIdentity(entry.mode))) {
    reasons.push('仅静态盘点/计划，不得视为真实执行');
  }
  const tests = entry.tests && typeof entry.tests === 'object' ? entry.tests : null;
  const passed = Number(tests?.passed ?? NaN);
  const failed = Number(tests?.failed ?? NaN);
  const skipped = Number(tests?.skipped ?? NaN);
  if (!tests || !Number.isFinite(passed) || !Number.isFinite(failed) || !Number.isFinite(skipped)) {
    reasons.push('tests 缺少可核对计数');
  } else {
    if (failed > 0) reasons.push(`有 ${failed} 个失败用例`);
    if (skipped > 0) reasons.push(`有 ${skipped} 个跳过用例`);
    if (passed <= 0) reasons.push('没有实际通过的用例');
  }
  if (Array.isArray(entry.skippedTests) && entry.skippedTests.length > 0) reasons.push('存在跳过用例清单');
  if (!validDate(entry.executedAt)) reasons.push('executedAt 缺失或非法时间');
  return [...new Set(reasons)];
}

/** 必需层 NOT_RUN：无独立权威审计/执行回执核验器时仅本地一致性，全部层按未验证计入 NOT_RUN。 */
export function computeRequiredNotRun(evidence, { candidateDigest = null, audit = null, authoritativeVerifier = false } = {}) {
  const requiredRuns = isPlainObject(evidence?.requiredRuns) ? evidence.requiredRuns : {};
  const notRun = [];
  for (const layer of REQUIRED_RUN_LAYERS) {
    const reasons = validateRequiredRunEntry(requiredRuns[layer.id], candidateDigest);
    if (layer.audit && (audit?.status !== 'VERIFIED' || audit?.sections?.[layer.audit]?.ok !== true)) {
      reasons.push('独立审计源未验证');
    }
    if (authoritativeVerifier !== true) {
      reasons.push('缺少独立权威执行回执核验器（仅本地自述/文件自证，不可放行）');
    }
    if (reasons.length > 0) {
      notRun.push({ id: layer.id, item: layer.item, reason: [...new Set(reasons)].join('；') });
    }
  }
  return notRun;
}

const EL_MIGRATION_DIRS = [
  { store: 'control', dir: 'packages/platform-control/pg/migrations' },
  { store: 'knowledge', dir: 'packages/platform-knowledge/pg/migrations' },
];
const RLS_POLICY_FILES = {
  control: 'packages/platform-control/pg/rls-policies.sql',
  knowledge: 'packages/platform-knowledge/pg/rls-policies.sql',
};
const RLS_REGISTRY_FILE = 'scripts/storage-contract/rls/registry.mjs';

const stripSqlComments = (sql) => sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');

function parsePolicyArrays(sql) {
  const arrays = {};
  const arrayRe = /(\w+_tables)\s+text\[\]\s*:=\s*array\[([\s\S]*?)\];/g;
  for (const match of stripSqlComments(sql).matchAll(arrayRe)) {
    arrays[match[1]] = [...match[2].matchAll(/'([^']+)'/g)].map((name) => name[1]);
  }
  return arrays;
}

function parseRegistrySections(text) {
  const controlIdx = text.search(/control\s*:\s*\[/);
  const knowledgeIdx = text.search(/knowledge\s*:\s*\[/);
  const controlPart = controlIdx >= 0 ? text.slice(controlIdx, knowledgeIdx > controlIdx ? knowledgeIdx : undefined) : '';
  const knowledgePart = knowledgeIdx >= 0 ? text.slice(knowledgeIdx) : '';
  const parsePart = (part) => ({
    rls: new Set([...part.matchAll(/rlsEntry\(\s*'([^']+)'/g)].map((match) => match[1])),
    exempt: new Set([...part.matchAll(/\bentry\(\s*'([^']+)'/g)].map((match) => match[1])),
  });
  return { control: parsePart(controlPart), knowledge: parsePart(knowledgePart) };
}

function addTouched(touched, rawTable, store, migration, kind) {
  const table = rawTable.toLowerCase();
  const key = `${store}:${table}`;
  if (!touched.has(key)) {
    touched.set(key, { table, store, migrations: new Set(), created: false, altered: false });
  }
  const entry = touched.get(key);
  entry.migrations.add(migration);
  if (kind === 'create') entry.created = true;
  else entry.altered = true;
}

/** 只读核对 el 迁移触及的表与 RLS 策略 tenant_tables / registry 的差集；不改注册表、权限、DB。 */
export function checkIsolationGaps(root = repoRoot) {
  const touched = new Map();
  const scannedMigrations = [];
  const missingSources = [];
  for (const { store, dir } of EL_MIGRATION_DIRS) {
    const fullDir = join(root, dir);
    if (!existsSync(fullDir)) {
      missingSources.push(dir);
      continue;
    }
    const files = readdirSync(fullDir).filter((name) => /^el-.*\.sql$/i.test(name)).sort();
    for (const name of files) {
      const relativePath = `${dir}/${name}`;
      scannedMigrations.push(relativePath);
      const sql = stripSqlComments(readFileSync(join(root, relativePath), 'utf8'));
      for (const match of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
        addTouched(touched, match[1], store, relativePath, 'create');
      }
      for (const match of sql.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
        addTouched(touched, match[1], store, relativePath, 'alter');
      }
    }
  }

  const policyArraysByStore = {};
  for (const [store, relativePath] of Object.entries(RLS_POLICY_FILES)) {
    const full = join(root, relativePath);
    if (!existsSync(full)) {
      missingSources.push(relativePath);
      policyArraysByStore[store] = {};
    } else {
      policyArraysByStore[store] = parsePolicyArrays(readFileSync(full, 'utf8'));
    }
  }
  let registry = null;
  const registryFull = join(root, RLS_REGISTRY_FILE);
  if (!existsSync(registryFull)) missingSources.push(RLS_REGISTRY_FILE);
  else registry = parseRegistrySections(readFileSync(registryFull, 'utf8'));

  const gaps = [];
  for (const entry of touched.values()) {
    const arrays = policyArraysByStore[entry.store] ?? {};
    const tenantTables = new Set(arrays.tenant_tables ?? []);
    const listedInRlsArrays = Object.entries(arrays)
      .filter(([, names]) => names.includes(entry.table))
      .map(([arrayName]) => arrayName);
    const section = registry?.[entry.store] ?? { rls: new Set(), exempt: new Set() };
    const inRlsTenantTables = tenantTables.has(entry.table);
    const inRegistryRls = section.rls.has(entry.table);
    const inRegistryExempt = section.exempt.has(entry.table);
    const reasons = [];
    if (!inRlsTenantTables) reasons.push('NOT_IN_RLS_TENANT_TABLES');
    if (!inRegistryRls) reasons.push(inRegistryExempt ? 'REGISTRY_EXEMPT_NOT_RLS' : 'NOT_IN_RLS_REGISTRY');
    if (reasons.length === 0) continue;
    gaps.push({
      table: entry.table,
      store: entry.store,
      migrations: [...entry.migrations].sort(),
      createdByMigration: entry.created,
      alteredByMigration: entry.altered,
      inRlsTenantTables,
      listedInRlsArrays,
      registry: inRegistryRls ? 'rls' : inRegistryExempt ? 'exempt' : 'missing',
      reasons,
    });
  }
  gaps.sort((left, right) => `${left.store}:${left.table}`.localeCompare(`${right.store}:${right.table}`));
  return {
    ok: gaps.length === 0 && missingSources.length === 0,
    readOnly: true,
    scannedMigrations,
    checkedTables: touched.size,
    gaps,
    missingSources,
  };
}
