/** ISO-01/ISO-02 隔离取证生产装配：从 store 的 db 兼容视图构造取证服务。走 db 兼容视图的原因：
 *  PG 梯子已建 isolation_evidence 表（schema-ladder.sql）且 PgPlatformStore 把连接伪装成
 *  PgConnection（`?` 自动转 `$n`），service.ts 读证据也用同一句柄（isolationEvidenceList(store.db)），
 *  因此 SQLite 回落与 PG 注入两种装配共用一条写路径，不需要各写一套专用方法。
 *  契约：输入 store 恒定（可以有 db 也可以没有），返回取证服务或 undefined（拿不到 db 时不装配，
 *  http 层对 undefined 的 isolationEvidence 如实回 ISOLATION_EVIDENCE_UNAVAILABLE，不伪造证据）。
 *  探针：生产装配传空探针工厂——取证服务的 collect() 是唯一使用 probes 的方法，空探针下三项
 *  检查只会得到空探针结果（如实记 UNVERIFIED，不编造探针）；recordContainerPilot() 与 list()
 *  不使用探针，落库/读回行为与完整装配一致。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { createIsolationEvidenceService, type IsolationEvidenceService } from './isolation-evidence-service.js';

/** 有 db 就装配取证服务；没有（如 store 句柄缺失）返回 undefined，由 http 层如实拒绝。 */
export function createIsolationEvidenceWiring(
  store: { readonly db?: PgConnection } | undefined,
  now: () => string = () => new Date().toISOString(),
): IsolationEvidenceService | undefined {
  if (store?.db === undefined) return undefined;
  return createIsolationEvidenceService({ db: store.db, probes: () => ({}), now });
}
