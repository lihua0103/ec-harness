// PG 只读快照口合同测试：连真实 PostgreSQL（临时库 knwsnap_<随机>，测试后 drop）。
// 覆盖 5 个导出函数在 PG 侧的正例、发布感知/坏指针失败关闭、空表与库不可达边界。
// 夹具全部为合成数据；连接取自 PgKnowledgeStore 下发的 conn 契约（与既有 PG 合同测试同口径）。
// 运行：node scripts/run-tests.mjs tests/pg-snapshot-readonly.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
const SUFFIX = randomBytes(4).toString('hex');
const DATABASE = `knwsnap_${SUFFIX}`;
const EMPTY_DATABASE = `knwsnap_empty_${SUFFIX}`;
const CONNECTION = `postgresql://postgres:123456@127.0.0.1:5432/${DATABASE}`;
const EMPTY_CONNECTION = `postgresql://postgres:123456@127.0.0.1:5432/${EMPTY_DATABASE}`;
const env = { ...process.env, PGPASSWORD: '123456' };

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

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
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${EMPTY_DATABASE} WITH (FORCE)`]);
  psql(['-d', 'postgres', '-c', `CREATE DATABASE ${DATABASE}`]);
  psql(['-d', 'postgres', '-c', `CREATE DATABASE ${EMPTY_DATABASE}`]);
  psql(['-d', DATABASE, '-f', SCHEMA]);
  psql(['-d', EMPTY_DATABASE, '-f', SCHEMA]);
  store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  conn = (store as unknown as { conn: PgKnowledgeConn }).conn;
  emptyStore = new PgKnowledgeStore({ connectionString: EMPTY_CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  emptyConn = (emptyStore as unknown as { conn: PgKnowledgeConn }).conn;
});

test.after(() => {
  store?.close();
  emptyStore?.close();
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${EMPTY_DATABASE} WITH (FORCE)`]);
});

test('活库快照：只取各 id 的最新 ACTIVE，按 project/plugin/shared 排序，摘要可重算', () => {
  revision(conn, { id: 'shared.method', revision: 1, digest: 'd-shared', state: 'ACTIVE', scope: 'shared' });
  revision(conn, { id: 'plugin.method', revision: 1, digest: 'd-plugin', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p' });
  revision(conn, { id: 'project.method', revision: 1, digest: 'd-project', state: 'ACTIVE', scope: 'project', pluginId: 'kn-p', projectId: 'SYN-001' });
  revision(conn, { id: 'multi.method', revision: 1, digest: 'd-multi-1', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p' });
  revision(conn, { id: 'multi.method', revision: 2, digest: 'd-multi-2', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p' });
  revision(conn, { id: 'candidate.method', revision: 1, digest: 'd-candidate', state: 'CANDIDATE', scope: 'plugin', pluginId: 'kn-p' });
  revision(conn, { id: 'other-plugin.method', revision: 1, digest: 'd-other', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-other' });
  revision(conn, { id: 'acme.method', revision: 1, digest: 'd-acme', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p', orgId: 'acme', region: 'eu' });
  revision(conn, { id: 'other-org.method', revision: 1, digest: 'd-other-org', state: 'ACTIVE', scope: 'plugin', pluginId: 'kn-p', orgId: 'other', region: 'eu' });

  const snapshot = readSnapshot(conn, context);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.records.map((r) => `${r.knowledgeId}@${r.revision}`), [
    'project.method@1', 'acme.method@1', 'multi.method@2', 'plugin.method@1', 'shared.method@1',
  ]);
  assert.equal(snapshot.total, 5);
  const expected = digest({ context: cleanContext, records: snapshot.records });
  assert.equal(snapshot.snapshotDigest, expected, 'PG 摘要必须由实际修订集合重算');
  assert.deepEqual(computeSnapshotDigest(conn, context), snapshot, 'computeSnapshotDigest 等价 readSnapshot');
  assert.equal(verifySnapshotDigest(snapshot), true);
  assert.equal(verifySnapshotDigest({ ...snapshot, snapshotDigest: 'tampered' }), false);
});

test('发布感知快照：清单条目剔除撤回/摘要不符，并并入 project 域 ACTIVE', () => {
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
    `INSERT INTO knowledge_release_withdrawals(release_id,knowledge_id,revision,reason,withdrawn_at)
     VALUES('rel-1','withdrawn.method',1,'synthetic','2026-12-11T00:00:00.000Z')`,
  );

  const snapshot = readSnapshot(conn, context);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.records.map((r) => `${r.knowledgeId}@${r.revision}`), [
    'shared.method@1', 'plugin.method@1', 'project.method@1',
  ], '撤回/摘要不符条目必须剔除，project 域条目必须并入（顺序 = 清单序 + project 追加）');
  assert.deepEqual(readReleasePointer(conn, 'kn-p', { orgId: 'acme', region: 'eu' }), {
    releaseId: 'rel-1', version: 3, manifestDigest: 'm-1',
  });
});

test('坏指针失败关闭：指针存在但 release 行缺失时返回 undefined，绝不回落活库', () => {
  conn.execute(
    `INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at)
     VALUES('kn-p','acme','eu','missing-release',4,'2026-12-11T00:00:00.000Z')
     ON CONFLICT(plugin_id,org_id,region) DO UPDATE SET release_id=excluded.release_id, version=excluded.version`,
  );
  assert.equal(readSnapshot(conn, context), undefined);
  assert.equal(readReleasePointer(conn, 'kn-p', { orgId: 'acme', region: 'eu' }), undefined);
});

test('偏好引用：只返回 ACTIVE 的全局键与插件覆盖，不含值与 PAUSED', () => {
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

test('空表边界：schema 在但无 ACTIVE 记录 → 空快照（total 0），不伪造成 undefined', () => {
  const snapshot = readSnapshot(emptyConn, context);
  assert.ok(snapshot);
  assert.equal(snapshot.total, 0);
  assert.deepEqual(snapshot.records, []);
  assert.equal(snapshot.snapshotDigest, digest({ context: cleanContext, records: [] }));
  assert.equal(readReleasePointer(emptyConn, 'kn-p', { orgId: 'acme', region: 'eu' }), undefined);
  assert.deepEqual(readActivePreferenceRefs(emptyConn, { orgId: 'acme', region: 'eu' }, 'actor-1', 'kn-p'), []);
});

test('库不可达边界：连接查询失败时如实返回 undefined/[]，不抛给调用方', () => {
  const broken: PgKnowledgeConn = {
    query: () => { throw new Error('KNOWLEDGE_PG_UNAVAILABLE'); },
    execute: () => { throw new Error('KNOWLEDGE_PG_UNAVAILABLE'); },
    transaction: <T>(action: () => T) => action(),
    auditRetryLimit: 1,
  };
  assert.equal(readSnapshot(broken, context), undefined);
  assert.equal(readReleasePointer(broken, 'kn-p', {}), undefined);
  assert.deepEqual(readActivePreferenceRefs(broken, {}, 'actor-1', 'kn-p'), []);
});
