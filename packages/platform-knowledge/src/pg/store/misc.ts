/** 其他域：nextBindingEpoch / revalidationOpenTargets / releaseSetStage / path / consumption。
 *
 *  从 store.ts 的同名方法搬移（store.ts:1049 path、1254/1256 consumption、2094-2106、
 *  2220-2226、2918-2924），SQL 未改语义；PG 侧差异：
 *  - nextBindingEpoch：TEXT body 在 JS 里解析（不依赖 jsonb，保持 ADR-0007 D7 的原字节口径）。
 *  - path：SQLite 返回库文件路径；PG 没有文件路径，返回脱敏后的连接标识（host:port/db，不含口令）。
 *  - consumption：SQLite 的 ATTACH 子库在 PG 里就是同库的 revision_lifecycles / consumption_licenses
 *    两张表，按 ConsumptionStore 的四个方法返回等价对象。
 */
import { createHash } from 'node:crypto';
import type { ConsumptionLicense } from '../../consumption/license.js';
import type { ConsumptionLicenseRecord, ConsumptionStore, RevisionLifecycleRecord } from '../../consumption/consumption-store.js';
import { canonical } from '../../schema.js';
import type { RevalidationRequestRow } from '../../store.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

/** 绑定纪元：已落库的最大 bindingEpoch 与 releaseVersion*100000 取大，再 +1；非安全整数报错。
 *  K-16：快照正文损坏行跳过（不抛、不计入），数值非法（NaN 等）不计入；纪元仍以 binding:%
 *  快照行自身为持久水位（历史纪元随绑定快照落库，无需额外可写 KV 表——写者角色对
 *  knowledge_audit_meta 无写权限，任何额外水位表都需要 schema 变更，超出本次范围）。 */
export function nextBindingEpoch(conn: PgKnowledgeConn, releaseVersion: number): number {
  let max = 0;
  for (const row of conn.query("SELECT body FROM knowledge_snapshots WHERE id LIKE 'binding:%'")) {
    let parsed: { bindingEpoch?: unknown };
    try {
      parsed = JSON.parse(String(row.body)) as { bindingEpoch?: unknown };
    } catch {
      continue; // 正文损坏的旧行跳过，不再让单行损坏拖垮整个绑定开案路径。
    }
    if (parsed?.bindingEpoch === undefined || parsed?.bindingEpoch === null) continue;
    const epochValue = Number(parsed.bindingEpoch);
    if (!Number.isSafeInteger(epochValue)) continue;
    max = Math.max(max, epochValue);
  }
  const epoch = Math.max(max + 1, releaseVersion * 100000 + 1);
  if (!Number.isSafeInteger(epoch)) throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
  return epoch;
}

/** 已处于 OPEN 的重验目标集合，键为 `${knowledgeId}@${revision}`。 */
export function revalidationOpenTargets(
  conn: PgKnowledgeConn,
  keys: ReadonlyArray<{ knowledgeId: string; revision: number }>,
): Set<string> {
  const open = new Set<string>();
  for (const key of keys) {
    const row = conn.query(
      "SELECT 1 AS open FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN' LIMIT 1",
      [key.knowledgeId, key.revision],
    )[0];
    if (row) open.add(`${key.knowledgeId}@${key.revision}`);
  }
  return open;
}

/** 再验证请求幂等写入（store.ts revalidationInsert 同契约）：同目标已有 OPEN 行时返回原行。 */
export function revalidationInsert(
  conn: PgKnowledgeConn,
  value: RevalidationRequestRow,
): { record: RevalidationRequestRow; duplicate: boolean } {
  const keys = [value.knowledgeId, value.revision, value.orgId, value.region];
  conn.query("SELECT id FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? FOR UPDATE", keys);
  const existing = conn.query(
    "SELECT * FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? AND state='OPEN'",
    keys,
  )[0];
  if (existing) return { record: decodeRevalidation(existing), duplicate: true };
  conn.execute(
    'INSERT INTO knowledge_revalidation_requests(request_id,org_id,region,plugin_id,knowledge_id,revision,reason_code,note,requested_by,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    [
      value.requestId, value.orgId, value.region, value.pluginId, value.knowledgeId, value.revision,
      value.reasonCode, value.note ?? null, value.requestedBy, value.state, value.createdAt,
    ],
  );
  return { record: value, duplicate: false };
}

