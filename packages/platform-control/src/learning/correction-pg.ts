/** EL-11 临床纠错 PG 持久账本：内存账本（correction-preview.ts）的等合同生产实现。
 *
 *  真实落库表（pg/migrations/el-11-clinical-corrections.sql）：correction_previews /
 *  clinical_corrections / correction_receipts / correction_audit / correction_target_versions /
 *  correction_decision_outbox。SQL 与事务在 src/pg/store/clinical-corrections.ts，本模块只做
 *  域编排（分层：路由 → 账本 → 存储端口 → PG）。
 *  契约（与内存账本同接口 CorrectionPreviewLedger）：
 *  - 确认单事务：纠错记录 + 唯一幂等回执 + 审计 + 决策证据 outbox 行（显式 PENDING）同提交同回滚；
 *  - decisionEvidenceRef = correction_decision_outbox.message_id（形如 `correx-de:<uuid>`），
 *    是真实可查的 outbo 行引用，禁止伪造 `decision-evidence:*` 成功引用；投递由
 *    correction-outbox.ts 排水泵按 §4.9 完成（本轮跨库投递由后批连接承接）；
 *  - run/项目/工件/版本/操作者绑定持久化在 correction_previews：重启后确认仍按持久绑定拒绝
 *    换 run、换项目与换版（CORRECTION_CONFLICT / CORRECTION_SCOPE_ACCESS_DENIED）；
 *  - 同幂等键同预览同操作者重放返回同一回执（duplicate=true，不新增任何行）；同键不同预览或
 *    不同操作者按 IDEMPOTENCY_KEY_REUSED 拒绝；一预览只能确认一次（preview_id 唯一）；
 *  - correctionId 回执只证明操作发生，效果视图恒标「操作已确认、未证明改善」。 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import {
  evaluateUnclaimedCorrections,
  type CorrectionAttemptRecord,
  type CorrectionIntake,
  type CorrectionIntakeOptions,
  type IntakeAuditRecord,
  type ReopenCorrectionResult,
  type UnclaimedCorrectionInput,
} from './correction-intake.js';
import {
  CORRECTION_EFFECT_LABEL,
  dateOnly,
  normalizeNow,
  requireOperator,
  validateCorrectionPreviewInput,
  type ClinicalCorrectionRecord,
  type ConfirmCorrectionInput,
  type ConfirmCorrectionResult,
  type CorrectionAuditRecord,
  type CorrectionEffectRow,
  type CorrectionPreviewLedger,
  type CorrectionPreviewLedgerOptions,
  type CorrectionPreviewReady,
  type CorrectionReceipt,
  type CorrectionTargetKey,
  type CorrectionTargetVersion,
  type CreateCorrectionPreviewInput,
  type CreateCorrectionPreviewResult,
  type RedactedValueType,
} from './correction-preview.js';

/** correction_previews 行：预览锁定的 run/项目/工件/版本绑定（脱敏后只有类型，无原值）。 */
export interface CorrectionPreviewStoredRow {
  previewId: string;
  runId: string;
  projectId: string;
  planVersion: string;
  edcVersion: string;
  visitId: string;
  formId: string;
  fieldName: string;
  condition: string;
  beforeType: RedactedValueType;
  afterType: RedactedValueType;
  reasonCode: string;
  artifactId: string;
  artifactSha256: string;
  targetRevision: number;
  evidenceDigest: string;
  operatorRef: string;
  state: 'PREVIEW';
  createdAt: string;
}

/** 纠错审计追加输入：脱敏白名单字段，日期截断到日；action 含 SLA/重开域动作。 */
export interface CorrectionAuditAppendInput {
  action: CorrectionAuditRecord['action'] | 'correction.unclaimed.reminder' | 'correction.unclaimed.escalated' | 'correction.reopened';
  projectId: string;
  operatorRef: string;
  auditDate: string;
  createdAt: string;
  previewId?: string;
  correctionId?: string;
  receiptId?: string;
  edcVersion?: string;
  visitId?: string;
  formId?: string;
  fieldName?: string;
  beforeDisplay?: string;
  afterDisplay?: string;
  reasonCode?: string;
  artifactSha256?: string;
  targetRevision?: number;
  /** 结构化白名单摘要（operator/reason/attempt），不收自由原文。 */
  detail?: Record<string, unknown>;
}

