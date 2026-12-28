// PG 只读快照口合同测试：连真实 PostgreSQL（统一建库入口 createFixtureDatabase 建 ecpknw_ 族双临时库）。
// 覆盖 5 个导出函数在 PG 侧的正例、发布感知/坏指针失败关闭、空表与库不可达边界。
// 夹具全部为合成数据；连接取自 PgKnowledgeStore 下发的 conn 契约（与既有 PG 合同测试同口径）。
// 运行：node scripts/run-tests.mjs tests/pg-snapshot-readonly.test.ts
import test from 'node:test';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';
import type { PgKnowledgeConn } from '../src/pg/store/connection.ts';
import {
  computeSnapshotDigest,
  readActivePreferenceRefs,
  readReleasePointer,
  readSnapshot,
  verifySnapshotDigest,
} from '../src/pg/snapshot-readonly.ts';
import { digest, type KnowledgeContext } from '../src/schema.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
// 统一建库入口建双库（before 里判隔离 env 后调用）：库名 ecpknw_ 族随机，连接串由入口返回。
let DATABASE: string;
let CONNECTION: string;
let EMPTY_DATABASE: string;
let EMPTY_CONNECTION: string;

function revision(
  conn: PgKnowledgeConn,
  row: {
    id: string; revision: number; digest: string; state: string; scope: string;
    pluginId?: string; projectId?: string; orgId?: string; region?: string;
  },
): void {
  conn.execute(
    `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,project_id,body,created_at,org_id,region)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [
      row.id, row.revision, row.digest, row.state, row.scope,
      row.pluginId ?? null, row.projectId ?? null, '{}', '2026-12-11T00:00:00.000Z',
      row.orgId ?? null, row.region ?? null,
    ],
  );
}

const context: KnowledgeContext = { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' };
const cleanContext = { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' };

let store: PgKnowledgeStore;
let conn: PgKnowledgeConn;
let emptyStore: PgKnowledgeStore;
let emptyConn: PgKnowledgeConn;

test.before(() => {
  if (!PG_READY) return;
  // 双库都由统一建库入口建（建库 + 灌 schema + 记账延迟删库一次完成，运行期零 DROP）。
  ({ database: DATABASE, url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  ({ database: EMPTY_DATABASE, url: EMPTY_CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  conn = (store as unknown as { conn: PgKnowledgeConn }).conn;
  emptyStore = new PgKnowledgeStore({ connectionString: EMPTY_CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  emptyConn = (emptyStore as unknown as { conn: PgKnowledgeConn }).conn;
});

test.after(() => {
  store?.close();
  emptyStore?.close();
});

test('D04 无发布指针不再回退旧库活库 ACTIVE：有旧行但无发布清单 → undefined（在线回退已删除）', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  revision(conn, { id: 'shared.method', revision: 1, digest: 'd-shared', state: 'ACTIVE', scope: 'shared' });
  revision(conn, { id: 'plugin.method', revision: 1, digest: 'd-plugin', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p' });
  revision(conn, { id: 'project.method', revision: 1, digest: 'd-project', state: 'ACTIVE', scope: 'project', pluginId: 'kn-p', projectId: 'SYN-001' });
  assert.equal(readSnapshot(conn, context), undefined, '无发布指针时不得读旧库活库 ACTIVE');
  assert.equal(computeSnapshotDigest(conn, context), undefined, 'computeSnapshotDigest 与 readSnapshot 同口径');
  assert.equal(readReleasePointer(conn, 'kn-p', { orgId: 'acme', region: 'eu' }), undefined);
});

test('发布感知快照：清单条目剔除撤回/摘要不符，并并入 project 域 ACTIVE', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  // 发布清单回表按租户命名空间精确取行：为 acme/eu 准备合成修订行（均为合成数据）。
  revision(conn, { id: 'shared.method', revision: 1, digest: 'd-shared', state: 'ACTIVE', scope: 'shared', orgId: 'acme', region: 'eu' });
  revision(conn, { id: 'plugin.method', revision: 1, digest: 'd-plugin', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p', orgId: 'acme', region: 'eu' });
  revision(conn, { id: 'project.method', revision: 1, digest: 'd-project', state: 'ACTIVE', scope: 'project', pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' });
  const entries = [
    { knowledgeId: 'shared.method', revision: 1, contentDigest: 'd-shared' },
    { knowledgeId: 'plugin.method', revision: 1, contentDigest: 'd-plugin' },
    { knowledgeId: 'withdrawn.method', revision: 1, contentDigest: 'd-withdrawn' },
    { knowledgeId: 'tamper.method', revision: 1, contentDigest: 'd-wrong' },
  ];
  revision(conn, { id: 'withdrawn.method', revision: 1, digest: 'd-withdrawn', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p' });
  revision(conn, { id: 'tamper.method', revision: 1, digest: 'd-real', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p' });
  conn.execute(
    `INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,approver,state,stage,created_at)
     VALUES('rel-1','kn-p','acme','eu','org:acme',?,'m-1','approver','CURRENT','ACTIVE','2026-12-11T00:00:00.000Z')`,
    [JSON.stringify(entries)],
  );
  conn.execute(
    `INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at)
     VALUES('kn-p','acme','eu','rel-1',3,'2026-12-11T00:00:00.000Z')`,
  );
  conn.execute(
    // 撤回行带发布归属（K-02）：撤回判定按 (org_id,region) 精确匹配，生产写入
    // （release.releaseWithdraw）与存量回填（knowledge-schema.sql UPDATE ... FROM）均带租户。
    `INSERT INTO knowledge_release_withdrawals(release_id,org_id,region,knowledge_id,revision,reason,withdrawn_at)
     VALUES('rel-1','acme','eu','withdrawn.method',1,'synthetic','2026-12-11T00:00:00.000Z')`,
  );

  const snapshot = readSnapshot(conn, context);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.records.map((r) => `${r.knowledgeId}@${r.revision}`), [
    'shared.method@1', 'plugin.method@1', 'project.method@1',
  ], '撤回/摘要不符条目必须剔除，project 域条目必须并入（顺序 = 清单序 + project 追加）');
  assert.equal(snapshot.snapshotDigest, digest({ context: cleanContext, records: snapshot.records }), 'PG 摘要必须由实际修订集合重算');
  assert.equal(verifySnapshotDigest(snapshot), true, '摘要校验通过');
  assert.equal(verifySnapshotDigest({ ...snapshot, snapshotDigest: 'tampered' }), false, '篡改摘要必须失败');
    assert.deepEqual(readReleasePointer(conn, 'kn-p', { orgId: 'acme', region: 'eu' }), {
    releaseId: 'rel-1', version: 3, manifestDigest: 'm-1',
  });
});

test('坏指针失败关闭：指针存在但 release 行缺失时返回 undefined，绝不回落活库', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  conn.execute(
    `INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at)
     VALUES('kn-p','acme','eu','missing-release',4,'2026-12-11T00:00:00.000Z')
     ON CONFLICT(plugin_id,org_id,region) DO UPDATE SET release_id=excluded.release_id, version=excluded.version`,
  );
  assert.equal(readSnapshot(conn, context), undefined);
  assert.equal(readReleasePointer(conn, 'kn-p', { orgId: 'acme', region: 'eu' }), undefined);
});

test('偏好引用：只返回 ACTIVE 的全局键与插件覆盖，不含值与 PAUSED', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const insert = (key: string, pluginKey: string, state: string) =>
    conn.execute(
      `INSERT INTO personal_settings(org_id,region,owner,plugin_key,key,revision,value_json,state,updated_at)
       VALUES('acme','eu','actor-1',?,?,1,'{"v":1}',?,'2026-12-11T00:00:00.000Z')`,
      [pluginKey, key, state],
    );
  insert('global-key', '', 'ACTIVE');
  insert('plugin-key', 'kn-p', 'ACTIVE');
  insert('paused-key', 'kn-p', 'PAUSED');
  insert('other-plugin-key', 'kn-other', 'ACTIVE');

  assert.deepEqual(readActivePreferenceRefs(conn, { orgId: 'acme', region: 'eu' }, 'actor-1', 'kn-p'), [
    { key: 'global-key', pluginKey: '', revision: 1 },
    { key: 'plugin-key', pluginKey: 'kn-p', revision: 1 },
  ]);
});

test('空清单边界：无指针 → undefined；写出合法空发布清单后 → 空快照（total 0）', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  assert.equal(readSnapshot(emptyConn, context), undefined, '无指针不回落活库');
  emptyConn.execute(
    `INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,approver,state,stage,created_at)
     VALUES('rel-empty','kn-p','acme','eu','org:acme','[]','m-empty','approver','CURRENT','ACTIVE','2026-12-11T00:00:00.000Z')`,
  );
  emptyConn.execute(
    `INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at)
     VALUES('kn-p','acme','eu','rel-empty',1,'2026-12-11T00:00:00.000Z')`,
  );
  const snapshot = readSnapshot(emptyConn, context);
  assert.ok(snapshot);
  assert.equal(snapshot.total, 0);
  assert.deepEqual(snapshot.records, []);
  assert.equal(snapshot.snapshotDigest, digest({ context: cleanContext, records: [] }));
  assert.deepEqual(readActivePreferenceRefs(emptyConn, { orgId: 'acme', region: 'eu' }, 'actor-1', 'kn-p'), []);
});

test('库不可达边界：连接查询失败时如实返回 undefined/[]，不抛给调用方', () => {
  const broken: PgKnowledgeConn = {
    query: () => { throw new Error('KNOWLEDGE_PG_UNAVAILABLE'); },
    execute: () => { throw new Error('KNOWLEDGE_PG_UNAVAILABLE'); },
    transaction: <T>(action: () => T) => action(),
    anchorState: {},
    auditRetryLimit: 1,
  };
  assert.equal(readSnapshot(broken, context), undefined);
  assert.equal(readReleasePointer(broken, 'kn-p', {}), undefined);
  assert.deepEqual(readActivePreferenceRefs(broken, {}, 'actor-1', 'kn-p'), []);
});
