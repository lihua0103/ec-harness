/** EL-13 工作台协作视图：只读聚合投影。
 *
 *  数据只读自调用方传入的权威记录（run、修订、FinalReceipt、QC 报告、学习状态），
 *  本模块不写入、不联网、不本地拼接推断，也不生成任何示例数据。
 *  投影固定按「专家意见 → 确切版本 → 整合处置 → QC → 终稿回执 → 学习状态」组织；
 *  solution 无回执、失败/终止 run、撤回版本一律不得投影为已通过或已激活。
 *  开关 `WORKBENCH_COLLAB_VIEW` 默认关。
 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import type { FinalReceiptV1 } from '../delivery/final-receipt.js';

/** 开关名：关闭时前端隐藏协作信息区，原生会话不受影响。 */
export const COLLAB_VIEW_FLAG = 'WORKBENCH_COLLAB_VIEW';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律关闭；其余视为打开。 */
export function collabCollabViewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[COLLAB_VIEW_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

const RUN_COMPLETE_STATES = new Set(['SUCCEEDED', 'COMPLETED']);
const REVISION_STATES = new Set(['ACTIVE', 'REVOKED', 'SUPERSEDED']);
const RECEIPT_STATES = new Set(['ACTIVE', 'REVOKED', 'SUPERSEDED']);
const TERMINAL_STATES = new Set(['COMPLETE', 'FAILED', 'TIMEOUT', 'PARTIAL', 'MISSING_DIGEST', 'STALE_ARTIFACT']);
const RECEIPT_TYPES = new Set(['draft', 'contribution', 'integrated', 'revision', 'qc', 'final']);
const OPINION_DISPOSITIONS = new Set(['accept', 'reject', 'defer']);
const QC_OUTCOMES = new Set(['APPROVED', 'REJECTED', 'REVISE', 'PENDING']);
const LEARNING_STATES = new Set(['CANDIDATE', 'VALIDATING', 'ACTIVE', 'REVOKED', 'SUPERSEDED', 'REJECTED', 'FAILED']);

const SHA256 = /^[a-f0-9]{64}$/;

const invalid = (detail: string): never => {
  throw new PlatformError('COLLAB_VIEW_INVALID', detail);
};

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return invalid('non-json-value');
}

const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') return invalid(field);
  return value;
};

const requireHex = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !SHA256.test(value)) return invalid(field);
  return value;
};

const requireTime = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return invalid(field);
  return value;
};

const requireRevision = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return invalid(field);
  return value;
};

/** 权威 run 记录的最小投影输入：状态与缺项只读自传入记录。 */
export interface CollabRunRecord {
  runId: string;
  state: string;
  artifactId?: string;
  missingItems?: readonly string[];
  /** 本次 run 的专家意见（权威记录携带时使用，与顶层 opinions 等价）。 */
  opinions?: readonly CollabOpinionRecord[];
}

/** 权威修订记录：revision 唯一，sha256 只作不可变属性。 */
export interface CollabRevisionRecord {
  revision: number;
  artifactId: string;
  sha256: string;
  state: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  createdAt?: string;
  revokedReason?: string | null;
}

/** FinalReceipt 的最小投影结构；字段名与 FinalReceiptV1 兼容。 */
export interface CollabReceiptRecord {
  receiptId: string;
  receiptType: 'draft' | 'contribution' | 'integrated' | 'revision' | 'qc' | 'final';
  revision: number;
  artifactId: string;
  state: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  terminalState: 'COMPLETE' | 'FAILED' | 'TIMEOUT' | 'PARTIAL' | 'MISSING_DIGEST' | 'STALE_ARTIFACT';
  createdAt: string;
  artifact: { sha256: string };
  producer?: { roleId?: string; trustedSource?: string };
  eligibility?: { state?: string };
  revokedReason?: string | null;
}

/** 专家意见：岗位、受信来源、引用确切版本（revision + sha256）、时间与整合处置。 */
export interface CollabOpinionRecord {
  opinionId: string;
  roleId: string;
  trustedSource: string;
  citedRevision: number;
  citedSha256: string;
  at: string;
  disposition: 'accept' | 'reject' | 'defer';
  dispositionReason?: string;
  dispositionBy?: string;
}

/** QC 报告：对确切 revision + sha256 作出判定。 */
export interface CollabQcReport {
  qcId: string;
  revision: number;
  sha256: string;
  outcome: 'APPROVED' | 'REJECTED' | 'REVISE' | 'PENDING';
  at: string;
  reviewerRoleId?: string;
  trustedSource?: string;
}

/** 学习状态记录：绑定到确切版本；ACTIVE 需非空 receiptId 与选中终稿回执精确一致。
 *  EL-13 S1：来源域与物主维度（org/region/project/run/artifact）必须与可信投影上下文全维一致；
 *  缺任一维或跨物（含同 sha 异物）按越域处理，不泄露、不生效；decisionId 关联决策原件（采纳≠生效）。 */
export interface CollabLearningRecord {
  entryId: string;
  revision: number;
  sha256: string;
  state: 'CANDIDATE' | 'VALIDATING' | 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' | 'REJECTED' | 'FAILED';
  at: string;
  receiptId?: string | null;
  orgId?: string;
  regionId?: string;
  projectId?: string;
  runId?: string;
  artifactId?: string;
  decisionId?: string | null;
}

