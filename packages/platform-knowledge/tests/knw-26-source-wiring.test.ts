// KNW-26：文控源登记接入知识包生产路径——service.registerKnowledgeSource 用 SourceChangeImpactSink
// 把换版影响接到既有影响索引；HTTP /sources/register 只允许 operator/service，缺参 400。
// 全部为合成数据：插件、知识、租户均为编造，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import {
  KnowledgeService,
  KnowledgeStore,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
} from '../src/index.ts';
import { PgKnowledgeStore, type PgKnowledgeConn } from '../src/pg/index.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw26-source-wiring-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service };
};

const sourceOf = (revision: number) => ({
  sourceId: 'src-knw26-wiring-doc',
  revision,
  category: 'protocol',
  authority: 'sponsor',
  locator: { document: 'synthetic-protocol', section: '3.2' },
  owner: 'doc-control',
  rights: { purpose: 'review', audience: 'internal', license: 'synthetic-license' },
  bodyClass: 'generic' as const,
  shared: true,
});

// PG 侧临时库：与包内既有 PG 合同测试同一范式（psql 建库/删库、真实 PgKnowledgeStore）。
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const PG_SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
const PG_DATABASE = `knwsrc_${randomBytes(4).toString('hex')}`;
const PG_CONNECTION = `postgresql://postgres:123456@127.0.0.1:5432/${PG_DATABASE}`;
const pgEnv = { ...process.env, PGPASSWORD: '123456' };

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: pgEnv,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

let pgStore: PgKnowledgeStore;
let pgConn: PgKnowledgeConn;

test.before(() => {
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${PG_DATABASE} WITH (FORCE)`]);
  psql(['-d', 'postgres', '-c', `CREATE DATABASE ${PG_DATABASE}`]);
  psql(['-d', PG_DATABASE, '-f', PG_SCHEMA]);
  pgStore = new PgKnowledgeStore({ connectionString: PG_CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  pgConn = (pgStore as unknown as { conn: PgKnowledgeConn }).conn;
});

test.after(() => {
  pgStore?.close();
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${PG_DATABASE} WITH (FORCE)`]);
});

