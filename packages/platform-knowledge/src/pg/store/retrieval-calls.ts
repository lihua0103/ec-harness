/** KNW-23：检索调用账本（入账/按 Run 读回）的 PG 版。
 *
 *  与 SQLite 侧 retrieval/retrieval-call-ledger.ts 的 record/list 同语义，SQL 按 PG 方言改写：
 *  - 幂等：call_id 主键，INSERT ... ON CONFLICT DO NOTHING（SQLite 口 INSERT OR IGNORE）；
 *  - schema-ladder.sql 在迁移时创建所需表及索引。业务账号不执行 DDL。
 */
import type { RetrievalCallRef, RetrievalCallRow } from '../../retrieval/retrieval-call-ledger.js';
import type { PgKnowledgeConn } from './connection.js';

const RETRIEVAL_CALL_INVALID = 'RETRIEVAL_CALL_INVALID';

function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** 一条检索调用事实入账（幂等：同 call_id 重复写返回 false）。
 *  tenant 给出时按 (org_id,region) 落归属列（K-07）；缺省按无租户上下文落 ''。 */
export function retrievalCallRecord(conn: PgKnowledgeConn, call: RetrievalCallRow, tenant?: { orgId?: string; region?: string }): boolean {
  if (!call || isBlank(call.callId) || isBlank(call.runId) || isBlank(call.roleId)) {
    throw new Error(RETRIEVAL_CALL_INVALID);
  }
  const changes = conn.execute(
    'INSERT INTO knowledge_retrieval_calls(call_id,org_id,region,run_id,role_id,bind_id,snapshot_digest,query,filters,' +
      'dictionary_version,retrieval_version,result_digest,hits,loaded,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)' +
      ' ON CONFLICT(call_id) DO NOTHING',
    [
      call.callId,
      tenant?.orgId ?? '',
      tenant?.region ?? '',
      call.runId,
      call.roleId,
      call.bindId ?? '',
      call.snapshotDigest,
      call.query ?? '',
      call.filters,
      call.dictionaryVersion,
      call.retrievalVersion,
      call.resultDigest,
      JSON.stringify(call.hits),
      JSON.stringify(call.loaded),
      call.at,
    ],
  );
  return changes === 1;
}

/** 按 Run 读回检索调用账（query/filters/版本/绑定/命中/装入；按 created_at,call_id 升序）。
 *  tenant 给出时按 (org_id,region) 精确归属过滤（K-07）：跨租户同 run_id 不回行。 */
export function retrievalCallsFor(conn: PgKnowledgeConn, runId: string, tenant?: { orgId?: string; region?: string }): RetrievalCallRow[] {
  if (isBlank(runId)) throw new Error(RETRIEVAL_CALL_INVALID);
  const sql = tenant === undefined
    ? 'SELECT * FROM knowledge_retrieval_calls WHERE run_id=? ORDER BY created_at,call_id'
    : 'SELECT * FROM knowledge_retrieval_calls WHERE run_id=? AND org_id=? AND region=? ORDER BY created_at,call_id';
  return conn
    .query(sql, tenant === undefined ? [runId] : [runId, tenant.orgId ?? '', tenant.region ?? ''])
    .map((row) => ({
      callId: String(row.call_id),
      runId: String(row.run_id),
      roleId: String(row.role_id),
      ...(String(row.bind_id) !== '' ? { bindId: String(row.bind_id) } : {}),
      snapshotDigest: String(row.snapshot_digest),
      query: String(row.query),
      filters: String(row.filters),
      dictionaryVersion: String(row.dictionary_version),
      retrievalVersion: String(row.retrieval_version),
      resultDigest: String(row.result_digest),
      hits: JSON.parse(String(row.hits)) as RetrievalCallRef[],
      loaded: JSON.parse(String(row.loaded)) as RetrievalCallRef[],
      at: String(row.created_at),
    }));
}
