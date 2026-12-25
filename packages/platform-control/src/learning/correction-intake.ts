/** EL-11 未认领纠错 SLA、积压清单与有据重开（内存实现，对应 PG 表 correction_claims / correction_audit）。
 *
 *  约束：
 *  - 未认领纠错达到已配 SLA 产生提醒与升级审计记录；未配 SLA（或开关暂停）列入积压清单，不静默丢弃；
 *  - 系统绝不自动执行 NO_REUSABLE、删除或自动激活，所有处置只能由授权人员人工进行；
 *  - 重开必须由授权操作者携带理由发起，产生新审计记录与新尝试，旧记录只增不覆盖；
 *  - 开关 CLINICAL_CORRECTION_V1 默认关：关闭时提醒/升级暂停但积压保留可查，重开写入被拒。 */
import { PlatformError } from '../registry.js';
import {
  clinicalCorrectionV1Enabled,
  type CorrectionOperator,
} from './correction-preview.js';

export const SLA_AUTO_ACTION_NONE = 'NONE' as const;

export interface CorrectionSla {
  reminderAfterHours: number;
  escalationAfterHours: number;
}

export interface SlaConfig {
  default?: CorrectionSla;
  projects?: Readonly<Record<string, CorrectionSla>>;
  reasonCodes?: Readonly<Record<string, CorrectionSla>>;
}

/** 待评估的纠错记录；未认领指尚无认领人或 claimState 非 CLAIMED/RESOLVED。
 *  attempt：当前认领尝试号（r4：SLA 审计按 attempt 关联，重复轮询同 attempt 不重写）。 */
export interface UnclaimedCorrectionInput {
  correctionId: string;
  projectId: string;
  createdAt: string;
  claimedBy?: string | null;
  claimState?: string;
  reasonCode?: string;
  state?: string;
  attempt?: number;
}

export interface SlaReminder {
  correctionId: string;
  projectId: string;
  kind: 'REMINDER';
  unclaimedHours: number;
  sla: CorrectionSla;
  date: string;
  autoAction: typeof SLA_AUTO_ACTION_NONE;
}

export interface SlaEscalation {
  correctionId: string;
  projectId: string;
  kind: 'ESCALATION';
  unclaimedHours: number;
  sla: CorrectionSla;
  date: string;
  autoAction: typeof SLA_AUTO_ACTION_NONE;
}

export interface BacklogEntry {
  correctionId: string;
  projectId: string;
  unclaimedHours: number;
  reason: 'SLA_NOT_CONFIGURED' | 'SLA_PROCESSING_PAUSED';
}

export interface IntakeAuditRecord {
  action: 'correction.unclaimed.reminder' | 'correction.unclaimed.escalated' | 'correction.reopened';
  correctionId: string;
  projectId?: string;
  operator?: string;
  reason?: string;
  attempt?: number;
  /** SLA 规则标识（阈值对 `reminder/escalation` 小时数）：同 attempt 同规则同周期不重写。 */
  rule?: string;
  date: string;
  autoAction: typeof SLA_AUTO_ACTION_NONE;
}

export interface UnclaimedEvaluation {
  reminders: readonly SlaReminder[];
  escalations: readonly SlaEscalation[];
  audit: readonly IntakeAuditRecord[];
  backlog: readonly BacklogEntry[];
  /** 恒为空：系统绝不自动执行 NO_REUSABLE、删除或激活。 */
  autoDispositions: readonly string[];
  autoDispositionCount: 0;
}

export interface CorrectionAttemptRecord {
  correctionId: string;
  attempt: number;
  kind: 'ORIGINAL' | 'REOPENED';
  openedAt: string;
  openedBy?: string;
  reason?: string;
  previousAttempt?: number;
}

export interface ReopenCorrectionInput {
  correctionId: string;
  operator: CorrectionOperator;
  reason: string;
  now?: Date | string | number;
}

export interface ReopenCorrectionResult {
  correctionId: string;
  projectId?: string;
  state: 'REOPENED';
  attempt: number;
  previousAttempt: number;
  operator: string;
  reason: string;
  reopenedAt: string;
  auditRecord: IntakeAuditRecord;
  /** 原始与历次重开尝试，旧记录只读保留。 */
  attempts: readonly CorrectionAttemptRecord[];
  /** 新尝试之前的旧尝试记录。 */
  priorAttempts: readonly CorrectionAttemptRecord[];
  autoAction: typeof SLA_AUTO_ACTION_NONE;
}

export interface CorrectionIntakeOptions {
  /** 缺省读取 CLINICAL_CORRECTION_V1；测试可显式注入。 */
  enabled?: () => boolean;
}