/** 确认原子写输入：存储层锁定读出预览行后，在同事务内生成 correctionId/receiptId/outbox 行并写
 *  clinical_corrections + correction_receipts + correction_audit + correction_decision_outbox。 */
export interface CorrectionConfirmPgInput {
  previewId: string;
  idempotencyKey: string;
  operatorRef: string;
  confirmedAt: string;
  auditDate: string;
}

/** 确认原子写结局：CONFIRMED 携带真实落库行；DUPLICATE 为同键同预览同操作者的既有回执重放。 */
export type CorrectionConfirmPgOutcome =
  | { kind: 'CONFIRMED'; correction: ClinicalCorrectionRecord; receipt: CorrectionReceipt }
  | { kind: 'DUPLICATE'; receipt: CorrectionReceipt };

/** 决策证据 outbox 行（投递状态机 PENDING →（认领，铸一次性 claim_token）CLAIMED → DELIVERED / DEAD）。
 *  claimToken：每次认领新铸，旧租约（含同 owner 续租前）的 ack/retry 一律迟到拒绝。 */
export interface CorrectionDecisionOutboxMessage {
  messageId: string;
  correctionId: string;
  receiptId: string;
  idempotencyKey: string;
  state: 'PENDING' | 'CLAIMED' | 'DELIVERED' | 'DEAD';
  attempts: number;
  nextAttemptAt: string | null;
  payload: unknown;
  claimedBy: string | null;
  claimToken: string | null;
  claimExpiresAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
}

/** PG 纠错存储端口：PgPlatformStore 按结构实现（见 src/pg/store/clinical-corrections.ts）；
 *  测试可对 PgConnection 直组同合同替身。含账本与认领/SLA/重开持久化（CR04）。 */
export interface ClinicalCorrectionPgStorePort {
  transaction<T>(action: () => T): T;
  clinicalCorrectionPreviewInsert(row: CorrectionPreviewStoredRow): void;
  clinicalCorrectionPreviewGet(previewId: string): CorrectionPreviewStoredRow | undefined;
  clinicalCorrectionTargetVersionGet(key: CorrectionTargetKey): CorrectionTargetVersion | undefined;
  clinicalCorrectionTargetVersionSet(key: CorrectionTargetKey, version: CorrectionTargetVersion, at: string): void;
  clinicalCorrectionTargetVersionEnsure(key: CorrectionTargetKey, version: CorrectionTargetVersion, at: string): void;
  clinicalCorrectionConfirmAtomic(input: CorrectionConfirmPgInput): CorrectionConfirmPgOutcome;
  clinicalCorrectionGet(correctionId: string): ClinicalCorrectionRecord | undefined;
  clinicalCorrectionList(): readonly ClinicalCorrectionRecord[];
  clinicalCorrectionReceiptGet(receiptId: string): CorrectionReceipt | undefined;
  clinicalCorrectionReceiptGetByIdempotencyKey(idempotencyKey: string): CorrectionReceipt | undefined;
  clinicalCorrectionReceiptList(): readonly CorrectionReceipt[];
  clinicalCorrectionEffectView(): readonly CorrectionEffectRow[];
  clinicalCorrectionAuditAppend(row: CorrectionAuditAppendInput): void;
  clinicalCorrectionAuditList(): readonly CorrectionAuditRecord[];
  /** CR04：认领/SLA/重开持久化（correction_claims + correction_audit）。 */
  clinicalCorrectionClaimEnsure(correctionId: string, projectId: string, createdAt: string): void;
  clinicalCorrectionUnclaimedView(): readonly PgUnclaimedCorrection[];
  clinicalCorrectionClaimReopen(input: { correctionId: string; operatorRef: string; reason: string; reopenedAt: string }): { attempt: number; previousAttempt: number };
  clinicalCorrectionAttemptsOf(correctionId: string): readonly PgAttemptRecord[];
  clinicalCorrectionIntakeAuditList(): readonly PgIntakeAuditRecord[];
  /** E5/CR07：SLA 提醒/升级原子去重占位——同 AC 键 (correctionId, action, auditDate, attempt,
   *  rule) 由 correction_sla_alerts 主键库端原子唯一，并发评估只有一个事务实插成功。必须在
   *  transaction 内调用：占位与审计写同一事务，审计失败整体回滚、不留孤儿占位也不静默丢告警。
   *  返回 true=实插（赢家，调用方随后写审计并计入返回），false=键已存在（输家，跳过不重写）。 */
  clinicalCorrectionSlaAlertInsertAtomic(input: CorrectionSlaAlertDedupeInput): boolean;
}

