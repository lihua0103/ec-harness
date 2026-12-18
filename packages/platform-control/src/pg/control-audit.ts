import type { PgConnection } from './pg-connection.js';

type ControlAuditRow = {
  actor: string;
  action: string;
  target: string;
  details: string;
  createdAt: string;
  correlationId: string | null;
};

/** 两处生产入口都在同一连接的短事务内调用。先取得排他事务咨询锁，再生成时间戳和追加行。
 *  即使表为空也按 schema 串行，锁一直持有到最外层事务结束，受限写者无须取得 UPDATE 权限。 */
export function appendControlAuditInTransaction(
  db: Pick<PgConnection, 'prepare'>,
  makeRow: () => ControlAuditRow,
): void {
  db.prepare("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':control-audit-chain', 0)) AS locked")
    .get();
  const row = makeRow();
  db.prepare(
    'INSERT INTO audit_events(actor,action,target,details,created_at,correlation_id) VALUES(?,?,?,?,?,?)',
  ).run(row.actor, row.action, row.target, row.details, row.createdAt, row.correlationId);
}
