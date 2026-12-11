/** schema 类合同（STG-01）：空库建到最新、旧库升级保行、高于代码版本的库拒开。 */
import { DatabaseSync } from 'node:sqlite';
import { computeSchemaFingerprint } from '../../../../packages/platform-control/src/schema-ladder.ts';
import { CONTROL_APPLICATION_ID, CONTROL_SCHEMA_VERSION, PlatformStore } from '../../../../packages/platform-control/src/store.ts';
import { captureError, dbPathIn, openReadOnly, queryAll, queryRow, rmSafe, runProbe, tempRoot, type ContractResult } from './support.ts';

const pragmaNumber = (ro: DatabaseSync, name: string): number => Number(queryRow(ro, `PRAGMA ${name}`)?.[name] ?? -1);
const objectExists = (ro: DatabaseSync, type: string, name: string): boolean =>
  queryRow(ro, "SELECT 1 AS one FROM sqlite_master WHERE type=? AND name=?", type, name) !== undefined;
const columnExists = (ro: DatabaseSync, table: string, column: string): boolean =>
  queryAll(ro, `PRAGMA table_info(${JSON.stringify(table)})`).some((entry) => entry.name === column);
/** model_catalog 的单行 upsert 夹具：一列即可证明升级保行（同 writer-lease 测试的造法）。 */
const catalogRow = (catalogId: string) => ({
  catalogId,
  runtimeBundleDigest: 'd'.repeat(64),
  entries: [],
  catalogDigest: 'd'.repeat(64),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** CTL-SCH-01：空库一次建到 CONTROL_SCHEMA_VERSION，指纹为 64 位十六进制。 */
const probeFreshBuild = (): ContractResult => {
  const root = tempRoot('sch01');
  const store = new PlatformStore(dbPathIn(root));
  let ro: DatabaseSync | undefined;
  try {
    ro = openReadOnly(root);
    const version = pragmaNumber(ro, 'user_version');
    const applicationId = pragmaNumber(ro, 'application_id');
    const fingerprint = computeSchemaFingerprint(ro);
    const pass = version === CONTROL_SCHEMA_VERSION && applicationId === CONTROL_APPLICATION_ID
      && /^[0-9a-f]{64}$/.test(fingerprint);
    return {
      id: 'CTL-SCH-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `空库一次建到 user_version=${version}（最新 ${CONTROL_SCHEMA_VERSION}），application_id=${applicationId}，逻辑指纹 ${fingerprint.slice(0, 12)}… 为 64 位十六进制。`
        : `user_version=${version}（期望 ${CONTROL_SCHEMA_VERSION}），application_id=${applicationId}，指纹形态=${/^[0-9a-f]{64}$/.test(fingerprint) ? '64 位十六进制' : fingerprint.slice(0, 24)}。`,
      evidence: '新建 PlatformStore 后关库前留库；只读连接读 PRAGMA user_version/application_id，跑 computeSchemaFingerprint。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-SCH-02：造旧库的裸连接只用于测试夹具；重开后对象补回、数据行保留、指纹与空库一致。 */
const probeUpgradeKeepsRows = (): ContractResult => {
  const root = tempRoot('sch02');
  const freshRoot = tempRoot('sch02-fresh');
  const catalog = catalogRow('catalog-sch02');
  let ro: DatabaseSync | undefined;
  let reopened: PlatformStore | undefined;
  try {
    const store = new PlatformStore(dbPathIn(root));
    store.modelCatalogPut(catalog);
    store.close();
    // 测试夹具：裸连接把已建库破坏成 v1 形态（删后加表/索引/列、版本退回 1）。
    const bare = new DatabaseSync(dbPathIn(root));
    try {
      bare.exec('DROP TABLE run_findings;');
      bare.exec('DROP INDEX runs_idempotency;');
      bare.exec('ALTER TABLE runs DROP COLUMN idempotency_key;');
      bare.exec('PRAGMA user_version=1;');
    } finally {
      bare.close();
    }
    reopened = new PlatformStore(dbPathIn(root));
    ro = openReadOnly(root);
    const freshStore = new PlatformStore(dbPathIn(freshRoot));
    freshStore.close();
    const freshRo = openReadOnly(freshRoot);
    const freshFingerprint = computeSchemaFingerprint(freshRo);
    freshRo.close();
    const version = pragmaNumber(ro, 'user_version');
    const fingerprint = computeSchemaFingerprint(ro);
    const restored = objectExists(ro, 'table', 'run_findings')
      && objectExists(ro, 'index', 'runs_idempotency')
      && columnExists(ro, 'runs', 'idempotency_key');
    const rowKept = reopened.modelCatalogGet()?.catalogId === catalog.catalogId;
    const pass = version === CONTROL_SCHEMA_VERSION && restored && rowKept && fingerprint === freshFingerprint;
    return {
      id: 'CTL-SCH-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `v1 旧库重开后回到 user_version=${version}，run_findings 表、runs_idempotency 索引、runs.idempotency_key 列全部补回，model_catalog 原行保留，指纹与空库新建设备一致。`
        : `升级后 user_version=${version}，对象补回=${String(restored)}，model_catalog 行=${rowKept ? '保留' : '丢失'}，指纹${fingerprint === freshFingerprint ? '一致' : '不一致'}。`,
      evidence: 'store.modelCatalogPut 写一行；裸连接删表/删索引/删列并退版本（测试夹具）；重开 PlatformStore 后只读连接核对 sqlite_master、PRAGMA table_info、computeSchemaFingerprint（对照另一空库）。',
    };
  } finally {
    ro?.close();
    reopened?.close();
    rmSafe(root);
    rmSafe(freshRoot);
  }
};

/** CTL-SCH-03：user_version 高于代码的库必须拒开，绝不向下迁移。 */
const probeNewerSchemaRefused = (): ContractResult => {
  const root = tempRoot('sch03');
  let ro: DatabaseSync | undefined;
  try {
    const store = new PlatformStore(dbPathIn(root));
    store.close();
    // 测试夹具：裸连接把版本号抬到代码之上。
    const bare = new DatabaseSync(dbPathIn(root));
    try {
      bare.exec('PRAGMA user_version=99;');
    } finally {
      bare.close();
    }
    const error = captureError(() => {
      const reopened = new PlatformStore(dbPathIn(root));
      reopened.close();
    });
    ro = openReadOnly(root);
    const version = pragmaNumber(ro, 'user_version');
    const pass = error !== null && error.includes('PLATFORM_STORE_IDENTITY_MISMATCH') && version === 99;
    return {
      id: 'CTL-SCH-03',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `user_version=99 的库重开被拒（${error?.slice(0, 60)}），库未被改动（版本仍 99）。`
        : `重开${error === null ? '未被拒绝' : `错误=${error.slice(0, 80)}`}，user_version=${version}。`,
      evidence: '裸连接抬版本（测试夹具）；captureError 包住 PlatformStore 重开，比对错误信息与只读 PRAGMA user_version。',
    };
  } finally {
    ro?.close();
    rmSafe(root);
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runSchema = (): ContractResult[] => [
  runProbe('CTL-SCH-01', probeFreshBuild),
  runProbe('CTL-SCH-02', probeUpgradeKeepsRows),
  runProbe('CTL-SCH-03', probeNewerSchemaRefused),
];
