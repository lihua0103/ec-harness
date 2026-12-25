// 审计链完整性只读 worker（OPS-02）：自开一条 PG 连接，按 WHERE sequence > $1 ORDER BY sequence ASC
// LIMIT N 分批流式校验 audit_events 链头，并把检查点落 audit_integrity_checkpoint。
// 口径必须与 ../autonomy/audit-integrity.ts 逐字节一致：
//   首链头 64 个 0；每条 sha256(prev + canonicalJson(entry))；decodeRow 的字段/JSON 还原同形。
// 只读业务表、只写检查点；多实例经会话级咨询锁串行（worker 死亡时 PG 自动释放锁）。
import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import pg from 'pg';

const GENESIS_HEAD = '0'.repeat(64);
const LOCK_KEY = 'ec-clinical/audit-integrity-checkpoint';
const { connectionString, deploymentOrgId, batchSize } = workerData ?? {};
const BATCH_SIZE = Number.isSafeInteger(batchSize) && batchSize > 0 ? batchSize : 2000;

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
function parsePgNumber(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_SAFE) return value;
  return parsed;
}
pg.types.setTypeParser(20, parsePgNumber);
pg.types.setTypeParser(1700, parsePgNumber);

const canonicalJson = (value) =>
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

const chainDigest = (previous, entry) =>
  createHash('sha256').update(previous).update(canonicalJson(entry)).digest('hex');

const decodeRow = (row) => ({
  sequence: Number(row.sequence),
  actor: String(row.actor),
  action: String(row.action),
  target: String(row.target),
  details: JSON.parse(String(row.details)),
  createdAt: String(row.created_at),
  ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
});

let client = null;
let queue = Promise.resolve();

const codedError = (code, message) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

/** 与 ../pg/control-session.ts bindControlSession 同口径的受限连接核验（查询原样复刻）：
 *  角色/RLS/无建表特权/无超级用户成员、库身份 schema_version=11、rls_ledger 122/51 覆盖、
 *  迁移就位、search_path 锁定、会话绑定部署机构并复核 current_tenant。任一不合格抛码拒绝。
 *  契约常量变化须同步 control-session.ts；不得弱化 RLS。 */
