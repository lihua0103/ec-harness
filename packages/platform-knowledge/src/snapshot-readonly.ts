/** 只读知识快照（KA11/M1-02）：控制面在创建 Run 时读取知识库并绑定“实际修订集合”。
 *  只读打开、绝不写入——知识库的唯一写者仍是 KnowledgeService（K 合同：执行与状态提交分离）。
 *  摘要公式与 KnowledgeService.snapshot 完全一致：digest({context, records:[{knowledgeId,revision,contentDigest}]})。
 *  v6 发布感知（L3）：(pluginId, org, region) 存在发布指针时，快照取发布清单条目（剔除已撤回台账/非 ACTIVE/
 *  对当前上下文不可见的条目）——“新 Run 绑定新版，同一旧 Run 不漂移”；无指针时保持活库 ACTIVE 语义。
 *  一致性由测试保证（tests/snapshot-readonly.test.mjs 与 service.snapshot 逐字节比对）。
 *  兼容 v1–v5 存储：目标表缺失时按旧语义回退；租户列缺失时不猜测归属。 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { digest, validateContext, type KnowledgeContext } from './schema.js';
import type { KnowledgeRef } from './evidence.js';
import type { KnowledgeReleasePointer } from './learning.js';
import type { PreferenceRef } from './preferences.js';

/** 快照结构：与 KnowledgeService.snapshot() 的存储结构一致，Run 携带它即可重放固定修订集合。 */
export interface KnowledgeSnapshot {
  context: KnowledgeContext;
  records: KnowledgeRef[];
  snapshotDigest: string;
}
export interface ReadOnlySnapshot extends KnowledgeSnapshot {
  /** 参与绑定的 ACTIVE 方法数；0 也是有效绑定（无方法知识时不伪造）。 */
  total: number;
}

interface RevisionRow {
  id: string;
  revision: number;
  digest: string;
  state: string;
  scope: string;
  plugin_id: string | null;
  project_id: string | null;
  org_id: string | null;
  region: string | null;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;
}

/** 记录对当前上下文可见（与 KnowledgeService.visible 同一规则；NULL 租户旧行与 v21 的「未声明」
 *  隔离命名空间 '' 保留本地兼容可见性——不猜测迁移归属）。 */
function visibleRow(row: Pick<RevisionRow, 'scope' | 'plugin_id' | 'project_id' | 'org_id' | 'region'>, context: KnowledgeContext): boolean {
  const unassigned = (value: string | null): boolean => value === null || value === undefined || value === '';
  if (!unassigned(row.org_id) && row.org_id !== (context.orgId ?? null)) return false;
  if (!unassigned(row.region) && row.region !== (context.region ?? null)) return false;
  return (
    row.scope === 'shared' ||
    (row.plugin_id === context.pluginId && (row.scope === 'plugin' || row.project_id === (context.projectId ?? null)))
  );
}

/** 发布感知路径：指针存在时快照 = 清单条目 ∪ 当前 project 域 ACTIVE 条目（剔除已撤回/非 ACTIVE/
 *  不可见/篡改/重复条目）。P0-10：发布指针不再吞没 project 域——清单只覆盖 plugin/shared 方法，
 *  project 专属条目始终随项目上下文注入，避免"发一条试点清单其余知识对全员消失"。
 *  H02-04 三态返回：undefined=无发布指针（合法回落活库 ACTIVE）；null=有指针但坏（清单条目全部
 *  被撤回/摘要不匹配/不可见，且无 project 域条目可并入）→ 失败关闭，绝不回活库 ACTIVE；
 *  数组=正常快照条目。 */