/** 服务端按登录主体给出的权限过滤结果。 */
export interface CollabPermissions {
  canView: boolean;
  canViewPartialDraft?: boolean;
  canCorrect?: boolean;
  canTakeOver?: boolean;
  canRelease?: boolean;
}

/** EL-13 S1 可信投影上下文：由服务端授权/装配层提供（org/region/project/run + 所选
 *  artifactId/revision/sha256 + 选中 final receiptId）。不从请求或学习行自证；
 *  缺失、缺键或与所选修订/选中回执不一致一律 fail-closed 拒绝投影。 */
export interface CollabTrustedContext {
  orgId: string;
  regionId: string;
  projectId: string;
  runId: string;
  artifactId: string;
  revision: number;
  sha256: string;
  selectedReceiptId: string | null;
}

export interface ProjectCollabViewInput {
  run: CollabRunRecord;
  revisions: readonly CollabRevisionRecord[];
  receipts: readonly CollabReceiptRecord[];
  qcReports: readonly CollabQcReport[];
  learningStates: readonly CollabLearningRecord[];
  /** EL-13 S2：可信投影上下文；提供时逐维核所选修订/选中回执与学习态域（错域 fail-closed）；
   *  缺省即无源旧入口（保持旧投影与旧 versionTag），但有任何学习态记录时一律拒生效、不泄露。 */
  context?: CollabTrustedContext;
  /** EL-13 S1：已撤回决策原件 id（受信）；命中仅挂起学习态，不改知识、不可 ACTIVE。 */
  retractedDecisionIds?: readonly string[];
  /** 学习态来源不可用（区别于「有源真空」）：可见的 NONE 补 reason=LEARNING_SOURCE_UNAVAILABLE，且不投影 ACTIVE。 */
  learningSourceUnavailable?: boolean;
  permissions: CollabPermissions;
  now?: string;
  /** 专家意见（可选；缺省取 run.opinions 或空清单）。 */
  opinions?: readonly CollabOpinionRecord[];
}

export type CollabActionId = 'correct' | 'takeover' | 'release';
export type CollabChainStageId = 'opinions' | 'revision' | 'integration' | 'qc' | 'finalReceipt' | 'learning';

export interface CollabOpinionView {
  opinionId: string;
  roleId: string;
  trustedSource: 'server' | 'untrusted';
  citedRevision: number;
  citedSha256: string;
  citedRevisionExists: boolean;
  citationMatches: boolean;
  at: string;
  disposition: 'accept' | 'reject' | 'defer';
  dispositionReason: string | null;
  dispositionBy: string | null;
}

export interface CollabIntegrationView {
  total: number;
  accepted: number;
  rejected: number;
  deferred: number;
}

export interface CollabFinalReceiptView {
  receiptId: string;
  state: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  terminalState: string;
  revision: number;
  artifactId: string;
  sha256: string;
  createdAt: string;
  roleId: string | null;
  trustedSource: 'server' | 'untrusted';
  revokedReason: string | null;
  matchesRevision: boolean;
}

export type CollabFinalStatus = 'PASSED' | 'NOT_PASSED' | 'REVOKED' | 'SUPERSEDED' | 'DIAGNOSTIC' | 'NO_RECEIPT';

export interface CollabFinalView {
  artifactId: string | null;
  revision: number | null;
  sha256: string | null;
  revisionState: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' | 'MISSING';
  revoked: boolean;
  revokedReason: string | null;
  finalReceipt: CollabFinalReceiptView | null;
  receiptStatus: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' | 'NO_FINAL_RECEIPT' | 'MISMATCH';
  receiptMatchesRevision: boolean;
  status: CollabFinalStatus;
  passed: boolean;
  releasable: boolean;
  diagnosticOnly: boolean;
  reasons: readonly string[];
}

export interface CollabQcView {
  qcId: string | null;
  revision: number | null;
  sha256: string | null;
  outcome: 'APPROVED' | 'REJECTED' | 'REVISE' | 'PENDING' | 'MISSING' | 'MISMATCH';
  approved: boolean;
  at: string | null;
  reviewerRoleId: string | null;
  trustedSource: 'server' | 'untrusted' | null;
}

export type CollabLearningStatus = 'CANDIDATE' | 'VALIDATING' | 'ACTIVE' | 'REVOKED' | 'REJECTED' | 'NOT_PASSED' | 'NONE';

export interface CollabLearningView {
  status: CollabLearningStatus;
  entryId: string | null;
  revision: number | null;
  sha256: string | null;
  receiptId: string | null;
  at: string | null;
  rawState: string | null;
  withheld: boolean;
  reason: string | null;
}

export interface CollabPartialDraftView {
  state: 'PARTIAL_DRAFT';
  derived: true;
  readonly: true;
  releasable: false;
  nonQc: true;
  missingItems: readonly string[];
}

export interface CollabChainStage {
  stage: CollabChainStageId;
  present: boolean;
  status: string;
}

export interface CollabView {
  allowed: boolean;
  runId: string | null;
  projectedAt: string | null;
  versionTag: string;
  opinions: readonly CollabOpinionView[];
  integration: CollabIntegrationView;
  chain: readonly CollabChainStage[];
  final: CollabFinalView | null;
  qc: CollabQcView | null;
  learning: CollabLearningView | null;
  partialDraft: CollabPartialDraftView | null;
  actions: readonly CollabActionId[];
}

