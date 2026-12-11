/** 外部系统交接与回流台账（DLV-08）：生成、发送、接收、对方处理、回流核验五阶段顺序留痕；
 *  首期受控手工导入导出；回执丢失只对账，不自动重发。全部纯函数，不改入参。 */

/** 交接域错误：携带稳定错误码，message 为人读补充。 */
export class ExternalHandoffError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 交接阶段：固定顺序生成 → 发送 → 接收 → 对方处理 → 回流核验。 */
export type HandoffStage = 'GENERATED' | 'SENT' | 'RECEIVED' | 'COUNTERPARTY_PROCESSED' | 'RETURN_VERIFIED';

/** 交接阶段固定键序，供顺序校验与展示使用。 */
export const HANDOFF_STAGES: readonly HandoffStage[] = ['GENERATED', 'SENT', 'RECEIVED', 'COUNTERPARTY_PROCESSED', 'RETURN_VERIFIED'];

/** 单阶段留痕：发生时间、证据引用与可选备注。 */
export interface HandoffStageEntry {
  at: string;
  evidenceRef: string;
  note?: string;
}

/** 交接台账记录：首期 mode 固定为受控手工导入导出，stages 按阶段顺序累积。 */
export interface HandoffRecord {
  handoffId: string;
  workId: string;
  counterpart: string;
  artifactDigest: string;
  mode: 'manual-import-export';
  stages: Readonly<Partial<Record<HandoffStage, HandoffStageEntry>>>;
}

/** 交接对账结论：complete 五阶段齐全；lostReceipt 已发送但回执丢失（只对账）；其余 awaitingCounterparty。 */
export interface HandoffReconciliation {
  complete: readonly string[];
  awaitingCounterparty: readonly string[];
  lostReceipt: readonly string[];
}

/** 深冻结返回对象：数组与嵌套对象一并冻结，保证台账不可变。 */
const deepFreeze = <T>(value: T): T => {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return Object.freeze(value) as T;
};

/** 必填文本是否给出：undefined 与纯空白都视为缺。 */
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** 创建交接记录：校验必填项（缺失抛 INPUT_INVALID）后只落 GENERATED 阶段，mode 固定受控手工导入导出。 */
export function createHandoff(init: {
  handoffId: string;
  workId: string;
  counterpart: string;
  artifactDigest: string;
  at: string;
  evidenceRef: string;
}): HandoffRecord {
  const missing = (['handoffId', 'workId', 'counterpart', 'artifactDigest', 'at', 'evidenceRef'] as const)
    .filter((key) => !hasText(init[key]));
  if (missing.length > 0) {
    throw new ExternalHandoffError('EXTERNAL_HANDOFF_INPUT_INVALID', `必填项缺失: ${missing.join(', ')}`);
  }
  return deepFreeze({
    handoffId: init.handoffId,
    workId: init.workId,
    counterpart: init.counterpart,
    artifactDigest: init.artifactDigest,
    mode: 'manual-import-export' as const,
    stages: { GENERATED: { at: init.at, evidenceRef: init.evidenceRef } },
  });
}

/** 阶段证据是否完全相同：时间、证据引用、备注（含缺省）逐项相等。 */
const sameEvidence = (entry: HandoffStageEntry, evidence: { at: string; evidenceRef: string; note?: string }): boolean =>
  entry.at === evidence.at && entry.evidenceRef === evidence.evidenceRef && entry.note === evidence.note;

/** 推进交接阶段：必须按固定顺序推进（跳阶段抛 STAGE_OUT_OF_ORDER）；重复记录同证据幂等返回原记录、
 *  证据不同抛 STAGE_EVIDENCE_MISMATCH；返回新对象，不改入参。 */
export function recordHandoffStage(
  record: HandoffRecord,
  stage: HandoffStage,
  evidence: { at: string; evidenceRef: string; note?: string },
): HandoffRecord {
  const nextIndex = HANDOFF_STAGES.indexOf(stage);
  if (nextIndex < 0) {
    throw new ExternalHandoffError('EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER', `未知交接阶段 ${stage}`);
  }
  const existing = record.stages[stage];
  if (existing !== undefined) {
    if (sameEvidence(existing, evidence)) return record;
    throw new ExternalHandoffError('EXTERNAL_HANDOFF_STAGE_EVIDENCE_MISMATCH', `阶段 ${stage} 已留痕且本次证据不同`);
  }
  let currentIndex = -1;
  for (let index = 0; index < HANDOFF_STAGES.length; index += 1) {
    if (record.stages[HANDOFF_STAGES[index]] !== undefined) currentIndex = index;
  }
  if (nextIndex !== currentIndex + 1) {
    throw new ExternalHandoffError('EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER', `阶段 ${stage} 不可在 ${currentIndex < 0 ? '无留痕' : HANDOFF_STAGES[currentIndex]} 之后直接推进`);
  }
  const entry: HandoffStageEntry = evidence.note === undefined
    ? { at: evidence.at, evidenceRef: evidence.evidenceRef }
    : { at: evidence.at, evidenceRef: evidence.evidenceRef, note: evidence.note };
  return deepFreeze({ ...record, stages: { ...record.stages, [stage]: entry } });
}

/** 回流核验结论：ok 为 false 时带原因码（回流摘要不一致或回流证据缺失）。 */
export type ReturnVerdict =
  | { ok: true }
  | { ok: false; code: 'EXTERNAL_HANDOFF_RETURN_DIGEST_MISMATCH' | 'EXTERNAL_HANDOFF_RETURN_EVIDENCE_MISSING' };

/** 回流核验：回流摘要与交接摘要不一致返回 DIGEST_MISMATCH；未落 RETURN_VERIFIED 阶段即无回流证据，
 *  返回 EVIDENCE_MISSING；两者都不通过，通过才返回 ok。 */
export function verifyReturn(record: HandoffRecord, input: { artifactDigest: string }): ReturnVerdict {
  if (input.artifactDigest !== record.artifactDigest) {
    return { ok: false, code: 'EXTERNAL_HANDOFF_RETURN_DIGEST_MISMATCH' };
  }
  if (record.stages.RETURN_VERIFIED === undefined) {
    return { ok: false, code: 'EXTERNAL_HANDOFF_RETURN_EVIDENCE_MISSING' };
  }
  return { ok: true };
}

/** 交接对账：五阶段齐全列入 complete；已 SENT 但没有 RECEIVED 列入 lostReceipt（回执丢失只对账、
 *  不自动重发）；其余列入 awaitingCounterparty。 */
export function handoffReconciliation(records: readonly HandoffRecord[]): HandoffReconciliation {
  const complete: string[] = [];
  const awaitingCounterparty: string[] = [];
  const lostReceipt: string[] = [];
  for (const record of records) {
    if (HANDOFF_STAGES.every((stage) => record.stages[stage] !== undefined)) {
      complete.push(record.handoffId);
    } else if (record.stages.SENT !== undefined && record.stages.RECEIVED === undefined) {
      lostReceipt.push(record.handoffId);
    } else {
      awaitingCounterparty.push(record.handoffId);
    }
  }
  return deepFreeze({ complete, awaitingCounterparty, lostReceipt });
}
