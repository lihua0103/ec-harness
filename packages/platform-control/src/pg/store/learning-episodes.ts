/** PostgreSQL 版学习个案（learning_episodes）只读查询：SQL 文本与 SQLite 版
 *  （src/store.ts 的 PlatformStore.learningEpisodesByProject / learningEpisodesByState）
 *  同口径，差异集中在方言：
 *  - BIGINT 列（claim_epoch）经 pg 驱动回读为字符串，解码处统一 Number()；
 *  - budget 为 JSON 文本，解码用 JSON.parse，缺省回退 { max: 0, used: 0 }；
 *  - 排序沿用 SQLite 版的 created_at 升序。
 *  全部函数收 conn 参数；只读方法不自带事务。 */
import type { PgConnection, PgRow } from '../pg-connection.js';
import type { LearningEpisodeRecord, LearningEpisodeState } from '../../store.js';

// ── 解码：与 SQLite 版逐字段同口径（行来自 pg 驱动，BIGINT 为字符串）──────────────────

const decodeLearningEpisodeRow = (row: PgRow): LearningEpisodeRecord => ({
  episodeId: String(row.episode_id),
  sourceEventId: String(row.source_event_id),
  contributor: String(row.contributor),
  projectionVersion: String(row.projection_version),
  runId: String(row.run_id),
  pluginId: String(row.plugin_id),
  ...(row.project_id ? { projectId: String(row.project_id) } : {}),
  state: String(row.state) as LearningEpisodeState,
  budget: row.budget ? JSON.parse(String(row.budget)) : { max: 0, used: 0 },
  ...(row.lease_holder ? { leaseHolder: String(row.lease_holder) } : {}),
  claimEpoch: Number(row.claim_epoch),
  ...(row.expires_at ? { expiresAt: String(row.expires_at) } : {}),
  ...(row.decision_digest ? { decisionDigest: String(row.decision_digest) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** 某项目的全部学习个案，按 created_at 升序；没有返回空数组。只读。 */
export function learningEpisodesByProject(
  conn: PgConnection,
  projectId: string,
): LearningEpisodeRecord[] {
  const rows = conn
    .prepare('SELECT * FROM learning_episodes WHERE project_id=? ORDER BY created_at')
    .all(projectId);
  return rows.map((row) => decodeLearningEpisodeRow(row));
}

/** 某状态的全部学习个案，按 created_at 升序；没有返回空数组。只读。 */
export function learningEpisodesByState(
  conn: PgConnection,
  state: LearningEpisodeState,
): LearningEpisodeRecord[] {
  const rows = conn
    .prepare('SELECT * FROM learning_episodes WHERE state=? ORDER BY created_at')
    .all(state);
  return rows.map((row) => decodeLearningEpisodeRow(row));
}