async function bindRestrictedSession(conn, orgId) {
  const access = (await conn.query(`SELECT current_schema()='public'
      AND pg_catalog.current_setting('row_security')='on'
      AND pg_catalog.pg_has_role(current_user,'ec_control_writer','USAGE')
      AND NOT pg_catalog.has_schema_privilege(current_user,'public','CREATE')
      AND NOT pg_catalog.has_schema_privilege(session_user,'public','CREATE')
      AND NOT pg_catalog.has_schema_privilege(current_user,'app','CREATE')
      AND NOT pg_catalog.has_schema_privilege(session_user,'app','CREATE')
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles
        WHERE (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)
          AND (rolname IN (session_user,current_user) OR pg_catalog.pg_has_role(session_user,oid,'MEMBER')))
      AS eligible,
      nullif(pg_catalog.current_setting('app.org_id',true),'') AS existing`)).rows[0];
  if (access?.eligible !== true) throw codedError('CONTROL_STORE_RESTRICTED_WRITER_REQUIRED', 'CONTROL_STORE_RESTRICTED_WRITER_REQUIRED');
  if (access.existing !== null && access.existing !== orgId) throw codedError('CONTROL_STORE_ORG_MISMATCH', 'CONTROL_STORE_ORG_MISMATCH');
  await conn.query("SELECT pg_catalog.set_config('search_path','public,pg_temp',false)");
  const identity = (await conn.query(`SELECT count(*)=1 AND bool_and(store_kind='platform-control' AND schema_version=11)
      AS ready FROM public.store_identity`)).rows[0];
  if (identity?.ready !== true) throw codedError('CONTROL_STORE_IDENTITY_MISMATCH', 'CONTROL_STORE_IDENTITY_MISMATCH');
  const coverage = (await conn.query(`SELECT count(*) AS registered, count(c.oid) AS present,
      count(*) FILTER (WHERE l.rls_enabled) AS tenants,
      count(*) FILTER (WHERE l.rls_enabled AND c.relrowsecurity AND c.relforcerowsecurity
        AND pg_catalog.row_security_active(c.oid) AND NOT pg_catalog.pg_has_role(session_user,c.relowner,'MEMBER')
        AND (SELECT count(*)=1 AND bool_and(p.polname='tenant_isolation' AND p.polcmd='*'
          AND pg_catalog.pg_get_expr(p.polqual,c.oid)='(org_id = app.current_tenant())'
          AND pg_catalog.pg_get_expr(p.polwithcheck,c.oid)='(org_id = app.current_tenant())')
          FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid)) AS secured,
      min(l.table_name) FILTER (WHERE c.oid IS NULL) AS missing
    FROM app.rls_ledger l LEFT JOIN pg_catalog.pg_class c
      ON c.oid=pg_catalog.to_regclass(pg_catalog.format('public.%I',l.table_name))
    WHERE l.store_kind='control'`)).rows[0];
  if (Number(coverage?.registered) !== 122 || Number(coverage?.present) !== 122) {
    throw codedError('CONTROL_STORE_MIGRATION_REQUIRED', 'CONTROL_STORE_MIGRATION_REQUIRED');
  }
  if (Number(coverage?.tenants) !== 51 || Number(coverage?.secured) !== 51) {
    throw codedError('CONTROL_STORE_RLS_REQUIRED', 'CONTROL_STORE_RLS_REQUIRED');
  }
  const migrated = (await conn.query(`SELECT EXISTS (SELECT FROM app.approval_history_install WHERE version=1)
      AND to_regclass('app.approval_history') IS NOT NULL
      AND to_regclass('public.knowledge_bindings_active_run') IS NOT NULL
      AND to_regclass('public.run_command_outbox_intent_key') IS NOT NULL
      AND to_regclass('public.run_command_outbox_entity_claimed') IS NOT NULL
      AND (SELECT count(*)=5 FROM information_schema.columns WHERE table_schema='public'
        AND (table_name,column_name) IN (('project_profile','applicability'),('delivery_packages','version'),
          ('global_stop','confirmation_by'),('release_approvals','revision'),('autonomy_audit_events','basis'))) AS ready`)).rows[0];
  if (migrated?.ready !== true) throw codedError('CONTROL_STORE_MIGRATION_REQUIRED', 'CONTROL_STORE_MIGRATION_REQUIRED');
  await conn.query("SELECT pg_catalog.set_config('app.org_id',$1,false)", [orgId]);
  const bound = (await conn.query('SELECT app.current_tenant() AS org_id')).rows[0];
  if (bound?.org_id !== orgId) throw codedError('CONTROL_STORE_ORG_MISMATCH', 'CONTROL_STORE_ORG_MISMATCH');
}

/** 每次推进/全量前复核受限会话仍绑定同一部署机构（与主连接 callBridge 漂移核验同口径）。 */
async function assertSessionOrg(conn) {
  if (typeof deploymentOrgId !== 'string' || deploymentOrgId === '') return;
  const state = (await conn.query("SELECT pg_catalog.current_setting('app.org_id',true) AS org_id")).rows[0];
  if (state?.org_id !== deploymentOrgId) throw codedError('CONTROL_STORE_ORG_MISMATCH', 'CONTROL_STORE_ORG_MISMATCH');
}

async function ensureClient() {
  if (client !== null) return client;
  const next = new pg.Client({ connectionString });
  await next.connect();
  if (typeof deploymentOrgId === 'string' && deploymentOrgId !== '') {
    try {
      await bindRestrictedSession(next, deploymentOrgId);
    } catch (error) {
      try { await next.end(); } catch { /* 已断开 */ }
      throw error;
    }
  }
  client = next;
  return client;
}

async function closeClient() {
  const active = client;
  client = null;
  if (active !== null) {
    try { await active.end(); } catch { /* 已断开 */ }
  }
}

async function acquireLock(conn) {
  const result = await conn.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [LOCK_KEY]);
  return result.rows[0]?.locked === true;
}

