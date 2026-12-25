/** Run 绑定写回与派发消息存在性的裸 SQL（run-knowledge-apply-store）：把异步取到的绑定投影成
 *  记录体 knowledge、按读到的修订号条件推进，并在同一调用里补入派发消息。全部函数收 db 参数，
 *  供 PlatformStore 一行委托；不自带事务——绑定写回与派发消息必须由调用方包在同一事务里。 */
import type { PgConnection } from './pg/pg-connection.js';
import type { RunKnowledgeBindingResult, RunKnowledgeRecord } from './service.js';
import type { RunRecord } from './store.js';

/** 写回结果：APPLIED 新绑定已落且派发消息已补、SAME 绑定与派发意图均已就位（重复投递）、
 *  CONFLICT 已有不同绑定或写回竞争失败（零写入）、RUN_NOT_FOUND 无此 Run、
 *  RUN_NOT_QUEUED 状态已不接收绑定。 */
export type RunKnowledgeApplyResult = 'APPLIED' | 'SAME' | 'CONFLICT' | 'RUN_NOT_FOUND' | 'RUN_NOT_QUEUED';

/** 规范化 JSON：对象按键名排序、数组保序；与 store 的记录体序列化保持同一字节序。 */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }
    return item;
  });

/** 把一次绑定结果投影成 Run 记录体 knowledge 的形状（与 service 侧同步绑定同一投影）；
 *  bindId/bindDigest 是异步写回的幂等身份，重复投递按它判 SAME。 */
export function knowledgeOfBinding(binding: RunKnowledgeBindingResult): RunKnowledgeRecord {
  return {
    snapshotDigest: binding.snapshotDigest,
    total: binding.total,
    pluginId: binding.pluginId,
    projectId: binding.projectId,
    ...(binding.scope?.orgId !== undefined ? { orgId: binding.scope.orgId } : {}),
    ...(binding.scope?.region !== undefined ? { region: binding.scope.region } : {}),
    ...(binding.scope?.scenario !== undefined ? { scenario: binding.scope.scenario } : {}),
    ...(binding.scope?.edc !== undefined ? { edc: binding.scope.edc } : {}),
    ...(binding.scope?.locale !== undefined ? { locale: binding.scope.locale } : {}),
    boundAt: binding.issuedAt,
    ...(binding.records !== undefined ? { records: binding.records } : {}),
    ...(binding.release !== undefined ? { release: binding.release } : {}),
    bindId: binding.bindId,
    bindDigest: binding.bindDigest,
    bindingEpoch: binding.bindingEpoch,
    declaration: binding.declaration ?? 'consumes',
    bindingMode: 'service',
    validUntil: binding.validUntil,
    ...(binding.excluded !== undefined ? { excluded: binding.excluded } : {}),
    ...(binding.audience !== undefined ? { audience: binding.audience } : {}),
  };
}

/** 查派发意图 dispatch-<runId> 是否已存在；只读。 */
export function outboxDispatchExists(db: PgConnection, runId: string): boolean {
  return db.prepare('SELECT 1 FROM outbox_messages WHERE message_id=?').get(`dispatch-${runId}`) !== undefined;
}

/** 在一个调用里把绑定写回 Run 并补入派发消息（调用方必须已开事务）：
 *  - Run 不存在 → RUN_NOT_FOUND；state 非 QUEUED → RUN_NOT_QUEUED（均零写入）；
 *  - 已有绑定：bindId 与 bindDigest 都相同 → 派发消息缺失才补入并返回 SAME；否则 CONFLICT；
 *  - 没有绑定：按读到的修订号条件更新（run_id 与 revision 都匹配才写）——写 knowledge、
 *    修订号加一、updated_at 置 now，再补入派发消息返回 APPLIED；条件不命中（并发改了
 *    修订号）返回 CONFLICT 且零写入。
 *  副作用：至多一次 runs 行更新与一次派发消息入队（经 enqueueDispatch）。 */
export function runApplyKnowledge(
  db: PgConnection,
  runId: string,
  binding: RunKnowledgeBindingResult,
  now: string,
  enqueueDispatch: () => void,
): RunKnowledgeApplyResult {
  const row = db
    .prepare('SELECT state, revision, body FROM runs WHERE run_id=?')
    .get(runId) as { state: string; revision: number; body: string } | undefined;
  if (row === undefined) return 'RUN_NOT_FOUND';
  if (row.state !== 'QUEUED') return 'RUN_NOT_QUEUED';
  const record = JSON.parse(row.body) as RunRecord;
  const knowledge = record.knowledge as RunKnowledgeRecord | undefined;
  if (knowledge?.bindId !== undefined || knowledge?.bindDigest !== undefined) {
    if (knowledge?.bindId !== binding.bindId || knowledge?.bindDigest !== binding.bindDigest) return 'CONFLICT';
    if (!outboxDispatchExists(db, runId)) enqueueDispatch();
    return 'SAME';
  }
  const nextRevision = Number(row.revision) + 1;
  const next: RunRecord = {
    ...record,
    snapshot: { ...record.snapshot, revision: nextRevision },
    knowledge: knowledgeOfBinding(binding),
    updatedAt: now,
  };
  const updated = db
    .prepare('UPDATE runs SET body=?, revision=?, updated_at=? WHERE run_id=? AND revision=?')
    .run(canonical(next), nextRevision, now, runId, Number(row.revision));
  if (Number(updated.changes) !== 1) return 'CONFLICT';
  enqueueDispatch();
  return 'APPLIED';
}

/** 派发前重绑写回（调用方必须已开事务）：只对仍 QUEUED 且未请求取消的 Run，按读到的修订号 CAS
 *  更新 runs.body 的 knowledge 与 snapshot.revision，并写入 refreshKey 标记；状态或修订竞争失败
 *  返回 false 且零写入。不写 run_events（与 runApplyKnowledge 同口径：runs.body 增量更新，不从
 *  事件重放重建）。 */
export function runRefreshKnowledgeBinding(
  db: PgConnection,
  runId: string,
  binding: RunKnowledgeBindingResult,
  refreshKey: string,
  now: string,
): boolean {
  const row = db
    .prepare('SELECT state, revision, body FROM runs WHERE run_id=?')
    .get(runId) as { state?: unknown; revision?: unknown; body?: unknown } | undefined;
  if (row === undefined || String(row.state) !== 'QUEUED') return false;
  const current = JSON.parse(String(row.body)) as RunRecord;
  const revision = Number(row.revision);
  if (current.snapshot.revision !== revision || current.snapshot.cancelRequested) return false;
  const knowledge: RunKnowledgeRecord & { refreshKey: string } = { ...knowledgeOfBinding(binding), refreshKey };
  const next: RunRecord = {
    ...current,
    snapshot: { ...current.snapshot, revision: revision + 1 },
    knowledge,
    updatedAt: now,
  };
  const updated = db
    .prepare('UPDATE runs SET body=?, revision=?, updated_at=? WHERE run_id=? AND revision=?')
    .run(canonical(next), revision + 1, now, runId, revision);
  return Number(updated.changes) === 1;
}