export interface CorrectionIntake {
  evaluateUnclaimed(input: {
    corrections: readonly UnclaimedCorrectionInput[];
    slaConfig?: SlaConfig;
    now?: Date | string | number;
  }): UnclaimedEvaluation;
  reopenCorrection(input: ReopenCorrectionInput): ReopenCorrectionResult;
  registerCorrections(corrections: readonly UnclaimedCorrectionInput[]): void;
  attemptsOf(correctionId: string): readonly CorrectionAttemptRecord[];
  auditRecords(): readonly IntakeAuditRecord[];
  /** 持久台账的服务器真值视图（内存实现无持久视图，可不提供）。 */
  unclaimedView?(): readonly UnclaimedCorrectionInput[];
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
const HOUR_MS = 60 * 60 * 1000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function rejectPathText(value: string): boolean {
  return ABSOLUTE_PATH.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\');
}

function normalizeNow(now: Date | string | number | undefined): Date {
  if (now === undefined) return new Date();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new PlatformError('CORRECTION_INPUT_INVALID', 'now');
  return date;
}

function dateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseTime(value: unknown, field: string): Date {
  if (typeof value !== 'string') throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  return date;
}

function requireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TOKEN.test(value) || rejectPathText(value)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  }
  return value;
}

function parseSla(value: unknown): CorrectionSla | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'sla');
  const reminder = value.reminderAfterHours;
  const escalation = value.escalationAfterHours;
  if (typeof reminder !== 'number' || !Number.isFinite(reminder) || reminder < 0
      || typeof escalation !== 'number' || !Number.isFinite(escalation) || escalation < reminder) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', 'sla');
  }
  return Object.freeze({ reminderAfterHours: reminder, escalationAfterHours: escalation });
}

function resolveSla(config: SlaConfig | undefined, correction: UnclaimedCorrectionInput): CorrectionSla | undefined {
  if (config === undefined) return undefined;
  if (!isPlainObject(config)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'slaConfig');
  const projects = config.projects;
  const reasonCodes = config.reasonCodes;
  if (projects !== undefined && !isPlainObject(projects)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'slaConfig');
  if (reasonCodes !== undefined && !isPlainObject(reasonCodes)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'slaConfig');
  const projectSla = projects?.[correction.projectId];
  if (projectSla !== undefined) return parseSla(projectSla);
  const reasonSla = correction.reasonCode !== undefined ? reasonCodes?.[correction.reasonCode] : undefined;
  if (reasonSla !== undefined) return parseSla(reasonSla);
  return parseSla(config.default);
}

function isClaimed(correction: UnclaimedCorrectionInput): boolean {
  if (typeof correction.claimedBy === 'string' && correction.claimedBy.trim() !== '') return true;
  return correction.claimState === 'CLAIMED' || correction.claimState === 'RESOLVED';
}

function parseCorrection(value: unknown): UnclaimedCorrectionInput {
  if (!isPlainObject(value)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'correction');
  const correctionId = requireToken(value.correctionId, 'correctionId');
  const projectId = requireToken(value.projectId, 'projectId');
  parseTime(value.createdAt, 'createdAt');
  return value as unknown as UnclaimedCorrectionInput;
}

function requireReopenOperator(operator: unknown, expectedProjectId?: string): { actorId: string; projectId: string } {
  if (!isPlainObject(operator)) throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'operator required');
  if (operator.kind !== 'operator') {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'model or plugin identity forbidden');
  }
  if (operator.authorized !== true) throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'operator not authorized');
  if (typeof operator.actorId !== 'string' || !TOKEN.test(operator.actorId) || rejectPathText(operator.actorId)) {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'actorId invalid');
  }
  if (typeof operator.projectId !== 'string' || !TOKEN.test(operator.projectId) || rejectPathText(operator.projectId)) {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'project scope denied');
  }
  if (expectedProjectId !== undefined && operator.projectId !== expectedProjectId) {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'project scope denied');
  }
  return { actorId: operator.actorId, projectId: operator.projectId };
}

function requireReason(value: unknown): string {
  if (typeof value !== 'string') throw new PlatformError('CORRECTION_INPUT_INVALID', 'reason');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500 || CONTROL_CHARS.test(trimmed) || rejectPathText(trimmed)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', 'reason');
  }
  return trimmed;
}

/** 纯 SLA 评估（无台账副作用）：内存与 PG 台账共用同一口径，PG 台账评估后另行持久化审计。
 *  未配 SLA / 开关暂停一律进积压清单（reason 区分），不静默丢弃；系统绝不自动处置。 */
