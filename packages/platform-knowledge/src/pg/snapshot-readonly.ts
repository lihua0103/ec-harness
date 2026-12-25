/** 只读知识快照的 PostgreSQL 适配：退役 `snapshot-readonly` 的 SQLite 文件口后，控制面在创建
 *  Run 时经 PG store 的只读连接取得“实际修订集合”。
 *
 *  语义与 `../snapshot-readonly.ts` 逐条对齐：只读、绝不写入；摘要公式同为
 *  digest({context, records:[{knowledgeId,revision,contentDigest}]})；发布指针存在时取发布清单
 *  条目（剔除撤回台账/非 ACTIVE/不可见/摘要不符/待重验）并并入当前 project 域 ACTIVE 条目；
 *  无指针时按活库 ACTIVE 语义；坏指针失败关闭（undefined），绝不回落活库 ACTIVE。
 *
 *  连接取自 PgKnowledgeStore 下发的 `PgKnowledgeConn` 契约（与本包 `pg/store/*` 各域函数同一口径）：
 *  主类的 query 是私有的，域函数只依赖该契约，测试亦按既有 PG 合同测试经 `(store as any).conn` 取用。
 *  行值按 PG 驱动返回：BIGINT 为字符串，故 revision/version 统一 Number() 归一。
 */
import { digest, validateContext, type KnowledgeContext } from '../schema.js';
import type { KnowledgeRef } from '../evidence.js';
import type { KnowledgeReleasePointer } from '../learning.js';
import type { PreferenceRef } from '../preferences.js';
import type { KnowledgeSnapshot, ReadOnlySnapshot } from '../snapshot-readonly.js';
import type { PgKnowledgeConn, PgRow } from './store/connection.js';

interface RevisionRow {
  id: string;
  revision: number | string;
  digest: string;
  state: string;
  scope: string;
  plugin_id: string | null;
  project_id: string | null;
  org_id: string | null;
  region: string | null;
}

function tableExists(conn: PgKnowledgeConn, name: string): boolean {
  return (
    conn.query(
      'SELECT 1 AS present FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=?',
      [name],
    ).length > 0
  );
}

/** 记录对当前上下文可见（K-14：租户键精确匹配——NULL/'' 旧行归入无租户命名空间，
 *  只对无租户上下文可见，不再对任意上下文 fail-open）。 */
function visibleRow(
  row: Pick<RevisionRow, 'scope' | 'plugin_id' | 'project_id' | 'org_id' | 'region'>,
  context: KnowledgeContext,
): boolean {
  if (String(row.org_id ?? '') !== String(context.orgId ?? '')) return false;
  if (String(row.region ?? '') !== String(context.region ?? '')) return false;
  return (
    row.scope === 'shared' ||
    (row.plugin_id === context.pluginId && (row.scope === 'plugin' || row.project_id === (context.projectId ?? null)))
  );
}

/** 发布感知路径：指针存在时快照 = 清单条目 ∪ 当前 project 域 ACTIVE 条目。
 *  三态返回与 SQLite 口一致：undefined=无发布指针（回落活库 ACTIVE）；null=有指针但坏（失败关闭）；
 *  数组=正常快照条目。 */
