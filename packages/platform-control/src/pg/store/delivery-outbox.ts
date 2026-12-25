/** PostgreSQL 版「交付 / 出站」存储函数：dispatch outbox、spawn permit、run command outbox、
 *  用量报告与交付包读口。签名与 SQLite 版 PlatformStore 一一对应，收 PgConnection 参数，
 *  供 PgPlatformStore 一行委托；不自带事务（调用方按需包 transaction）。
 *
 *  与 SQLite 版的差异集中在：
 *  - `INSERT OR IGNORE` → `INSERT ... ON CONFLICT DO NOTHING`；
 *  - CAS / 围栏写用 `UPDATE ... WHERE ... RETURNING`，按返回行数判成功（SQLite 看 changes）；
 *  - BIGINT 列（attempts/claim_epoch/fencing_token/COUNT(*)）经驱动回读为字符串，解码处统一 Number()；
 *  - 时间列是 TEXT，字典序比较口径与 SQLite 一致，不做显式类型转换。 */
import { PgConnection } from '../pg-connection.js';
import type { DeliveryPackageRecord, OutboxMessage, SpawnPermit, SpawnPermitState } from '../../store.js';
import { canonical } from '../../canonical.js';
import { runCommandDead as runCommandDeadShared, runCommandEnqueue as runCommandEnqueueShared } from '../../command-outbox-store.js';
import type { RunCommandMessage, RunCommandRecord } from '../../command-outbox-store.js';
import type { UsageReportRecord } from '../../integration/usage-report-store.js';

const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const nullableNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

const decodeSpawnPermit = (row: Record<string, unknown>): SpawnPermit => ({
  permitId: String(row.permit_id),
  runId: String(row.run_id),
  launchId: String(row.launch_id),
  fencingToken: Number(row.fencing_token),
  state: String(row.state) as SpawnPermitState,
  grantedAt: String(row.granted_at),
  ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
  ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
  ...(row.reason ? { reason: String(row.reason) } : {}),
});