test('KNW-26：首次登记成功且不产生 SOURCE_CHANGED 影响', () => {
  const { root, service } = makeService();
  try {
    const captured = service.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, safeSeed('knw26w.first'));
    assert.deepEqual(service.registerKnowledgeSource({ source: sourceOf(1), actor: 'doc-control' }), {
      sourceId: 'src-knw26-wiring-doc',
      revision: 1,
      created: true,
    });
    service.linkKnowledgeToSource(captured.knowledgeId, captured.revision, 'src-knw26-wiring-doc', 1);
    const store = new KnowledgeStore(service.storePath);
    try {
      assert.deepEqual(store.knowledgeLinkedToSource('src-knw26-wiring-doc'), [
        { knowledgeId: captured.knowledgeId, revision: captured.revision },
      ]);
      assert.equal(store.impactIndexList({ knowledgeId: captured.knowledgeId }).length, 0, '首次登记不触发影响');
      assert.equal(store.revalidationList(undefined, 'OPEN').length, 0, '首次登记不发重评请求');
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：同 sourceId 换版经 service 入口落一条 SOURCE_CHANGED 影响', () => {
  const { root, service } = makeService();
  try {
    const captured = service.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, safeSeed('knw26w.change'));
    service.registerKnowledgeSource({ source: sourceOf(1), actor: 'doc-control' });
    service.linkKnowledgeToSource(captured.knowledgeId, captured.revision, 'src-knw26-wiring-doc', 1);
    assert.equal(service.registerKnowledgeSource({ source: sourceOf(2), actor: 'doc-control' }).created, true);
    const store = new KnowledgeStore(service.storePath);
    try {
      const rows = store.impactIndexList({ knowledgeId: captured.knowledgeId });
      assert.equal(rows.length, 1, '换版只记一条影响');
      assert.equal(rows[0].changeKind, 'SOURCE_CHANGED');
      assert.equal(rows[0].revision, captured.revision);
      assert.equal(rows[0].status, 'PENDING_VALIDATION');
      assert.deepEqual(rows[0].scope, { audiences: [], regions: ['eu'], projects: [] });
      const requests = store.revalidationList(undefined, 'OPEN');
      assert.deepEqual(
        requests.map((row) => [row.knowledgeId, row.revision, row.reasonCode, row.note]),
        [[captured.knowledgeId, captured.revision, 'OUTDATED', 'SOURCE_CHANGED']],
      );
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：SQLite store.registerSource 首次登记/换版，影响索引落一条', () => {
  const { root, service } = makeService();
  try {
    const captured = service.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, safeSeed('knw26w.store'));
    const store = new KnowledgeStore(service.storePath);
    try {
      const impact = {
        knowledgeLinkedToSource: (sourceId: string) => store.knowledgeLinkedToSource(sourceId),
        recordChangeImpact: (entry: { knowledgeId: string; revision: number; changeKind: 'SOURCE_CHANGED'; actor: string }) =>
          store.recordChangeImpact(entry),
      };
      assert.deepEqual(store.registerSource(sourceOf(1), 'doc-control', impact), {
        sourceId: 'src-knw26-wiring-doc',
        revision: 1,
        created: true,
      });
      store.linkKnowledgeSource({
        knowledgeId: captured.knowledgeId,
        revision: captured.revision,
        sourceId: 'src-knw26-wiring-doc',
        sourceRevision: 1,
      });
      assert.equal(store.impactIndexList({ knowledgeId: captured.knowledgeId }).length, 0, '首次登记不触发影响');
      assert.equal(store.registerSource(sourceOf(2), 'doc-control', impact).created, true);
      const rows = store.impactIndexList({ knowledgeId: captured.knowledgeId });
      assert.equal(rows.length, 1, '换版只记一条影响');
      assert.equal(rows[0].changeKind, 'SOURCE_CHANGED');
      assert.equal(rows[0].revision, captured.revision);
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：PG store.registerSource 登记/换版，来源行与映射表正确', () => {
  const calls: Array<{ knowledgeId: string; revision: number; changeKind: string }> = [];
  const impact = {
    knowledgeLinkedToSource: (sourceId: string) => pgStore.knowledgeLinkedToSource(sourceId),
    recordChangeImpact: (entry: { knowledgeId: string; revision: number; changeKind: string; actor: string }) => {
      calls.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, changeKind: entry.changeKind });
      return true;
    },
  };
  assert.deepEqual(pgStore.registerSource(sourceOf(1), 'doc-control', impact), {
    sourceId: 'src-knw26-wiring-doc',
    revision: 1,
    created: true,
  });
  pgStore.linkKnowledgeSource({ knowledgeId: 'knw-pg-1', revision: 2, sourceId: 'src-knw26-wiring-doc', sourceRevision: 1 });
  assert.equal(calls.length, 0, '首次登记不触发影响');
  assert.deepEqual(pgStore.registerSource(sourceOf(2), 'doc-control', impact), {
    sourceId: 'src-knw26-wiring-doc',
    revision: 2,
    created: true,
  });
  assert.deepEqual(calls, [{ knowledgeId: 'knw-pg-1', revision: 2, changeKind: 'SOURCE_CHANGED' }]);
  const revisions = pgConn
    .query('SELECT revision FROM knowledge_sources WHERE source_id=? ORDER BY revision', ['src-knw26-wiring-doc'])
    .map((row) => Number(row.revision));
  assert.deepEqual(revisions, [1, 2]);
  const links = Number(
    pgConn.query('SELECT COUNT(*) AS total FROM knowledge_source_record_links WHERE source_id=?', ['src-knw26-wiring-doc'])[0]?.total,
  );
  assert.equal(links, 1);
  const chunkLinks = Number(pgConn.query('SELECT COUNT(*) AS total FROM knowledge_source_links')[0]?.total);
  assert.equal(chunkLinks, 0, '来源登记只写知识↔来源映射，不写分片回链表');
  assert.throws(
    () => pgStore.registerSource(sourceOf(2), 'doc-control', impact),
    (error: { code?: string }) => error.code === 'SOURCE_REVISION_EXISTS',
  );
  assert.equal(calls.length, 1, '重复修订被拒，不追加影响');
});

test('KNW-26：store.path 为 PG 连接串时 service 不再另开 SQLite 库文件', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw26-pg-path-'));
  const service = new KnowledgeService(join(root, 'unused.sqlite'));
  const sqliteStore = (service as unknown as { store: { close(): void } }).store;
  sqliteStore.close();
  (service as unknown as { store: unknown }).store = pgStore;
  const junkPath = join(process.cwd(), 'postgresql:');
  try {
    const result = service.registerKnowledgeSource({
      source: { ...sourceOf(3), sourceId: 'src-knw26-pg-path' },
      actor: 'doc-control',
    });
    assert.deepEqual(result, { sourceId: 'src-knw26-pg-path', revision: 3, created: true });
    assert.equal(existsSync(junkPath), false, '不应在 cwd 下生成连接串命名的本地库文件');
    const highest = pgConn.query('SELECT MAX(revision) AS highest FROM knowledge_sources WHERE source_id=?', ['src-knw26-pg-path'])[0];
    assert.equal(Number(highest?.highest), 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const setupHttp = async () => {
  const { root, service } = makeService();
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (kind: string | undefined, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/sources/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'doc-control',
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  const teardown = () => {
    server.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { call, teardown };
};

test('KNW-26：POST /sources/register operator 正常 200 并返回登记结果', async () => {
  const ctx = await setupHttp();
  try {
    const ok = await ctx.call('operator', sourceOf(1));
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.ok, true);
    assert.deepEqual(ok.payload.result, { sourceId: 'src-knw26-wiring-doc', revision: 1, created: true });
  } finally {
    ctx.teardown();
  }
});

test('KNW-26：POST /sources/register 缺 revision → 400 KNOWLEDGE_SOURCE_INPUT_INVALID', async () => {
  const ctx = await setupHttp();
  try {
    const { revision: _revision, ...withoutRevision } = sourceOf(1);
    const bad = await ctx.call('operator', withoutRevision);
    assert.equal(bad.status, 400);
    assert.equal(bad.payload.error, 'KNOWLEDGE_SOURCE_INPUT_INVALID');
  } finally {
    ctx.teardown();
  }
});

test('KNW-26：POST /sources/register 非 operator/service → 403 KNOWLEDGE_SOURCE_NOT_ALLOWED', async () => {
  const ctx = await setupHttp();
  try {
    const denied = await ctx.call('agent', sourceOf(1));
    assert.equal(denied.status, 403);
    assert.equal(denied.payload.error, 'KNOWLEDGE_SOURCE_NOT_ALLOWED');
  } finally {
    ctx.teardown();
  }
});