function snapshotFromRelease(
  conn: PgKnowledgeConn,
  context: KnowledgeContext,
  tenantKey: { orgId: string; region: string },
): KnowledgeRef[] | null | undefined {
  if (!tableExists(conn, 'knowledge_release_pointers') || !tableExists(conn, 'knowledge_releases')) return undefined;
  const pointer = conn.query(
    'SELECT release_id FROM knowledge_release_pointers WHERE plugin_id=? AND org_id=? AND region=?',
    [context.pluginId, tenantKey.orgId, tenantKey.region],
  )[0];
  if (!pointer) return undefined;
  const release = conn.query('SELECT entries FROM knowledge_releases WHERE release_id=?', [
    String(pointer.release_id),
  ])[0];
  // F-DANGLING-POINTER：指针行存在但指向的 release 行缺失 = 坏指针，失败关闭，绝不回落活库。
  if (!release) return null;
  let entries: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  try {
    entries = JSON.parse(String(release.entries));
  } catch {
    return null; // 清单正文损坏 = 坏指针
  }
  if (!Array.isArray(entries)) return null; // 清单形状非法不得回活库
  if (entries.length === 0) return []; // 合法空清单 = 空快照，不是坏指针
  const withdrawnTable = tableExists(conn, 'knowledge_release_withdrawals');
  const revalidationTable = tableExists(conn, 'knowledge_revalidation_requests');
  const refs: KnowledgeRef[] = [];
  const seen = new Set<string>();
  let allWithdrawn = true;
  for (const entry of entries) {
    if (typeof entry?.knowledgeId !== 'string' || !Number.isSafeInteger(entry?.revision)) {
      allWithdrawn = false; // 形状非法 = 坏指针
      continue;
    }
    if (seen.has(entry.knowledgeId)) continue;
    seen.add(entry.knowledgeId);
    if (
      withdrawnTable &&
      conn.query(
        'SELECT 1 AS present FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? AND org_id=? AND region=?',
        [entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region],
      ).length > 0
    ) {
      continue; // 合法撤回，不算指针损坏
    }
    allWithdrawn = false;
    // 修订回表按租户命名空间精确取行（K-14：NULL/'' 旧行只在无租户命名空间可见）；
    // 同 (id,revision) 他租户行（kr_namespace 允许并存）不得回表。
    const row = conn.query(
      `SELECT id,revision,digest,state,scope,plugin_id,project_id,org_id,region FROM knowledge_revisions
       WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?`,
      [entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region],
    )[0] as unknown as RevisionRow | undefined;
    if (!row) continue;
    if (row.state !== 'ACTIVE' || row.digest !== entry.contentDigest) continue;
    if (!visibleRow(row, context)) continue;
    if (
      revalidationTable &&
      conn.query(
        "SELECT 1 AS present FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? AND state='OPEN'",
        [entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region],
      ).length > 0
    ) {
      continue; // H03-02：待重验不可消费
    }
    refs.push({ knowledgeId: row.id, revision: Number(row.revision), contentDigest: row.digest });
  }
  // P0-10：并入当前 project 域 ACTIVE 条目（清单未覆盖的 project 专属方法不丢失）。
  // 与清单条目同一撤回/待重验闸门（K-03）：已撤回或 OPEN 重验的 project 条目不得并入快照。
  if (context.projectId !== undefined && tableExists(conn, 'knowledge_revisions')) {
    const withdrawExclude = withdrawnTable
      ? `AND NOT EXISTS (SELECT 1 FROM knowledge_release_withdrawals w
           WHERE w.knowledge_id=r.id AND w.revision=r.revision AND w.org_id=? AND w.region=?)`
      : '';
    const revalExclude = revalidationTable
      ? `AND NOT EXISTS (SELECT 1 FROM knowledge_revalidation_requests rr
           WHERE rr.knowledge_id=r.id AND rr.revision=r.revision AND rr.org_id=? AND rr.region=? AND rr.state='OPEN')`
      : '';
    const projectRows = conn.query(
      `SELECT id, revision, digest FROM knowledge_revisions r WHERE r.state='ACTIVE'
         AND r.scope='project' AND r.plugin_id=? AND r.project_id=?
         AND COALESCE(r.org_id,'')=? AND COALESCE(r.region,'')=?
         ${withdrawExclude}
         ${revalExclude}
         AND NOT EXISTS (
           SELECT 1 FROM knowledge_revisions newer WHERE newer.id=r.id AND newer.revision>r.revision
             AND newer.state='ACTIVE' AND newer.scope='project' AND newer.plugin_id=r.plugin_id
             AND newer.project_id=r.project_id AND COALESCE(newer.org_id,'')=?
             AND COALESCE(newer.region,'')=?)
         ORDER BY r.id`,
      [
        context.pluginId,
        context.projectId,
        tenantKey.orgId,
        tenantKey.region,
        ...(withdrawExclude ? [tenantKey.orgId, tenantKey.region] : []),
        ...(revalExclude ? [tenantKey.orgId, tenantKey.region] : []),
        tenantKey.orgId,
        tenantKey.region,
      ],
    ) as Array<{ id: string; revision: number | string; digest: string }>;
    for (const row of projectRows) {
      if (seen.has(String(row.id))) continue;
      seen.add(String(row.id));
      refs.push({ knowledgeId: String(row.id), revision: Number(row.revision), contentDigest: String(row.digest) });
    }
  }
  // H02-04：坏指针（有指针但清单条目全部不存在/摘要不匹配/不可见）→ null，失败关闭。
  if (refs.length === 0 && !allWithdrawn) return null;
  return refs;
}