export function evaluateUnclaimedCorrections(input: {
  corrections: readonly UnclaimedCorrectionInput[];
  slaConfig?: SlaConfig;
  now?: Date | string | number;
  enabled: boolean;
}): UnclaimedEvaluation {
  if (!Array.isArray(input.corrections)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'corrections');
  const now = normalizeNow(input.now);
  const date = dateOnly(now);
  const reminders: SlaReminder[] = [];
  const escalations: SlaEscalation[] = [];
  const backlog: BacklogEntry[] = [];
  const audit: IntakeAuditRecord[] = [];
  for (const raw of input.corrections) {
    const correction = parseCorrection(raw);
    if (isClaimed(correction)) continue;
    const created = parseTime(correction.createdAt, 'createdAt');
    const unclaimedHours = Math.max(0, (now.getTime() - created.getTime()) / HOUR_MS);
    if (!input.enabled) {
      backlog.push(Object.freeze({
        correctionId: correction.correctionId,
        projectId: correction.projectId,
        unclaimedHours,
        reason: 'SLA_PROCESSING_PAUSED',
      }));
      continue;
    }
    const sla = resolveSla(input.slaConfig, correction);
    if (!sla) {
      backlog.push(Object.freeze({
        correctionId: correction.correctionId,
        projectId: correction.projectId,
        unclaimedHours,
        reason: 'SLA_NOT_CONFIGURED',
      }));
      continue;
    }
    if (unclaimedHours >= sla.reminderAfterHours) {
      reminders.push(Object.freeze({
        correctionId: correction.correctionId,
        projectId: correction.projectId,
        kind: 'REMINDER',
        unclaimedHours,
        sla,
        date,
        autoAction: SLA_AUTO_ACTION_NONE,
      }));
      audit.push(Object.freeze({
        action: 'correction.unclaimed.reminder',
        correctionId: correction.correctionId,
        projectId: correction.projectId,
        ...(correction.attempt !== undefined ? { attempt: correction.attempt } : {}),
        rule: `${sla.reminderAfterHours}/${sla.escalationAfterHours}`,
        date,
        autoAction: SLA_AUTO_ACTION_NONE,
      }));
    }
    if (unclaimedHours >= sla.escalationAfterHours) {
      escalations.push(Object.freeze({
        correctionId: correction.correctionId,
        projectId: correction.projectId,
        kind: 'ESCALATION',
        unclaimedHours,
        sla,
        date,
        autoAction: SLA_AUTO_ACTION_NONE,
      }));
      audit.push(Object.freeze({
        action: 'correction.unclaimed.escalated',
        correctionId: correction.correctionId,
        projectId: correction.projectId,
        ...(correction.attempt !== undefined ? { attempt: correction.attempt } : {}),
        rule: `${sla.reminderAfterHours}/${sla.escalationAfterHours}`,
        date,
        autoAction: SLA_AUTO_ACTION_NONE,
      }));
    }
  }
  return Object.freeze({
    reminders: Object.freeze(reminders),
    escalations: Object.freeze(escalations),
    audit: Object.freeze(audit),
    backlog: Object.freeze(backlog),
    autoDispositions: Object.freeze([]),
    autoDispositionCount: 0 as const,
  });
}