function snapshotFromRelease(
  db: DatabaseSync,
  context: KnowledgeContext,
  tenantKey: { orgId: string; region: string },
): KnowledgeRef[] | null | undefined {
  if (!tableExists(db, 'knowledge_release_pointers') || !tableExists(db, 'knowledge_releases')) return undefined;
  const pointer = db
    .prepare('SELECT release_id FROM knowledge_release_pointers WHERE plugin_id=? AND org_id=? AND region=?')
    .get(context.pluginId, tenantKey.orgId, tenantKey.region);
  if (!pointer) return undefined;
  const release = db
    .prepare('SELECT entries FROM knowledge_releases WHERE release_id=?')
    .get(String((pointer as Record<string, unknown>).release_id));
  // F-DANGLING-POINTER：指针行存在但指向的 release 行缺失 = 坏指针，必须失败关闭（null），
  // 绝不能回落活库 ACTIVE（计划 §10 第 4 点：「故意损坏指针不能退回 LIVE」）。
  if (!release) return null;
  let entries: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  try {
    entries = JSON.parse(String((release as Record<string, unknown>).entries));
  } catch {
    return null; // 清单正文损坏 = 坏指针，失败关闭
  }
  if (!Array.isArray(entries)) return null; // 同上：清单形状非法不得回活库
  // H02-04：合法空清单（发布时 entries 为空）→ 空快照（EMPTY），不是坏指针。
  if (entries.length === 0) return [];
  const withdrawnTable = tableExists(db, 'knowledge_release_withdrawals');
  const withdrawn = db.prepare('SELECT 1 FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=?');
  // H03-02：OPEN 重验请求 = 待重验且不可消费；受管快照必须排除，不能凭旧证据继续注入。
  const revalidationTable = tableExists(db, 'knowledge_revalidation_requests');
  const revalidationOpen = revalidationTable
    ? db.prepare("SELECT 1 FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN'")
    : undefined;
  // v21（STG-08）：主键含租户命名空间，同 (id,revision) 可能在两个租户各有一行——按发布受众的
  // (org,region) 取行，归属不明的旧行（NULL / 未声明 ''）按旧口径仍可见。
  const byRevision = db.prepare(
    `SELECT id,revision,digest,state,scope,plugin_id,project_id,org_id,region FROM knowledge_revisions
       WHERE id=? AND revision=?
         AND (org_id IS NULL OR org_id='' OR org_id=?) AND (region IS NULL OR region='' OR region=?)`,
  );
  const refs: KnowledgeRef[] = [];
  const seen = new Set<string>();
  let allWithdrawn = true; // 空清单视为合法（entries.length===0 已提前返回 []）
  for (const entry of entries) {
    if (typeof entry?.knowledgeId !== 'string' || !Number.isSafeInteger(entry?.revision)) {
      allWithdrawn = false; // 形状非法 = 坏指针
      continue;
    }
    if (seen.has(entry.knowledgeId)) continue;
    seen.add(entry.knowledgeId);
    if (withdrawnTable && withdrawn.get(entry.knowledgeId, entry.revision)) continue; // 合法撤回，不算指针损坏
    allWithdrawn = false;
    const row = byRevision.get(entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region) as RevisionRow | undefined;
    if (!row) continue;
    if (row.state !== 'ACTIVE' || row.digest !== entry.contentDigest) continue;
    if (!visibleRow(row, context)) continue;
    if (revalidationOpen?.get(entry.knowledgeId, entry.revision)) continue; // H03-02：待重验不可消费
    refs.push({ knowledgeId: row.id, revision: row.revision, contentDigest: row.digest });
  }
  // P0-10：并入当前 project 域 ACTIVE 条目（清单未覆盖的 project 专属方法不丢失）。
  if (context.projectId !== undefined && tableExists(db, 'knowledge_revisions')) {
    const projectRows = db
      .prepare(
        `SELECT id, revision, digest FROM knowledge_revisions r WHERE r.state='ACTIVE'
           AND r.scope='project' AND r.plugin_id=? AND r.project_id=?
           AND (r.org_id IS NULL OR r.org_id='' OR r.org_id=?) AND (r.region IS NULL OR r.region='' OR r.region=?)
           AND NOT EXISTS (
             SELECT 1 FROM knowledge_revisions newer WHERE newer.id=r.id AND newer.revision>r.revision
               AND newer.state='ACTIVE' AND newer.scope='project' AND newer.plugin_id=r.plugin_id
               AND newer.project_id=r.project_id AND (newer.org_id IS NULL OR newer.org_id='' OR newer.org_id=?)
               AND (newer.region IS NULL OR newer.region='' OR newer.region=?))
           ORDER BY r.id`,
      )
      .all(
        context.pluginId, context.projectId, tenantKey.orgId, tenantKey.region, tenantKey.orgId, tenantKey.region,
      ) as Array<{ id: string; revision: number; digest: string }>;
    for (const row of projectRows) {
      if (seen.has(String(row.id))) continue;
      seen.add(String(row.id));
      refs.push({ knowledgeId: String(row.id), revision: Number(row.revision), contentDigest: String(row.digest) });
    }
  }
  // H02-04：坏指针（有指针但清单条目存在不存在/摘要不匹配/不可见）→ null，失败关闭，
  // 绝不回活库 ACTIVE。全部被合法撤回、或合法空清单 → 空快照（EMPTY），不算损坏。
  if (refs.length === 0 && !allWithdrawn) return null;
  return refs;
}

