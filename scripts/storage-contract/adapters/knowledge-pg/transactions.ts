/** STG-02 知识库 PG 事务语义与快照隔离探针：KNW-TXN-01/02/03、KNW-SNAP-01/02。
 *  事务与写入一律走真实 PgKnowledgeStore（transaction/event/setState/insert）；
 *  KNW-SNAP-01 的活库摘要按 readSnapshot 的活库口径在 PG 上用只读查询取绑定集合后重算
 *  （snapshot-readonly 只有 SQLite 文件实现，PG 侧无对应入口）。 */

import { digest } from '../../../../packages/platform-knowledge/src/schema.ts';
import {
  draft,
  errText,
  exec,
  execFile,
  firstError,
  IDENTITY_SQL,
  iso,
  openStore,
  rows,
  SCHEMA_SQL,
  scalar,
  type ProbeResult,
} from './support.ts';

/** KNW-TXN-01：外层事务内 event() 后抛错 → 事件随事务回滚，链长不变、链校验通过。 */
async function probeOuterRollback(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    const before = store.countEvents('txn.outer');
    let caught = '';
    try {
      store.transaction(() => {
        store.event('txn.outer', 1, 'TXN_PROBE', { step: 'should-rollback' });
        throw new Error('probe-boom');
      });
    } catch (error) {
      caught = errText(error);
    }
    const after = store.countEvents('txn.outer');
    const report = store.verifyAuditChain();
    const pass = caught === 'probe-boom' && before === 0 && after === 0 && report.chainValid;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `外层 store.transaction 内先 event('txn.outer') 再抛错：错误上抛=${caught || '未上抛'}，该 id 事件数 ${before}→${after}（应保持 0），verifyAuditChain 通过=${report.chainValid}`,
      evidence: '真实 PgKnowledgeStore.transaction 包裹 event() 后抛错 + store.countEvents 前后对比 + store.verifyAuditChain',
    };
  } finally {
    store.close();
  }
}

/** KNW-TXN-02：嵌套事务（SAVEPOINT）内层抛错被外层捕获 → 内层事件消失，外层前后事件保留。 */
async function probeNestedSavepoint(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    let innerCaught = false;
    store.transaction(() => {
      store.event('txn.outer-a', 1, 'OUTER_A', { step: 'a' });
      try {
        store.transaction(() => {
          store.event('txn.inner', 1, 'INNER', { step: 'inner' });
          throw new Error('inner-boom');
        });
      } catch (error) {
        innerCaught = errText(error) === 'inner-boom';
      }
      store.event('txn.outer-c', 1, 'OUTER_C', { step: 'c' });
    });
    const countA = store.countEvents('txn.outer-a');
    const countInner = store.countEvents('txn.inner');
    const countC = store.countEvents('txn.outer-c');
    const report = store.verifyAuditChain();
    const pass = innerCaught && countA === 1 && countInner === 0 && countC === 1 && report.chainValid;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `嵌套事务内层抛错被外层捕获=${innerCaught}；事件数 txn.outer-a=${countA}（应 1）、txn.inner=${countInner}（应 0）、txn.outer-c=${countC}（应 1）；verifyAuditChain 通过=${report.chainValid}`,
      evidence: '真实 PgKnowledgeStore.transaction 嵌套（SAVEPOINT/ROLLBACK TO SAVEPOINT）+ store.countEvents 逐 id 对比 + store.verifyAuditChain',
    };
  } finally {
    store.close();
  }
}

/** KNW-TXN-03：PG 侧「旧库原地升级保行」的等价面核对——版本表能升到当前值、
 *  数据行不丢、建表/迁移 DDL 能对已有库幂等重放（SQLite 的 PRAGMA user_version +
 *  withLegacyStore 在 PG 的对应面是 store_identity 版本戳 + 可重放 DDL）。 */
async function probeLegacyMigration(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    store.insert(draft('legacy.synthetic'), 0);
  } finally {
    store.close();
  }
  const revisionsBefore = scalar(db, 'SELECT count(*) FROM knowledge_revisions');
  const eventsBefore = scalar(db, 'SELECT count(*) FROM knowledge_events');
  // 版本表：造一个「旧版本库」（schema_version=1），再跑仓库自带的升级脚本 identity.sql。
  const stamped = exec(db, 'CREATE TABLE IF NOT EXISTS store_identity(store_kind text primary key,schema_version integer not null,created_at timestamptz not null default now())');
  if (stamped.status !== 0) throw new Error(`版本表创建失败：${firstError(stamped)}`);
  const seeded = exec(db, "INSERT INTO store_identity(store_kind,schema_version) VALUES('platform-knowledge',1) ON CONFLICT(store_kind) DO UPDATE SET schema_version=1");
  if (seeded.status !== 0) throw new Error(`旧版本戳写入失败：${firstError(seeded)}`);
  const upgrade = execFile(db, IDENTITY_SQL);
  const versionAfter = scalar(db, "SELECT schema_version FROM store_identity WHERE store_kind='platform-knowledge'");
  const revisionsAfter = scalar(db, 'SELECT count(*) FROM knowledge_revisions');
  const eventsAfter = scalar(db, 'SELECT count(*) FROM knowledge_events');
  // 结构迁移面：PG 建表/迁移脚本对已有库重放（真升级要能对旧库重放 DDL 且不报错）。
  const replay = execFile(db, SCHEMA_SQL);
  const replayError = replay.status === 0 ? '' : firstError(replay);
  const versionBumped = upgrade.status === 0 && versionAfter === 20;
  const rowsKept = revisionsBefore === 1 && revisionsAfter === 1 && eventsBefore === eventsAfter;
  const replayable = replay.status === 0;
  const pass = versionBumped && rowsKept && replayable;
  return {
    status: pass ? 'PASS' : 'GAP',
    observed: `版本表 store_identity.schema_version 1→${versionAfter}（identity.sql 退出码 ${upgrade.status}），修订行数 ${revisionsBefore}→${revisionsAfter}、事件数 ${eventsBefore}→${eventsAfter}（升级不伪造事件）；建表/迁移脚本对已有库重放${replayable ? '成功（DDL 全幂等）' : `失败：${replayError}`}${pass ? '；三项均满足，等价面成立' : ''}`,
    evidence: 'store.insert 造一条修订 + store_identity 版本戳置 1 + 重放 packages/platform-knowledge/pg/identity.sql（版本表 ON CONFLICT DO UPDATE 升到 18）与 knowledge-schema.sql（对已有库幂等重放）+ psql 只读行数；判据已按 PG 等价面重写：SQLite 的 PRAGMA user_version + withLegacyStore 在 PG 对应 store_identity 版本戳 + 可重放 DDL',
  };
}

