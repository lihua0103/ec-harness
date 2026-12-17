/** 审计链哈希基元：AUDIT_GENESIS 与 auditEventHash（H02-01）。
 *
 *  独立成叶模块以打断 store.ts ↔ pg/ 的模块初始化环：pg/store/anchors、pg/store/audit-chain
 *  需要这两个值，而 store.ts 门面又 extends PgKnowledgeStore——若从此处之外的 store.js 值导入，
 *  「先加载 pg/ 入口」的装配顺序会在类继承求值时命中 TDZ（Cannot access 'PgKnowledgeStore'
 *  before initialization）。store.ts 保持同名再导出，公开 API 不变。 */
import { createHash } from 'node:crypto';

/** H02-01 审计链创世锚点：首条链内事件 prev_hash 必须等于该值（旧链外历史 prev_hash=NULL 明示）。 */
export const AUDIT_GENESIS = createHash('sha256').update('knowledge-audit-genesis-v12').digest('hex');

/** H02-01：审计事件写时链 hash = sha256(prevHash|id|revision|operation|details|created_at)。 */
export function auditEventHash(prevHash: string, id: string, revision: number, operation: string, details: string, createdAt: string): string {
  return createHash('sha256').update(`${prevHash}|${id}|${revision}|${operation}|${details}|${createdAt}`).digest('hex');
}