/** 释放咨询锁；解锁失败时断开连接让 PG 回收会话锁（不把坏连接留在池外）。 */
async function releaseLock(conn) {
  try {
    await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_KEY]);
  } catch {
    if (client === conn) {
      client = null;
      try { await conn.end(); } catch { /* 已断开 */ }
    }
  }
}

async function readCheckpoint(conn) {
  const result = await conn.query(
    `SELECT last_sequence, head_digest, verified_count, chain_consistent,
            first_broken_sequence, first_broken_reason, mode, complete
       FROM audit_integrity_checkpoint WHERE singleton = 1`,
  );
  const row = result.rows[0];
  if (!row) {
    return {
      lastSequence: 0,
      headDigest: GENESIS_HEAD,
      count: 0,
      chainConsistent: true,
      chainConsistentBroken: false,
      firstBrokenSequence: null,
      firstBrokenReason: null,
      mode: 'incremental',
      complete: false,
    };
  }
  return {
    lastSequence: Number(row.last_sequence),
    headDigest: String(row.head_digest),
    count: Number(row.verified_count),
    chainConsistent: row.chain_consistent === true,
    firstBrokenSequence: row.first_broken_sequence === null ? null : Number(row.first_broken_sequence),
    firstBrokenReason: row.first_broken_reason === null ? null : String(row.first_broken_reason),
    mode: String(row.mode),
    complete: row.complete === true,
  };
}

async function persistCheckpoint(conn, checkpoint) {
  await conn.query(
    `INSERT INTO audit_integrity_checkpoint(
        singleton, last_sequence, head_digest, verified_count, chain_consistent,
        first_broken_sequence, first_broken_reason, mode, complete, verified_at)
     VALUES(1,$1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (singleton) DO UPDATE SET
        last_sequence = EXCLUDED.last_sequence,
        head_digest = EXCLUDED.head_digest,
        verified_count = EXCLUDED.verified_count,
        chain_consistent = EXCLUDED.chain_consistent,
        first_broken_sequence = EXCLUDED.first_broken_sequence,
        first_broken_reason = EXCLUDED.first_broken_reason,
        mode = EXCLUDED.mode,
        complete = EXCLUDED.complete,
        verified_at = EXCLUDED.verified_at`,
    [
      checkpoint.lastSequence,
      checkpoint.headDigest,
      checkpoint.count,
      checkpoint.chainConsistent,
      checkpoint.firstBrokenSequence,
      checkpoint.firstBrokenReason,
      checkpoint.mode,
      checkpoint.complete,
      new Date().toISOString(),
    ],
  );
}

const BATCH_SQL = `SELECT sequence, actor, action, target, details, created_at, correlation_id
  FROM audit_events WHERE sequence > $1 ORDER BY sequence ASC LIMIT $2`;

/** 增量推进：从检查点续算。C-12：序号跳号（并发事务回滚留下的 IDENTITY 永久空洞）可解释且
 *  不断链——链头只依赖前一条链节摘要，直接吸收空洞续算并记入 gaps；只有序号倒退/重复这类
 *  真实断链才停住并置 complete:false，绝不因可解释空洞永久卡死或误报断链。 */
