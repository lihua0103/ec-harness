/** DEC1C4B2AR 真实投递 TOKEN 形状守卫（PC 侧纯共享校验，无 SQL/无库/无网络/只读）：
 *  按 PK DecisionEvidence v1 收件侧实收口径逐字段镜像（feedback/decision-evidence-v1.ts:245 TOKEN、
 *  401-402 必备、411 可选 correctionId、414 sourceEventId），供两处共用：
 *  - store 四入口新插成功后、出站前守卫：同事务抛错由调用方整体回滚，不可投递新件不出站、零半写；
 *  - envelope 投影存量件识别：不兼容显式拒（专用错误码，非 wait、不 ACK、不改原件、错误含原 ID）。
 *  口径边界：只核 PK 真实逐字实收的 TOKEN 字段；RETRACTED 件 evidenceId 为 PC 本地行号不透传 PK，
 *  不核（不混本地 ID，不要求 PK randomUUID 新号等 PC）；不收紧通用读解码、不改身份/指纹/权限。 */
import { PlatformError } from '../registry.js';

export const EXPLICIT_DECISION_DELIVERY_INVALID = 'EXPLICIT_DECISION_DELIVERY_INVALID';

/** PK 收件 TOKEN 逐字镜像（decision-evidence-v1.ts:245）：首字符字母数字，其余仅 . _ : / -，总长 ≤160。 */
export const DELIVERY_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

const RECORDED_TOKEN_REQUIRED = [
  'evidenceId', 'idempotencyKey', 'runId', 'projectId', 'scenarioId', 'sourceEventId',
] as const;
/** 撤回件实际透传 PK 的键仅 idempotencyKey/sourceEventId 受 TOKEN 约束（observedAt 走 ISO、
 *  rationale 走自由文本、run/project/scenario 由 PK 原行复制，均非本守卫口径）。 */
const RETRACT_TOKEN_REQUIRED = ['idempotencyKey', 'sourceEventId'] as const;

/** 违规字段清单（空数组=全过）：RECORDED 核全量透传字段；RETRACTED 只核实际透传键，本地号不核。 */
export function deliveryTokenViolations(record: unknown): string[] {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return ['record'];
  const row = record as Record<string, unknown>;
  const retracted = row.state === 'RETRACTED' || row.retractsEvidenceId !== undefined;
  const bad: string[] = [];
  for (const field of retracted ? RETRACT_TOKEN_REQUIRED : RECORDED_TOKEN_REQUIRED) {
    const value = row[field];
    if (typeof value !== 'string' || !DELIVERY_TOKEN_PATTERN.test(value)) bad.push(field);
  }
  const correctionId = row.correctionId;
  if (correctionId !== undefined
    && (typeof correctionId !== 'string' || !DELIVERY_TOKEN_PATTERN.test(correctionId))) {
    bad.push('correctionId');
  }
  return bad;
}

/** 守卫：违规抛 EXPLICIT_DECISION_DELIVERY_INVALID，明细只列字段名与原件号（保留原 ID，不含字段值原文）。 */
export function assertExplicitDecisionDelivery(record: unknown): void {
  const bad = deliveryTokenViolations(record);
  if (bad.length === 0) return;
  const evidenceId = (record as { evidenceId?: unknown }).evidenceId;
  throw new PlatformError(
    EXPLICIT_DECISION_DELIVERY_INVALID,
    `投递字段不符 PK v1 TOKEN：${bad.join(',')}：${String(evidenceId)}`,
  );
}
