/** EL-11 临床纠错预览、确认回执与脱敏审计（内存实现）。
 *
 *  对应 PG 表见 pg/migrations/el-11-clinical-corrections.sql：
 *  clinical_corrections / correction_receipts / correction_audit。
 *  - 只有具备权限的操作者显式发起并确认才落一条纠错记录；模型/插件身份、跨项目目标、无权限一律拒绝；
 *  - 预览锁定目标业务版本与证据摘要，确认时版本变化按 CORRECTION_CONFLICT 拒绝并要求重新预览；
 *  - 同一幂等键重放返回同一回执不新增；状态 CORRECTED 只由确认动作写入；
 *  - correctionId 只证明操作发生，效果视图恒标「操作已确认、未证明改善」；
 *  - 所有留痕脱敏：只保留类型或 REDACTED、日期截断到日，不写受试者/中心/研究者、自由文本原文、
 *    会话 ID/token/密钥与机器绝对路径；开关 CLINICAL_CORRECTION_V1 默认关。 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';

/** 开关名；默认关，关闭时停止新预览/确认写入。 */
export const CLINICAL_CORRECTION_FLAG = 'CLINICAL_CORRECTION_V1';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律视为关闭。 */
export function clinicalCorrectionV1Enabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env[CLINICAL_CORRECTION_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/** 受控原因码（与知识域临床纠正原因码同口径）。 */
export const CORRECTION_REASON_CODES = ['PROTOCOL', 'METADATA', 'MEDICAL_REVIEW', 'QC', 'EXCEPTION'] as const;
export type CorrectionReasonCode = (typeof CORRECTION_REASON_CODES)[number];

/** 脱敏占位；前后值原文永不进入预览、记录或审计。 */
export const REDACTED_VALUE = 'REDACTED';

/** 效果视图固定文案：回执只证明操作发生，不证明改善。 */
export const CORRECTION_EFFECT_LABEL = '操作已确认、未证明改善';

export const PENDING_VERIFICATION = 'PENDING_VERIFICATION';

export type RedactedValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'null'
  | 'undefined'
  | 'array'
  | 'object';

/** 脱敏后的前后值：只记录类型与固定占位。 */
export interface RedactedCorrectionValue {
  type: RedactedValueType;
  display: typeof REDACTED_VALUE;
}

/** 操作者身份：只接受服务端授权的操作者；模型/插件身份一律拒绝。 */
export interface CorrectionOperator {
  kind: 'operator' | 'model' | 'plugin' | string;
  /** 不可逆用户引用，不得是姓名/会话 ID/token。 */
  actorId: string;
  /** 服务端授权的项目范围，必须与目标项目一致。 */
  projectId?: string;
  /** 服务端授权结果。 */
  authorized?: boolean;
  orgId?: string;
  regionId?: string;
}

export interface CorrectionArtifactRef {
  /** 工件标识（不含路径）。 */
  artifactId: string;
  sha256: string;
  /** 目标业务版本 revision。 */
  revision: number;
}

export interface CorrectionTargetInput {
  projectId: string;
  /** 方案版本。 */
  planVersion: string;
  /** EDC 版本。 */
  edcVersion: string;
  visitId: string;
  formId: string;
  fieldName: string;
  /** 适用条件（规则表达式或描述，不含受试者身份）。 */
  condition: string;
  /** 候选工件清单；多于一项时须显式指定唯一命中，否则 PENDING_VERIFICATION。 */
  artifacts?: readonly CorrectionArtifactRef[];
  /** 单工件快捷写法（artifacts 缺省时使用）。 */
  artifactId?: string;
  sha256?: string;
  revision?: number;
  /** 多工件时的显式选择器；不得按文件顺序/名称猜测。 */
  selectedArtifactId?: string;
  selectedArtifactSha256?: string;
}

export interface CorrectionChangeInput {
  /** 修改前原值：只读取类型，原文不落盘。 */
  before: unknown;
  /** 修改后原值：只读取类型，原文不落盘。 */
  after: unknown;
}

export interface CreateCorrectionPreviewInput {
  operator: CorrectionOperator;
  target: CorrectionTargetInput;
  change: CorrectionChangeInput;
  reasonCode: CorrectionReasonCode | string;
  evidenceDigest: string;
  /** 服务器解析的 run 绑定：预览与 run/项目/工件锁定，确认时换 run 一律拒绝。 */
  runId?: string;
  now?: Date | string | number;
}

/** 预览输入经封闭校验后的规范化产物：内存账本与 PG 账本共用同一校验口径。 */
export interface NormalizedCorrectionPreview {
  projectId: string;
  operator: { actorId: string; projectId: string };
  planVersion: string;
  edcVersion: string;
  visitId: string;
  formId: string;
  fieldName: string;
  condition: string;
  before: RedactedCorrectionValue;
  after: RedactedCorrectionValue;
  reasonCode: CorrectionReasonCode;
  evidenceDigest: string;
  artifact: CorrectionArtifactRef;
  runId?: string;
}

export interface CorrectionPreviewReady {
  status: 'READY';
  previewId: string;
  state: 'PREVIEW';
  projectId: string;
  planVersion: string;
  edcVersion: string;
  visitId: string;
  formId: string;
  fieldName: string;
  condition: string;
  before: RedactedCorrectionValue;
  after: RedactedCorrectionValue;
  reasonCode: CorrectionReasonCode;
  artifactId: string;
  artifactSha256: string;
  targetRevision: number;
  evidenceDigest: string;
  operator: string;
  createdAt: string;
}

export interface CorrectionPreviewPending {
  status: typeof PENDING_VERIFICATION;
  code: typeof PENDING_VERIFICATION;
  reason: 'MULTIPLE_ARTIFACTS_UNRESOLVED';
  candidateCount: number;
  /** 候选工件标识清单（不含路径/文件名），仅用于人工核实。 */
  candidates: readonly string[];
}

export type CreateCorrectionPreviewResult = CorrectionPreviewReady | CorrectionPreviewPending;

export interface ConfirmCorrectionInput {
  previewId: string;
  operator: CorrectionOperator;
  idempotencyKey: string;
  now?: Date | string | number;
}

/** 审计留痕：脱敏白名单，字段固定；不含原文、路径、会话/token/密钥。 */
export interface CorrectionAuditRecord {
  action: 'correction.previewed' | 'correction.confirmed';
  project: string;
  edc: string;
  visit: string;
  form: string;
  field: string;
  /** 形如 string:REDACTED（类型或 REDACTED）。 */
  before: string;
  after: string;
  reasonCode: CorrectionReasonCode;
  artifactSha256: string;
  operator: string;
  targetRevision: number;
  /** 截断到日（YYYY-MM-DD）。 */
  date: string;
  previewId: string;
  correctionId?: string;
  receiptId?: string;
}

/** 已确认的纠错记录：状态 CORRECTED 只由确认动作写入。 */
export interface ClinicalCorrectionRecord {
  correctionId: string;
  previewId: string;
  state: 'CORRECTED';
  effect: 'NOT_PROVEN';
  effectLabel: typeof CORRECTION_EFFECT_LABEL;
  projectId: string;
  planVersion: string;
  edcVersion: string;
  visitId: string;
  formId: string;
  fieldName: string;
  condition: string;
  before: RedactedCorrectionValue;
  after: RedactedCorrectionValue;
  reasonCode: CorrectionReasonCode;
  artifactId: string;
  artifactSha256: string;
  targetRevision: number;
  evidenceDigest: string;
  /** DecisionEvidence 引用（确认时生成或由注入回调返回）。 */
  decisionEvidenceRef: string;
  operator: string;
  confirmedAt: string;
  createdAt: string;
}

export interface CorrectionReceipt {
  receiptId: string;
  correctionId: string;
  previewId: string;
  idempotencyKey: string;
  decisionEvidenceRef: string;
  state: 'CORRECTED';
  effect: 'NOT_PROVEN';
  effectLabel: typeof CORRECTION_EFFECT_LABEL;
  operator: string;
  createdAt: string;
}

export interface ConfirmCorrectionResult {
  previewId: string;
  correctionId: string;
  receiptId: string;
  idempotencyKey: string;
  state: 'CORRECTED';
  effect: 'NOT_PROVEN';
  effectLabel: typeof CORRECTION_EFFECT_LABEL;
  decisionEvidenceRef: string;
  operator: string;
  createdAt: string;
  /** 同幂等键重放为 true，且不新增记录。 */
  duplicate: boolean;
  receipt: CorrectionReceipt;
}

export interface CorrectionEffectRow {
  correctionId: string;
  projectId: string;
  state: 'CORRECTED';
  effect: 'NOT_PROVEN';
  effectNotProven: true;
  effectLabel: typeof CORRECTION_EFFECT_LABEL;
  decisionEvidenceRef: string;
  receiptId: string;
  /** correctionId 只证明操作发生。 */
  provesOperationOnly: true;
}

export interface CorrectionTargetKey {
  projectId: string;
  planVersion: string;
  edcVersion: string;
  visitId: string;
  formId: string;
  fieldName: string;
  artifactId: string;
}

export interface CorrectionTargetVersion {
  revision: number;
  artifactSha256: string;
}

export interface CorrectionPreviewLedgerOptions {
  /** 缺省读取 CLINICAL_CORRECTION_V1；测试可显式注入。 */
  enabled?: () => boolean;
  /** 目标业务版本解析器；缺省使用内存登记表（预览时锁定，updateTargetVersion 模拟业务新版本）。 */
  resolveTargetVersion?: (key: CorrectionTargetKey) => CorrectionTargetVersion | undefined;
  /** DecisionEvidence 写入回调；缺省生成 decision-evidence:<correctionId> 引用。 */
  recordDecisionEvidence?: (input: {
    correctionId: string;
    previewId: string;
    projectId: string;
    reasonCode: CorrectionReasonCode;
    artifactSha256: string;
    targetRevision: number;
    evidenceDigest: string;
    operator: string;
  }) => { evidenceId: string } | void;
}

export interface CorrectionPreviewLedger {
  createCorrectionPreview(input: CreateCorrectionPreviewInput): CreateCorrectionPreviewResult;
  confirmCorrection(input: ConfirmCorrectionInput): ConfirmCorrectionResult;
  getPreview(previewId: string): CorrectionPreviewReady | undefined;
  getCorrection(correctionId: string): ClinicalCorrectionRecord | undefined;
  getReceipt(receiptId: string): CorrectionReceipt | undefined;
  listCorrections(): readonly ClinicalCorrectionRecord[];
  listReceipts(): readonly CorrectionReceipt[];
  effectView(): readonly CorrectionEffectRow[];
  auditRecords(): readonly CorrectionAuditRecord[];
  /** 业务提交新版本后登记当前版本；确认时与预览锁定版本不一致按 CORRECTION_CONFLICT 拒绝。 */
  setTargetVersion(key: CorrectionTargetKey, version: CorrectionTargetVersion): void;
  /** 预览时的 run 绑定（未登记返回 undefined）：确认时换 run 一律拒绝。 */
  previewRunId?(previewId: string): string | undefined;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function rejectPathText(value: string): boolean {
  return ABSOLUTE_PATH.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\');
}

function requireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TOKEN.test(value) || rejectPathText(value)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  }
  return value;
}