const CHAIN_ORDER: readonly CollabChainStageId[] = [
  'opinions', 'revision', 'integration', 'qc', 'finalReceipt', 'learning',
];

/** 越权投影：不返回任何内容、缺项或操作按钮。 */
function deniedView(projectedAt: string | null): CollabView {
  return {
    allowed: false,
    runId: null,
    projectedAt,
    versionTag: '',
    opinions: [],
    integration: { total: 0, accepted: 0, rejected: 0, deferred: 0 },
    chain: [],
    final: null,
    qc: null,
    learning: null,
    partialDraft: null,
    actions: [],
  };
}

function validateRun(run: CollabRunRecord): void {
  requireText(run?.runId, 'run.runId');
  requireText(run?.state, 'run.state');
  if (run.missingItems !== undefined) {
    if (!Array.isArray(run.missingItems) || run.missingItems.some((item) => typeof item !== 'string' || item.trim() === '')) {
      invalid('run.missingItems');
    }
  }
  if (run.opinions !== undefined && !Array.isArray(run.opinions)) invalid('run.opinions');
}

function validateRevision(record: CollabRevisionRecord, index: number): void {
  requireRevision(record?.revision, `revisions[${index}].revision`);
  requireText(record.artifactId, `revisions[${index}].artifactId`);
  requireHex(record.sha256, `revisions[${index}].sha256`);
  if (!REVISION_STATES.has(record.state)) invalid(`revisions[${index}].state`);
  if (record.revokedReason !== undefined && record.revokedReason !== null && typeof record.revokedReason !== 'string') {
    invalid(`revisions[${index}].revokedReason`);
  }
}

function validateReceipt(record: CollabReceiptRecord, index: number): void {
  requireText(record?.receiptId, `receipts[${index}].receiptId`);
  if (!RECEIPT_TYPES.has(record.receiptType)) invalid(`receipts[${index}].receiptType`);
  requireRevision(record.revision, `receipts[${index}].revision`);
  requireText(record.artifactId, `receipts[${index}].artifactId`);
  if (!RECEIPT_STATES.has(record.state)) invalid(`receipts[${index}].state`);
  if (!TERMINAL_STATES.has(record.terminalState)) invalid(`receipts[${index}].terminalState`);
  requireTime(record.createdAt, `receipts[${index}].createdAt`);
  requireHex(record.artifact?.sha256, `receipts[${index}].artifact.sha256`);
}

function validateOpinion(record: CollabOpinionRecord, index: number): void {
  requireText(record?.opinionId, `opinions[${index}].opinionId`);
  requireText(record.roleId, `opinions[${index}].roleId`);
  requireText(record.trustedSource, `opinions[${index}].trustedSource`);
  requireRevision(record.citedRevision, `opinions[${index}].citedRevision`);
  requireHex(record.citedSha256, `opinions[${index}].citedSha256`);
  requireTime(record.at, `opinions[${index}].at`);
  if (!OPINION_DISPOSITIONS.has(record.disposition)) invalid(`opinions[${index}].disposition`);
}

function validateQcReport(record: CollabQcReport, index: number): void {
  requireText(record?.qcId, `qcReports[${index}].qcId`);
  requireRevision(record.revision, `qcReports[${index}].revision`);
  requireHex(record.sha256, `qcReports[${index}].sha256`);
  if (!QC_OUTCOMES.has(record.outcome)) invalid(`qcReports[${index}].outcome`);
  requireTime(record.at, `qcReports[${index}].at`);
}

function validateLearning(record: CollabLearningRecord, index: number): void {
  requireText(record?.entryId, `learningStates[${index}].entryId`);
  requireRevision(record.revision, `learningStates[${index}].revision`);
  requireHex(record.sha256, `learningStates[${index}].sha256`);
  if (!LEARNING_STATES.has(record.state)) invalid(`learningStates[${index}].state`);
  requireTime(record.at, `learningStates[${index}].at`);
  for (const key of ['orgId', 'regionId', 'projectId', 'runId', 'artifactId'] as const) {
    const value = record[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
      invalid(`learningStates[${index}].${key}`);
    }
  }
  if (record.decisionId !== undefined && record.decisionId !== null
    && (typeof record.decisionId !== 'string' || record.decisionId.trim() === '')) {
    invalid(`learningStates[${index}].decisionId`);
  }
}

/** EL-13 S1：可信上下文校验；缺失或缺任一键均拒绝（不进入投影，不泄露任何数据）。 */
function validateContext(context: unknown): CollabTrustedContext {
  if (!context || typeof context !== 'object' || Array.isArray(context)) invalid('context');
  const record = context as Record<string, unknown>;
  const selectedRaw = record.selectedReceiptId;
  const selectedReceiptId = selectedRaw === null
    ? null
    : requireText(selectedRaw, 'context.selectedReceiptId');
  return {
    orgId: requireText(record.orgId, 'context.orgId'),
    regionId: requireText(record.regionId, 'context.regionId'),
    projectId: requireText(record.projectId, 'context.projectId'),
    runId: requireText(record.runId, 'context.runId'),
    artifactId: requireText(record.artifactId, 'context.artifactId'),
    revision: requireRevision(record.revision, 'context.revision'),
    sha256: requireHex(record.sha256, 'context.sha256'),
    selectedReceiptId,
  };
}

