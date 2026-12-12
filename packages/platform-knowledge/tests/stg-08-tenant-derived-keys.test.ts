// STG-08：派生对象表带租户键（org_id/region），主键前置 org_id；v18 旧库可迁移，
// 两个租户同 id 数据互不覆盖，审计链哈希口径不变。全部为临时目录合成库，不指向真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/store.ts';

const APPLICATION_ID = 1162038091;
const DERIVED_TABLES = ['knowledge_events', 'knowledge_citations', 'knowledge_tags', 'knowledge_impact_index'] as const;
const TS = '2026-01-01T00:00:00.000Z';

type ColumnRow = { name: string; notnull: number; dflt_value: string | null; pk: number };

function columns(db: DatabaseSync, table: string): ColumnRow[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as unknown as ColumnRow[];
}

/** 主键列（按 pk 序号排序）：断言 org_id 是第一列。 */
function pkColumns(db: DatabaseSync, table: string): string[] {
  return columns(db, table)
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
}

function withRoot<T>(run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'pk-stg08-'));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('STG-08：新库四张派生表主键前置 org_id，region NOT NULL DEFAULT default', () => {
  withRoot((root) => {
    const path = join(root, 'knowledge.sqlite');
    const store = new KnowledgeStore(path);
    store.close();
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get()!.user_version), 21);
      // v21：修订主键含租户命名空间（两个租户写同名同修订号各自成行）。
      assert.deepEqual(pkColumns(db, 'knowledge_revisions'), ['org_id', 'region', 'id', 'revision']);
      for (const table of DERIVED_TABLES) {
        const pk = pkColumns(db, table);
        assert.equal(pk[0], 'org_id', `${table}: 主键第一列必须是 org_id（实际 ${pk.join(',')}）`);
        const region = columns(db, table).find((row) => row.name === 'region');
        assert.ok(region, `${table}: 缺 region 列`);
        assert.equal(Number(region!.notnull), 1, `${table}: region 必须 NOT NULL`);
        assert.match(String(region!.dflt_value), /'default'/, `${table}: region 默认值应为 'default'`);
      }
      // 事件 sequence 仍全局唯一（审计链排序依据），单列唯一索引保留。
      const eventIndexes = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='knowledge_events'")
        .all() as unknown as Array<{ name: string }>;
      assert.ok(eventIndexes.some((row) => row.name === 'knowledge_events_sequence'));
    } finally {
      db.close();
    }
  });
});

test('STG-08：两个租户同 id/同自然键的数据互不覆盖', () => {
  withRoot((root) => {
    const path = join(root, 'knowledge.sqlite');
    const store = new KnowledgeStore(path);
    store.close();
    const db = new DatabaseSync(path, { allowExtension: false });
    try {
      db.exec(`INSERT INTO knowledge_revisions(id,revision,digest,state,scope,body,created_at,org_id,region)
        VALUES ('k-same',1,'d1','CANDIDATE','shared','{}','${TS}','tenant-a','r-a');
        INSERT INTO knowledge_revisions(id,revision,digest,state,scope,body,created_at,org_id,region)
        VALUES ('k-same',2,'d2','CANDIDATE','shared','{}','${TS}','tenant-b','r-b');
        INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at)
        VALUES ('tenant-a','r-a',1,'k-same',1,'CANDIDATE_CAPTURED','{}','${TS}');
        INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at)
        VALUES ('tenant-b','r-b',2,'k-same',1,'CANDIDATE_CAPTURED','{}','${TS}');
        INSERT INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES ('tenant-a','r-a','k-same',1,'topics','t1');
        INSERT INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES ('tenant-b','r-b','k-same',1,'topics','t1');
        INSERT INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at)
        VALUES ('tenant-a','r-a','run-1','sd','k-same',1,'d1','u','${TS}');
        INSERT INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at)
        VALUES ('tenant-b','r-b','run-1','sd','k-same',1,'d1','u','${TS}');
        INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at)
        VALUES ('tenant-a','r-a','impact-1','k-same',1,'SUITE_CHANGED','{}','[]','PENDING_VALIDATION','${TS}');
        INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at)
        VALUES ('tenant-b','r-b','impact-1','k-same',1,'SUITE_CHANGED','{}','[]','PENDING_VALIDATION','${TS}');`);
      for (const table of DERIVED_TABLES) {
        const rows = db.prepare(`SELECT org_id FROM ${table} ORDER BY org_id`).all() as unknown as Array<{ org_id: string }>;
        assert.deepEqual(rows.map((row) => row.org_id), ['tenant-a', 'tenant-b'], `${table}: 同键数据应按租户各留一行`);
      }
    } finally {
      db.close();
    }
  });
});

/** 合成候选：normalizeDraft 能接受的最小共享记录（按租户与标题区分）。 */
function tenantDraft(knowledgeId: string, orgId: string, region: string, title: string) {
  return {
    knowledgeId,
    scope: 'shared' as const,
    kind: 'technical_method' as const,
    title,
    problemSignal: '合成信号',
    cause: '合成原因',
    method: `${title}正文`,
    scenarios: ['场景A'],
    edc: [],
    topics: ['synthetic'],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
    claims: [],
    orgId,
    region,
  };
}

