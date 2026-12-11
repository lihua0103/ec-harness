/** 事务语义类合同（STG-01/STG-02）：事务回滚、嵌套 savepoint、未提交写对其他连接不可见、阶梯逐级回滚。 */
import { DatabaseSync } from 'node:sqlite';
import {
  applySchemaLadder, readSchemaVersion, SchemaStepFailure, type SchemaStep,
} from '../../../../packages/platform-control/src/schema-ladder.ts';
import { applyBaseSchema } from '../../../../packages/platform-control/src/schema-tables.ts';
import { CONTROL_APPLICATION_ID } from '../../../../packages/platform-control/src/store.ts';
import {
  captureError, countOf, dbPathIn, objectAbsent, openControlStore, openReadOnly, rmSafe, runProbe,
  tempRoot, type ContractResult,
} from './support.ts';

/** CTL-TXN-01：外层事务写一行后抛错，事务结束后该行不存在。 */
const probeOuterRollback = (): ContractResult => {
  const root = tempRoot('txn01');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    let aborted = false;
    try {
      store.transaction(() => {
        store.audit('probe', 'contract-txn01', 'txn01', { step: 'inside' });
        throw new Error('probe-abort-txn01');
      });
    } catch { /* 探针主动制造的事务失败 */ aborted = true; }
    ro = openReadOnly(root);
    const rows = countOf(ro, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn01'");
    const pass = aborted && rows === 0;
    return {
      id: 'CTL-TXN-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '事务内写入后抛错，事务回滚：audit_events 中该动作行数=0。'
        : `事务失败后（异常传播=${String(aborted)}），audit_events 中该动作行数=${rows}，事务内写入残留。`,
      evidence: 'store.transaction 内 audit 写一行再抛错；只读连接数 audit_events 中该 action 行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-TXN-02：内层 savepoint 失败被外层捕获后，内层行不存在、外层前后两行照常提交。 */
const probeNestedSavepoint = (): ContractResult => {
  const root = tempRoot('txn02');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    let outerFailed = false;
    try {
      store.transaction(() => {
        store.audit('probe', 'contract-txn02-before', 'txn02', {});
        try {
          store.transaction(() => {
            store.audit('probe', 'contract-txn02-inner', 'txn02', {});
            throw new Error('probe-inner-abort');
          });
        } catch { /* 外层捕获内层失败，继续外层单元 */ }
        store.audit('probe', 'contract-txn02-after', 'txn02', {});
      });
    } catch { outerFailed = true; }
    ro = openReadOnly(root);
    const before = countOf(ro, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn02-before'");
    const inner = countOf(ro, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn02-inner'");
    const after = countOf(ro, "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-txn02-after'");
    const pass = !outerFailed && before === 1 && inner === 0 && after === 1;
    return {
      id: 'CTL-TXN-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '内层 savepoint 抛错被外层捕获：内层行=0，外层前后两行=1/1，外层照常提交。'
        : `内层失败后行数 before=${before} inner=${inner} after=${after}（外层是否失败=${String(outerFailed)}）。`,
      evidence: '外层 store.transaction 内嵌套 store.transaction，内层写一行并抛错、被外层捕获；只读连接分别数三个 action 的行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-SNAP-01：写事务未提交时另一只读连接读不到该行，提交后立即可见。 */
const probeSnapshotVisibility = (): ContractResult => {
  const root = tempRoot('snap01');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    ro = openReadOnly(root);
    const countSql = "SELECT COUNT(*) AS n FROM audit_events WHERE action='contract-snap01'";
    let during = -1;
    let after = -1;
    store.transaction(() => {
      store.audit('probe', 'contract-snap01', 'snap01', {});
      during = countOf(ro, countSql);
    });
    after = countOf(ro, countSql);
    const pass = during === 0 && after === 1;
    return {
      id: 'CTL-SNAP-01',
      status: pass ? 'PASS' : 'GAP',
      observed: `写事务未提交时另一只读连接读到 ${during} 行，提交后读到 ${after} 行。`,
      evidence: 'store.transaction 内 audit 写一行；对同一文件另开的只读连接在事务内与提交后各数一次 audit_events 行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-TXN-03：阶梯第 2 级建表后抛错——该级回滚，版本停在 1，半成品表不留。 */
const probeLadderStepRollback = (): ContractResult => {
  const root = tempRoot('txn03');
  const db = new DatabaseSync(dbPathIn(root));
  try {
    const steps: SchemaStep[] = [
      { version: 1, name: 'base', convergent: true, apply: applyBaseSchema },
      {
        version: 2,
        name: 'half',
        convergent: false,
        apply: (stepDb) => {
          stepDb.exec('CREATE TABLE half_done(x INTEGER)');
          throw new Error('probe-abort-step2');
        },
      },
    ];
    let failure: SchemaStepFailure | null = null;
    try {
      applySchemaLadder(db, steps, { applicationId: CONTROL_APPLICATION_ID });
    } catch (error) {
      if (error instanceof SchemaStepFailure) failure = error;
    }
    const stepFailure = failure !== null && failure.version === 2;
    const version = readSchemaVersion(db);
    const halfGone = objectAbsent(db, 'table', 'half_done');
    const pass = stepFailure && version === 1 && halfGone;
    return {
      id: 'CTL-TXN-03',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '第 2 级抛错被包成 SchemaStepFailure（version=2），该级回滚：user_version 停在 1，half_done 表不存在。'
        : `捕获=${failure === null ? '非 SchemaStepFailure 或未抛错' : `SchemaStepFailure version=${failure.version}`}，user_version=${version}，half_done ${halfGone ? '不存在' : '残留'}。`,
      evidence: 'applySchemaLadder 配两级（applyBaseSchema + 建表后抛错）跑在裸连接上；只读 PRAGMA user_version 与 sqlite_master 核对。',
    };
  } finally {
    db.close();
    rmSafe(root);
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runTransactions = (): ContractResult[] => [
  runProbe('CTL-TXN-01', probeOuterRollback),
  runProbe('CTL-TXN-02', probeNestedSavepoint),
  runProbe('CTL-TXN-03', probeLadderStepRollback),
  runProbe('CTL-SNAP-01', probeSnapshotVisibility),
];
