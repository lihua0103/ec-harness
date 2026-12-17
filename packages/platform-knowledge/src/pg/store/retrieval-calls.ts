/** KNW-23：检索调用账本（入账/按 Run 读回）的 PG 版。
 *
 *  与 SQLite 侧 retrieval/retrieval-call-ledger.ts 的 record/list 同语义，SQL 按 PG 方言改写：
 *  - 幂等：call_id 主键，INSERT ... ON CONFLICT DO NOTHING（SQLite 口 INSERT OR IGNORE）；
 *  - knowledge_retrieval_calls 表：SQLite 口按 applyRetrievalCallSchema 惰性建表，PG 口同样在
 *    函数内 CREATE TABLE IF NOT EXISTS（幂等），pg/knowledge-schema.sql 与 pg/schema-ladder.sql
 *    亦有同形 DDL（新库一次性建出）。
 */
import type { RetrievalCallRef, RetrievalCallRow } from '../../retrieval/retrieval-call-ledger.js';
import type { PgKnowledgeConn } from './connection.js';

const RETRIEVAL_CALL_INVALID = 'RETRIEVAL_CALL_INVALID';

function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** 惰性建表（幂等，与 SQLite 口 applyRetrievalCallSchema 同职责）。 */
function applySchema(conn: PgKnowledgeConn): void {
  conn.execute(`CREATE TABLE IF NOT EXISTS knowledge_retrieval_calls(
    call_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    bind_id TEXT NOT NULL DEFAULT '',
    snapshot_digest TEXT NOT NULL,
    query TEXT NOT NULL DEFAULT '',
    filters TEXT NOT NULL DEFAULT '{}',
    dictionary_version TEXT NOT NULL,
    retrieval_version TEXT NOT NULL,
    result_digest TEXT NOT NULL,
    hits TEXT NOT NULL DEFAULT '[]',
    loaded TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  )`);
  conn.execute('CREATE INDEX IF NOT EXISTS krc_run ON knowledge_retrieval_calls(run_id)');
}

/** 一条检索调用事实入账（幂等：同 call_id 重复写返回 false）。 */
export function retrievalCallRecord(conn: PgKnowledgeConn, call: RetrievalCallRow): boolean {
  if (!call || isBlank(call.callId) || isBlank(call.runId) || isBlank(call.roleId)) {
    throw new Error(RETRIEVAL_CALL_INVALID);
  }
  const changes = conn.execute(
    'INSERT INTO knowledge_retrieval_calls(call_id,run_id,role_id,bind_id,snapshot_digest,query,filters,' +
      'dictionary_version,retrieval_version,result_digest,hits,loaded,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)' +
      ' ON CONFLICT(call_id) DO NOTHING',
    [
      call.callId,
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

/** 按 Run 读回检索调用账（query/filters/版本/绑定/命中/装入；按 created_at,call_id 升序）。 */
export function retrievalCallsFor(conn: PgKnowledgeConn, runId: string): RetrievalCallRow[] {
  if (isBlank(runId)) throw new Error(RETRIEVAL_CALL_INVALID);
  return conn
    .query('SELECT * FROM knowledge_retrieval_calls WHERE run_id=? ORDER BY created_at,call_id', [runId])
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