test('STG-08：两个租户写同名知识 ID 且同修订号都成功，各自按租户读回正确，跨租户读不到', () => {
  withRoot((root) => {
    const path = join(root, 'knowledge.sqlite');
    const store = new KnowledgeStore(path);
    try {
      const first = store.insert(tenantDraft('k-shared-name', 'tenant-a', 'r-a', '甲方法'), 0);
      const second = store.insert(tenantDraft('k-shared-name', 'tenant-b', 'r-b', '乙方法'), 0);
      assert.equal(first.revision, 1, '租户 A 的首个修订号是 1');
      assert.equal(second.revision, 1, '同名知识在租户 B 也从修订号 1 起，不与 A 撞键');
      // 各自按租户读回自己那一行（正文不串）。
      assert.equal(store.get('k-shared-name', 1, { orgId: 'tenant-a', region: 'r-a' })?.title, '甲方法');
      assert.equal(store.get('k-shared-name', 1, { orgId: 'tenant-b', region: 'r-b' })?.title, '乙方法');
      assert.equal(store.get('k-shared-name', undefined, { orgId: 'tenant-b', region: 'r-b' })?.title, '乙方法');
      // 跨租户读不到：第三个租户没有该知识，也不许拿到别人的行。
      assert.equal(store.get('k-shared-name', 1, { orgId: 'tenant-c', region: 'r-c' }), undefined);
      assert.equal(store.scoped('demo', undefined, { orgId: 'tenant-c', region: 'r-c' }).length, 0);
      // 同租户各自可见一条（scope=shared 对同租户可见）。
      assert.deepEqual(
        store.scoped('demo', undefined, { orgId: 'tenant-a', region: 'r-a' }).map((row) => row.title),
        ['甲方法'],
      );
      // 第二个租户写新修订长在它自己的命名空间里，不影响 A。
      const advanced = store.insert(tenantDraft('k-shared-name', 'tenant-b', 'r-b', '乙方法 v2'), 1);
      assert.equal(advanced.revision, 2);
      assert.equal(store.get('k-shared-name', undefined, { orgId: 'tenant-a', region: 'r-a' })?.revision, 1);
      assert.equal(store.get('k-shared-name', undefined, { orgId: 'tenant-b', region: 'r-b' })?.revision, 2);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      const rows = db
        .prepare("SELECT org_id, region, id, revision FROM knowledge_revisions WHERE id='k-shared-name' ORDER BY org_id, revision")
        .all() as unknown as Array<{ org_id: string; region: string; id: string; revision: number }>;
      assert.deepEqual(
        rows.map((row) => [row.org_id, row.region, row.revision]),
        [['tenant-a', 'r-a', 1], ['tenant-b', 'r-b', 1], ['tenant-b', 'r-b', 2]],
        '同名知识按租户命名空间各自成行（主键含 org_id/region）',
      );
    } finally {
      db.close();
    }
  });
});

/** 旧修订正文：必须是 normalizeDraft 能接受的最小共享记录（迁移的标签补建会解析它）。 */
function legacyBody(knowledgeId: string, tenant?: { orgId: string; region: string }): string {
  return JSON.stringify({
    knowledgeId,
    scope: 'shared',
    kind: 'technical_method',
    title: '遗留合成方法',
    problemSignal: '遗留信号',
    cause: '遗留原因',
    method: '遗留方法正文',
    scenarios: [],
    edc: [],
    topics: ['legacy'],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
    claims: [],
    ...(tenant === undefined ? {} : { orgId: tenant.orgId, region: tenant.region }),
  });
}

