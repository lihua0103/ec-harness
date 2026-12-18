/** STG-02 知识库 PG 单一写者与行级安全合同探针：
 *  KNW-WR-01 在 PG 上用等价机制实测——store.event 追加前锁审计链头行（`FOR UPDATE`）：
 *    甲连接在事务里先追加一条再持锁 2 秒，乙进程（另一条真实 store 连接）同刻追加，
 *    乙被阻塞到甲提交后才成功，链不分叉。机制是链头行锁而非 SQLite 引擎文件锁，
 *    判据已按 PG 等价面重写（不是引擎锁）。
 *  KNW-WR-02 用两个真实 store 实例先后写同一库（甲关闭后乙接管），实测写权更替是否在
 *    writer_lease / writer_handoffs 留下交接记录；表由 schema-ladder.sql 建出，探针按部署顺序补应用。
 *  KNW-RLS-01 在 PG 上执行真实对账：rls-policies.sql 建出的 app.rls_ledger × 实际表清单。 */

import assert from 'node:assert/strict';
import {
  BIND_ORG_SQL,
  connectionString,
  execFile,
  firstError,
  IDENTITY_SQL,
  LADDER_SQL,
  openStore,
  readSimpleValue,
  rows,
  RLS_SQL,
  scalar,
  sleepSync,
  spawnStoreWorker,
  storeModuleUrl,
  type ProbeResult,
} from './support.ts';

const HOLD_MS = 2500;

/** 竞争写子进程：开 store → READY → 等父进程 stdin 发一行 GO（= 甲已持锁）→ 计时写一条 event → stdout JSON。 */
const WRITER_WORKER = `import { PgKnowledgeStore } from '${storeModuleUrl()}';

const connectionString = process.env.EC_STORAGE_WORKER_URL;
if (!connectionString) throw new Error('STORAGE_WORKER_CONNECTION_REQUIRED');

function waitLine(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('data', () => resolve());
    process.stdin.once('end', resolve);
  });
}

async function main(): Promise<void> {
  const store = new PgKnowledgeStore({ connectionString });
  try {
    process.stderr.write('READY');
    await waitLine();
    const startedAt = Date.now();
    try {
      store.event('wr.contender', 1, 'WRITE_CONTENDER', { step: 'contend' });
      process.stdout.write(JSON.stringify({ ok: true, waitMs: Date.now() - startedAt }) + String.fromCharCode(10));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, waitMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) }) + String.fromCharCode(10));
    }
  } finally {
    store.close();
  }
}

void main();
`;

/** KNW-WR-01：甲持链头行锁期间乙 store.event 被阻塞；甲提交后乙成功，链长 3 且校验通过。 */
async function probeSingleWriter(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const connection = connectionString(db);
  const contender = spawnStoreWorker('wr-contender', WRITER_WORKER, connection);
  try {
    await contender.ready;
    const store = openStore(db);
    try {
      // 先落一条已提交的链头：甲、乙的追加都要锁这一行，才有可观测的互斥
      //（空链首写靠 prev_hash 唯一索引兜底，不是行锁）。同一实例复用，减少 store 实例数。
      store.event('wr.seed', 1, 'WRITE_SEED', { step: 'seed' });
      // 甲：事务内先追加（取得链头行锁），把行锁拿到手之后再通知乙起跑，然后持锁 HOLD_MS。
      store.transaction(() => {
        store.event('wr.holder', 1, 'WRITE_HOLDER', { step: 'hold' });
        contender.send('GO');
        sleepSync(HOLD_MS);
      });
      const outcome = await contender.done(60000);
      const value = readSimpleValue(outcome.value);
      const report = store.verifyAuditChain();
      const blockedThenSucceeded = value?.ok === true && (value.waitMs ?? 0) >= 800;
      const pass = blockedThenSucceeded && report.chainValid && report.total === 3;
      return {
        status: pass ? 'PASS' : 'GAP',
        observed: `甲连接在 store.transaction 内先 event() 再持锁 ${HOLD_MS}ms，乙进程（另一条真实 store 连接）在甲持锁后收到 GO 才起跑，store.event 等待 ${value?.waitMs ?? -1}ms 后${value?.ok === true ? '成功' : `失败（${value?.error ?? '未知'}）`}；甲提交后链长=${report.total}（期望 3：种子 1 条 + 甲 1 条 + 乙 1 条），verifyAuditChain 通过=${report.chainValid}，乙未被交错写入`,
        evidence: `甲侧真实 PgKnowledgeStore.transaction 内 event()（追加前 SELECT ... ORDER BY sequence DESC LIMIT 1 FOR UPDATE 锁链头）后 sleepSync(${HOLD_MS})，事务不提交则行锁不放；乙侧是子进程里的另一个 PgKnowledgeStore（一条独立 pg 连接），甲在事务内 event() 拿到链头行锁后才向乙发 GO，乙收到 GO 立刻调 store.event 并计时；甲 sleepSync(${HOLD_MS}) 结束才提交，行锁在此之前不放。判据已按 PG 等价面重写：机制是链头行锁而非 SQLite 引擎文件锁`,
      };
    } finally {
      store.close();
    }
  } finally {
    contender.kill();
  }
}

