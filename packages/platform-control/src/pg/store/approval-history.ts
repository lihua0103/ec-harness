/** 正式审批为追加修订。迁移只由 DBA 执行，缺少历史表或安装标记不得回读旧表。 */
import { canonical } from '../../canonical.js';
import { PlatformError } from '../../registry.js';
import type { ModelApprovalRecord, ReleaseApprovalRecord } from '../../store.js';
import type { PgConnection } from '../pg-connection.js';

type Kind = 'release' | 'model';

export function historyEnabled(db: PgConnection): boolean {
  const installed = db.prepare(`SELECT count(*) AS n FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace s ON s.oid=c.relnamespace
    WHERE s.nspname='app' AND c.relname IN ('approval_history_install','approval_history')`).get();
  const count = Number(installed?.n);
  if (count === 0 && process.env.NODE_ENV !== 'production') return false;
  if (count !== 2 || !db.prepare('SELECT version FROM app.approval_history_install WHERE version=1').get()) {
    throw new PlatformError('APPROVAL_HISTORY_UNAVAILABLE');
  }
  return true;
}

export function currentApproval(db: PgConnection, kind: Kind, id: string, version = ''): string | undefined {
  const row = db.prepare(`SELECT body FROM app.approval_history
    WHERE kind=? AND resource_id=? AND version_id=? ORDER BY revision DESC LIMIT 1`).get(kind, id, version);
  return row ? String(row.body) : undefined;
}

export function currentApprovals(db: PgConnection, kind: Kind): string[] {
  return db.prepare(`SELECT body FROM (
    SELECT DISTINCT ON(resource_id, version_id) body FROM app.approval_history
    WHERE kind=? ORDER BY resource_id, version_id, revision DESC
  ) AS latest ORDER BY body::jsonb ->> 'approvedAt' DESC`).all(kind).map(row => String(row.body));
}

/** 同一 SQL 内核对前版，主键确保并发提交同一版最多一个成功。撤销也只追加。 */
export function appendApproval(
  db: PgConnection, record: ReleaseApprovalRecord | ModelApprovalRecord, expectedRevision?: number | null,
): void {
  const release = 'appId' in record;
  const kind = release ? 'release' : 'model';
  const id = release ? record.appId : record.selectionId;
  const version = release ? record.appVersion : '';
  const revision = expectedRevision === undefined ? record.revision : (expectedRevision ?? 0) + 1;
  const stale = () => release
    ? new PlatformError('APP_APPROVAL_REVISION_STALE') : new PlatformError('MODEL_APPROVAL_REVISION_STALE');
  if (!Number.isSafeInteger(revision) || revision < 1 || expectedRevision === 0) throw stale();
  const result = db.prepare(`INSERT INTO app.approval_history(kind,resource_id,version_id,revision,state,body)
    SELECT ?,?,?,?,?,? WHERE coalesce((
      SELECT max(revision) FROM app.approval_history WHERE kind=? AND resource_id=? AND version_id=?
    ),0)=? ON CONFLICT DO NOTHING`)
    .run(kind, id, version, revision, record.state, canonical({ ...record, revision }), kind, id, version, revision - 1);
  if (result.changes !== 1) throw stale();
}