/** SLA 原子去重占位输入（correction_sla_alerts 行）。attempt/rule 为归一化文本：缺省空串，
 *  与迁移回填 COALESCE(detail->>'attempt','')、应用侧 String(attempt ?? '')/(rule ?? '')
 *  逐字一致；audit_date 为 UTC 日（dateOnly(now) 截断），库端只校验格式。 */
export interface CorrectionSlaAlertDedupeInput {
  correctionId: string;
  action: 'correction.unclaimed.reminder' | 'correction.unclaimed.escalated';
  auditDate: string;
  attempt: string;
  rule: string;
  createdAt: string;
}

/** 未认领 SLA 视图行（纠错 LEFT JOIN 最新认领尝试）。 */
export interface PgUnclaimedCorrection {
  correctionId: string;
  projectId: string;
  createdAt: string;
  claimedBy: string | null;
  claimState: string | null;
  reasonCode: string | null;
  state: string;
  attemptNo: number | null;
}

/** 历次认领尝试行（correction_claims 回放）。 */
export interface PgAttemptRecord {
  correctionId: string;
  attempt: number;
  kind: 'ORIGINAL' | 'REOPENED';
  openedAt: string;
  openedBy?: string;
  reason?: string;
  previousAttempt?: number;
}

/** 认领/SLA/重开审计回放行（correction_audit 白名单字段）。 */
export interface PgIntakeAuditRecord {
  action: 'correction.unclaimed.reminder' | 'correction.unclaimed.escalated' | 'correction.reopened';
  correctionId: string;
  projectId?: string;
  operator?: string;
  reason?: string;
  attempt?: number;
  /** SLA 规则标识（阈值对）：同 attempt 同规则同周期去重依据。 */
  rule?: string;
  date: string;
  autoAction: 'NONE';
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

function requireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TOKEN.test(value)) throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  return value;
}

function redactedOfType(type: RedactedValueType): { type: RedactedValueType; display: 'REDACTED' } {
  return { type, display: 'REDACTED' };
}

function previewOfRow(row: CorrectionPreviewStoredRow): CorrectionPreviewReady {
  return {
    status: 'READY',
    previewId: row.previewId,
    state: 'PREVIEW',
    projectId: row.projectId,
    planVersion: row.planVersion,
    edcVersion: row.edcVersion,
    visitId: row.visitId,
    formId: row.formId,
    fieldName: row.fieldName,
    condition: row.condition,
    before: redactedOfType(row.beforeType),
    after: redactedOfType(row.afterType),
    reasonCode: row.reasonCode as CorrectionPreviewReady['reasonCode'],
    artifactId: row.artifactId,
    artifactSha256: row.artifactSha256,
    targetRevision: row.targetRevision,
    evidenceDigest: row.evidenceDigest,
    operator: row.operatorRef,
    createdAt: row.createdAt,
  };
}

