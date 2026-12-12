/** KNW-23：检索调用账（query/filters、字典/检索版本、绑定、命中及装入清单）。
 *
 *  只记标识与选项，不记知识正文、不记工件内容：
 *  - query：调用方声明的检索词（未声明即空串，不猜测）；
 *  - filters：排序/过滤/视野/预算/范围选项的规范化 JSON（键排序，字节可复算）；
 *  - dictionaryVersion / retrievalVersion：字典（角色字典 schema）与检索管线版本，便于回放口径；
 *  - bindId / snapshotDigest：本次读取依据的绑定与快照（legacy 内嵌快照没有 bindId，留空）；
 *  - hits / loaded：命中的知识修订清单与真正装入上下文的清单（只含 knowledgeId + revision）。
 *  命中与装入分开记，因此“有命中未使用”可直接从账本拆出。
 */
import type { DatabaseSync } from 'node:sqlite';
import { ROLE_DICTIONARY_V1 } from '../role-cards/role-dictionary.v1.js';

/** 字典版本：角色字典的 schema 标识（字典自身声明，不在此另立版本号）。 */
export const RETRIEVAL_DICTIONARY_VERSION = ROLE_DICTIONARY_V1.schema;
/** 检索管线版本：排序与装配口径的合同版本（口径变更必须抬这个值）。 */
export const RETRIEVAL_PIPELINE_VERSION = 'dsh.retrieval/1';

const RETRIEVAL_CALL_INVALID = 'RETRIEVAL_CALL_INVALID';

/** 命中/装入清单条目：只含知识与修订。 */
export interface RetrievalCallRef {
  knowledgeId: string;
  revision: number;
}

/** 一次检索调用的入账输入。 */
export interface RetrievalCallInput {
  callId: string;
  runId: string;
  roleId: string;
  /** 中心绑定 id；legacy 内嵌快照没有绑定时缺省。 */
  bindId?: string;
  snapshotDigest: string;
  query?: string;
  /** 排序/过滤/视野/预算/范围选项（只含选项键值，不含正文）。 */
  filters?: Record<string, unknown>;
  resultDigest: string;
  hits: readonly RetrievalCallRef[];
  loaded: readonly RetrievalCallRef[];
  at: string;
}

/** 落库后的检索调用事实（filters 以规范化 JSON 文本保存，读回原样给出）。 */
export interface RetrievalCallRow extends Omit<RetrievalCallInput, 'filters'> {
  filters: string;
  dictionaryVersion: string;
  retrievalVersion: string;
}

const isBlank = (value: string): boolean => value.trim() === '';

/** 规范化 JSON：对象按键名排序、数组保序（同一选项集合只有一种字节表示）。 */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map((key) => [key, (item as Record<string, unknown>)[key]]),
      );
    }
    return item;
  });

/** 清单去重（首次出现序）并校验修订为正整数。 */
function normalizeRefs(refs: readonly RetrievalCallRef[]): RetrievalCallRef[] {
  const seen = new Set<string>();
  const out: RetrievalCallRef[] = [];
  for (const ref of refs) {
    if (!ref || isBlank(ref.knowledgeId) || !Number.isSafeInteger(ref.revision) || ref.revision < 1) {
      throw new Error(RETRIEVAL_CALL_INVALID);
    }
    const key = `${ref.knowledgeId}@${ref.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ knowledgeId: ref.knowledgeId, revision: ref.revision });
  }
  return out;
}

/** 构造一条检索调用事实；标识/摘要/结果摘要任一空白即拒绝（不落半条记录）。 */
export function buildRetrievalCall(input: RetrievalCallInput): RetrievalCallRow {
  if (isBlank(input.callId) || isBlank(input.runId) || isBlank(input.roleId)) throw new Error(RETRIEVAL_CALL_INVALID);
  if (isBlank(input.snapshotDigest) || isBlank(input.resultDigest)) throw new Error(RETRIEVAL_CALL_INVALID);
  if (isBlank(input.at)) throw new Error(RETRIEVAL_CALL_INVALID);
  return Object.freeze({
    callId: input.callId,
    runId: input.runId,
    roleId: input.roleId,
    ...(input.bindId !== undefined && !isBlank(input.bindId) ? { bindId: input.bindId } : {}),
    snapshotDigest: input.snapshotDigest,
    query: input.query ?? '',
    filters: canonical(input.filters ?? {}),
    resultDigest: input.resultDigest,
    hits: normalizeRefs(input.hits),
    loaded: normalizeRefs(input.loaded),
    at: input.at,
    dictionaryVersion: RETRIEVAL_DICTIONARY_VERSION,
    retrievalVersion: RETRIEVAL_PIPELINE_VERSION,
  });
}

/** 检索调用账本表（只新增表；按 Run 建索引，重复写按 call_id 幂等）。 */
export function applyRetrievalCallSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_retrieval_calls(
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
  ) STRICT;
  CREATE INDEX IF NOT EXISTS krc_run ON knowledge_retrieval_calls(run_id);`);
}

/** 账本读写端口：record 返回是否新增（同 call_id 重复写返回 false），list 按 Run 读回。 */
export interface RetrievalCallLedger {
  record(call: RetrievalCallRow): boolean;
  list(runId: string): RetrievalCallRow[];
}

/** 打开账本：构造时确保表存在；record 校验版本非空，list 只读。 */
export function createRetrievalCallLedger(db: DatabaseSync): RetrievalCallLedger {
  applyRetrievalCallSchema(db);
  return {
    record(call: RetrievalCallRow): boolean {
      if (!call || isBlank(call.callId) || isBlank(call.runId) || isBlank(call.roleId)) {
        throw new Error(RETRIEVAL_CALL_INVALID);
      }
      const result = db
        .prepare(
          'INSERT OR IGNORE INTO knowledge_retrieval_calls(call_id,run_id,role_id,bind_id,snapshot_digest,query,filters,' +
            'dictionary_version,retrieval_version,result_digest,hits,loaded,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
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
        );
      return Number(result.changes) === 1;
    },
    list(runId: string): RetrievalCallRow[] {
      if (isBlank(runId)) throw new Error(RETRIEVAL_CALL_INVALID);
      const rows = db
        .prepare('SELECT * FROM knowledge_retrieval_calls WHERE run_id=? ORDER BY created_at,call_id')
        .all(runId) as Array<Record<string, unknown>>;
      return rows.map((row) => ({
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
    },
  };
}