/** KNW-WR-02：两个真实 store 实例先后写同一库（甲关闭后乙接管），断言写权更替在
 *  writer_lease 换代并在 writer_handoffs 留下 from_owner/to_owner/epoch/reason 记录。
 *  探针只读核对交接台账，不代替产品写任何租约/交接行——缺什么报什么。 */
async function probeWriterHandover(db: string): Promise<Omit<ProbeResult, 'id'>> {
  // writer_lease / writer_handoffs 由 schema-ladder.sql 建出（knowledge-schema.sql 不含）；
  // 按部署顺序补应用，否则台账表不存在会把「无交接」误判成表缺失。
  for (const file of [RLS_SQL, IDENTITY_SQL, LADDER_SQL, RLS_SQL]) {
    const applied = execFile(db, file);
    if (applied.status !== 0) throw new Error(`应用 ${file} 失败：${firstError(applied)}`);
  }
  // 对该隔离库执行与正式部署相同的单组织登记。旧的无修订事件按 default 归属。
  const previous = process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID;
  try {
    process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = 'default';
    assert.throws(() => openStore(db), /KNOWLEDGE_CONFIG_INVALID:instanceOrg/);
    const bound = execFile(db, BIND_ORG_SQL);
    if (bound.status !== 0) throw new Error(`绑定失败：${firstError(bound)}`);
    process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = 'other';
    assert.throws(() => openStore(db), /KNOWLEDGE_CONFIG_INVALID:instanceOrg/);
    process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = 'default';
    for (const [step, operation] of [['a', 'WRITE_BEFORE_HANDOVER'], ['b', 'WRITE_AFTER_HANDOVER']]) {
      const store = openStore(db);
      try {
        const connection = store.getConnection();
        connection.transaction(() => {
          connection.query("SELECT set_config('app.org_id','other',true)");
          assert.throws(() => store.event('wr.forbidden', 1, operation, { step }), /KNOWLEDGE_SCOPE_ESCALATION/);
          connection.query("SELECT set_config('app.org_id','default',true)");
          store.event('wr.handover.' + step, 1, operation, { step });
        });
      } finally {
        store.close();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID;
    else process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = previous;
  }
  const leaseRows = rows(db, 'SELECT owner,epoch FROM writer_lease ORDER BY lease_id');
  const handoffs = rows(db, 'SELECT from_owner,to_owner,epoch,reason FROM writer_handoffs ORDER BY sequence');
  const last = handoffs.at(-1);
  const recorded = leaseRows.length === 1 && handoffs.length >= 1 && (last?.[1] ?? '').trim() !== '';
  return {
    status: recorded ? 'PASS' : 'GAP',
    observed: recorded
      ? `甲关闭后乙接管：writer_lease epoch=${leaseRows[0]?.[1] ?? '?'}，writer_handoffs ${handoffs.length} 条，末条 ${last?.[0] || 'NULL'}→${last?.[1] ?? '?'} reason=${last?.[3] ?? '?'}。`
      : `两个真实 store 实例先后写同一库（甲关闭后乙接管）：乙写入成功，但 writer_lease ${leaseRows.length} 行、writer_handoffs ${handoffs.length} 行——写权更替没有留下交接记录（PgKnowledgeStore 无租约/交接 API，两份表只由 schema-ladder.sql 建出、无产品写入路径）。`,
    evidence: '测试库按部署顺序应用 knowledge-schema.sql + rls-policies.sql + identity.sql + schema-ladder.sql，再应用 rls-policies.sql 和 bind-instance-org.sql 校验固定组织；甲、乙各开一个真实 PgKnowledgeStore 先后 event()，只读连接查 writer_lease 与 writer_handoffs 全行。',
  };
}

/** KNW-RLS-01：rls-policies.sql 的台账 × 实际表清单双向对账 + 启用者必须有策略。 */
async function probeRlsLedger(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const applied = execFile(db, RLS_SQL);
  if (applied.status !== 0) throw new Error(`RLS 脚本应用失败：${firstError(applied)}`);
  const actual = rows(db, "SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name").map(
    (row) => row[0] ?? '',
  );
  const ledger = rows(db, "SELECT table_name,rls_enabled,coalesce(reason,'') FROM app.rls_ledger WHERE store_kind='knowledge'");
  const ledgerMap = new Map(ledger.map((row) => [row[0] ?? '', { enabled: row[1] === 't' || row[1] === 'true', reason: row[2] ?? '' }]));
  const unregistered = actual.filter((table) => !ledgerMap.has(table));
  const stale = [...ledgerMap.keys()].filter((table) => !actual.includes(table));
  const enabledWithoutPolicy = [...ledgerMap.entries()]
    .filter(([, entry]) => entry.enabled)
    .map(([table]) => table)
    .filter(
      (table) =>
        scalar(db, `SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename='${table}' AND policyname='tenant_isolation'`) !== 1,
    );
  const disabledWithoutReason = [...ledgerMap.entries()]
    .filter(([, entry]) => !entry.enabled && entry.reason.trim() === '')
    .map(([table]) => table);
  const enabledCount = [...ledgerMap.values()].filter((entry) => entry.enabled).length;
  const violations = [
    ...unregistered.map((table) => `TABLE_UNREGISTERED(${table})`),
    ...stale.map((table) => `ENTRY_STALE(${table})`),
    ...enabledWithoutPolicy.map((table) => `ENABLED_WITHOUT_POLICY(${table})`),
    ...disabledWithoutReason.map((table) => `DISABLED_WITHOUT_REASON(${table})`),
  ];
  const ok = violations.length === 0;
  return {
    status: ok ? 'PASS' : 'ERROR',
    observed: ok
      ? `登记 ${ledgerMap.size} 条与新建 PG 库 ${actual.length} 张用户表一一对应，无违例（启用行级安全 ${enabledCount} 张，均带 tenant_isolation 策略）`
      : `${violations.length} 处违例：${violations.join('、').slice(0, 300)}`,
    evidence: `新建 PG 测试库应用 ${RLS_SQL} 后，app.rls_ledger(knowledge) 与 information_schema.tables 双向对账 + pg_policies 核对启用者的 tenant_isolation 策略`,
  };
}

export const writerProbes: Array<[string, (db: string) => Promise<Omit<ProbeResult, 'id'>>]> = [
  ['KNW-WR-01', probeSingleWriter],
  ['KNW-WR-02', probeWriterHandover],
];

export const rlsProbes: Array<[string, (db: string) => Promise<Omit<ProbeResult, 'id'>>]> = [['KNW-RLS-01', probeRlsLedger]];
