/** KNW-26：变更事件（套件换版、翻译版本等）落影响索引并发重评请求的 PG 版。
 *
 *  与 SQLite 口 store.ts:2627 recordChangeImpact 同语义：
 *  - 影响范围取记录自身的区域/项目，受影响发布按「仍 CURRENT 且引用同一 knowledge@revision」
 *    逐条计算（与撤回同口径）；CURRENT 发布清单按 releasesList 同排序同 LIMIT 50 截取；
 *  - 重评请求与 feedback-ledger.requestRevalidation 写同一张 knowledge_revalidation_requests 表
 *    与同一个 REVALIDATION_REQUESTED 事件；库层没有操作者主体，requestedBy 固定为系统写者标识；
 *  - 同一 (knowledge_id, revision, ...) 幂等语义由 impactIndexInsert / OPEN 请求检查保持。
 */
import { randomUUID } from 'node:crypto';
import type { KnowledgeRecord } from '../../schema.js';
import type { ImpactChangeKind, RevalidationRequestRow } from '../../store.js';
import type { PgKnowledgeConn } from './connection.js';
import * as coreCrud from './core-crud.js';
import * as release from './release.js';
import * as auditChain from './audit-chain.js';

/** 换版影响登记：返回本次是否新写入了影响索引行（重复写返回 false）。 */
export function recordChangeImpact(
  conn: PgKnowledgeConn,
  input: {
    knowledgeId: string;
    revision: number;
    changeKind: ImpactChangeKind;
    /** 发起变更的系统写者标识：来自服务代码，不来自调用方输入。 */
    actor: string;
    /** 受影响发布的引用修订：缺省取本次修订；翻译版本变更指向被替代的旧修订。 */
    affectedRevision?: number;
  },
): boolean {
  const record: KnowledgeRecord | undefined = coreCrud.get(conn, input.knowledgeId, input.revision);
  if (!record) return false;
  // K-09：影响索引、重评请求与审计事件三处写入放同一事务；审计事件透传租户命名空间
  // （修订行键是 COALESCE '' 口径），跨租户同名时审计抛错即整体回滚，不再部分写入。
  const namespace = { orgId: record.orgId ?? '', region: record.region ?? '' };
  // 受影响发布：仍 CURRENT 且引用同一 knowledge@revision（releasesList 同排序同上限，读侧一致）。
  const affectedReleaseIds = record.pluginId === undefined
    ? []
    : conn
      .query(
        "SELECT release_id, entries FROM knowledge_releases WHERE org_id=? AND region=? AND plugin_id=? AND state='CURRENT' ORDER BY created_at DESC,release_id LIMIT 50",
        [record.orgId ?? '', record.region ?? '', record.pluginId],
      )
      .filter((row) => {
        const entries = JSON.parse(String(row.entries)) as Array<{ knowledgeId: string; revision: number }>;
        return entries.some((entry) => entry.knowledgeId === input.knowledgeId && entry.revision === (input.affectedRevision ?? input.revision));
      })
      .map((row) => String(row.release_id));
  return conn.transaction(() => {
    const written = release.impactIndexInsert(conn, {
      orgId: record.orgId ?? 'default',
      region: record.region ?? 'default',
      impactId: randomUUID(),
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      changeKind: input.changeKind,
      scope: {
        audiences: [],
        regions: record.region !== undefined ? [record.region] : [],
        projects: record.projectId !== undefined && record.projectId !== '' ? [record.projectId] : [],
      },
      affectedReleaseIds,
      status: 'PENDING_VALIDATION',
      createdAt: new Date().toISOString(),
    });
    // 共享记录没有插件归属，重评队列按插件+租户过滤，因此只记影响索引、不发插件域请求。
    if (record.pluginId !== undefined) {
      const request: RevalidationRequestRow = {
        requestId: randomUUID(),
        orgId: record.orgId ?? '',
        region: record.region ?? '',
        pluginId: record.pluginId,
        knowledgeId: input.knowledgeId,
        revision: input.revision,
        reasonCode: 'OUTDATED',
        note: input.changeKind,
        requestedBy: input.actor,
        state: 'OPEN',
        createdAt: new Date().toISOString(),
      };
      const existing = conn.query(
        "SELECT request_id FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? AND state='OPEN'",
        [input.knowledgeId, input.revision, namespace.orgId, namespace.region],
      )[0];
      if (existing === undefined) {
        conn.execute(
          'INSERT INTO knowledge_revalidation_requests(request_id,org_id,region,plugin_id,knowledge_id,revision,reason_code,note,requested_by,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          [
            request.requestId, request.orgId, request.region, request.pluginId, request.knowledgeId, request.revision,
            request.reasonCode, request.note ?? null, request.requestedBy, request.state, request.createdAt,
          ],
        );
        auditChain.event(conn, conn.anchorState, input.knowledgeId, input.revision, 'REVALIDATION_REQUESTED', {
          requestId: request.requestId,
          reasonCode: 'OUTDATED',
          requestedBy: input.actor,
        }, namespace);
      }
    }
    return !written.duplicate;
  });
}
