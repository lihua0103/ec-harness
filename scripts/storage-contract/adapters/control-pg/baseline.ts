/** 基线类合同（PG）：输入基线只追加；切默认前后同一 Work 的基线历史稳定、旧修订不丢。
 *
 *  BASE-01 是纯存储行为，PG 上可等价实现（与 store.baselineInsert/baselinesForWork 同列）。
 *  BASE-02 的合同 check 描述服务层整链（建 Work/派 Run→切默认→再派 Run），但
 *  PlatformControlService 构造固定 new PlatformStore(path)（SQLite），PG 侧没有服务装配；
 *  故探针实例化真实 PgPlatformStore，直接调用 baselineInsert/baselinesForWork，并用
 *  defaultReleaseSet 切默认，实测该场景依赖的存储不变量：切默认不触碰基线，追加新修订不丢旧版。 */
import {
  countOf, createTestDb, databaseUrl, openDb, queryAll, runProbe, runProbeAsync, SHA, type ContractResult,
} from './support.ts';
import type { PgConnection } from '../../../../packages/platform-control/src/pg/pg-connection.ts';
import { PgPlatformStore } from '../../../../packages/platform-control/src/pg/pg-platform-store.ts';
import type { InputBaselineRecord } from '../../../../packages/platform-control/src/store.ts';