const byTimeDesc = <T extends { at: string }>(left: T, right: T): number => Date.parse(right.at) - Date.parse(left.at);

/** 只读聚合投影：返回内容、链序、终稿状态、QC、学习状态、PARTIAL_DRAFT 与可用操作。 */
export function projectCollabView(input: ProjectCollabViewInput): CollabView {
  if (!input || typeof input !== 'object') invalid('input');
  const projectedAt = input.now ?? null;
  if (projectedAt !== null && Number.isNaN(Date.parse(projectedAt))) invalid('now');
  const permissions = input.permissions;
  if (!permissions || typeof permissions !== 'object' || typeof permissions.canView !== 'boolean') {
    invalid('permissions');
  }
  if (permissions.canView !== true) return deniedView(projectedAt);

  // EL-13 S2：无源旧入口（context 缺省）不要求伪造上下文，保持旧投影语义；
  // 有学习态记录时必须严核可信域，缺 ctx 一律拒生效（不抛出、不泄露）。
  const context = input.context === undefined ? undefined : validateContext(input.context);
  const retractedDecisionIds = input.retractedDecisionIds ?? [];
  if (!Array.isArray(retractedDecisionIds)
    || retractedDecisionIds.some((item) => typeof item !== 'string' || item.trim() === '')) {
    invalid('retractedDecisionIds');
  }
  const retractedDecisionSet = new Set(retractedDecisionIds);

  validateRun(input.run);
  const { run } = input;
  if (context !== undefined) {
    if (run.runId !== context.runId) invalid('context.runId');
    if (run.artifactId !== undefined && run.artifactId !== context.artifactId) invalid('context.artifactId');
  }
  const revisions = input.revisions ?? [];
  const receipts = input.receipts ?? [];
  const qcReports = input.qcReports ?? [];
  const learningStates = input.learningStates ?? [];
  if (!Array.isArray(revisions)) invalid('revisions');
  if (!Array.isArray(receipts)) invalid('receipts');
  if (!Array.isArray(qcReports)) invalid('qcReports');
  if (!Array.isArray(learningStates)) invalid('learningStates');

  const seenRevisions = new Set<number>();
  revisions.forEach((record, index) => {
    validateRevision(record, index);
    if (seenRevisions.has(record.revision)) invalid(`revisions[${index}].revision:duplicate`);
    seenRevisions.add(record.revision);
  });
  receipts.forEach(validateReceipt);
  qcReports.forEach(validateQcReport);
  learningStates.forEach(validateLearning);

  const sortedRevisions = [...revisions].sort((left, right) => left.revision - right.revision);
  const currentRevision = sortedRevisions.at(-1) ?? null;
  // EL-13 S2：可信上下文存在时必须与所选（最高）修订逐维一致；无上下文走旧入口语义（有记录另拒生效）。
  if (context !== undefined) {
    if (currentRevision === null) {
      if (context.selectedReceiptId !== null) invalid('context.selectedReceiptId');
    } else {
      if (context.artifactId !== currentRevision.artifactId) invalid('context.artifactId');
      if (context.revision !== currentRevision.revision) invalid('context.revision');
      if (context.sha256 !== currentRevision.sha256) invalid('context.sha256');
    }
  }
  // 学习态按记录逐个核来源域与物主维度（org/region/project/run/artifact）：
  // 缺域/错域/跨物（含同 sha 异物）记录被剔除，不泄露且不掩盖同域真记录；
  // 无上下文时有任何记录一律无可信域、拒生效。
  const scopedLearning = context === undefined
    ? []
    : learningStates.filter((record) =>
      record.orgId === context.orgId
      && record.regionId === context.regionId
      && record.projectId === context.projectId
      && record.runId === context.runId
      && record.artifactId === context.artifactId);
  const runComplete = RUN_COMPLETE_STATES.has(run.state);
  const missingItems = [...(run.missingItems ?? [])];

  const reasons: string[] = [];
  if (!runComplete) reasons.push(`RUN_NOT_COMPLETE:${run.state}`);
  if (missingItems.length > 0) reasons.push('MISSING_ITEMS');

  // 意见与整合处置：仅投影传入记录，受信来源按服务端透传口径标注。
  const opinionRecords = input.opinions ?? run.opinions ?? [];
  if (!Array.isArray(opinionRecords)) invalid('opinions');
  const opinions: CollabOpinionView[] = [...opinionRecords].map((record, index) => {
    validateOpinion(record, index);
    const cited = seenRevisions.has(record.citedRevision)
      ? revisions.find((item) => item.revision === record.citedRevision)
      : undefined;
    return {
      opinionId: record.opinionId,
      roleId: record.roleId,
      trustedSource: record.trustedSource === 'server' ? ('server' as const) : ('untrusted' as const),
      citedRevision: record.citedRevision,
      citedSha256: record.citedSha256,
      citedRevisionExists: cited !== undefined,
      citationMatches: cited !== undefined && cited.sha256 === record.citedSha256,
      at: record.at,
      disposition: record.disposition,
      dispositionReason: record.dispositionReason ?? null,
      dispositionBy: record.dispositionBy ?? null,
    };
  }).sort((left, right) => {
    const delta = Date.parse(left.at) - Date.parse(right.at);
    return delta !== 0 ? delta : left.opinionId.localeCompare(right.opinionId);
  });
  const integration: CollabIntegrationView = {
    total: opinions.length,
    accepted: opinions.filter((item) => item.disposition === 'accept').length,
    rejected: opinions.filter((item) => item.disposition === 'reject').length,
    deferred: opinions.filter((item) => item.disposition === 'defer').length,
  };

  // 终稿：只认当前最高修订与确切摘要的 FinalReceipt，不按旧版本拼接推断。
  let final: CollabFinalView;
  let qc: CollabQcView;
  let learning: CollabLearningView;

  if (currentRevision === null) {
    reasons.push('REVISION_MISSING');
    final = {
      artifactId: null,
      revision: null,
      sha256: null,
      revisionState: 'MISSING',
      revoked: false,
      revokedReason: null,
      finalReceipt: null,
      receiptStatus: 'NO_FINAL_RECEIPT',
      receiptMatchesRevision: false,
      status: runComplete ? 'NO_RECEIPT' : 'DIAGNOSTIC',
      passed: false,
      releasable: false,
      diagnosticOnly: !runComplete,
      reasons,
    };
    qc = {
      qcId: null,
      revision: null,
      sha256: null,
      outcome: 'MISSING',
      approved: false,
      at: null,
      reviewerRoleId: null,
      trustedSource: null,
    };
    learning = {
      status: 'NONE',
      entryId: null,
      revision: null,
      sha256: null,
      receiptId: null,
      at: null,
      rawState: null,
      withheld: false,
      reason: null,
    };
  } else {
    if (run.artifactId !== undefined && run.artifactId !== currentRevision.artifactId) {
      reasons.push('ARTIFACT_MISMATCH');
    }
    const revisionRevoked = currentRevision.state === 'REVOKED';
    const revisionSuperseded = currentRevision.state === 'SUPERSEDED';
    if (revisionRevoked) reasons.push('REVISION_REVOKED');
    if (revisionSuperseded) reasons.push('REVISION_SUPERSEDED');

    // QC 对确切摘要的判定。
    const qcForRevision = qcReports
      .filter((report) => report.revision === currentRevision.revision)
      .sort(byTimeDesc);
    const matchedQc = qcForRevision.find((report) => report.sha256 === currentRevision.sha256) ?? null;
    const qcTrusted = matchedQc === null
      ? true
      : matchedQc.trustedSource === undefined || matchedQc.trustedSource === 'server';
    if (matchedQc === null) {
      qc = {
        qcId: null,
        revision: currentRevision.revision,
        sha256: currentRevision.sha256,
        outcome: qcForRevision.length > 0 ? 'MISMATCH' : 'MISSING',
        approved: false,
        at: qcForRevision.at(0)?.at ?? null,
        reviewerRoleId: qcForRevision.at(0)?.reviewerRoleId ?? null,
        trustedSource: qcForRevision.at(0)?.trustedSource === undefined
          ? null
          : qcForRevision.at(0)?.trustedSource === 'server' ? 'server' : 'untrusted',
      };
      reasons.push(qcForRevision.length > 0 ? 'QC_DIGEST_MISMATCH' : 'QC_MISSING');
    } else {
      qc = {
        qcId: matchedQc.qcId,
        revision: matchedQc.revision,
        sha256: matchedQc.sha256,
        outcome: matchedQc.outcome,
        approved: matchedQc.outcome === 'APPROVED' && qcTrusted,
        at: matchedQc.at,
        reviewerRoleId: matchedQc.reviewerRoleId ?? null,
        trustedSource: matchedQc.trustedSource === undefined
          ? 'server'
          : matchedQc.trustedSource === 'server' ? 'server' : 'untrusted',
      };
      if (matchedQc.outcome !== 'APPROVED') reasons.push(`QC_${matchedQc.outcome}`);
      if (!qcTrusted) reasons.push('QC_UNTRUSTED_SOURCE');
    }
    const qcApproved = qc.approved;

    // FinalReceipt：只选当前最高修订、同一物主的 final 回执，优先摘要一致；不重用旧版回执。
    // EL-13 S1：跨物（同 sha 异物）回执一律不得被选中；并与可信上下文选中回执 id 精确一致。
    const finalReceipts = receipts
      .filter((receipt) => receipt.receiptType === 'final'
        && receipt.revision === currentRevision.revision
        && receipt.artifactId === currentRevision.artifactId)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    const matchingReceipts = finalReceipts.filter((receipt) =>
      receipt.artifactId === currentRevision.artifactId
      && receipt.artifact.sha256 === currentRevision.sha256);
    const selectedReceipt = matchingReceipts.at(0) ?? finalReceipts.at(0) ?? null;
    if (context !== undefined && (selectedReceipt?.receiptId ?? null) !== context.selectedReceiptId) {
      invalid('context.selectedReceiptId');
    }
    const receiptMatchesRevision = selectedReceipt !== null
      && selectedReceipt.artifactId === currentRevision.artifactId
      && selectedReceipt.artifact.sha256 === currentRevision.sha256;
    let receiptStatus: CollabFinalView['receiptStatus'] = 'NO_FINAL_RECEIPT';
    if (selectedReceipt !== null) {
      receiptStatus = receiptMatchesRevision ? selectedReceipt.state : 'MISMATCH';
    }
    // EL13S3C4B3A：真实角色须为非空且无首尾空白的字符串；拒因、放行与公开投影同条件，
    // 非串/空白/首尾空白/缺失统一输出 null，不修改签发原件。
    const producerRoleId = selectedReceipt?.producer?.roleId;
    const producerRoleValid = typeof producerRoleId === 'string'
      && producerRoleId.trim() !== ''
      && producerRoleId === producerRoleId.trim();

    // EL13S3C4B3ARX2：eligibility 仅「字段缺省（undefined）」兼容旧签发；显式 null、{}、缺 state、
    // 非字符串 state、数组及其他非对象（含字符串 'INELIGIBLE'）一律不满足资格，拒因与放行同条件判定。
    const eligibility: unknown = selectedReceipt?.eligibility;
    const eligibilityAllowed = eligibility === undefined
      ? true
      : eligibility !== null
        && typeof eligibility === 'object'
        && !Array.isArray(eligibility)
        && Object.prototype.hasOwnProperty.call(eligibility, 'state')
        && typeof (eligibility as { state?: unknown }).state === 'string'
        && (eligibility as { state: string }).state === 'ELIGIBLE';

    const finalReceipt: CollabFinalReceiptView | null = selectedReceipt === null
      ? null
      : {
        receiptId: selectedReceipt.receiptId,
        state: selectedReceipt.state,
        terminalState: selectedReceipt.terminalState,
        revision: selectedReceipt.revision,
        artifactId: selectedReceipt.artifactId,
        sha256: selectedReceipt.artifact.sha256,
        createdAt: selectedReceipt.createdAt,
        roleId: producerRoleValid ? producerRoleId : null,
        trustedSource: selectedReceipt.producer?.trustedSource === undefined || selectedReceipt.producer.trustedSource === 'server'
          ? 'server'
          : 'untrusted',
        revokedReason: selectedReceipt.revokedReason ?? null,
        matchesRevision: receiptMatchesRevision,
      };

    if (selectedReceipt === null) {
      reasons.push('NO_FINAL_RECEIPT');
    } else {
      if (!receiptMatchesRevision) reasons.push('FINAL_RECEIPT_MISMATCH');
      if (selectedReceipt.state !== 'ACTIVE') reasons.push(`FINAL_RECEIPT_${selectedReceipt.state}`);
      if (selectedReceipt.terminalState !== 'COMPLETE') reasons.push(`FINAL_RECEIPT_TERMINAL_${selectedReceipt.terminalState}`);
      if (!eligibilityAllowed) {
        reasons.push('FINAL_RECEIPT_NOT_ELIGIBLE');
      }
      if (finalReceipt?.trustedSource !== 'server') reasons.push('FINAL_RECEIPT_UNTRUSTED_SOURCE');
      if (!producerRoleValid) reasons.push('FINAL_RECEIPT_PRODUCER_MISSING');
    }

    const receiptReleasable = selectedReceipt !== null
      && receiptMatchesRevision
      && selectedReceipt.state === 'ACTIVE'
      && selectedReceipt.terminalState === 'COMPLETE'
      && eligibilityAllowed
      && finalReceipt?.trustedSource === 'server'
      && producerRoleValid;

    const passedChecks = runComplete
      && missingItems.length === 0
      && currentRevision.state === 'ACTIVE'
      && (run.artifactId === undefined || run.artifactId === currentRevision.artifactId)
      && qcApproved
      && receiptReleasable;

    let status: CollabFinalStatus;
    if (revisionRevoked) status = 'REVOKED';
    else if (revisionSuperseded) status = 'SUPERSEDED';
    else if (!runComplete) status = 'DIAGNOSTIC';
    else if (selectedReceipt?.state === 'REVOKED' && receiptMatchesRevision) status = 'REVOKED';
    else if (selectedReceipt?.state === 'SUPERSEDED' && receiptMatchesRevision) status = 'SUPERSEDED';
    else if (passedChecks) status = 'PASSED';
    else if (selectedReceipt === null) status = 'NO_RECEIPT';
    else status = 'NOT_PASSED';

    final = {
      artifactId: currentRevision.artifactId,
      revision: currentRevision.revision,
      sha256: currentRevision.sha256,
      revisionState: currentRevision.state,
      revoked: revisionRevoked || revisionSuperseded,
      revokedReason: currentRevision.revokedReason ?? null,
      finalReceipt,
      receiptStatus,
      receiptMatchesRevision,
      status,
      passed: passedChecks && status === 'PASSED',
      releasable: passedChecks && status === 'PASSED',
      diagnosticOnly: !runComplete
        || selectedReceipt?.terminalState === 'FAILED'
        || selectedReceipt?.terminalState === 'TIMEOUT'
        || selectedReceipt?.terminalState === 'PARTIAL',
      reasons,
    };

    // 学习状态：ACTIVE 必须有可放行的终稿回执，且回执绑定为非空并与可信上下文选中终稿回执精确一致；
    // EL-13 S2：仅同域可信记录参与投影（跨物/缺域剔除，不掩盖同域真记录）；无有效记录但存在记录或
    // 缺可信上下文 → 拒生效且不泄露；终稿撤回/不通过、决策撤回、回执绑定各成维以 + 组合，互不遮盖。
    const exactLearning = scopedLearning
      .filter((record) => record.revision === currentRevision.revision && record.sha256 === currentRevision.sha256)
      .sort(byTimeDesc);
    const latestLearning = exactLearning.at(0) ?? null;
    if (latestLearning === null) {
      if (learningStates.length > 0 && scopedLearning.length === 0) {
        learning = {
          status: 'NOT_PASSED',
          entryId: null,
          revision: currentRevision.revision,
          sha256: currentRevision.sha256,
          receiptId: null,
          at: null,
          rawState: null,
          withheld: true,
          reason: context === undefined ? 'LEARNING_CONTEXT_REQUIRED' : 'LEARNING_SCOPE_MISMATCH',
        };
      } else {
        learning = {
          status: 'NONE',
          entryId: null,
          revision: currentRevision.revision,
          sha256: currentRevision.sha256,
          receiptId: null,
          at: null,
          rawState: null,
          withheld: false,
          reason: null,
        };
      }
    } else {
      // 同一最新时刻（按解析后瞬时比较，跨时区等时视为同刻）：互斥事实或不同绑定不按输入顺序
      // 选胜者，确定性保守降级为 NOT_PASSED + withheld，且不回填任一候选的标识；完全相同的重复不误伤。
      const latestInstant = Date.parse(latestLearning.at);
      const atLatest = exactLearning.filter((record) => Date.parse(record.at) === latestInstant);
      const factKeys = new Set(atLatest.map((record) => JSON.stringify([
        record.entryId, record.state, record.receiptId ?? null, record.decisionId ?? null,
      ])));
      if (factKeys.size > 1) {
        learning = {
          status: 'NOT_PASSED',
          entryId: null,
          revision: currentRevision.revision,
          sha256: currentRevision.sha256,
          receiptId: null,
          at: null,
          rawState: null,
          withheld: true,
          reason: 'LEARNING_CONFLICTING_RECORDS',
        };
        // 冲突已确定性降级，不进入后续单条状态分支。
      } else {
        // 完全相同的重复（同 entryId/state/receiptId/decisionId，仅 at 文本表示不同，如 Z 与 +08:00 等时）：
        // 按 at 原文码元序确定性取代表，不依赖输入顺序。
        const representative = [...atLatest].sort((left, right) =>
          (left.at < right.at ? -1 : left.at > right.at ? 1 : 0))[0] ?? latestLearning;
        const base = {
          entryId: representative.entryId,
          revision: representative.revision,
          sha256: representative.sha256,
          receiptId: representative.receiptId ?? null,
          at: representative.at,
          rawState: representative.state,
        };
        if (latestLearning.state === 'CANDIDATE') {
          learning = { ...base, status: 'CANDIDATE', withheld: false, reason: null };
        } else if (latestLearning.state === 'VALIDATING') {
          learning = { ...base, status: 'VALIDATING', withheld: false, reason: null };
        } else if (latestLearning.state === 'ACTIVE') {
          const boundReceiptId = representative.receiptId;
          const hasBoundReceipt = typeof boundReceiptId === 'string' && boundReceiptId.trim() !== '';
          const receiptLinked = hasBoundReceipt
            && selectedReceipt !== null
            && boundReceiptId === selectedReceipt.receiptId
            && context !== undefined
            && boundReceiptId === context.selectedReceiptId;
          const decisionId = typeof representative.decisionId === 'string' && representative.decisionId.trim() !== ''
            ? representative.decisionId
            : null;
          const decisionRetracted = decisionId !== null && retractedDecisionSet.has(decisionId);
          const activeAllowed = final.passed && receiptLinked && !decisionRetracted;
          if (activeAllowed) {
            learning = { ...base, status: 'ACTIVE', withheld: false, reason: null };
          } else {
            const activeReasons: string[] = [];
            if (decisionRetracted) activeReasons.push('DECISION_RETRACTED');
            if (!final.passed) {
              activeReasons.push(final.status === 'REVOKED'
                ? 'FINAL_REVOKED'
                : final.status === 'SUPERSEDED' ? 'FINAL_SUPERSEDED' : 'FINAL_RECEIPT_REQUIRED');
            } else if (!hasBoundReceipt) {
              activeReasons.push('LEARNING_RECEIPT_REQUIRED');
            } else if (!receiptLinked) {
              activeReasons.push('LEARNING_RECEIPT_MISMATCH');
            }
            learning = {
              ...base,
              status: 'NOT_PASSED',
              withheld: true,
              reason: activeReasons.join('+'),
            };
          }
        } else if (latestLearning.state === 'REVOKED' || latestLearning.state === 'SUPERSEDED') {
          learning = {
            ...base,
            status: 'REVOKED',
            withheld: false,
            reason: latestLearning.state === 'REVOKED' ? 'LEARNING_REVOKED' : 'LEARNING_SUPERSEDED',
          };
        } else {
          learning = { ...base, status: 'REJECTED', withheld: false, reason: null };
        }
      }
    }
  }

  // 学习来源不可用：仅在可见投影（allowed 已通过）上以 NONE 明确标注原因；不采信/不伪造记录，
  // 绝不显示 ACTIVE；与「有源真空」（NONE 且 reason=null）区分。
  const learningSourceUnavailable = input.learningSourceUnavailable === true;
  if (learningSourceUnavailable) {
    learning = {
      status: 'NONE',
      entryId: null,
      revision: currentRevision === null ? null : currentRevision.revision,
      sha256: currentRevision === null ? null : currentRevision.sha256,
      receiptId: null,
      at: null,
      rawState: null,
      withheld: false,
      reason: 'LEARNING_SOURCE_UNAVAILABLE',
    };
  }

  // PARTIAL_DRAFT：未完成或缺项的派生显示态，授权可见但不可放行；无权限时不返回。
  const canViewPartial = permissions.canViewPartialDraft !== false;
  const needsPartialDraft = !runComplete || missingItems.length > 0;
  const partialDraft: CollabPartialDraftView | null = needsPartialDraft && canViewPartial
    ? {
      state: 'PARTIAL_DRAFT',
      derived: true,
      readonly: true,
      releasable: false,
      nonQc: true,
      missingItems,
    }
    : null;

  const chain: CollabChainStage[] = CHAIN_ORDER.map((stage) => {
    switch (stage) {
      case 'opinions':
        return { stage, present: opinions.length > 0, status: `count:${opinions.length}` };
      case 'revision':
        return {
          stage,
          present: currentRevision !== null,
          status: currentRevision === null ? 'MISSING' : `${currentRevision.revision}:${currentRevision.state}`,
        };
      case 'integration':
        return {
          stage,
          present: opinions.length > 0,
          status: `accept:${integration.accepted},reject:${integration.rejected},defer:${integration.deferred}`,
        };
      case 'qc':
        return { stage, present: qc.qcId !== null, status: qc.outcome };
      case 'finalReceipt':
        return {
          stage,
          present: final.finalReceipt !== null,
          status: final.finalReceipt === null ? 'NO_FINAL_RECEIPT' : final.receiptStatus,
        };
      case 'learning':
        return { stage, present: learning.status !== 'NONE', status: learning.status };
    }
  });

  const actions: CollabActionId[] = [];
  if (permissions.canCorrect === true) actions.push('correct');
  if (permissions.canTakeOver === true) actions.push('takeover');
  if (permissions.canRelease === true && final !== null && final.passed && final.releasable) actions.push('release');

  const versionTag = digest({
    run: { runId: run.runId, state: run.state, artifactId: run.artifactId ?? null, missingItems },
    opinions: opinions.map((item) => ({
      opinionId: item.opinionId, roleId: item.roleId, citedRevision: item.citedRevision,
      citedSha256: item.citedSha256, disposition: item.disposition, at: item.at,
    })),
    revisions: sortedRevisions.map((item) => ({
      revision: item.revision, artifactId: item.artifactId, sha256: item.sha256, state: item.state,
    })),
    receipts: [...receipts]
      .sort((left, right) => left.receiptId.localeCompare(right.receiptId))
      .map((item) => ({
        receiptId: item.receiptId, receiptType: item.receiptType, revision: item.revision,
        artifactId: item.artifactId, sha256: item.artifact.sha256, state: item.state,
        terminalState: item.terminalState, createdAt: item.createdAt,
      })),
    qcReports: [...qcReports]
      .sort((left, right) => left.qcId.localeCompare(right.qcId))
      .map((item) => ({ qcId: item.qcId, revision: item.revision, sha256: item.sha256, outcome: item.outcome, at: item.at })),
    // EL-13 S3A：无源保持旧序列化字节（learningStates 空列表 + 缺源标志，不新增键）；
    // 有源仅收有效域学习记录（稳定码元序排序，含 decisionId），并纳入选中回执身份与有效学习结果；
    // 域外记录与无关决策撤回不扰动 versionTag。
    learningStates: learningSourceUnavailable
      ? []
      : scopedLearning
        .map((item) => ({
          entryId: item.entryId, revision: item.revision, sha256: item.sha256, state: item.state,
          at: item.at, receiptId: item.receiptId ?? null, decisionId: item.decisionId ?? null,
        }))
        .sort((left, right) => {
          const leftKey = JSON.stringify(left);
          const rightKey = JSON.stringify(right);
          return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
        }),
    ...(learningSourceUnavailable ? { learningSourceUnavailable: true } : {
      selectedReceiptId: final.finalReceipt?.receiptId ?? null,
      learningResult: {
        status: learning.status,
        entryId: learning.entryId,
        revision: learning.revision,
        sha256: learning.sha256,
        receiptId: learning.receiptId,
        at: learning.at,
        rawState: learning.rawState,
        withheld: learning.withheld,
        reason: learning.reason,
      },
    }),
  });

  return {
    allowed: true,
    runId: run.runId,
    projectedAt,
    versionTag,
    opinions,
    integration,
    chain,
    final,
    qc,
    learning,
    partialDraft,
    actions,
  };
}

/** 编译期确认投影结构兼容 FinalReceiptV1 的只读字段（运行期只读，不做写入）。 */
export type CollabReceiptFromFinal = FinalReceiptV1 extends CollabReceiptRecord ? true : never;