/** 创建 PG 持久纠错账本。store 为 PG 存储端口（生产由 PgPlatformStore 提供）。 */
export function createCorrectionPgLedger(
  store: ClinicalCorrectionPgStorePort,
  options: CorrectionPreviewLedgerOptions = {},
): CorrectionPreviewLedger {
  const enabled = options.enabled ?? (() => true);

  const createCorrectionPreview = (input: CreateCorrectionPreviewInput): CreateCorrectionPreviewResult => {
    if (!enabled()) throw new PlatformError('CLINICAL_CORRECTION_DISABLED');
    const normalized = validateCorrectionPreviewInput(input);
    if (!normalized.ok) return normalized.pending;
    const value = normalized.value;
    const now = normalizeNow(input.now);
    const previewId = `corr-preview-${randomUUID()}`;
    const row: CorrectionPreviewStoredRow = {
      previewId,
      runId: value.runId ?? '',
      projectId: value.projectId,
      planVersion: value.planVersion,
      edcVersion: value.edcVersion,
      visitId: value.visitId,
      formId: value.formId,
      fieldName: value.fieldName,
      condition: value.condition,
      beforeType: value.before.type,
      afterType: value.after.type,
      reasonCode: value.reasonCode,
      artifactId: value.artifact.artifactId,
      artifactSha256: value.artifact.sha256,
      targetRevision: value.artifact.revision,
      evidenceDigest: value.evidenceDigest,
      operatorRef: value.operator.actorId,
      state: 'PREVIEW',
      createdAt: now.toISOString(),
    };
    // 预览留痕与审计同事务；缺 run 绑定（空串）拒绝——run/项目/工件/版本绑定必须齐备。
    // 预览即锁定目标业务版本（仅缺才写，不覆盖既有登记），确认时据此核对换版。
    if (row.runId === '') throw new PlatformError('CORRECTION_BINDING_REQUIRED', 'runId required');
    store.transaction(() => {
      store.clinicalCorrectionPreviewInsert(row);
      store.clinicalCorrectionTargetVersionEnsure({
        projectId: row.projectId,
        planVersion: row.planVersion,
        edcVersion: row.edcVersion,
        visitId: row.visitId,
        formId: row.formId,
        fieldName: row.fieldName,
        artifactId: row.artifactId,
      }, { revision: row.targetRevision, artifactSha256: row.artifactSha256 }, row.createdAt);
      store.clinicalCorrectionAuditAppend({
        action: 'correction.previewed',
        projectId: row.projectId,
        operatorRef: row.operatorRef,
        auditDate: dateOnly(now),
        createdAt: row.createdAt,
        previewId: row.previewId,
        edcVersion: row.edcVersion,
        visitId: row.visitId,
        formId: row.formId,
        fieldName: row.fieldName,
        beforeDisplay: `${row.beforeType}:REDACTED`,
        afterDisplay: `${row.afterType}:REDACTED`,
        reasonCode: row.reasonCode,
        artifactSha256: row.artifactSha256,
        targetRevision: row.targetRevision,
      });
    });
    return previewOfRow(row);
  };

  const confirmCorrection = (input: ConfirmCorrectionInput): ConfirmCorrectionResult => {
    if (!enabled()) throw new PlatformError('CLINICAL_CORRECTION_DISABLED');
    const previewId = requireToken(input.previewId, 'previewId');
    const idempotencyKey = requireToken(input.idempotencyKey, 'idempotencyKey');
    const stored = store.clinicalCorrectionPreviewGet(previewId);
    if (stored === undefined) throw new PlatformError('CORRECTION_PREVIEW_NOT_FOUND');
    const operator = requireOperator(input.operator, stored.projectId);
    const now = normalizeNow(input.now);
    const confirmedAt = now.toISOString();
    const outcome = store.transaction(() => store.clinicalCorrectionConfirmAtomic({
      previewId,
      idempotencyKey,
      operatorRef: operator.actorId,
      confirmedAt,
      auditDate: dateOnly(now),
    }));
    const receipt = outcome.receipt;
    const result: ConfirmCorrectionResult = {
      previewId: receipt.previewId,
      correctionId: receipt.correctionId,
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      state: 'CORRECTED',
      effect: 'NOT_PROVEN',
      effectLabel: CORRECTION_EFFECT_LABEL,
      decisionEvidenceRef: receipt.decisionEvidenceRef,
      operator: receipt.operator,
      createdAt: receipt.createdAt,
      duplicate: outcome.kind === 'DUPLICATE',
      receipt,
    };
    return result;
  };

  return {
    createCorrectionPreview,
    confirmCorrection,
    getPreview(previewId) {
      const row = store.clinicalCorrectionPreviewGet(previewId);
      return row === undefined ? undefined : previewOfRow(row);
    },
    getCorrection(correctionId) {
      return store.clinicalCorrectionGet(correctionId);
    },
    getReceipt(receiptId) {
      return store.clinicalCorrectionReceiptGet(receiptId);
    },
    listCorrections() {
      return store.clinicalCorrectionList();
    },
    listReceipts() {
      return store.clinicalCorrectionReceiptList();
    },
    effectView() {
      return store.clinicalCorrectionEffectView();
    },
    auditRecords() {
      return store.clinicalCorrectionAuditList();
    },
    setTargetVersion(key, version) {
      store.clinicalCorrectionTargetVersionSet(key, version, new Date().toISOString());
    },
    previewRunId(previewId) {
      const row = store.clinicalCorrectionPreviewGet(previewId);
      return row === undefined || row.runId === '' ? undefined : row.runId;
    },
  };
}