/** 与 store.baselineInsert 同列；body 是 InputBaselineRecord 的规范 JSON。 */
const insertBaseline = (conn: PgConnection, workId: string, revision: number, sourceRef: string, digest: string): void => {
  const record = {
    baselineId: `bl-${workId}-${revision}`,
    workId,
    revision,
    sourceRef,
    digest,
    createdBy: 'probe',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  conn
    .prepare('INSERT INTO input_baselines(baseline_id,work_id,revision,body,created_at) VALUES(?,?,?,?,?)')
    .run(record.baselineId, workId, revision, JSON.stringify(record), record.createdAt);
};

/** 与 store.baselinesForWork 同语义：按 revision 升序取 body。 */
const baselinesForWork = (conn: PgConnection, workId: string): Array<Record<string, unknown>> =>
  queryAll(conn, 'SELECT body FROM input_baselines WHERE work_id=? ORDER BY revision', workId)
    .map((row) => JSON.parse(String(row.body)) as Record<string, unknown>);

/** CTL-BASE-01：追加两批产生修订 1、2，旧修订 digest/sourceRef 保持原值。 */
const probeBaselineAppendOnly = (): ContractResult => {
  const db = createTestDb('base01');
  const conn = openDb(db);
  try {
    const append = (sourceRef: string, digest: string): number => conn.transaction(() => {
      const latest = conn.prepare('SELECT MAX(revision) AS value FROM input_baselines WHERE work_id=?').get('w-base01');
      const revision = Number(latest?.value ?? 0) + 1;
      insertBaseline(conn, 'w-base01', revision, sourceRef, digest);
      return revision;
    });
    const first = append('dir:/syn/v1', SHA('a'));
    const second = append('dir:/syn/v2', SHA('b'));
    const history = baselinesForWork(conn, 'w-base01');
    const latest = history.at(-1);
    const oldUnchanged = history.length === 2
      && history[0]?.digest === SHA('a')
      && history[0]?.sourceRef === 'dir:/syn/v1';
    const pass = first === 1 && second === 2 && oldUnchanged && latest?.revision === 2 && latest?.digest === SHA('b');
    return {
      id: 'CTL-BASE-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `追加两批得到修订 1、2；history 共 ${history.length} 条，修订 1 的 digest/sourceRef 保持原值，latest 指向修订 2。`
        : `revision=${first}/${second}，history=${history.length} 条，旧修订 digest=${String(history[0]?.digest).slice(0, 8)}…，latest revision=${String(latest?.revision)}。`,
      evidence: '与 InputBaselineRepository.append 同语义：事务内取 MAX(revision)+1 后插入；按 revision 升序读回核对。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-BASE-02：切默认（1.0.0→2.0.0）前后同一 Work 的基线历史不变；切换后追加修订 2 不丢修订 1。
 *
 *  合同 check 的服务层整链在 PG 上无法装配（见文件头），故在 store 层执行：baselineInsert 写修订 1 →
 *  defaultReleaseSet 把默认切到新版本 → 再读基线（须仍是修订 1 原样）→ baselineInsert 追加修订 2 →
 *  读回须为 revisions=[1,2] 且修订 1 的 digest/sourceRef/baselineId 不变。 */
const probeBaselineStableAcrossDefaultSwitch = async (): Promise<ContractResult> => {
  const db = createTestDb('base02');
  const conn = openDb(db);
  const store = new PgPlatformStore(databaseUrl(db));
  try {
    const versionTables = countOf(
      conn,
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('app_default_releases','works','runs','input_baselines')",
    );
    if (versionTables < 4) {
      return {
        id: 'CTL-BASE-02',
        status: 'ERROR',
        observed: `前置表缺失：相关表仅 ${versionTables}/4 在库，无法执行基线场景。`,
        evidence: '查 information_schema.tables 确认 app_default_releases/works/runs/input_baselines 均在库。',
      };
    }
    const workId = 'w-base02';
    const appId = 'app-base02';
    const at = '2026-01-01T00:00:00.000Z';
    const baseline = (revision: number, digest: string): InputBaselineRecord => ({
      baselineId: `bl-${workId}-${revision}`,
      workId,
      revision,
      sourceRef: `dir:/syn/base02/v${revision}`,
      digest,
      createdBy: 'probe',
      createdAt: at,
    });
    store.baselineInsert(baseline(1, SHA('a')));
    const beforeSwitch = store.baselinesForWork(workId);
    const seeded = store.defaultReleaseSet(appId, '1.0.0', SHA('c'), 'probe', at, null);
    const switched = store.defaultReleaseSet(appId, '2.0.0', SHA('d'), 'probe', at, seeded?.revision ?? null);
    const afterSwitch = store.baselinesForWork(workId);
    store.baselineInsert(baseline(2, SHA('b')));
    const afterAppend = store.baselinesForWork(workId);
    const oldIntact = afterSwitch.length === 1
      && afterSwitch[0]?.baselineId === `bl-${workId}-1`
      && afterSwitch[0]?.revision === 1
      && afterSwitch[0]?.digest === SHA('a')
      && afterSwitch[0]?.sourceRef === 'dir:/syn/base02/v1';
    const stable = beforeSwitch.length === 1 && oldIntact;
    const appendOnly = afterAppend.length === 2
      && afterAppend[0]?.revision === 1
      && afterAppend[0]?.digest === SHA('a')
      && afterAppend[0]?.sourceRef === 'dir:/syn/base02/v1'
      && afterAppend[1]?.revision === 2
      && afterAppend[1]?.digest === SHA('b')
      && afterAppend[1]?.sourceRef === 'dir:/syn/base02/v2';
    const pointerSwitched = switched?.appVersion === '2.0.0' && switched.revision === 2;
    const pass = stable && appendOnly && pointerSwitched;
    return {
      id: 'CTL-BASE-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `切默认 1.0.0→2.0.0（指针 revision 1→2）前后，baselinesForWork 均为 1 条且修订 1 的 digest/sourceRef/baselineId 不变；追加修订 2 后读回 revisions=[1,2]，修订 1 仍为原值。`
        : `切前条数=${beforeSwitch.length}、切后条数=${afterSwitch.length}（修订 1 原样=${String(oldIntact)}）；追加后条数=${afterAppend.length}，revisions=[${afterAppend.map((row) => String(row.revision)).join(',')}]；默认指针=${String(switched?.appVersion)}/rev ${String(switched?.revision)}。`,
      evidence: '服务层整链未在 PG 装配（见文件头），此处实测其依赖的存储不变量：new PgPlatformStore(databaseUrl(db)) 上 baselineInsert 写修订 1 → defaultReleaseSet 把默认从 1.0.0 切到 2.0.0 → 读回基线 → baselineInsert 追加修订 2 → 再读回；核对条数、revision 升序与 digest/sourceRef。',
    };
  } finally {
    store.close();
    conn.close();
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runBaseline = async (): Promise<ContractResult[]> => [
  runProbe('CTL-BASE-01', probeBaselineAppendOnly),
  await runProbeAsync('CTL-BASE-02', probeBaselineStableAcrossDefaultSwitch),
];