/** 再验证请求列表（store.ts revalidationList 同契约）：knowledgeId/state 都是可选过滤，新到旧排序。 */
export function revalidationList(
  conn: PgKnowledgeConn,
  knowledgeId: string | undefined,
  state: 'OPEN' | 'DONE' | undefined,
  limit = 100,
): RevalidationRequestRow[] {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (knowledgeId !== undefined) { clauses.push('knowledge_id=?'); args.push(knowledgeId); }
  if (state !== undefined) { clauses.push('state=?'); args.push(state); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return conn
    .query(`SELECT * FROM knowledge_revalidation_requests ${where} ORDER BY created_at DESC, request_id DESC LIMIT ?`, [...args, limit])
    .map((row) => decodeRevalidation(row));
}

/** 关闭重验请求（store.ts revalidationClose 同契约）：仅 OPEN→DONE；未命中即抛 KNOWLEDGE_REVALIDATION_NOT_OPEN。 */
export function revalidationClose(conn: PgKnowledgeConn, requestId: string, at: string): void {
  const changed = conn.execute(
    "UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE request_id=? AND state='OPEN'",
    [at, requestId],
  );
  if (changed !== 1) throw new Error('KNOWLEDGE_REVALIDATION_NOT_OPEN');
}

function decodeRevalidation(row: PgRow): RevalidationRequestRow {
  return {
    requestId: String(row.request_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    reasonCode: String(row.reason_code) as RevalidationRequestRow['reasonCode'],
    ...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
    requestedBy: String(row.requested_by),
    state: String(row.state) as RevalidationRequestRow['state'],
    createdAt: String(row.created_at),
    ...(row.closed_at !== null && row.closed_at !== undefined ? { closedAt: String(row.closed_at) } : {}),
  };
}

/** 阶段推进持久化：只有库内当前阶段等于 from 才更新，返回是否命中一行。 */
export function releaseSetStage(conn: PgKnowledgeConn, releaseId: string, from: string, to: string): boolean {
  return conn.execute('UPDATE knowledge_releases SET stage=? WHERE release_id=? AND stage=?', [to, releaseId, from]) === 1;
}

/** PG 侧没有库文件路径：返回不含凭据的连接标识（host:port/db），供日志与快照公式定位实例。 */
export function path(conn: PgKnowledgeConn): string {
  const row = conn.query("SELECT COALESCE(host(inet_server_addr()),'local') AS host, inet_server_port() AS port, current_database() AS db")[0];
  if (!row) return 'postgresql://';
  return `postgresql://${String(row.host)}:${String(row.port)}/${String(row.db)}`;
}

function toLifecycleRecord(row: Record<string, unknown>): RevisionLifecycleRecord {
  return {
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    lifecycle: String(row.lifecycle) as RevisionLifecycleRecord['lifecycle'],
    activation: row.activation === null ? null : (JSON.parse(String(row.activation)) as RevisionLifecycleRecord['activation']),
    decidedBy: String(row.decided_by),
    decisionRef: String(row.decision_ref),
    decidedAt: String(row.decided_at),
  };
}

function toLicenseRecord(row: Record<string, unknown>): ConsumptionLicenseRecord {
  return {
    licenseId: String(row.license_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    license: JSON.parse(String(row.document)) as ConsumptionLicense,
    createdAt: String(row.created_at),
  };
}

/** licenseId = 许可规范 JSON 的 sha256 十六进制：字段与取值完全一致的许可得到同一个 id。 */
function licenseIdOf(document: string): string {
  return createHash('sha256').update(document).digest('hex');
}

/** 消费数据面读写面：生命周期按主键覆盖写，许可按内容摘要幂等登记（与 SQLite consumption 同接口）。 */
export function consumption(conn: PgKnowledgeConn): ConsumptionStore {
  return {
    lifecyclePut(record: RevisionLifecycleRecord): void {
      conn.execute(
        `INSERT INTO revision_lifecycles(knowledge_id,revision,lifecycle,activation,decided_by,decision_ref,decided_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(knowledge_id,revision) DO UPDATE SET
           lifecycle=excluded.lifecycle,activation=excluded.activation,
           decided_by=excluded.decided_by,decision_ref=excluded.decision_ref,decided_at=excluded.decided_at`,
        [
          record.knowledgeId,
          record.revision,
          record.lifecycle,
          record.activation === null ? null : canonical(record.activation),
          record.decidedBy,
          record.decisionRef,
          record.decidedAt,
        ],
      );
    },
    lifecycleGet(knowledgeId: string, revision: number): RevisionLifecycleRecord | undefined {
      const row = conn.query('SELECT * FROM revision_lifecycles WHERE knowledge_id=? AND revision=?', [knowledgeId, revision])[0];
      return row === undefined ? undefined : toLifecycleRecord(row);
    },
    licenseInsert(knowledgeId: string, license: ConsumptionLicense, createdAt: string): { licenseId: string; inserted: boolean } {
      const document = canonical(license);
      const licenseId = licenseIdOf(document);
      const present = conn.query('SELECT 1 AS present FROM consumption_licenses WHERE license_id=?', [licenseId])[0];
      if (present !== undefined) return { licenseId, inserted: false };
      conn.execute(
        `INSERT INTO consumption_licenses(license_id,knowledge_id,revision,subject,role,purpose,region,project_id,not_before,not_after,document,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          licenseId, knowledgeId, license.revision, license.subject, license.role, license.purpose,
          license.region, license.projectId ?? null, license.notBefore, license.notAfter, document, createdAt,
        ],
      );
      return { licenseId, inserted: true };
    },
    licenseList(knowledgeId: string, revision: number): ConsumptionLicenseRecord[] {
      return conn
        .query('SELECT * FROM consumption_licenses WHERE knowledge_id=? AND revision=? ORDER BY created_at, license_id', [
          knowledgeId, revision,
        ])
        .map(toLicenseRecord);
    },
  };
}