function requireText(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string') throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > max || CONTROL_CHARS.test(trimmed) || rejectPathText(trimmed)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  }
  return trimmed;
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  return value.toLowerCase();
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  }
  return value;
}

function requireReasonCode(value: unknown): CorrectionReasonCode {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformError('DECISION_EVIDENCE_INVALID', 'reasonCode required');
  }
  if (!(CORRECTION_REASON_CODES as readonly string[]).includes(value)) {
    throw new PlatformError('DECISION_EVIDENCE_INVALID', 'reasonCode unknown');
  }
  return value as CorrectionReasonCode;
}

function requireEvidenceDigest(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformError('DECISION_EVIDENCE_INVALID', 'evidenceDigest required');
  }
  if (!SHA256.test(value)) throw new PlatformError('DECISION_EVIDENCE_INVALID', 'evidenceDigest invalid');
  return value.toLowerCase();
}

export function normalizeNow(now: Date | string | number | undefined): Date {
  if (now === undefined) return new Date();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new PlatformError('CORRECTION_INPUT_INVALID', 'now');
  return date;
}

export function dateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** 预览输入封闭校验：字段、授权操作者、工件解析与多工件歧义（PENDING_VERIFICATION）在此统一；
 *  内存与 PG 账本共用，不得各写一套口径。多工件歧义不是错误：以 ok:false 带回待核实结果。 */