const decodeOutbox = (row: Record<string, unknown>): OutboxMessage => ({
  messageId: String(row.message_id),
  runId: String(row.run_id),
  kind: String(row.kind) as OutboxMessage['kind'],
  state: String(row.state) as OutboxMessage['state'],
  attempts: Number(row.attempts),
  nextAttemptAt: String(row.next_attempt_at),
  ...(row.claimed_by ? { claimedBy: String(row.claimed_by) } : {}),
  ...(row.claim_expires_at ? { claimExpiresAt: String(row.claim_expires_at) } : {}),
  ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const decodeUsageReportRow = (row: Record<string, unknown>): UsageReportRecord => ({
  reportId: String(row.report_id),
  tenantId: String(row.tenant_id),
  projectId: String(row.project_id),
  workId: String(row.work_id),
  runId: nullableText(row.run_id),
  source: String(row.source),
  roleId: nullableText(row.role_id),
  modelId: nullableText(row.model_id),
  modelVersion: nullableText(row.model_version),
  completeness: String(row.completeness) as UsageReportRecord['completeness'],
  payload: String(row.payload),
  payloadDigest: String(row.payload_digest),
  reportedAt: String(row.reported_at),
  receivedAt: String(row.received_at),
});

/** 交付包行解码：body 是整条记录；version 列为 NULL（PG 侧 DDL 尚未补该列）时记录上不出现该字段。 */
const decodePackageRow = (row: { body: string; version?: number | string | null }): DeliveryPackageRecord => {
  const record = JSON.parse(row.body) as DeliveryPackageRecord;
  if (row.version === null || row.version === undefined) {
    delete record.version;
    return record;
  }
  return { ...record, version: Number(row.version) };
};

/** 读已安装的恢复代次；没有栅栏行视为第 0 代（与 epoch-fence 的 recoveryEpochOf 同口径）。 */
function recoveryEpochOf(conn: PgConnection): number {
  const row = conn.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1').get() as
    | { installed_epoch: string | number }
    | undefined;
  return row ? Number(row.installed_epoch) : 0;
}

/** 交付包读取列：库里还没有 version 列时用 NULL 顶替，读侧不因缺列报错（对齐 SQLite 的 PRAGMA 探测）。 */
function packageVersionColumns(conn: PgConnection): string {
  const column = conn
    .prepare("SELECT 1 AS hit FROM information_schema.columns WHERE table_name='delivery_packages' AND column_name='version'")
    .get();
  return column ? 'body, version' : 'body, NULL AS version';
}

// ── Durable dispatch outbox ──────────────────────────────────────────────────

/** 某 Run 的最新一条 dispatch 消息；没有返回 undefined。只读。 */
export function outboxForRun(conn: PgConnection, runId: string): OutboxMessage | undefined {
  const row = conn
    .prepare('SELECT * FROM outbox_messages WHERE run_id=? ORDER BY created_at DESC LIMIT 1')
    .get(runId) as Record<string, unknown> | undefined;
  return row ? decodeOutbox(row) : undefined;
}

/** 失败重试：回 PENDING、清空认领、写 last_error（截断 2000）与 next_attempt_at。 */
export function outboxRetry(conn: PgConnection, messageId: string, error: string, nextAttemptAt: string): void {
  conn
    .prepare(
      "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=?",
    )
    .run(error.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId);
}

/** 把认领退回池子且**不消耗**重试预算（认领时 attempts+1，这里退回那一笔），只记录原因。 */
export function outboxRelease(conn: PgConnection, messageId: string, reason: string): void {
  conn
    .prepare(
      "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END, last_error=?, updated_at=? WHERE message_id=?",
    )
    .run(reason.slice(0, 2000), new Date().toISOString(), messageId);
}

/** 死信：置 DEAD、清空认领、记 last_error。 */
export function outboxDeadLetter(conn: PgConnection, messageId: string, error: string): void {
  conn
    .prepare("UPDATE outbox_messages SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, last_error=?, updated_at=? WHERE message_id=?")
    .run(error.slice(0, 2000), new Date().toISOString(), messageId);
}

/** 按失败原因重新武装：last_error 相等的 DEAD 行按入队顺序复位成 PENDING（attempts 不动），
 *  返回受影响行数。 */
export function outboxRearmByLastError(conn: PgConnection, lastError: string, limit = 100): number {
  const rows = conn
    .prepare(
      `UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
        WHERE message_id IN (
          SELECT message_id FROM outbox_messages
           WHERE state='DEAD' AND last_error=?
           ORDER BY created_at, message_id
           LIMIT ?
        )
        RETURNING message_id`,
    )
    .all(new Date().toISOString(), lastError, limit) as Array<Record<string, unknown>>;
  return rows.length;
}

/** 挂起一条仍待发的消息：只对 PENDING 行写 last_error 与 next_attempt_at，不动 attempts；
 *  返回是否真的改了一行。 */
export function outboxPark(conn: PgConnection, messageId: string, reason: string, nextAttemptAt: string): boolean {
  const rows = conn
    .prepare("UPDATE outbox_messages SET last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=? AND state='PENDING' RETURNING message_id")
    .all(reason.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

// ── EL06J：dispatch outbox 围栏结算（锁内按 message_id+CLAIMED+claimed_by 命中才写） ──────────

/** 围栏完成：仅当行仍由本拍持有（CLAIMED + claimed_by 匹配）才置 DONE；返回是否命中一行。 */
export function outboxCompleteFenced(conn: PgConnection, messageId: string, claimedBy: string): boolean {
  const rows = conn
    .prepare("UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=? RETURNING message_id")
    .all(new Date().toISOString(), messageId, claimedBy) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 围栏重试：仅本拍持有行可写；保留本次 attempts（认领已 +1），清空认领并排下次重试。 */
export function outboxRetryFenced(conn: PgConnection, messageId: string, claimedBy: string, error: string, nextAttemptAt: string): boolean {
  const rows = conn
    .prepare("UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=? RETURNING message_id")
    .all(error.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId, claimedBy) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 围栏退回：仅本拍持有行可写；退回认领时那一次 attempts，不消耗重试预算。 */
export function outboxReleaseFenced(conn: PgConnection, messageId: string, claimedBy: string, reason: string): boolean {
  const rows = conn
    .prepare("UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END, last_error=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=? RETURNING message_id")
    .all(reason.slice(0, 2000), new Date().toISOString(), messageId, claimedBy) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 围栏死信：仅本拍持有行可写。 */
export function outboxDeadLetterFenced(conn: PgConnection, messageId: string, claimedBy: string, error: string): boolean {
  const rows = conn
    .prepare("UPDATE outbox_messages SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, last_error=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=? RETURNING message_id")
    .all(error.slice(0, 2000), new Date().toISOString(), messageId, claimedBy) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 围栏挂起：认领中的行挂回 PENDING（不扣 attempts、清空认领），写原因并把 next_attempt_at 后移；
 *  与 outboxPark 的只写 PENDING 不同，供持有认领者在锁内直接挂起。 */
export function outboxParkFenced(conn: PgConnection, messageId: string, claimedBy: string, reason: string, nextAttemptAt: string): boolean {
  const rows = conn
    .prepare("UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END, last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=? RETURNING message_id")
    .all(reason.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId, claimedBy) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 各状态条数；没有行返回空对象。只读。 */
export function outboxCounts(conn: PgConnection): Record<string, number> {
  const rows = conn.prepare('SELECT state, COUNT(*) AS count FROM outbox_messages GROUP BY state').all() as Array<{
    state: string;
    count: string | number;
  }>;
  return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
}

// ── Spawn permits（B02）──────────────────────────────────────────────────────

/** 登记一份 GRANTED 许可；launch_id 唯一索引保证并发 dispatch 不会产生第二份。
 *  重复 grant 同一 launch 抛唯一约束错误（与 SQLite 版一致，是幂等保证而非常规路径）。 */
export function spawnPermitGrant(
  conn: PgConnection,
  value: { permitId: string; runId: string; launchId: string; fencingToken: number; grantedAt: string },
): void {
  conn
    .prepare('INSERT INTO spawn_permits(permit_id,run_id,launch_id,fencing_token,state,granted_at,recovery_epoch) VALUES(?,?,?,?,?,?,?)')
    .run(value.permitId, value.runId, value.launchId, value.fencingToken, 'GRANTED', value.grantedAt, recoveryEpochOf(conn));
}

/** 按 launch_id 取许可；没有返回 undefined。只读。 */
export function spawnPermit(conn: PgConnection, launchId: string): SpawnPermit | undefined {
  const row = conn.prepare('SELECT * FROM spawn_permits WHERE launch_id=?').get(launchId);
  return row ? decodeSpawnPermit(row) : undefined;
}

/** 某 Run 最近一次获授的许可（granted_at、permit_id 倒序取一条）；没有返回 undefined。只读。 */
export function spawnPermitForRun(conn: PgConnection, runId: string): SpawnPermit | undefined {
  const row = conn
    .prepare('SELECT * FROM spawn_permits WHERE run_id=? ORDER BY granted_at DESC, permit_id DESC LIMIT 1')
    .get(runId);
  return row ? decodeSpawnPermit(row) : undefined;
}

/** CAS：只有 GRANTED 且代次未落后的许可能被消费；消费失败必须阻止 spawn。
 *  用 RETURNING 取回受影响行、按行数判成功（对齐 SQLite 的 changes===1）：并发第二个消费者在
 *  行锁释放后看到 state 已是 CONSUMED，WHERE 不命中、返回 0 行。
 *  代次围栏（R10）：spawn_permits.recovery_epoch 落后于 recovery_fence 已安装代次的许可一律不许
 *  放行。SQLite 版靠「恢复安装时先把旧许可撤销成 REVOKED」保证这一点；PG 侧把同一判定落成 SQL
 *  硬条件，消除撤销与消费之间的竞态窗口（见回报的转换决策）。 */
export function spawnPermitConsume(conn: PgConnection, launchId: string, at: string): boolean {
  const rows = conn
    .prepare(
      `UPDATE spawn_permits SET state='CONSUMED', consumed_at=?
        WHERE launch_id=? AND state='GRANTED'
          AND recovery_epoch >= (SELECT COALESCE(MAX(installed_epoch), 0) FROM recovery_fence WHERE fence_id=1)
        RETURNING permit_id`,
    )
    .all(at, launchId) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 撤销仅对未消费许可生效；返回 false 表示已消费或已作废（调用方按 UNKNOWN 对账）。 */
export function spawnPermitRevoke(conn: PgConnection, launchId: string, at: string, reason: string): boolean {
  const rows = conn
    .prepare("UPDATE spawn_permits SET state='REVOKED', ended_at=?, reason=? WHERE launch_id=? AND state='GRANTED' RETURNING permit_id")
    .all(at, reason, launchId) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 执行器证明「从未启动」时把已消费许可落成 ABORTED；非 CONSUMED 返回 false。 */
export function spawnPermitAbort(conn: PgConnection, launchId: string, at: string, reason: string): boolean {
  const rows = conn
    .prepare("UPDATE spawn_permits SET state='ABORTED', ended_at=?, reason=? WHERE launch_id=? AND state='CONSUMED' RETURNING permit_id")
    .all(at, reason, launchId) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 过期：仅 GRANTED → EXPIRED；返回是否改动一行。 */
export function spawnPermitExpire(conn: PgConnection, launchId: string, at: string, reason: string): boolean {
  const rows = conn
    .prepare("UPDATE spawn_permits SET state='EXPIRED', ended_at=?, reason=? WHERE launch_id=? AND state='GRANTED' RETURNING permit_id")
    .all(at, reason, launchId) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

// ── Run command outbox ──────────────────────────────────────────────────────

/** 入队一条运行命令：与共享合同模块同一 SQL（两路共用，W3 起带 tenantId 时落租户意图七列）。
 *  初始 PENDING、attempts=0、claim_epoch=0，next_attempt_at 取 createdAt。idempotency_key 已存在
 *  时不插行、返回 DUPLICATE；message_id 主键重复仍抛原始唯一约束错误。 */
export function runCommandEnqueue(conn: PgConnection, record: RunCommandRecord): 'ENQUEUED' | 'DUPLICATE' {
  return runCommandEnqueueShared(conn, record);
}

/** 某 kind 的死信消息：与共享合同模块同一 SQL（两路共用）；state='DEAD' 且 kind 相符，按
 *  updated_at、message_id 升序取前 limit 条。只读。 */
export function runCommandDead(conn: PgConnection, kind: string, limit: number): RunCommandMessage[] {
  return runCommandDeadShared(conn, kind, limit);
}

// ── Usage reports（WB-07 / ENT-07）──────────────────────────────────────────

/** 按 (work_id, source, report_id) 幂等写入；摘要相同返回 SAME，不同返回 CONFLICT，都不写第二行。 */
export function usageReportInsert(conn: PgConnection, record: UsageReportRecord): 'INSERTED' | 'SAME' | 'CONFLICT' {
  const inserted = conn
    .prepare(
      `INSERT INTO usage_reports(report_id,tenant_id,project_id,work_id,run_id,source,role_id,
         model_id,model_version,completeness,payload,payload_digest,reported_at,received_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(work_id, source, report_id) DO NOTHING`,
    )
    .run(
      record.reportId, record.tenantId, record.projectId, record.workId, record.runId, record.source,
      record.roleId, record.modelId, record.modelVersion, record.completeness, record.payload,
      record.payloadDigest, record.reportedAt, record.receivedAt,
    );
  if (inserted.changes > 0) return 'INSERTED';
  const existing = conn
    .prepare('SELECT payload_digest FROM usage_reports WHERE work_id=? AND source=? AND report_id=?')
    .get(record.workId, record.source, record.reportId);
  return String(existing?.payload_digest) === record.payloadDigest ? 'SAME' : 'CONFLICT';
}

/** 某 Work 的全部用量报告，按 reported_at、report_id 升序。只读。 */
export function usageReportsForWork(conn: PgConnection, workId: string): UsageReportRecord[] {
  const rows = conn
    .prepare('SELECT * FROM usage_reports WHERE work_id=? ORDER BY reported_at, report_id')
    .all(workId) as Array<Record<string, unknown>>;
  return rows.map(decodeUsageReportRow);
}

/** 某项目的一页用量报告，按 received_at、report_id 降序，跳过前 offset 条、最多 limit 条。只读。 */
export function usageReportsForProject(
  conn: PgConnection,
  projectId: string,
  limit = 500,
  offset = 0,
): UsageReportRecord[] {
  const rows = conn
    .prepare('SELECT * FROM usage_reports WHERE project_id=? ORDER BY received_at DESC, report_id DESC LIMIT ? OFFSET ?')
    .all(projectId, limit, offset) as Array<Record<string, unknown>>;
  return rows.map(decodeUsageReportRow);
}

// ── Delivery packages ───────────────────────────────────────────────────────

/** 某状态的交付包，按 created_at 升序取前 limit 条（E3-4 签收待办扫描）。只读。 */
export function packagesByState(
  conn: PgConnection,
  state: DeliveryPackageRecord['state'],
  limit = 200,
): DeliveryPackageRecord[] {
  return conn
    .prepare(`SELECT ${packageVersionColumns(conn)} FROM delivery_packages WHERE state=? ORDER BY created_at LIMIT ?`)
    .all(state, limit)
    .map((row) => decodePackageRow(row as { body: string; version?: number | string | null }));
}

/** 存量库补 version 列（与 SQLite 版 ensurePackageVersionColumn 同口径）；列已有则不动，
 *  重复执行无副作用。新库的建表 DDL 不带该列，首次写入时按需补上。 */
const ensurePackageVersionColumn = (conn: PgConnection): void => {
  const row = conn
    .prepare(
      "SELECT 1 AS present FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='delivery_packages' AND column_name='version'",
    )
    .get();
  if (row === undefined) conn.exec('ALTER TABLE delivery_packages ADD COLUMN IF NOT EXISTS version BIGINT');
};

/** 按 package_id 取交付包；没有返回 undefined。只读。 */
export function packageGet(conn: PgConnection, packageId: string): DeliveryPackageRecord | undefined {
  const row = conn
    .prepare(`SELECT ${packageVersionColumns(conn)} FROM delivery_packages WHERE package_id=?`)
    .get(packageId) as { body: string; version?: number | string | null } | undefined;
  return row ? decodePackageRow(row) : undefined;
}

/** 某 Work 的全部交付包，按 created_at 倒序、package_id 升序（与 SQLite 版同序）。只读。 */
export function packagesForWork(conn: PgConnection, workId: string): DeliveryPackageRecord[] {
  return conn
    .prepare(`SELECT ${packageVersionColumns(conn)} FROM delivery_packages WHERE work_id=? ORDER BY created_at DESC, package_id`)
    .all(workId)
    .map((row) => decodePackageRow(row as { body: string; version?: number | string | null }));
}

/** 状态落在给定集合内的交付包，按 created_at 升序偏移分页（与 packagesByState 同序）；
 *  states 为空返回空数组，最多 limit 条。只读。 */
export function packagesByStates(
  conn: PgConnection,
  states: Array<DeliveryPackageRecord['state']>,
  offset = 0,
  limit = 200,
): DeliveryPackageRecord[] {
  if (states.length === 0) return [];
  return conn
    .prepare(
      `SELECT ${packageVersionColumns(conn)} FROM delivery_packages WHERE state = ANY(?) ORDER BY created_at LIMIT ? OFFSET ?`,
    )
    .all(states, limit, offset)
    .map((row) => decodePackageRow(row as { body: string; version?: number | string | null }));
}

/** 绑定到给定 Run 集合的交付包（FAL-10 影响面），按 created_at 倒序、package_id 升序；
 *  runIds 为空返回空数组。只读。 */
export function packagesForRuns(conn: PgConnection, runIds: readonly string[]): DeliveryPackageRecord[] {
  if (runIds.length === 0) return [];
  return conn
    .prepare(
      `SELECT ${packageVersionColumns(conn)} FROM delivery_packages WHERE run_id = ANY(?) ORDER BY created_at DESC, package_id`,
    )
    .all([...runIds])
    .map((row) => decodePackageRow(row as { body: string; version?: number | string | null }));
}

/** 写入一条交付包；body 存整条记录的规范 JSON。副作用：可能补 version 列。 */
export function packageInsert(conn: PgConnection, record: DeliveryPackageRecord): void {
  ensurePackageVersionColumn(conn);
  conn
    .prepare(
      'INSERT INTO delivery_packages(package_id,work_id,run_id,app_id,state,package_digest,body,created_at,updated_at,version) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      record.packageId, record.workId, record.runId, record.appId, record.state,
      record.packageDigest, canonical(record), record.createdAt, record.updatedAt, record.version ?? null,
    );
}

/** 按修订号做 CAS，防止两个操作者互相覆盖交付动作：body 里的 revision 必须等于
 *  expectedRevision 才更新，按返回行数判成功（对齐 SQLite 版看 changes===1）。
 *  记录不存在或修订号不符都返回 false。副作用：可能补 version 列。 */
export function packageUpdate(
  conn: PgConnection,
  record: DeliveryPackageRecord,
  expectedRevision: number,
): boolean {
  ensurePackageVersionColumn(conn);
  const rows = conn
    .prepare(
      `UPDATE delivery_packages SET state=?, package_digest=?, body=?, updated_at=?, version=?
        WHERE package_id=? AND (body::jsonb->>'revision') = ?
        RETURNING package_id`,
    )
    .all(
      record.state, record.packageDigest, canonical(record), record.updatedAt,
      record.version ?? null, record.packageId, String(expectedRevision),
    ) as Array<Record<string, unknown>>;
  return rows.length === 1;
}