async function advance() {
  const conn = await ensureClient();
  await assertSessionOrg(conn);
  if (!(await acquireLock(conn))) return { skipped: true, reason: 'LOCKED' };
  try {
    let checkpoint = await readCheckpoint(conn);
    let advancedRows = 0;
    const gaps = [];
    for (;;) {
      const result = await conn.query(BATCH_SQL, [checkpoint.lastSequence, BATCH_SIZE]);
      const rows = result.rows;
      if (rows.length === 0) {
        checkpoint = { ...checkpoint, mode: 'incremental', complete: true };
        await persistCheckpoint(conn, checkpoint);
        return {
          skipped: false,
          advancedRows,
          gaps,
          lastSequence: checkpoint.lastSequence,
          headDigest: checkpoint.headDigest,
          count: checkpoint.count,
          complete: true,
          chainConsistent: checkpoint.chainConsistent,
        };
      }
      for (const raw of rows) {
        const entry = decodeRow(raw);
        if (entry.sequence <= checkpoint.lastSequence) {
          // 倒退/重复序号是真实断链：停住并置 complete:false（排序 ASC 下正常不会出现，
          // 出现即说明读到的不是单调链，不得吸收）。
          if (checkpoint.complete !== false) {
            checkpoint = { ...checkpoint, mode: 'incremental', complete: false };
            await persistCheckpoint(conn, checkpoint);
          }
          return {
            skipped: false,
            advancedRows,
            gaps,
            stoppedAtBreak: true,
            expectedSequence: checkpoint.lastSequence + 1,
            foundSequence: entry.sequence,
            lastSequence: checkpoint.lastSequence,
            count: checkpoint.count,
            complete: false,
            chainConsistent: checkpoint.chainConsistent,
          };
        }
        if (entry.sequence > checkpoint.lastSequence + 1) {
          gaps.push({ expectedSequence: checkpoint.lastSequence + 1, foundSequence: entry.sequence });
        }
        checkpoint = {
          ...checkpoint,
          lastSequence: entry.sequence,
          headDigest: chainDigest(checkpoint.headDigest, entry),
          count: checkpoint.count + 1,
        };
        advancedRows += 1;
      }
      checkpoint = { ...checkpoint, mode: 'incremental', complete: false };
      await persistCheckpoint(conn, checkpoint);
    }
  } finally {
    await releaseLock(conn);
  }
}

/** 全量重算：从创世链头扫全表，内存中累积断裂点与可解释空洞，完成后一次性覆盖检查点。
 *  C-12：跳号（IDENTITY 空洞）只记 gaps，不进断链、不影响 chainConsistent；检查点的
 *  first_broken_* 只落真实断裂点（重复/倒退）。 */
async function full() {
  const conn = await ensureClient();
  await assertSessionOrg(conn);
  if (!(await acquireLock(conn))) return { skipped: true, reason: 'LOCKED' };
  try {
    let previous = GENESIS_HEAD;
    let count = 0;
    let lastSequence = 0;
    let lastSeen;
    const breaks = [];
    const gaps = [];
    for (;;) {
      const result = await conn.query(BATCH_SQL, [lastSequence, BATCH_SIZE]);
      const rows = result.rows;
      if (rows.length === 0) break;
      for (const raw of rows) {
        const entry = decodeRow(raw);
        if (lastSeen !== undefined) {
          if (entry.sequence === lastSeen) {
            breaks.push({ sequence: entry.sequence, reason: 'DUPLICATE_SEQUENCE' });
          } else if (entry.sequence < lastSeen) {
            breaks.push({ sequence: entry.sequence, reason: 'NON_MONOTONIC' });
          } else if (entry.sequence > lastSeen + 1) {
            gaps.push({ expectedSequence: lastSeen + 1, foundSequence: entry.sequence });
          }
        }
        lastSeen = entry.sequence;
        previous = chainDigest(previous, entry);
        count += 1;
        lastSequence = entry.sequence;
      }
    }
    const firstBreak = breaks[0];
    const checkpoint = {
      lastSequence,
      headDigest: previous,
      count,
      chainConsistent: breaks.length === 0,
      firstBrokenSequence: firstBreak === undefined ? null : firstBreak.sequence,
      firstBrokenReason: firstBreak === undefined ? null : firstBreak.reason,
      mode: 'full',
      complete: true,
    };
    await persistCheckpoint(conn, checkpoint);
    return {
      skipped: false,
      lastSequence,
      headDigest: previous,
      count,
      chainConsistent: breaks.length === 0,
      breaks,
      gaps,
    };
  } finally {
    await releaseLock(conn);
  }
}

parentPort.on('message', (message) => {
  queue = queue.then(async () => {
    let reply;
    try {
      let result;
      if (message.op === 'advance') result = await advance();
      else if (message.op === 'full') result = await full();
      else if (message.op === 'close') { await closeClient(); result = true; }
      else throw new Error(`unknown audit integrity worker op: ${String(message.op)}`);
      reply = { id: message.id, ok: true, result };
    } catch (error) {
      reply = {
        id: message.id,
        ok: false,
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: error && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined,
        },
      };
    }
    parentPort.postMessage(reply);
  });
});
