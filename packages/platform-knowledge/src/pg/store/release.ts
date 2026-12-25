/** 发布与撤回：releaseInsert / releaseGet / releasePointer / releasePointerSwitch /
 *  releaseWithdraw / releaseWithdrawal。
 *
 *  从 pg-knowledge-store.ts 逐字搬移，逻辑与 SQL 未改。
 */
import { randomUUID } from 'node:crypto';
import { canonical } from '../../schema.js';
import type { KnowledgeReleaseEntry, KnowledgeReleasePointer, KnowledgeReleaseRecord } from '../../learning.js';
import type { RevocationCode } from '../../feedback.js';
import type { ImpactIndexRow, ImpactIndexScope, ImpactIndexStatus, ReleaseTombstoneRow } from '../../store.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function decodeRelease(row: PgRow): KnowledgeReleaseRecord {
  return {
    releaseId: String(row.release_id),
    pluginId: String(row.plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    audience: String(row.audience),
    entries: JSON.parse(String(row.entries)) as KnowledgeReleaseEntry[],
    manifestDigest: String(row.manifest_digest),
    ...(row.eval_report_ref === null || row.eval_report_ref === undefined ? {} : { evalReportRef: String(row.eval_report_ref) }),
    approver: String(row.approver),
    ...(row.prev_release_id === null ? {} : { prevReleaseId: String(row.prev_release_id) }),
    state: String(row.state) as KnowledgeReleaseRecord['state'],
    stage: String(row.stage ?? 'STAGED') as KnowledgeReleaseRecord['stage'],
    createdAt: String(row.created_at),
  };
}

export function releaseInsert(conn: PgKnowledgeConn, record: KnowledgeReleaseRecord): void {
  conn.execute(
    "INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,eval_report_ref,approver,prev_release_id,state,stage,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'CURRENT','STAGED',?)",
    [
      record.releaseId, record.pluginId, record.orgId, record.region, record.audience,
      canonical(record.entries), record.manifestDigest, record.evalReportRef ?? null,
      record.approver, record.prevReleaseId ?? null, record.createdAt,
    ],
  );
}

export function releaseGet(conn: PgKnowledgeConn, releaseId: string, includeWithdrawals = false): KnowledgeReleaseRecord | undefined {
  // 单条 SQL 同时读取发布状态和逐条撤回事实，避免清单逐项往返或跨快照拼接。
    const sql = includeWithdrawals ? `
    SELECT r.*, COALESCE((
      SELECT jsonb_agg(jsonb_build_object('knowledgeId', e.item->>'knowledgeId', 'revision', e.item->'revision') ORDER BY e.pos)
        FROM jsonb_array_elements(r.entries::jsonb) WITH ORDINALITY AS e(item, pos)
       WHERE EXISTS (
         SELECT 1 FROM knowledge_release_withdrawals w
          WHERE w.knowledge_id = e.item->>'knowledgeId' AND w.revision = (e.item->>'revision')::bigint
            AND w.org_id = r.org_id AND w.region = r.region
       )
    ), '[]'::jsonb)::text AS withdrawn_entries
    FROM knowledge_releases r WHERE r.release_id=?`
    : 'SELECT * FROM knowledge_releases WHERE release_id=?';
  const row = conn.query(sql, [releaseId])[0];
  if (!row) return undefined;
  const release = decodeRelease(row);
  if (includeWithdrawals) release.withdrawnEntries = JSON.parse(String(row.withdrawn_entries));
  return release;
}

/** 清单面列表（store.ts releasesList 同契约）：撤回影响面按「仍 CURRENT 且引用同一 knowledge@revision」计算。 */
export function releasesList(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
  options: { state?: KnowledgeReleaseRecord['state']; limit?: number; after?: { createdAt: string; releaseId: string } } = {},
): KnowledgeReleaseRecord[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const args: Array<string | number> = [tenant.orgId ?? '', tenant.region ?? '', pluginId];
  let where = 'org_id=? AND region=? AND plugin_id=?';
  if (options.state) {
    where += ' AND state=?';
    args.push(options.state);
  }
  // 与 ORDER BY 完全同序。不能用 OFFSET，翻页期间状态变化会移动下一页的边界。
  if (options.after) {
    where += ' AND (created_at < ? OR (created_at = ? AND release_id > ?))';
    args.push(options.after.createdAt, options.after.createdAt, options.after.releaseId);
  }
  const rows = conn.query(
    `SELECT * FROM knowledge_releases WHERE ${where} ORDER BY created_at DESC,release_id ASC LIMIT ?`,
    [...args, limit],
  );
  return rows.map((row) => decodeRelease(row));
}

export function releasePointer(conn: PgKnowledgeConn, pluginId: string, tenant: { orgId?: string; region?: string }): KnowledgeReleasePointer | undefined {
  const row = conn.query(
    `SELECT p.release_id AS release_id, p.version AS version, r.manifest_digest AS manifest_digest
     FROM knowledge_release_pointers p JOIN knowledge_releases r ON r.release_id=p.release_id
     WHERE p.plugin_id=? AND p.org_id=? AND p.region=?`,
    [pluginId, tenant.orgId ?? '', tenant.region ?? ''],
  )[0];
  if (!row) return undefined;
  return { releaseId: String(row.release_id), version: Number(row.version), manifestDigest: String(row.manifest_digest) };
}

