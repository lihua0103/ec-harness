/** STG-02 事务语义类合同探针：KNW-TXN-01..03（事务回滚/旧库升级）与 KNW-SNAP-01..02（快照隔离）。 */

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../../../../packages/platform-knowledge/src/store.ts';
import { canonical, digest } from '../../../../packages/platform-knowledge/src/schema.ts';
import { computeSnapshotDigest, verifySnapshotDigest } from '../../../../packages/platform-knowledge/src/snapshot-readonly.ts';
import { legacyDraft, withLegacyStore } from '../../../../packages/platform-knowledge/tests/fixtures/legacy-store.mjs';
import { errText, isObject, iso, numeric, readOnlyDb, runProbe, userVersion, type ProbeResult } from './support.ts';

/** KNW-TXN-01：外层事务内 event() 后抛错 → 事件随事务回滚，链长不变、链校验通过。 */
async function probeOuterRollback(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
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
    const chainValid = store.verifyAuditChain().chainValid;
    const pass = caught === 'probe-boom' && before === 0 && after === 0 && chainValid;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `外层事务内先 event('txn.outer') 再抛错：错误上抛=${caught || '未上抛'}，该 id 事件数 ${before}→${after}（应保持 0），verifyAuditChain 通过=${chainValid}`,
      evidence: 'store.transaction 包裹 event() 后抛错 + store.countEvents 前后对比 + verifyAuditChain',
    };
  } finally {
    store.close();
  }
}

/** KNW-TXN-02：嵌套事务（SAVEPOINT）内层抛错被外层捕获 → 内层事件消失，外层前后事件保留。 */
async function probeNestedSavepoint(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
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
    const chainValid = store.verifyAuditChain().chainValid;
    const pass = innerCaught && countA === 1 && countInner === 0 && countC === 1 && chainValid;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `嵌套事务内层抛错被外层捕获=${innerCaught}；事件数 txn.outer-a=${countA}（应 1）、txn.inner=${countInner}（应 0）、txn.outer-c=${countC}（应 1）；链校验通过=${chainValid}`,
      evidence: 'store.transaction 嵌套 + countEvents 逐 id 对比 + verifyAuditChain',
    };
  } finally {
    store.close();
  }
}