export function validateCorrectionPreviewInput(
  input: unknown,
): { ok: true; value: NormalizedCorrectionPreview } | { ok: false; pending: CorrectionPreviewPending } {
  if (!isPlainObject(input)) throw new PlatformError('CORRECTION_INPUT_INVALID');
  const target = input.target;
  if (!isPlainObject(target)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'target');
  const projectId = requireToken(target.projectId, 'projectId');
  const operator = requireOperator(input.operator, projectId);
  const planVersion = requireToken(target.planVersion, 'planVersion');
  const edcVersion = requireToken(target.edcVersion, 'edcVersion');
  const visitId = requireToken(target.visitId, 'visitId');
  const formId = requireToken(target.formId, 'formId');
  const fieldName = requireToken(target.fieldName, 'fieldName');
  const condition = requireText(target.condition, 'condition');
  const reasonCode = requireReasonCode(input.reasonCode);
  const evidenceDigest = requireEvidenceDigest(input.evidenceDigest);
  const change = input.change;
  if (!isPlainObject(change) || !('before' in change) || !('after' in change)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', 'change');
  }
  const before = redactCorrectionValue(change.before);
  const after = redactCorrectionValue(change.after);
  const artifacts = parseArtifacts(target);
  const selection = selectArtifact(target, artifacts);
  if (selection.pending) return { ok: false, pending: selection.pending };
  const runId = input.runId === undefined ? undefined : requireToken(input.runId, 'runId');
  return {
    ok: true,
    value: {
      projectId,
      operator,
      planVersion,
      edcVersion,
      visitId,
      formId,
      fieldName,
      condition,
      before,
      after,
      reasonCode,
      evidenceDigest,
      artifact: selection.selected!,
      ...(runId !== undefined ? { runId } : {}),
    },
  };
}