/** 库/表缺失或不可读时返回 undefined——调用方如实记录“未绑定”，不猜测。 */
export function readSnapshot(conn: PgKnowledgeConn, context: KnowledgeContext): ReadOnlySnapshot | undefined {
  validateContext(context);
  try {
    if (!tableExists(conn, 'knowledge_revisions')) return undefined;
    const tenantKey = { orgId: context.orgId ?? '', region: context.region ?? '' };
    const releaseRefs = snapshotFromRelease(conn, context, tenantKey);
    if (releaseRefs === null) return undefined; // 坏指针失败关闭，不回活库 ACTIVE。
    const cleanContext = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined));
    if (releaseRefs) {
      return { snapshotDigest: digest({ context: cleanContext, records: releaseRefs }), total: releaseRefs.length, context, records: releaseRefs };
    }
    const columns = new Set(
      conn
        .query('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?', [
          'knowledge_revisions',
        ])
        .map((row) => String(row.column_name)),
    );
    const tenants: string[] = [];
    const args: unknown[] = [context.pluginId, context.pluginId, context.projectId ?? ''];
    if (columns.has('org_id') && context.orgId !== undefined) {
      tenants.push("COALESCE(r.org_id,'')=?");
      args.push(context.orgId);
    }
    if (columns.has('region') && context.region !== undefined) {
      tenants.push("COALESCE(r.region,'')=?");
      args.push(context.region);
    }
    const tenantClause = tenants.length ? `AND ${tenants.join(' AND ')}` : '';
    const innerTenants: string[] = [];
    const innerArgs: unknown[] = [];
    if (columns.has('org_id') && context.orgId !== undefined) {
      innerTenants.push("COALESCE(newer.org_id,'')=?");
      innerArgs.push(context.orgId);
    }
    if (columns.has('region') && context.region !== undefined) {
      innerTenants.push("COALESCE(newer.region,'')=?");
      innerArgs.push(context.region);
    }
    const innerTenantClause = innerTenants.length ? `AND ${innerTenants.join(' AND ')}` : '';
    // H03-02：活库快照同样排除 OPEN 重验项（待重验 = 不可消费）。
    const revalExclude = tableExists(conn, 'knowledge_revalidation_requests')
      ? `AND NOT EXISTS (SELECT 1 FROM knowledge_revalidation_requests rr
           WHERE rr.knowledge_id=r.id AND rr.revision=r.revision AND rr.state='OPEN')`
      : '';
    const rows = conn.query(
      `SELECT id, revision, digest FROM knowledge_revisions r WHERE r.state='ACTIVE' AND (
        r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
        OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
      ${tenantClause}
      ${revalExclude}
      AND NOT EXISTS (
        SELECT 1 FROM knowledge_revisions newer WHERE newer.id = r.id AND newer.revision > r.revision
        AND newer.state='ACTIVE' AND (newer.scope='shared' OR (newer.plugin_id=? AND newer.scope='plugin')
        OR (newer.plugin_id=? AND newer.project_id=? AND newer.scope='project'))
        ${innerTenantClause})
      ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, r.id`,
      [
        ...(args as Array<string>),
        context.pluginId,
        context.pluginId,
        context.projectId ?? '',
        ...(innerArgs as Array<string>),
      ],
    ) as Array<{ id: string; revision: number | string; digest: string }>;
    const records: KnowledgeRef[] = rows.map((row) => ({
      knowledgeId: String(row.id),
      revision: Number(row.revision),
      contentDigest: String(row.digest),
    }));
    return { snapshotDigest: digest({ context: cleanContext, records }), total: rows.length, context, records };
  } catch {
    return undefined;
  }
}

/** 控制面绑定当前发布指针（只读）。目标表缺失（旧库）→ undefined，不猜测。 */
export function readReleasePointer(
  conn: PgKnowledgeConn,
  pluginId: string,
  tenant: { orgId?: string; region?: string },
): KnowledgeReleasePointer | undefined {
  try {
    if (!tableExists(conn, 'knowledge_release_pointers')) return undefined;
    const row = conn.query(
      `SELECT p.release_id AS release_id, p.version AS version, r.manifest_digest AS manifest_digest
       FROM knowledge_release_pointers p JOIN knowledge_releases r ON r.release_id=p.release_id
       WHERE p.plugin_id=? AND p.org_id=? AND p.region=?`,
      [pluginId, tenant.orgId ?? '', tenant.region ?? ''],
    )[0] as PgRow | undefined;
    return row
      ? { releaseId: String(row.release_id), version: Number(row.version), manifestDigest: String(row.manifest_digest) }
      : undefined;
  } catch {
    return undefined;
  }
}

/** 控制面绑定本人 ACTIVE 偏好的受限引用（只含 key/pluginKey/revision，绝不携带值）。
 *  全局键（plugin_key=''）与插件覆盖（plugin_key=pluginId）都参与；PAUSED/DELETED 不注入。 */
export function readActivePreferenceRefs(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  owner: string,
  pluginId: string,
): PreferenceRef[] {
  try {
    if (!tableExists(conn, 'personal_settings')) return [];
    const rows = conn.query(
      "SELECT key, plugin_key, revision FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND state='ACTIVE' AND (plugin_key='' OR plugin_key=?) ORDER BY plugin_key,key",
      [tenant.orgId ?? '', tenant.region ?? '', owner, pluginId],
    );
    return rows.map((row) => ({
      key: String(row.key),
      pluginKey: String(row.plugin_key),
      revision: Number(row.revision),
    }));
  } catch {
    return [];
  }
}

/** 兼容入口：只需要摘要的调用方使用；绑定完整集合请使用 readSnapshot。 */
export function computeSnapshotDigest(conn: PgKnowledgeConn, context: KnowledgeContext): ReadOnlySnapshot | undefined {
  return readSnapshot(conn, context);
}

/** 快照完整性校验：摘要必须由实际修订集合重新计算得出（纯函数，与 PG 无关）。 */
export function verifySnapshotDigest(snapshot: KnowledgeSnapshot): boolean {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.records)) return false;
  const cleanContext = Object.fromEntries(Object.entries(snapshot.context ?? {}).filter(([, v]) => v !== undefined));
  const body = {
    context: cleanContext,
    records: snapshot.records.map((ref) => ({
      knowledgeId: ref.knowledgeId,
      revision: ref.revision,
      contentDigest: ref.contentDigest,
    })),
  };
  return digest(body) === snapshot.snapshotDigest;
}