/** KNW-TXN-03：v1 旧库（1 条 CANDIDATE 修订）经 withLegacyStore 原地打开 → 版本升到当前 schema 版本、行数不变、迁移不造事件。 */
async function probeLegacyMigration(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  // 期望版本不再写死：新建一个当前代码的空库，取它的 user_version 作为升级目标。
  const freshPath = join(dir, 'fresh-current.sqlite');
  const fresh = new KnowledgeStore(freshPath);
  fresh.close();
  const expectedVersion = userVersion(freshPath);
  const draft = legacyDraft();
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE knowledge_revisions(
      id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,
      scope TEXT NOT NULL,plugin_id TEXT,project_id TEXT,body TEXT NOT NULL,created_at TEXT NOT NULL,
      PRIMARY KEY(id,revision),CHECK(state IN ('CANDIDATE','ACTIVE','CONFLICT','SUPERSEDED','REVOKED'))
    ) STRICT;`);
  raw.prepare(
    "INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,project_id,body,created_at) VALUES(?,?,?,'CANDIDATE','plugin',?,NULL,?,?)",
  ).run(draft.knowledgeId, 1, digest(draft), draft.pluginId ?? null, canonical(draft), iso());
  raw.exec('PRAGMA application_id=1162038091; PRAGMA user_version=1;');
  raw.close();
  let recordFound = false;
  withLegacyStore(dbPath, (store) => {
    recordFound = store.get('legacy.synthetic') !== undefined;
  });
  const version = userVersion(dbPath);
  const probe = readOnlyDb(dbPath);
  let revisionRows: number;
  let eventRows: number;
  try {
    revisionRows = numeric(probe, 'SELECT COUNT(*) FROM knowledge_revisions');
    eventRows = numeric(probe, 'SELECT COUNT(*) FROM knowledge_events');
  } finally {
    probe.close();
  }
  const pass = version === expectedVersion && revisionRows === 1 && eventRows === 0 && recordFound;
  return {
    status: pass ? 'PASS' : 'GAP',
    observed: `v1 库（1 条 CANDIDATE 修订，造库用裸连接仅建 fixture）打开后 user_version=${version}（当前 schema 版本 ${expectedVersion}）；knowledge_revisions 行数=${revisionRows}（升级前 1），knowledge_events=${eventRows}（迁移不伪造事件）；store.get 读回原修订=${recordFound}`,
    evidence: 'tests/fixtures/legacy-store.mjs 的 withLegacyStore 原地打开 + 只读连接读 PRAGMA user_version 与两表行数；v1 表结构照抄 tests/store.test.mjs 的 v1 迁移用例',
  };
}

/** KNW-SNAP-01：库未变化两次 computeSnapshotDigest 一致且校验通过；新增 ACTIVE 记录后摘要改变。 */
async function probeSnapshotStable(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  const context = { pluginId: 'demo' };
  try {
    store.insert(legacyDraft({ knowledgeId: 'snap.a' }), 0);
    store.setState('snap.a', 1, 'ACTIVE', { probe: true });
    const first = computeSnapshotDigest(dbPath, context);
    const second = computeSnapshotDigest(dbPath, context);
    store.insert(legacyDraft({ knowledgeId: 'snap.b' }), 0);
    store.setState('snap.b', 1, 'ACTIVE', { probe: true });
    const third = computeSnapshotDigest(dbPath, context);
    const stable = first !== undefined && second !== undefined && first.snapshotDigest === second.snapshotDigest;
    const verified = first !== undefined && verifySnapshotDigest(first) === true;
    const changed = third !== undefined && first !== undefined && third.snapshotDigest !== first.snapshotDigest;
    const pass = stable && verified && changed && first?.total === 1 && third?.total === 2;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `两次 computeSnapshotDigest 一致=${stable}（digest 前 16 位 ${String(first?.snapshotDigest).slice(0, 16)}…），verifySnapshotDigest=${verified}，绑定条数 first=${String(first?.total)}/third=${String(third?.total)}；激活第二条后摘要改变=${changed}`,
      evidence: 'store.insert+setState 造 ACTIVE 记录 + snapshot-readonly.computeSnapshotDigest 三次计算 + verifySnapshotDigest 重算校验',
    };
  } finally {
    store.close();
  }
}

/** KNW-SNAP-02：事务内写入提交前对只读连接不可见，提交后可见。 */
async function probeUncommittedInvisible(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    store.insert(legacyDraft({ knowledgeId: 'snap.c' }), 0);
    const probe = readOnlyDb(dbPath);
    try {
      const activeCount = () => numeric(probe, "SELECT COUNT(*) FROM knowledge_revisions WHERE state='ACTIVE'");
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
        observed: `事务内 setState('snap.c', ACTIVE) 后、提交前只读连接看到的 ACTIVE 行数=${mid}（应 0，未提交不可见），提交后=${after}（应 1）；事务前=${before}`,
        evidence: 'store.transaction 包裹 setState + 独立只读连接在事务内/后各数一次 ACTIVE 行',
      };
    } finally {
      probe.close();
    }
  } finally {
    store.close();
  }
}

export async function runTransactionContracts(root: string): Promise<ProbeResult[]> {
  return [
    await runProbe('KNW-TXN-01', root, probeOuterRollback),
    await runProbe('KNW-TXN-02', root, probeNestedSavepoint),
    await runProbe('KNW-TXN-03', root, probeLegacyMigration),
    await runProbe('KNW-SNAP-01', root, probeSnapshotStable),
    await runProbe('KNW-SNAP-02', root, probeUncommittedInvisible),
  ];
}