/** 脱敏：只保留类型与固定占位，原值永不复制。 */
export function redactCorrectionValue(value: unknown): RedactedCorrectionValue {
  let type: RedactedValueType;
  if (value === null) type = 'null';
  else if (value === undefined) type = 'undefined';
  else if (value instanceof Date) type = 'date';
  else if (Array.isArray(value)) type = 'array';
  else if (typeof value === 'string') type = 'string';
  else if (typeof value === 'number') type = 'number';
  else if (typeof value === 'boolean') type = 'boolean';
  else type = 'object';
  return Object.freeze({ type, display: REDACTED_VALUE });
}

/** 授权操作者校验：模型/插件身份、未授权、跨项目一律拒绝。 */
export function requireOperator(operator: unknown, projectId: string): { actorId: string; projectId: string } {
  if (!isPlainObject(operator)) throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'operator required');
  if (operator.kind !== 'operator') {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'model or plugin identity forbidden');
  }
  if (operator.authorized !== true) throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'operator not authorized');
  if (typeof operator.actorId !== 'string' || !TOKEN.test(operator.actorId) || rejectPathText(operator.actorId)) {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'actorId invalid');
  }
  if (typeof operator.projectId !== 'string' || operator.projectId !== projectId || !TOKEN.test(operator.projectId)) {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'project scope denied');
  }
  return { actorId: operator.actorId, projectId: operator.projectId };
}

function parseArtifacts(target: Record<string, unknown>): CorrectionArtifactRef[] {
  const rawList = target.artifacts;
  if (Array.isArray(rawList)) {
    if (rawList.length === 0) throw new PlatformError('CORRECTION_ARTIFACT_UNRESOLVED');
    return rawList.map((item) => {
      if (!isPlainObject(item)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'artifact');
      return {
        artifactId: requireToken(item.artifactId, 'artifactId'),
        sha256: requireSha256(item.sha256, 'artifact.sha256'),
        revision: requirePositiveInteger(item.revision, 'artifact.revision'),
      };
    });
  }
  if (target.artifacts !== undefined) throw new PlatformError('CORRECTION_INPUT_INVALID', 'artifacts');
  if (target.artifactId !== undefined || target.sha256 !== undefined || target.revision !== undefined) {
    return [{
      artifactId: requireToken(target.artifactId, 'artifactId'),
      sha256: requireSha256(target.sha256, 'sha256'),
      revision: requirePositiveInteger(target.revision, 'revision'),
    }];
  }
  throw new PlatformError('CORRECTION_ARTIFACT_UNRESOLVED');
}

