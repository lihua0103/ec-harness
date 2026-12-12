/** 外部写入确认台账的 PG 实现（ENT-05）：与 write-ledger.ts 的内存实现同一方法面与状态机。
 *  核心规则不变：QUEUED 只表示到达消息队列，永远不算外部业务写入成功；
 *  只有外部回执（CONFIRMED）或人工对账（RECONCILED）构成确认。
 *  external_receipt_id 列按 JSON 数组保存去重后的回执 ID 集合（同键重复回执幂等）；
 *  读出时兼容单个 ID 的旧形态。全部方法同步，连接可以是 PgConnection 或同形状的同步连接。 */
import { PlatformError } from '../registry.js';
import { guardSharedScopeChange, normalizeSharedScope } from './shared-knowledge-scope.js';
import type { SchemaExec, SqlConnection, SqlRow } from './connector-store.js';
import type { WriteLedger, WriteLedgerState, WriteLedgerStatus } from './write-ledger.js';
import { assertWithinOutboundLimit, type OutboundThrottle } from './outbound-throttle.js';

/** integration_write_ledger 的建表 DDL；幂等，可随每次调用重放。 */
export const INTEGRATION_WRITE_LEDGER_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS integration_write_ledger(
      idempotency_key TEXT PRIMARY KEY,
      connector_id TEXT NOT NULL,
      target TEXT NOT NULL,
      scope TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('QUEUED','CONFIRMED','RECONCILED')),
      external_receipt_id TEXT,
      reconciled_by TEXT,
      reconciled_note TEXT,
      updated_at TEXT NOT NULL
    );
`;

/** 第 10 级阶梯入口：建 integration_write_ledger；CREATE TABLE IF NOT EXISTS 可重放。 */
export function applyIntegrationWriteLedgerSchema(store: SchemaExec): void {
  store.exec(INTEGRATION_WRITE_LEDGER_SCHEMA_DDL);
}

/** 解码回执集合：JSON 数组、单个 ID 或空值；坏数据按单条 ID 处理，不静默丢弃。 */
const receiptIdsOf = (raw: unknown): string[] => {
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [raw];
  } catch {
    return [raw];
  }
};

/** 创建 PG 版外部写入台账。输入：同步连接、可选时钟与出站节流；返回：WriteLedger；无外部副作用。 */
export function createPgWriteLedger(
  connection: SqlConnection,
  now: () => string = () => new Date().toISOString(),
  throttle?: OutboundThrottle,
): WriteLedger {
  const selectOne = () =>
    connection.prepare(
      'SELECT connector_id, target, scope, state, external_receipt_id'
      + ' FROM integration_write_ledger WHERE idempotency_key = ?',
    );
  return {
    /** 记录一次入队：新键插入 QUEUED；同键重复入队不产生第二行、不改变状态，
     *  只做共享范围护栏（原地放宽抛 INTEGRATION_SHARED_SCOPE_WIDENING）。 */
    recordQueued(key, descriptorId, target, scope) {
      const existing = selectOne().get(key);
      if (existing) {
        guardSharedScopeChange(existing.scope, normalizeSharedScope(scope));
        return;
      }
      // ENT-05：新入队按连接器出站节流；超限抛 INTEGRATION_RATE_LIMITED（重复入队不重复扣额度）。
      if (throttle !== undefined) assertWithinOutboundLimit(throttle, descriptorId, Date.parse(now()));
      connection
        .prepare(
          'INSERT INTO integration_write_ledger(idempotency_key, connector_id, target, scope, state,'
          + ' external_receipt_id, reconciled_by, reconciled_note, updated_at)'
          + ' VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?) ON CONFLICT (idempotency_key) DO NOTHING',
        )
        .run(key, descriptorId, target, normalizeSharedScope(scope), 'QUEUED', now());
    },
    /** 记录一条外部回执：未知键抛 INTEGRATION_WRITE_UNKNOWN；同一回执重复到达幂等；
     *  首个新回执把 QUEUED 推进到 CONFIRMED，已 RECONCILED 的保持。 */
    recordExternalReceipt(key, receiptId) {
      const row: SqlRow | undefined = selectOne().get(key);
      if (!row) throw new PlatformError('INTEGRATION_WRITE_UNKNOWN', key);
      const receipts = receiptIdsOf(row.external_receipt_id);
      if (receipts.includes(receiptId)) return;
      receipts.push(receiptId);
      const state: WriteLedgerStatus = String(row.state) === 'QUEUED' ? 'CONFIRMED' : String(row.state) as WriteLedgerStatus;
      connection
        .prepare(
          'UPDATE integration_write_ledger SET external_receipt_id = ?, state = ?, updated_at = ?'
          + ' WHERE idempotency_key = ?',
        )
        .run(JSON.stringify(receipts), state, now(), key);
    },
    /** 记录一次人工对账：未知键抛 INTEGRATION_WRITE_UNKNOWN（不允许凭空造出确认）；
     *  QUEUED/CONFIRMED 都推进到 RECONCILED，并覆盖最近操作人与备注。 */
    recordManualReconciliation(key, actor, note) {
      if (!selectOne().get(key)) throw new PlatformError('INTEGRATION_WRITE_UNKNOWN', key);
      connection
        .prepare(
          'UPDATE integration_write_ledger SET state = ?, reconciled_by = ?, reconciled_note = ?,'
          + ' updated_at = ? WHERE idempotency_key = ?',
        )
        .run('RECONCILED', actor, note, now(), key);
    },
    /** 读取键的台账快照；未知键返回 undefined。externallyConfirmed 只在非 QUEUED 时为 true。 */
    state(key) {
      const row = selectOne().get(key);
      if (!row) return undefined;
      const status = String(row.state) as WriteLedgerStatus;
      return {
        status,
        externallyConfirmed: status !== 'QUEUED',
        receipts: receiptIdsOf(row.external_receipt_id).length,
      } satisfies WriteLedgerState;
    },
  };
}