const INTAKE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const INTAKE_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

function intakeRequireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !INTAKE_TOKEN.test(value)) throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  return value;
}

function intakeRequireReason(value: unknown): string {
  if (typeof value !== 'string') throw new PlatformError('CORRECTION_INPUT_INVALID', 'reason');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500 || INTAKE_CONTROL_CHARS.test(trimmed)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', 'reason');
  }
  return trimmed;
}

/** 创建 PG 持久未认领纠错台账（CR04）：claims/SLA/重开全部落 correction_claims 与
 *  correction_audit，重启可恢复；SLA 计算与内存台账共用 evaluateUnclaimedCorrections 口径；
 *  服务器真值来自 clinicalCorrectionUnclaimedView（纠错 LEFT JOIN 最新认领尝试）。
 *  系统绝不自动 NO_REUSABLE/删除/激活：评估只产提醒/升级/积压，处置只能人工带理由重开。 */
export function createCorrectionPgIntake(store: ClinicalCorrectionPgStorePort, options: CorrectionIntakeOptions = {}): CorrectionIntake {
  const enabled = options.enabled ?? (() => true);

  const correctionsView = (): readonly UnclaimedCorrectionInput[] =>
    store.clinicalCorrectionUnclaimedView().map((row) => ({
      correctionId: row.correctionId,
      projectId: row.projectId,
      createdAt: row.createdAt,
      ...(row.claimedBy !== null ? { claimedBy: row.claimedBy } : {}),
      ...(row.claimState !== null ? { claimState: row.claimState } : {}),
      ...(row.reasonCode !== null ? { reasonCode: row.reasonCode } : {}),
      state: row.state,
      ...(row.attemptNo !== null ? { attempt: row.attemptNo } : {}),
    }));

  // E5/CR07：单事务内逐条原子占位 SLA 去重账本（correction_sla_alerts），赢家才写
  // correction_audit 并计入返回——并发双评估只实插一次，冲突只返回实际新增；占位与审计
  // 同事务，审计失败整体回滚，不留孤儿占位也不静默丢告警。
  const persistEntries = (entries: readonly IntakeAuditRecord[], at: string): readonly IntakeAuditRecord[] => {
    if (entries.length === 0) return [];
    return store.transaction(() => {
      const fresh: IntakeAuditRecord[] = [];
      for (const entry of entries) {
        if (entry.action !== 'correction.unclaimed.reminder' && entry.action !== 'correction.unclaimed.escalated') {
          throw new PlatformError('CORRECTION_INPUT_INVALID', `sla audit action:${entry.action}`);
        }
        const won = store.clinicalCorrectionSlaAlertInsertAtomic({
          correctionId: entry.correctionId,
          action: entry.action,
          auditDate: entry.date,
          attempt: entry.attempt === undefined ? '' : String(entry.attempt),
          rule: entry.rule ?? '',
          createdAt: at,
        });
        if (!won) continue;
        store.clinicalCorrectionAuditAppend({
          action: entry.action,
          projectId: entry.projectId ?? '',
          operatorRef: 'service:platform-control',
          auditDate: entry.date,
          createdAt: at,
          correctionId: entry.correctionId,
          detail: {
            kind: entry.action === 'correction.unclaimed.escalated' ? 'ESCALATION' : 'REMINDER',
            ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
            ...(entry.rule !== undefined ? { rule: entry.rule } : {}),
          },
        });
        fresh.push(entry);
      }
      return fresh;
    });
  };

  const attemptsOfRecords = (correctionId: string): readonly CorrectionAttemptRecord[] =>
    store.clinicalCorrectionAttemptsOf(correctionId).map((row) => ({
      correctionId: row.correctionId,
      attempt: row.attempt,
      kind: row.kind,
      openedAt: row.openedAt,
      ...(row.openedBy !== undefined ? { openedBy: row.openedBy } : {}),
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
      ...(row.previousAttempt !== undefined ? { previousAttempt: row.previousAttempt } : {}),
    }));

  return {
    evaluateUnclaimed(input) {
      // r4 按项目最小范围：入参为 route 授权后按项目过滤的本视图行（无入参时回退全量视图）。
      // E5/CR07：同 attempt 同规则同周期（audit_date）不重写改为库端原子保证——去重键
      // (correctionId, action, date, attempt, rule) 由 correction_sla_alerts 主键唯一，
      // 并发双评估只有一个赢家写审计；evaluation.audit 只回实际新增（冲突跳过），
      // 路由一般审计随之不重复；存量重复审计行只保留不删。
      const source: readonly UnclaimedCorrectionInput[] = Array.isArray(input.corrections) ? input.corrections : correctionsView();
      const now = intakeNormalizeNowDate(input.now);
      const evaluation = evaluateUnclaimedCorrections({ corrections: source, slaConfig: input.slaConfig, now, enabled: enabled() });
      const fresh = persistEntries(evaluation.audit, now.toISOString());
      return { ...evaluation, audit: Object.freeze([...fresh]) };
    },

    reopenCorrection(input) {
      if (!enabled()) throw new PlatformError('CLINICAL_CORRECTION_DISABLED');
      const correctionId = intakeRequireToken(input.correctionId, 'correctionId');
      const record = store.clinicalCorrectionGet(correctionId);
      if (record === undefined) throw new PlatformError('CORRECTION_INPUT_INVALID', 'correction not found');
      const operator = requireOperator(input.operator, record.projectId);
      const reason = intakeRequireReason(input.reason);
      const now = intakeNormalizeNowDate(input.now);
      const reopenedAt = now.toISOString();
      const attempt = store.transaction(() => {
        const moved = store.clinicalCorrectionClaimReopen({
          correctionId, operatorRef: operator.actorId, reason, reopenedAt,
        });
        store.clinicalCorrectionAuditAppend({
          action: 'correction.reopened',
          projectId: record.projectId,
          operatorRef: operator.actorId,
          auditDate: dateOnly(now),
          createdAt: reopenedAt,
          correctionId,
          detail: { operator: operator.actorId, reason, attempt: moved.attempt, previousAttempt: moved.previousAttempt },
        });
        return moved;
      });
      const attempts = attemptsOfRecords(correctionId);
      const auditRecord: IntakeAuditRecord = Object.freeze({
        action: 'correction.reopened',
        correctionId,
        projectId: record.projectId,
        operator: operator.actorId,
        reason,
        attempt: attempt.attempt,
        date: dateOnly(now),
        autoAction: 'NONE' as const,
      });
      const result: ReopenCorrectionResult = Object.freeze({
        correctionId,
        projectId: record.projectId,
        state: 'REOPENED' as const,
        attempt: attempt.attempt,
        previousAttempt: attempt.previousAttempt,
        operator: operator.actorId,
        reason,
        reopenedAt,
        auditRecord,
        attempts: Object.freeze([...attempts]),
        priorAttempts: Object.freeze(attempts.slice(0, -1)),
        autoAction: 'NONE' as const,
      });
      return result;
    },

    registerCorrections(corrections) {
      if (!Array.isArray(corrections)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'corrections');
      const now = new Date().toISOString();
      store.transaction(() => {
        for (const raw of corrections) {
          if (raw === null || typeof raw !== 'object') throw new PlatformError('CORRECTION_INPUT_INVALID', 'correction');
          const correctionId = intakeRequireToken(raw.correctionId, 'correctionId');
          const projectId = intakeRequireToken(raw.projectId, 'projectId');
          if (Number.isNaN(new Date(raw.createdAt).getTime())) {
            throw new PlatformError('CORRECTION_INPUT_INVALID', 'createdAt');
          }
          store.clinicalCorrectionClaimEnsure(correctionId, projectId, now);
        }
      });
    },

    attemptsOf(correctionId) {
      return attemptsOfRecords(correctionId);
    },
    auditRecords() {
      return store.clinicalCorrectionIntakeAuditList().map((row) => Object.freeze({
        action: row.action,
        correctionId: row.correctionId,
        ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
        ...(row.operator !== undefined ? { operator: row.operator } : {}),
        ...(row.reason !== undefined ? { reason: row.reason } : {}),
        ...(row.attempt !== undefined ? { attempt: row.attempt } : {}),
        date: row.date,
        autoAction: row.autoAction,
      }));
    },
    unclaimedView() {
      return correctionsView();
    },
  };
}

function intakeNormalizeNowDate(now: Date | string | number | undefined): Date {
  const date = now === undefined ? new Date() : now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new PlatformError('CORRECTION_INPUT_INVALID', 'now');
  return date;
}