function selectArtifact(
  target: Record<string, unknown>, artifacts: readonly CorrectionArtifactRef[],
): { selected?: CorrectionArtifactRef; pending?: CorrectionPreviewPending } {
  const selectedId = target.selectedArtifactId === undefined
    ? undefined : requireToken(target.selectedArtifactId, 'selectedArtifactId');
  const selectedSha = target.selectedArtifactSha256 === undefined
    ? undefined : requireSha256(target.selectedArtifactSha256, 'selectedArtifactSha256');
  if (artifacts.length === 1) {
    const only = artifacts[0]!;
    if ((selectedId !== undefined && selectedId !== only.artifactId)
        || (selectedSha !== undefined && selectedSha !== only.sha256)) {
      throw new PlatformError('CORRECTION_INPUT_INVALID', 'selectedArtifact');
    }
    return { selected: only };
  }
  if (selectedId === undefined && selectedSha === undefined) {
    return { pending: pendingVerification(artifacts) };
  }
  const matches = artifacts.filter((artifact) =>
    (selectedId === undefined || artifact.artifactId === selectedId)
    && (selectedSha === undefined || artifact.sha256 === selectedSha));
  if (matches.length !== 1) return { pending: pendingVerification(artifacts) };
  return { selected: matches[0] };
}

function pendingVerification(artifacts: readonly CorrectionArtifactRef[]): CorrectionPreviewPending {
  return Object.freeze({
    status: PENDING_VERIFICATION,
    code: PENDING_VERIFICATION,
    reason: 'MULTIPLE_ARTIFACTS_UNRESOLVED',
    candidateCount: artifacts.length,
    candidates: Object.freeze(artifacts.map((artifact) => artifact.artifactId)),
  });
}

function auditRecordOf(
  action: CorrectionAuditRecord['action'],
  preview: CorrectionPreviewReady,
  date: string,
  extra: { correctionId?: string; receiptId?: string } = {},
): CorrectionAuditRecord {
  const beforeType = preview.before.type;
  const afterType = preview.after.type;
  return Object.freeze({
    action,
    project: preview.projectId,
    edc: preview.edcVersion,
    visit: preview.visitId,
    form: preview.formId,
    field: preview.fieldName,
    before: `${beforeType}:${REDACTED_VALUE}`,
    after: `${afterType}:${REDACTED_VALUE}`,
    reasonCode: preview.reasonCode,
    artifactSha256: preview.artifactSha256,
    operator: preview.operator,
    targetRevision: preview.targetRevision,
    date,
    previewId: preview.previewId,
    ...(extra.correctionId !== undefined ? { correctionId: extra.correctionId } : {}),
    ...(extra.receiptId !== undefined ? { receiptId: extra.receiptId } : {}),
  });
}

function targetKeyOf(preview: CorrectionPreviewReady): CorrectionTargetKey {
  return {
    projectId: preview.projectId,
    planVersion: preview.planVersion,
    edcVersion: preview.edcVersion,
    visitId: preview.visitId,
    formId: preview.formId,
    fieldName: preview.fieldName,
    artifactId: preview.artifactId,
  };
}

