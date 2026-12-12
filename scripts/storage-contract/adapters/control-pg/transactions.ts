/** 事务语义类合同（PG）：事务回滚、嵌套 savepoint、阶梯级原子回滚、未提交写不可见。 */
import {
  countOf, createTestDb, openDb, runProbe, type ContractResult,
} from './support.ts';

/** 与 store.audit 同列的审计写入。 */
const audit = (conn: ReturnType<typeof openDb>, action: string): void => {
  conn
    .prepare('INSERT INTO audit_events(actor,action,target,details,created_at,correlation_id) VALUES(?,?,?,?,?,?)')
    .run('probe', action, 'txn', '{}', '2026-01-01T00:00:00.000Z', null);
};

/** CTL-TXN-01：外层事务写一行后抛错，事务结束后该行不存在。 */
const probeOuterRollback = (): ContractResult => {
  const db = createTestDb('txn01');
  const conn = openDb(db);
  try {
    let aborted = false;
    try {
      conn.transaction(() => {
        audit(conn, 'contract-txn01');
        throw new Error('probe-abort-txn01');
      });
    } catch { aborted = true; }
    const rows = countOf(conn, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn01'");
    const pass = aborted && rows === 0;
    return {
      id: 'CTL-TXN-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '事务内写入后抛错，事务回滚：audit_events 中该动作行数=0。'
        : `事务失败后（异常传播=${String(aborted)}），该动作行数=${rows}。`,
      evidence: 'PgConnection.transaction 内写一行 audit_events 再抛错；同连接数该 action 行数。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-TXN-02：内层 savepoint 失败被外层捕获后，内层行不存在、外层前后两行照常提交。 */
const probeNestedSavepoint = (): ContractResult => {
  const db = createTestDb('txn02');
  const conn = openDb(db);
  try {
    let outerFailed = false;
    try {
      conn.transaction(() => {
        audit(conn, 'contract-txn02-before');
        try {
          conn.transaction(() => {
            audit(conn, 'contract-txn02-inner');
            throw new Error('probe-inner-abort');
          });
        } catch { /* 外层捕获内层失败，继续外层单元 */ }
        audit(conn, 'contract-txn02-after');
      });
    } catch { outerFailed = true; }
    const before = countOf(conn, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn02-before'");
    const inner = countOf(conn, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn02-inner'");
    const after = countOf(conn, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn02-after'");
    const pass = !outerFailed && before === 1 && inner === 0 && after === 1;
    return {
      id: 'CTL-TXN-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '内层 savepoint 抛错被外层捕获：内层行=0，外层前后两行=1/1，外层照常提交。'
        : `内层失败后行数 before=${before} inner=${inner} after=${after}（外层是否失败=${String(outerFailed)}）。`,
      evidence: '外层 transaction 内嵌套 transaction（PgConnection 用 SAVEPOINT）；数三个 action 的行数。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-TXN-03：阶梯某级建表后抛错——该级回滚、半成品表不留。
 *  PG 的 DDL 是事务性的，与 SQLite 阶梯 applySchemaLadder 的逐级原子性等价；
 *  探针在事务内建表再抛错，核对表不存在。 */
const probeLadderStepRollback = (): ContractResult => {
  const db = createTestDb('txn03');
  const conn = openDb(db);
  try {
    let failed = false;
    try {
      conn.transaction(() => {
        conn.exec('CREATE TABLE half_done(x INTEGER)');
        throw new Error('probe-abort-step2');
      });
    } catch { failed = true; }
    const exists = countOf(
      conn,
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='half_done'",
    );
    const pass = failed && exists === 0;
    return {
      id: 'CTL-TXN-03',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '事务内建表后抛错：该级回滚，half_done 表不存在（PG DDL 事务性提供逐级原子性）。'
        : `抛错=${String(failed)}，half_done 表存在=${String(exists > 0)}。`,
      evidence: 'PgConnection.transaction 内 CREATE TABLE 再抛错；查 information_schema.tables。SQLite 阶梯模块 schema-ladder.ts 本身未移植，探针只验等价存储保证。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-SNAP-01：写事务未提交时另一连接读不到该行，提交后立即可见。 */
const probeSnapshotVisibility = (): ContractResult => {
  const db = createTestDb('snap01');
  const writer = openDb(db);
  const reader = openDb(db);
  try {
    const countSql = "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-snap01'";
    let during = -1;
    writer.transaction(() => {
      audit(writer, 'contract-snap01');
      during = countOf(reader, countSql);
    });
    const after = countOf(reader, countSql);
    const pass = during === 0 && after === 1;
    return {
      id: 'CTL-SNAP-01',
      status: pass ? 'PASS' : 'GAP',
      observed: `写事务未提交时另一连接读到 ${during} 行，提交后读到 ${after} 行。`,
      evidence: '两条独立 PgConnection（各自 worker/连接）连同一测试库；写事务内与提交后各数一次。',
    };
  } finally {
    reader.close();
    writer.close();
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runTransactions = (): ContractResult[] => [
  runProbe('CTL-TXN-01', probeOuterRollback),
  runProbe('CTL-TXN-02', probeNestedSavepoint),
  runProbe('CTL-TXN-03', probeLadderStepRollback),
  runProbe('CTL-SNAP-01', probeSnapshotVisibility),
];