/** 库不存在/不可读/表缺失时返回 undefined——调用方如实记录“未绑定”，不猜测。 */
export function readSnapshot(path: string, context: KnowledgeContext): ReadOnlySnapshot | undefined {
  validateContext(context);
  if (!existsSync(path)) return undefined;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  } catch {
    return undefined;
  }
  try {
    if (!tableExists(db, 'knowledge_revisions')) return undefined;
    const tenantKey = { orgId: context.orgId ?? '', region: context.region ?? '' };
    const releaseRefs = snapshotFromRelease(db, context, tenantKey);
    if (releaseRefs === null) return undefined; // H02-04：有指针但坏 → 失败关闭，不回活库 ACTIVE。
    if (releaseRefs) {
      const cleanContext = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined));
      const body = { context: cleanContext, records: releaseRefs };
      return { snapshotDigest: digest(body), total: releaseRefs.length, context, records: releaseRefs };
    }
    const columns = new Set(
      (db.prepare('PRAGMA table_info(knowledge_revisions)').all() as Array<{ name: string }>).map((row) => row.name),
    );
    const tenants: string[] = [];
    const args: unknown[] = [context.pluginId, context.pluginId, context.projectId ?? ''];
    if (columns.has('org_id') && context.orgId !== undefined) {
      tenants.push("(r.org_id=? OR r.org_id IS NULL OR r.org_id='')");
      args.push(context.orgId);
    }
    if (columns.has('region') && context.region !== undefined) {
      tenants.push("(r.region=? OR r.region IS NULL OR r.region='')");
      args.push(context.region);
    }
    const tenantClause = tenants.length ? `AND ${tenants.join(' AND ')}` : '';
    const innerTenants: string[] = [];
    const innerArgs: unknown[] = [];
    if (columns.has('org_id') && context.orgId !== undefined) {
      innerTenants.push("(newer.org_id=? OR newer.org_id IS NULL OR newer.org_id='')");
      innerArgs.push(context.orgId);
    }
    if (columns.has('region') && context.region !== undefined) {
      innerTenants.push("(newer.region=? OR newer.region IS NULL OR newer.region='')");
      innerArgs.push(context.region);
    }
    const innerTenantClause = innerTenants.length ? `AND ${innerTenants.join(' AND ')}` : '';
    // H03-02：活库快照同样排除 OPEN 重验项（待重验 = 不可消费）。
    const revalExclude = tableExists(db, 'knowledge_revalidation_requests')
      ? `AND NOT EXISTS (SELECT 1 FROM knowledge_revalidation_requests rr
           WHERE rr.knowledge_id=r.id AND rr.revision=r.revision AND rr.state='OPEN')`
      : '';
    const rows = db
      .prepare(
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
      )
      .all(
        ...(args as Array<string>),
        context.pluginId,
        context.pluginId,
        context.projectId ?? '',
        ...(innerArgs as Array<string>),
      ) as Array<{ id: string; revision: number; digest: string }>;
    const cleanContext = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined));
    const records: KnowledgeRef[] = rows.map((row) => ({
      knowledgeId: String(row.id),
      revision: Number(row.revision),
      contentDigest: String(row.digest),
    }));
    const body = { context: cleanContext, records };
    return { snapshotDigest: digest(body), total: rows.length, context, records };
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/** 控制面绑定当前发布指针（只读）。目标表缺失（旧库）→ undefined，不猜测。 */
export function readReleasePointer(
  path: string,
  pluginId: string,
  tenant: { orgId?: string; region?: string },
): KnowledgeReleasePointer | undefined {
  if (!existsSync(path)) return undefined;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  } catch {
    return undefined;
  }
  try {
    if (!tableExists(db, 'knowledge_release_pointers')) return undefined;
    const row = db
      .prepare(
        `SELECT p.release_id AS release_id, p.version AS version, r.manifest_digest AS manifest_digest
         FROM knowledge_release_pointers p JOIN knowledge_releases r ON r.release_id=p.release_id
         WHERE p.plugin_id=? AND p.org_id=? AND p.region=?`,
      )
      .get(pluginId, tenant.orgId ?? '', tenant.region ?? '') as Record<string, unknown> | undefined;
    return row
      ? { releaseId: String(row.release_id), version: Number(row.version), manifestDigest: String(row.manifest_digest) }
      : undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/** 控制面绑定本人 ACTIVE 偏好的受限引用（只含 key/pluginKey/revision，绝不携带值）。
 *  全局键（plugin_key=''）与插件覆盖（plugin_key=pluginId）都参与；PAUSED/DELETED 不注入。 */
export function readActivePreferenceRefs(
  path: string,
  tenant: { orgId?: string; region?: string },
  owner: string,
  pluginId: string,
): PreferenceRef[] {
  if (!existsSync(path)) return [];
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  } catch {
    return [];
  }
  try {
    if (!tableExists(db, 'personal_settings')) return [];
    const rows = db
      .prepare(
        "SELECT key, plugin_key, revision FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND state='ACTIVE' AND (plugin_key='' OR plugin_key=?) ORDER BY plugin_key,key",
      )
      .all(tenant.orgId ?? '', tenant.region ?? '', owner, pluginId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      key: String(row.key),
      pluginKey: String(row.plugin_key),
      revision: Number(row.revision),
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** 兼容入口：只需要摘要的调用方使用；绑定完整集合请使用 readSnapshot。 */
export function computeSnapshotDigest(path: string, context: KnowledgeContext): ReadOnlySnapshot | undefined {
  return readSnapshot(path, context);
}

/** 快照完整性校验：摘要必须由实际修订集合重新计算得出。 */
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