/** 创建内存纠错账本；默认方法行为与 PG 表一致，不持久化。 */
export function createCorrectionPreviewLedger(options: CorrectionPreviewLedgerOptions = {}): CorrectionPreviewLedger {
  const enabled = options.enabled ?? (() => clinicalCorrectionV1Enabled());
  const previews = new Map<string, CorrectionPreviewReady>();
  const previewKeys = new Map<string, CorrectionTargetKey>();
  const previewRuns = new Map<string, string>();
  const targetVersions = new Map<string, CorrectionTargetVersion>();
  const corrections = new Map<string, ClinicalCorrectionRecord>();
  const previewToCorrection = new Map<string, string>();
  const receipts = new Map<string, CorrectionReceipt>();
  const receiptsByKey = new Map<string, { receipt: CorrectionReceipt; previewId: string; operator: string; result: ConfirmCorrectionResult }>();
  const audit: CorrectionAuditRecord[] = [];

  const targetKeyId = (key: CorrectionTargetKey): string => [
    key.projectId, key.planVersion, key.edcVersion, key.visitId, key.formId, key.fieldName, key.artifactId,
  ].join('|').replace(/[^A-Za-z0-9|._:/-]/g, '_');

  const currentTargetVersion = (key: CorrectionTargetKey): CorrectionTargetVersion | undefined => {
    if (options.resolveTargetVersion) return options.resolveTargetVersion(key);
    return targetVersions.get(targetKeyId(key));
  };

  const ledger: CorrectionPreviewLedger = {
    createCorrectionPreview(input) {
      if (!enabled()) throw new PlatformError('CLINICAL_CORRECTION_DISABLED');
      const normalized = validateCorrectionPreviewInput(input);
      if (!normalized.ok) return normalized.pending;
      const value = normalized.value;
      const now = normalizeNow(input.now);
      const createdAt = now.toISOString();
      const preview: CorrectionPreviewReady = Object.freeze({
        status: 'READY',
        previewId: `corr-preview-${randomUUID()}`,
        state: 'PREVIEW',
        projectId: value.projectId,
        planVersion: value.planVersion,
        edcVersion: value.edcVersion,
        visitId: value.visitId,
        formId: value.formId,
        fieldName: value.fieldName,
        condition: value.condition,
        before: value.before,
        after: value.after,
        reasonCode: value.reasonCode,
        artifactId: value.artifact.artifactId,
        artifactSha256: value.artifact.sha256,
        targetRevision: value.artifact.revision,
        evidenceDigest: value.evidenceDigest,
        operator: value.operator.actorId,
        createdAt,
      });
      const key = targetKeyOf(preview);
      previews.set(preview.previewId, preview);
      previewKeys.set(preview.previewId, key);
      if (input.runId !== undefined) previewRuns.set(preview.previewId, value.runId!);
      if (!targetVersions.has(targetKeyId(key))) {
        targetVersions.set(targetKeyId(key), { revision: value.artifact.revision, artifactSha256: value.artifact.sha256 });
      }
      audit.push(auditRecordOf('correction.previewed', preview, dateOnly(now)));
      return preview;
    },

    confirmCorrection(input) {
      if (!enabled()) throw new PlatformError('CLINICAL_CORRECTION_DISABLED');
      if (!isPlainObject(input)) throw new PlatformError('CORRECTION_INPUT_INVALID');
      const previewId = requireToken(input.previewId, 'previewId');
      const idempotencyKey = requireToken(input.idempotencyKey, 'idempotencyKey');
      const preview = previews.get(previewId);
      if (!preview) throw new PlatformError('CORRECTION_PREVIEW_NOT_FOUND');
      const operator = requireOperator(input.operator, preview.projectId);
      const existing = receiptsByKey.get(idempotencyKey);
      if (existing) {
        if (existing.previewId !== previewId || existing.operator !== operator.actorId) {
          throw new PlatformError('IDEMPOTENCY_KEY_REUSED');
        }
        return { ...existing.result, duplicate: true, receipt: existing.receipt };
      }
      if (previewToCorrection.has(previewId)) {
        throw new PlatformError('CORRECTION_CONFLICT', '预览已确认，如需修改请重新预览');
      }
      const key = previewKeys.get(previewId)!;
      const current = currentTargetVersion(key);
      if (!current || current.revision !== preview.targetRevision || current.artifactSha256 !== preview.artifactSha256) {
        throw new PlatformError('CORRECTION_CONFLICT', '目标版本已变化，请重新预览');
      }
      const now = normalizeNow(input.now);
      const confirmedAt = now.toISOString();
      const correctionId = `corr-${randomUUID()}`;
      const evidenceResult = options.recordDecisionEvidence?.({
        correctionId,
        previewId: preview.previewId,
        projectId: preview.projectId,
        reasonCode: preview.reasonCode,
        artifactSha256: preview.artifactSha256,
        targetRevision: preview.targetRevision,
        evidenceDigest: preview.evidenceDigest,
        operator: operator.actorId,
      });
      const decisionEvidenceRef = evidenceResult?.evidenceId !== undefined
        ? requireToken(evidenceResult.evidenceId, 'decisionEvidenceRef')
        : `decision-evidence:${correctionId}`;
      const receiptId = `corr-receipt-${randomUUID()}`;
      const record: ClinicalCorrectionRecord = Object.freeze({
        correctionId,
        previewId: preview.previewId,
        state: 'CORRECTED',
        effect: 'NOT_PROVEN',
        effectLabel: CORRECTION_EFFECT_LABEL,
        projectId: preview.projectId,
        planVersion: preview.planVersion,
        edcVersion: preview.edcVersion,
        visitId: preview.visitId,
        formId: preview.formId,
        fieldName: preview.fieldName,
        condition: preview.condition,
        before: preview.before,
        after: preview.after,
        reasonCode: preview.reasonCode,
        artifactId: preview.artifactId,
        artifactSha256: preview.artifactSha256,
        targetRevision: preview.targetRevision,
        evidenceDigest: preview.evidenceDigest,
        decisionEvidenceRef,
        operator: operator.actorId,
        confirmedAt,
        createdAt: confirmedAt,
      });
      const receipt: CorrectionReceipt = Object.freeze({
        receiptId,
        correctionId,
        previewId: preview.previewId,
        idempotencyKey,
        decisionEvidenceRef,
        state: 'CORRECTED',
        effect: 'NOT_PROVEN',
        effectLabel: CORRECTION_EFFECT_LABEL,
        operator: operator.actorId,
        createdAt: confirmedAt,
      });
      const result: ConfirmCorrectionResult = Object.freeze({
        previewId: preview.previewId,
        correctionId,
        receiptId,
        idempotencyKey,
        state: 'CORRECTED',
        effect: 'NOT_PROVEN',
        effectLabel: CORRECTION_EFFECT_LABEL,
        decisionEvidenceRef,
        operator: operator.actorId,
        createdAt: confirmedAt,
        duplicate: false,
        receipt,
      });
      corrections.set(correctionId, record);
      previewToCorrection.set(preview.previewId, correctionId);
      receipts.set(receiptId, receipt);
      receiptsByKey.set(idempotencyKey, { receipt, previewId, operator: operator.actorId, result });
      audit.push(auditRecordOf('correction.confirmed', preview, dateOnly(now), { correctionId, receiptId }));
      return result;
    },

    getPreview(previewId) {
      return previews.get(previewId);
    },
    getCorrection(correctionId) {
      return corrections.get(correctionId);
    },
    getReceipt(receiptId) {
      return receipts.get(receiptId);
    },
    listCorrections() {
      return Object.freeze([...corrections.values()]);
    },
    listReceipts() {
      return Object.freeze([...receipts.values()]);
    },
    effectView() {
      return Object.freeze([...corrections.values()].map((record) => {
        const receipt = [...receipts.values()].find((item) => item.correctionId === record.correctionId);
        return Object.freeze({
          correctionId: record.correctionId,
          projectId: record.projectId,
          state: 'CORRECTED' as const,
          effect: 'NOT_PROVEN' as const,
          effectNotProven: true as const,
          effectLabel: CORRECTION_EFFECT_LABEL,
          decisionEvidenceRef: record.decisionEvidenceRef,
          receiptId: receipt?.receiptId ?? '',
          provesOperationOnly: true as const,
        });
      }));
    },
    auditRecords() {
      return Object.freeze([...audit]);
    },
    setTargetVersion(key, version) {
      const revision = requirePositiveInteger(version?.revision, 'revision');
      const artifactSha256 = requireSha256(version?.artifactSha256, 'artifactSha256');
      targetVersions.set(targetKeyId(key), Object.freeze({ revision, artifactSha256 }));
    },
    previewRunId(previewId) {
      return previewRuns.get(previewId);
    },
  };
  return ledger;
}

const defaultLedger = createCorrectionPreviewLedger();

/** 默认账本上的预览入口（遵循 CLINICAL_CORRECTION_V1）。 */
export function createCorrectionPreview(input: CreateCorrectionPreviewInput): CreateCorrectionPreviewResult {
  return defaultLedger.createCorrectionPreview(input);
}

/** 默认账本上的确认入口（遵循 CLINICAL_CORRECTION_V1）。 */
export function confirmCorrection(input: ConfirmCorrectionInput): ConfirmCorrectionResult {
  return defaultLedger.confirmCorrection(input);
}

/** 默认账本效果视图：correctionId 只证明操作发生，不证明改善。 */
export function correctionEffectView(): readonly CorrectionEffectRow[] {
  return defaultLedger.effectView();
}