/** expectedVersion 原子切换：无指针时 expectedVersion 必须 0（首写靠主键冲突保证恰一成功）；
 *  有指针时 CAS 由 `UPDATE ... WHERE version=?` 单语句保证。 */
export function releasePointerSwitch(
  conn: PgKnowledgeConn,
  pluginId: string,
  tenant: { orgId?: string; region?: string },
  releaseId: string,
  manifestDigest: string,
  expectedVersion: number,
): KnowledgeReleasePointer {
  const now = new Date().toISOString();
  if (expectedVersion === 0) {
    const inserted = conn.execute(
      'INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?) ON CONFLICT DO NOTHING',
      [pluginId, tenant.orgId ?? '', tenant.region ?? '', releaseId, now],
    );
    if (inserted !== 1) throw new Error('RELEASE_VERSION_STALE');
    return { releaseId, version: 1, manifestDigest };
  }
  const changes = conn.execute(
    'UPDATE knowledge_release_pointers SET release_id=?, version=version+1, updated_at=? WHERE plugin_id=? AND org_id=? AND region=? AND version=?',
    [releaseId, now, pluginId, tenant.orgId ?? '', tenant.region ?? '', expectedVersion],
  );
  if (changes !== 1) throw new Error('RELEASE_VERSION_STALE');
  return { releaseId, version: expectedVersion + 1, manifestDigest };
}

export function releaseWithdraw(conn: PgKnowledgeConn, releaseId: string, entries: KnowledgeReleaseEntry[], reason: string, code: RevocationCode = 'OTHER'): void {
  conn.transaction(() => {
    const withdrawnAt = new Date().toISOString();
    conn.execute("UPDATE knowledge_releases SET state='WITHDRAWN' WHERE release_id=? AND state='CURRENT'", [releaseId]);
    const row = conn.query('SELECT state,org_id,region,audience FROM knowledge_releases WHERE release_id=?', [releaseId])[0];
    if (!row || String(row.state) !== 'WITHDRAWN') throw new Error('RELEASE_WITHDRAW_CONFLICT');
    const orgId = String(row.org_id ?? '');
    const region = String(row.region ?? '');
    const audience = String(row.audience);
    // entries 不带受众字段：接收者取发布受众 + 租户标识，去重后落 JSON，不伪造 per-entry 接收者。
    const recipients = Array.from(new Set([
      audience,
      ...(orgId ? [`org:${orgId}`] : []),
      ...(region ? [`region:${region}`] : []),
    ]));
    // 知识库看不到 Run：在途阻断如实记为本次失效的发布条目数与 id，不谎称已阻断具体 Run。
    const inFlightBlocks = canonical({
      runBlocking: 'UNAVAILABLE',
      releaseEntryCount: entries.length,
      releaseEntries: entries.map((entry) => ({ knowledgeId: entry.knowledgeId, revision: entry.revision })),
    });
    for (const entry of entries) {
      conn.execute(
        'INSERT INTO knowledge_release_withdrawals(release_id,org_id,region,knowledge_id,revision,reason,code,withdrawn_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
        [releaseId, orgId, region, entry.knowledgeId, entry.revision, reason, code, withdrawnAt],
      );
      // 水位只取本租户命名空间（K-14：有租户精确匹配，'' 上下文经 COALESCE 匹配 ''/NULL 旧行），不取全库最高修订。
      const maxRev = conn.query(
        "SELECT MAX(revision) AS rev FROM knowledge_revisions WHERE id=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?",
        [entry.knowledgeId, orgId, region],
      )[0];
      const watermark = maxRev?.rev === null || maxRev?.rev === undefined ? entry.revision : Number(maxRev.rev);
      // cache_invalidated=false：库内无发布指针/条目缓存与按发布建立的检索索引，撤回靠台账读取期失效。
      conn.execute(
        'INSERT INTO knowledge_release_tombstones(tombstone_id,release_id,org_id,region,audience,knowledge_id,revision,watermark,recipients,in_flight_blocks,cache_invalidated,reason,code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
        [
          randomUUID(), releaseId, orgId, region, audience, entry.knowledgeId, entry.revision, watermark,
          canonical(recipients), inFlightBlocks, 0, reason, code, withdrawnAt,
        ],
      );
    }
  });
}

/** KNW-28：撤回墓碑行解码。 */
function decodeReleaseTombstone(row: PgRow): ReleaseTombstoneRow {
  return {
    tombstoneId: String(row.tombstone_id),
    releaseId: String(row.release_id),
    orgId: String(row.org_id),
    region: String(row.region),
    audience: String(row.audience),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    watermark: Number(row.watermark),
    recipients: JSON.parse(String(row.recipients)) as string[],
    inFlightBlocks: JSON.parse(String(row.in_flight_blocks)) as ReleaseTombstoneRow['inFlightBlocks'],
    cacheInvalidated: row.cache_invalidated === true || Number(row.cache_invalidated) === 1,
    reason: String(row.reason),
    code: String(row.code) as RevocationCode,
    createdAt: String(row.created_at),
  };
}