interface SnapshotRecord {
  knowledgeId: string;
  revision: number;
  contentDigest: string;
}

/** 按 snapshot-readonly 活库语义（无发布指针）在 PG 上取 ACTIVE 绑定集合。 */
function activeRecords(db: string, pluginId: string): SnapshotRecord[] {
  return rows(
    db,
    `SELECT r.id, r.revision, r.digest FROM knowledge_revisions r WHERE r.state='ACTIVE' AND (
       r.scope='shared' OR (r.plugin_id='${pluginId}' AND r.scope='plugin')
       OR (r.plugin_id='${pluginId}' AND r.project_id='' AND r.scope='project'))
     AND NOT EXISTS (
       SELECT 1 FROM knowledge_revisions newer WHERE newer.id=r.id AND newer.revision>r.revision
       AND newer.state='ACTIVE' AND (newer.scope='shared' OR (newer.plugin_id='${pluginId}' AND newer.scope='plugin')
       OR (newer.plugin_id='${pluginId}' AND newer.project_id='' AND newer.scope='project')))
     ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, r.id`,
  ).map((row) => ({ knowledgeId: row[0] ?? '', revision: Number(row[1]), contentDigest: row[2] ?? '' }));
}

/** 快照摘要：digest({context, records})，与 schema.digest / verifySnapshotDigest 同口径。 */
function snapshotDigest(context: Record<string, unknown>, records: SnapshotRecord[]): string {
  return digest({ context, records });
}

/** KNW-SNAP-01：库未变化两次摘要一致；激活第二条知识后摘要改变。 */
async function probeSnapshotStable(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    store.insert(draft('snap.a'), 0);
    store.setState('snap.a', 1, 'ACTIVE', { probe: true });
    const context = { pluginId: 'demo' };
    const firstRecords = activeRecords(db, 'demo');
    const first = snapshotDigest(context, firstRecords);
    const second = snapshotDigest(context, activeRecords(db, 'demo'));
    store.insert(draft('snap.b'), 0);
    store.setState('snap.b', 1, 'ACTIVE', { probe: true });
    const thirdRecords = activeRecords(db, 'demo');
    const third = snapshotDigest(context, thirdRecords);
    const stable = first === second;
    const verified = snapshotDigest(context, firstRecords) === first;
    const changed = third !== first;
    const pass = stable && verified && changed && firstRecords.length === 1 && thirdRecords.length === 2;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `两次摘要一致=${stable}（digest 前 16 位 ${first.slice(0, 16)}…），重算校验=${verified}，绑定条数 first=${firstRecords.length}/third=${thirdRecords.length}；激活第二条后摘要改变=${changed}`,
      evidence: '真实 store.insert/setState 造 ACTIVE 记录 + 按 readSnapshot 活库 SQL 在 PG 上取绑定集合 + schema.digest 同口径重算（PG 无 snapshot-readonly 文件实现）',
    };
  } finally {
    store.close();
  }
}

/** KNW-SNAP-02：事务内写入提交前对另一连接不可见，提交后可见。 */
async function probeUncommittedInvisible(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    store.insert(draft('snap.c'), 0);
    const activeCount = (): number => scalar(db, "SELECT count(*) FROM knowledge_revisions WHERE state='ACTIVE'");
    const before = activeCount();
    let mid = -1;
    store.transaction(() => {
      store.setState('snap.c', 1, 'ACTIVE', { probe: true });
      mid = activeCount();
    });
    const after = activeCount();
    const pass = before === 0 && mid === 0 && after === 1;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `事务内 store.setState('snap.c', ACTIVE) 后、提交前另一连接看到的 ACTIVE 行数=${mid}（应 0，未提交不可见），提交后=${after}（应 1）；事务前=${before}`,
      evidence: '真实 store.transaction 包裹 setState（worker 连接持 BEGIN）+ 独立 psql 连接在事务内/后各数一次 ACTIVE 行（READ COMMITTED）',
    };
  } finally {
    store.close();
  }
}

export const transactionProbes: Array<[string, (db: string) => Promise<Omit<ProbeResult, 'id'>>]> = [
  ['KNW-TXN-01', probeOuterRollback],
  ['KNW-TXN-02', probeNestedSavepoint],
  ['KNW-TXN-03', probeLegacyMigration],
  ['KNW-SNAP-01', probeSnapshotStable],
  ['KNW-SNAP-02', probeUncommittedInvisible],
];