/** 造一个 v18 形态库：四张派生表为旧结构（无 org_id/region），修订表已有租户列。 */
function createV18LegacyDb(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=18;
      CREATE TABLE knowledge_revisions(
        id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,
        scope TEXT NOT NULL,plugin_id TEXT,project_id TEXT,body TEXT NOT NULL,created_at TEXT NOT NULL,
        org_id TEXT,region TEXT,
        PRIMARY KEY(id,revision),CHECK(state IN ('CANDIDATE','ACTIVE','CONFLICT','SUPERSEDED','REVOKED'))
      ) STRICT;
      CREATE TABLE knowledge_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL,prev_hash TEXT) STRICT;
      CREATE TABLE knowledge_tags(id TEXT NOT NULL,revision INTEGER NOT NULL,facet TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(id,revision,facet,value)) STRICT;
      CREATE TABLE knowledge_citations(run_id TEXT NOT NULL,snapshot_digest TEXT NOT NULL,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,cited_by TEXT NOT NULL,cited_at TEXT NOT NULL,PRIMARY KEY(run_id,knowledge_id,revision,digest)) STRICT;
      CREATE TABLE knowledge_impact_index(impact_id TEXT PRIMARY KEY,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,change_kind TEXT NOT NULL,scope TEXT NOT NULL,affected_release_ids TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('PENDING_VALIDATION','REVALIDATED','DISMISSED')),created_at TEXT NOT NULL) STRICT;`);
    const revision = db.prepare(
      'INSERT INTO knowledge_revisions(id,revision,digest,state,scope,body,created_at,org_id,region) VALUES(?,?,?,?,?,?,?,?,?)',
    );
    revision.run('legacy-tenant', 1, 'd1', 'CANDIDATE', 'shared', legacyBody('legacy-tenant', { orgId: 'acme', region: 'eu' }), TS, 'acme', 'eu');
    revision.run('legacy-shared', 1, 'd2', 'CANDIDATE', 'shared', legacyBody('legacy-shared'), TS, null, null);
    const event = db.prepare('INSERT INTO knowledge_events(id,revision,operation,details,created_at) VALUES(?,?,?,?,?)');
    event.run('legacy-tenant', 1, 'CANDIDATE_CAPTURED', '{}', TS);
    event.run('legacy-shared', 1, 'CANDIDATE_CAPTURED', '{}', TS);
    db.prepare('INSERT INTO knowledge_tags(id,revision,facet,value) VALUES(?,?,?,?)').run('legacy-tenant', 1, 'topics', 't1');
    db.prepare('INSERT INTO knowledge_tags(id,revision,facet,value) VALUES(?,?,?,?)').run('legacy-shared', 1, 'topics', 't2');
    db.prepare('INSERT INTO knowledge_citations(run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at) VALUES(?,?,?,?,?,?,?)')
      .run('run-1', 'sd', 'legacy-tenant', 1, 'd1', 'u', TS);
    db.prepare('INSERT INTO knowledge_impact_index(impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('impact-1', 'legacy-tenant', 1, 'SUITE_CHANGED', '{}', '[]', 'PENDING_VALIDATION', TS);
  } finally {
    db.close();
  }
}

test('STG-08：v18 旧库迁移后行数保留、租户按修订回填、审计链仍有效', () => {
  withRoot((root) => {
    const path = join(root, 'knowledge.sqlite');
    createV18LegacyDb(path);
    const store = new KnowledgeStore(path);
    try {
      const audit = store.verifyAuditChain();
      assert.equal(audit.chainValid, true, '迁移后旧链外历史（prev_hash NULL）不应被判断链');
    } finally {
      store.close();
    }
    // 迁移必须幂等：以当前版本再次打开不应重建表或丢行。
    new KnowledgeStore(path).close();
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get()!.user_version), 21);
      assert.deepEqual(pkColumns(db, 'knowledge_revisions'), ['org_id', 'region', 'id', 'revision']);
      // v21 无损升级：原列值如实保留——有归属的沿用，归属不明的 NULL 行进「未声明」隔离命名空间，
      // 绝不推定为某个租户（尤其不能变成 'default' 冒充归属）。
      const revisions = db
        .prepare('SELECT org_id, region, id FROM knowledge_revisions ORDER BY id')
        .all() as unknown as Array<{ org_id: string; region: string; id: string }>;
      assert.deepEqual(
        revisions.map((row) => [row.id, row.org_id, row.region]),
        [['legacy-shared', '', ''], ['legacy-tenant', 'acme', 'eu']],
        '旧修订行不丢、非空租户原样沿用、归属不明的行落未声明命名空间',
      );
      const isolated = db
        .prepare("SELECT value FROM knowledge_audit_meta WHERE key='knowledge_revisions_unscoped_isolated'")
        .get() as unknown as { value: string } | undefined;
      assert.equal(Number(isolated?.value), 1, '归属不明而被隔离的行数留在审计元数据里供运维处置');
      for (const table of DERIVED_TABLES) assert.equal(pkColumns(db, table)[0], 'org_id');
      const events = db.prepare('SELECT org_id, region, sequence FROM knowledge_events ORDER BY sequence').all() as unknown as Array<{
        org_id: string;
        region: string;
        sequence: number;
      }>;
      assert.deepEqual(events.map((row) => [row.org_id, row.region]), [['acme', 'eu'], ['default', 'default']], '事件租户按修订回填，无归属落 default');
      assert.deepEqual(events.map((row) => Number(row.sequence)), [1, 2], '旧序号保留');
      const tags = db.prepare('SELECT org_id FROM knowledge_tags ORDER BY org_id').all() as unknown as Array<{ org_id: string }>;
      assert.deepEqual(tags.map((row) => row.org_id), ['acme', 'default']);
      const citations = db.prepare('SELECT org_id, region FROM knowledge_citations').all() as unknown as Array<{ org_id: string; region: string }>;
      assert.deepEqual(citations.map((row) => [row.org_id, row.region]), [['acme', 'eu']]);
      const impacts = db.prepare('SELECT org_id, region FROM knowledge_impact_index').all() as unknown as Array<{ org_id: string; region: string }>;
      assert.deepEqual(impacts.map((row) => [row.org_id, row.region]), [['acme', 'eu']]);
    } finally {
      db.close();
    }
  });
});