/** KNW-28：撤回墓碑查询；不传 releaseId 时返回全部（按撤回时间倒序）。 */
export function releaseTombstones(conn: PgKnowledgeConn, releaseId?: string): ReleaseTombstoneRow[] {
  return (releaseId === undefined
    ? conn.query('SELECT * FROM knowledge_release_tombstones ORDER BY created_at DESC,tombstone_id', [])
    : conn.query('SELECT * FROM knowledge_release_tombstones WHERE release_id=? ORDER BY tombstone_id', [releaseId])
  ).map(decodeReleaseTombstone);
}

/** 撤回判定（store.ts releaseWithdrawal 同契约）：带租户命名空间时按 (org_id,region) 精确归属，
 *  不带时保持全局视图（仅无租户上下文的调用方使用；存量未回填行按 '' 归属）。 */
export function releaseWithdrawal(conn: PgKnowledgeConn, knowledgeId: string, revision: number, tenant?: { orgId?: string; region?: string }): { releaseId: string; reason: string; code: RevocationCode } | undefined {
  const sql = tenant === undefined
    ? 'SELECT release_id,reason,code FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? LIMIT 1'
    : 'SELECT release_id,reason,code FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? LIMIT 1';
  const args = tenant === undefined ? [knowledgeId, revision] : [knowledgeId, revision, tenant.orgId ?? '', tenant.region ?? ''];
  const row = conn.query(sql, args)[0];
  return row
    ? { releaseId: String(row.release_id), reason: String(row.reason), code: (row.code === null ? 'OTHER' : String(row.code)) as RevocationCode }
    : undefined;
}

/** KNW-26：影响索引行解码；scope/affected_release_ids 按 JSON 文本原字节保存。 */
function decodeImpactIndex(row: PgRow): ImpactIndexRow {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    impactId: String(row.impact_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    changeKind: String(row.change_kind) as ImpactIndexRow['changeKind'],
    scope: JSON.parse(String(row.scope)) as ImpactIndexScope,
    affectedReleaseIds: JSON.parse(String(row.affected_release_ids)) as string[],
    status: String(row.status) as ImpactIndexStatus,
    createdAt: String(row.created_at),
  };
}

/** 同一 (tenant, knowledge, revision, changeKind) 只记一条影响；重复变更事件返回原行。
 *  v19（STG-08）：租户未显式给出时按所属修订回填。 */
export function impactIndexInsert(conn: PgKnowledgeConn, value: ImpactIndexRow): { record: ImpactIndexRow; duplicate: boolean } {
  const revisionTenant = value.orgId === undefined || value.region === undefined
    ? conn.query('SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? LIMIT 1', [value.knowledgeId, value.revision])[0]
    : undefined;
  const orgId = value.orgId ?? (revisionTenant?.org_id === null || revisionTenant?.org_id === undefined ? 'default' : String(revisionTenant.org_id));
  const region = value.region ?? (revisionTenant?.region === null || revisionTenant?.region === undefined ? 'default' : String(revisionTenant.region));
  const existing = conn.query(
    'SELECT * FROM knowledge_impact_index WHERE org_id=? AND knowledge_id=? AND revision=? AND change_kind=? LIMIT 1',
    [orgId, value.knowledgeId, value.revision, value.changeKind],
  )[0];
  if (existing) return { record: decodeImpactIndex(existing), duplicate: true };
  conn.execute(
    'INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [
      orgId, region, value.impactId, value.knowledgeId, value.revision, value.changeKind,
      canonical(value.scope), canonical(value.affectedReleaseIds), value.status, value.createdAt,
    ],
  );
  return { record: { ...value, orgId, region }, duplicate: false };
}

/** 影响索引查询：按租户/知识/修订/状态过滤；未给租户时保持全局视图（调用方负责租户范围判定）。 */
export function impactIndexList(
  conn: PgKnowledgeConn,
  options: { orgId?: string; region?: string; knowledgeId?: string; revision?: number; status?: ImpactIndexStatus; limit?: number } = {},
): ImpactIndexRow[] {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (options.orgId !== undefined) { clauses.push('org_id=?'); args.push(options.orgId); }
  if (options.region !== undefined) { clauses.push('region=?'); args.push(options.region); }
  if (options.knowledgeId !== undefined) { clauses.push('knowledge_id=?'); args.push(options.knowledgeId); }
  if (options.revision !== undefined) { clauses.push('revision=?'); args.push(options.revision); }
  if (options.status !== undefined) { clauses.push('status=?'); args.push(options.status); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return conn.query(
    `SELECT * FROM knowledge_impact_index ${where} ORDER BY created_at DESC, impact_id DESC LIMIT ?`,
    [...args, options.limit ?? 100],
  ).map(decodeImpactIndex);
}