/** 创建内存未认领纠错台账；对应 PG 表 correction_claims 与 correction_audit。 */
export function createCorrectionIntake(options: CorrectionIntakeOptions = {}): CorrectionIntake {
  const enabled = options.enabled ?? (() => clinicalCorrectionV1Enabled());
  const attempts = new Map<string, CorrectionAttemptRecord[]>();
  const projects = new Map<string, string>();
  const auditLog: IntakeAuditRecord[] = [];
  // 与 PG correction_sla_alerts 主键同口径：(correctionId, action, date, attempt, rule)。
  const seenSlaAuditKeys = new Set<string>();
  const slaAuditKey = (entry: IntakeAuditRecord): string => JSON.stringify([
    entry.correctionId,
    entry.action,
    entry.date,
    entry.attempt === undefined ? '' : String(entry.attempt),
    entry.rule ?? '',
  ]);

  type PreparedOriginal = {
    correctionId: string;
    projectId: string;
    openedAt: string;
  };

  // 整批先校验（含批内与已登记项目冲突），不产生任何写入；同项目重放不改原历史与归属。
  const prepareBatch = (corrections: readonly UnclaimedCorrectionInput[]): PreparedOriginal[] => {
    const prepared: PreparedOriginal[] = [];
    const batchProjects = new Map<string, string>();
    for (const raw of corrections) {
      const correction = parseCorrection(raw);
      const knownProject = projects.get(correction.correctionId) ?? batchProjects.get(correction.correctionId);
      if (knownProject !== undefined) {
        if (knownProject !== correction.projectId) {
          throw new PlatformError('CORRECTION_INPUT_INVALID', 'projectId conflict');
        }
        continue;
      }
      batchProjects.set(correction.correctionId, correction.projectId);
      prepared.push({
        correctionId: correction.correctionId,
        projectId: correction.projectId,
        openedAt: new Date(correction.createdAt).toISOString(),
      });
    }
    return prepared;
  };

  const commitBatch = (prepared: readonly PreparedOriginal[]): void => {
    for (const item of prepared) {
      projects.set(item.correctionId, item.projectId);
      if (attempts.has(item.correctionId)) continue;
      attempts.set(item.correctionId, [{
        correctionId: item.correctionId,
        attempt: 1,
        kind: 'ORIGINAL',
        openedAt: item.openedAt,
      }]);
    }
  };

  const register = (corrections: readonly UnclaimedCorrectionInput[]): void => {
    if (!Array.isArray(corrections)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'corrections');
    commitBatch(prepareBatch(corrections));
  };

  const evaluateUnclaimed: CorrectionIntake['evaluateUnclaimed'] = (input) => {
    if (!isPlainObject(input)) throw new PlatformError('CORRECTION_INPUT_INVALID');
    normalizeNow(input.now);
    const isEnabled = enabled();
    // 仅启用评估在评估成功后提交登记；禁用评估保留积压且无新登记/绑定。
    const prepared = isEnabled && Array.isArray(input.corrections) ? prepareBatch(input.corrections) : [];
    const evaluation = evaluateUnclaimedCorrections({ ...input, enabled: isEnabled });
    commitBatch(prepared);
    const fresh: IntakeAuditRecord[] = [];
    for (const entry of evaluation.audit) {
      const key = slaAuditKey(entry);
      if (seenSlaAuditKeys.has(key)) continue;
      seenSlaAuditKeys.add(key);
      fresh.push(entry);
      auditLog.push(entry);
    }
    return Object.freeze({ ...evaluation, audit: Object.freeze([...fresh]) });
  };

  const reopenCorrection: CorrectionIntake['reopenCorrection'] = (input) => {
    if (!isPlainObject(input)) throw new PlatformError('CORRECTION_INPUT_INVALID');
    if (!enabled()) throw new PlatformError('CLINICAL_CORRECTION_DISABLED');
    const correctionId = requireToken(input.correctionId, 'correctionId');
    const existing = attempts.get(correctionId);
    if (existing === undefined || existing.length === 0) {
      throw new PlatformError('CORRECTION_INPUT_INVALID', 'correction not found');
    }
    const expectedProject = projects.get(correctionId);
    const operator = requireReopenOperator(input.operator, expectedProject);
    const reason = requireReason(input.reason);
    const now = normalizeNow(input.now);
    const reopenedAt = now.toISOString();
    const date = dateOnly(now);
    const prior: readonly CorrectionAttemptRecord[] = Object.freeze([...existing]);
    const previousAttempt = prior.reduce((max, item) => Math.max(max, item.attempt), 0);
    const nextAttempt = previousAttempt + 1;
    const nextRecords: CorrectionAttemptRecord[] = [
      ...prior,
      {
        correctionId,
        attempt: nextAttempt,
        kind: 'REOPENED' as const,
        openedAt: reopenedAt,
        openedBy: operator.actorId,
        reason,
        previousAttempt,
      },
    ];
    attempts.set(correctionId, nextRecords);
    const auditRecord: IntakeAuditRecord = Object.freeze({
      action: 'correction.reopened',
      correctionId,
      projectId: expectedProject ?? operator.projectId,
      operator: operator.actorId,
      reason,
      attempt: nextAttempt,
      date,
      autoAction: SLA_AUTO_ACTION_NONE,
    });
    auditLog.push(auditRecord);
    const frozenAttempts = Object.freeze([...nextRecords]);
    const priorAttempts = Object.freeze(frozenAttempts.slice(0, -1));
    return Object.freeze({
      correctionId,
      projectId: expectedProject ?? operator.projectId,
      state: 'REOPENED' as const,
      attempt: nextAttempt,
      previousAttempt,
      operator: operator.actorId,
      reason,
      reopenedAt,
      auditRecord,
      attempts: frozenAttempts,
      priorAttempts,
      autoAction: SLA_AUTO_ACTION_NONE,
    });
  };

  return {
    evaluateUnclaimed,
    reopenCorrection,
    registerCorrections: register,
    attemptsOf(correctionId) {
      return Object.freeze([...(attempts.get(correctionId) ?? [])]);
    },
    auditRecords() {
      return Object.freeze([...auditLog]);
    },
  };
}

const defaultIntake = createCorrectionIntake();

/** 默认账本上的未认领 SLA 评估（遵循 CLINICAL_CORRECTION_V1）。 */
export function evaluateUnclaimed(input: {
  corrections: readonly UnclaimedCorrectionInput[];
  slaConfig?: SlaConfig;
  now?: Date | string | number;
}): UnclaimedEvaluation {
  return defaultIntake.evaluateUnclaimed(input);
}

/** 默认账本上的带理由重开（遵循 CLINICAL_CORRECTION_V1）。 */
export function reopenCorrection(input: ReopenCorrectionInput): ReopenCorrectionResult {
  return defaultIntake.reopenCorrection(input);
}
