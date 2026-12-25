/** EL-11/L3：knowledge_correction_facts 的 PG 存储层（表由 pg/migrations/el-09-decision-evidence.sql
 *  建出；与 feedback_inbox 收账同一事务，由 applyFeedbackInboxDelivery 的 apply 回调调用）。
 *  - 封闭校验（与 feedback/correction-delivery parseCorrectionFact 同口径）：只收纠错事实，
 *    带决定/知识引用字段即拒；effect 恒 NOT_PROVEN，绝不意味着已采用。
 *  - 幂等：同 correction_message_id（主键）或同 idempotency_key 命中既有行——内容指纹一致
 *    返回原记录 duplicate:true（重放不重复落账）；内容不一致抛 CORRECTION_FACT_CONFLICT，
 *    不改既有行。主键/幂等键双唯一约束兜底并发。
 *  - 审计 rollback：插入失败不吞错（原样上抛由收件箱事务回滚；仅明确业务冲突由收件箱持久记
 *    REJECTED），不返回伪成功。 */

import type { PgKnowledgeConn } from './connection.js';
import {
  CorrectionDeterministicRejection,
  normalizeCorrectionFact,
  type CorrectionFactRecord,
} from '../../feedback/correction-delivery.js';

export const CORRECTION_FACT_CONFLICT = 'CORRECTION_FACT_CONFLICT';

const COLUMNS = `correction_message_id, idempotency_key, run_id, project_id, target_object_type,
  target_business_object_id, target_version, target_revision, target_sha256, scope, reason_code,
  evidence_digest, operator_ref, confirmed_at, effect`;

/** 递归稳定 JSON 序列化：对象键按字典序排序、数组保持原顺序（数组异序视为异值）。
 *  scope 经 jsonb 回读会重排键序，旧版 JSON.stringify 指纹不稳定；本规范化同时兼容旧事实
 *  （旧行解析后按同一规范序列化比较），仅消除对象键序差异，不抹平值或数组顺序差异。 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined || typeof item === 'function' || typeof item === 'symbol'
      ? 'null' : stableJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function factParams(fact: CorrectionFactRecord): unknown[] {
  return [
    fact.correctionMessageId, fact.idempotencyKey, fact.runId, fact.projectId, fact.target.objectType,
    fact.target.businessObjectId, fact.target.version, fact.target.revision, fact.target.sha256,
    stableJson(fact.scope), fact.reasonCode, fact.evidenceDigest, fact.operatorRef,
    fact.confirmedAt, fact.effect,
  ];
}

/** 内容指纹（递归稳定键序、数组保序；与输入键到达顺序及 jsonb 回读键重排无关）：
 *  重放判据只看事实内容，不看到达顺序。 */
function contentFingerprint(fact: CorrectionFactRecord): string {
  return stableJson({
    correctionMessageId: fact.correctionMessageId,
    idempotencyKey: fact.idempotencyKey,
    runId: fact.runId,
    projectId: fact.projectId,
    target: {
      objectType: fact.target.objectType,
      businessObjectId: fact.target.businessObjectId,
      version: fact.target.version,
      revision: fact.target.revision,
      sha256: fact.target.sha256,
    },
    scope: fact.scope,
    reasonCode: fact.reasonCode,
    evidenceDigest: fact.evidenceDigest,
    operatorRef: fact.operatorRef,
    confirmedAt: fact.confirmedAt,
    effect: fact.effect,
  });
}

function rowToFact(row: Record<string, unknown>): CorrectionFactRecord {
  const scope = typeof row.scope === 'string' ? JSON.parse(row.scope) as Record<string, unknown>
    : (row.scope && typeof row.scope === 'object' ? row.scope as Record<string, unknown> : {});
  return {
    correctionMessageId: String(row.correction_message_id),
    idempotencyKey: String(row.idempotency_key),
    runId: String(row.run_id),
    projectId: String(row.project_id),
    target: {
      objectType: String(row.target_object_type),
      businessObjectId: String(row.target_business_object_id),
      version: String(row.target_version),
      revision: Number(row.target_revision),
      sha256: String(row.target_sha256),
    },
    scope,
    reasonCode: String(row.reason_code),
    evidenceDigest: String(row.evidence_digest),
    operatorRef: String(row.operator_ref),
    confirmedAt: String(row.confirmed_at),
    effect: 'NOT_PROVEN',
  };
}

/** 纠错事实幂等落账（与 decision-evidence storeRecord 同款：FOR UPDATE 后比对内容指纹）。 */
export function recordCorrectionFact(
  conn: PgKnowledgeConn,
  input: unknown,
): { record: CorrectionFactRecord; duplicate: boolean } {
  const fact = normalizeCorrectionFact(input);
  const existing = conn.query(
    'SELECT * FROM knowledge_correction_facts WHERE correction_message_id = ? OR idempotency_key = ? FOR UPDATE',
    [fact.correctionMessageId, fact.idempotencyKey],
  );
  for (const row of existing) {
    const held = rowToFact(row);
    // 确定性业务冲突：仅在 SELECT 比对后发现异内容、INSERT 之前抛出（无部分写入），受控类型供收件箱精确分类。
    if (contentFingerprint(held) !== contentFingerprint(fact))
      throw new CorrectionDeterministicRejection(CORRECTION_FACT_CONFLICT);
  }
  if (existing.length > 0) {
    const held = rowToFact(existing[0]);
    return { record: held, duplicate: true };
  }
  conn.execute(
    `INSERT INTO knowledge_correction_facts(${COLUMNS}) VALUES(${COLUMNS.split(',').map(() => '?').join(',')})`,
    factParams(fact),
  );
  return { record: fact, duplicate: false };
}

/** L5：只读核实（重投确认用，绝不写入）——按消息 id/幂等键取既有行并比对精确作用域与内容指纹。
 *  仅发 SELECT：缺行返回 reason:'MISSING'、内容不符返回 reason:'CONTENT_MISMATCH'，两者
 *  verified 均为 false；绝不 INSERT/UPDATE，不自动修补审计。 */
export function verifyCorrectionFact(
  conn: PgKnowledgeConn,
  input: unknown,
): { verified: boolean; record?: CorrectionFactRecord; reason?: 'MISSING' | 'CONTENT_MISMATCH' } {
  const fact = normalizeCorrectionFact(input);
  const rows = conn.query(
    'SELECT * FROM knowledge_correction_facts WHERE correction_message_id = ? OR idempotency_key = ?',
    [fact.correctionMessageId, fact.idempotencyKey],
  );
  if (rows.length === 0) return { verified: false, reason: 'MISSING' };
  const expected = contentFingerprint(fact);
  for (const row of rows) {
    const held = rowToFact(row);
    if (contentFingerprint(held) === expected) return { verified: true, record: held };
  }
  return { verified: false, reason: 'CONTENT_MISMATCH' };
}

/** 只读查询（测试/审计核对用）：按消息 id 或幂等键取单条事实。 */
export function correctionFactGet(
  conn: PgKnowledgeConn,
  key: { correctionMessageId?: string; idempotencyKey?: string },
): CorrectionFactRecord | undefined {
  const column = key.correctionMessageId !== undefined ? 'correction_message_id' : 'idempotency_key';
  const value = key.correctionMessageId ?? key.idempotencyKey;
  if (value === undefined) return undefined;
  const row = conn.query(`SELECT * FROM knowledge_correction_facts WHERE ${column} = ?`, [value])[0];
  return row === undefined || row === null ? undefined : rowToFact(row);
}
