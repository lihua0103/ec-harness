// STG-08 尾巴 3：v18 旧库（四张派生表旧主键、旧行无租户列）打开 KnowledgeStore 后，
// 旧行按所属修订回填 org_id/region='default'，主键前置 org_id，旧行内容仍可查。
// 全部为临时目录合成库，不指向真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/store.ts';

const APPLICATION_ID = 1162038091;
const TS = '2026-01-01T00:00:00.000Z';
const DERIVED_TABLES = ['knowledge_events', 'knowledge_citations', 'knowledge_tags', 'knowledge_impact_index'] as const;

type ColumnRow = { name: string; notnull: number; dflt_value: string | null; pk: number };

function columns(db: DatabaseSync, table: string): ColumnRow[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as unknown as ColumnRow[];
}

function pkColumns(db: DatabaseSync, table: string): string[] {
  return columns(db, table)
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
}

/** 旧修订正文：必须是 normalizeDraft 能接受的最小共享记录（首次打开会回填全文索引）。 */
function legacyBody(knowledgeId: string): string {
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
  });
}

/** 造一个 v18 形态库：四张派生表为旧结构（无 org_id/region），每表至少两行旧数据。 */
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
    revision.run('legacy-a', 1, 'd1', 'CANDIDATE', 'shared', legacyBody('legacy-a'), TS, null, null);
    revision.run('legacy-b', 1, 'd2', 'CANDIDATE', 'shared', legacyBody('legacy-b'), TS, null, null);
    const event = db.prepare('INSERT INTO knowledge_events(id,revision,operation,details,created_at) VALUES(?,?,?,?,?)');
    event.run('legacy-a', 1, 'CANDIDATE_CAPTURED', '{"a":1}', TS);
    event.run('legacy-b', 1, 'CANDIDATE_CAPTURED', '{"b":1}', TS);
    const tag = db.prepare('INSERT INTO knowledge_tags(id,revision,facet,value) VALUES(?,?,?,?)');
    tag.run('legacy-a', 1, 'topics', 't1');
    tag.run('legacy-b', 1, 'topics', 't2');
    const citation = db.prepare(
      'INSERT INTO knowledge_citations(run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at) VALUES(?,?,?,?,?,?,?)',
    );
    citation.run('run-1', 'sd1', 'legacy-a', 1, 'd1', 'u', TS);
    citation.run('run-2', 'sd2', 'legacy-b', 1, 'd2', 'u', TS);
    const impact = db.prepare(
      'INSERT INTO knowledge_impact_index(impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at) VALUES(?,?,?,?,?,?,?,?)',
    );
    impact.run('impact-1', 'legacy-a', 1, 'SUITE_CHANGED', '{}', '[]', 'PENDING_VALIDATION', TS);
    impact.run('impact-2', 'legacy-b', 1, 'SUITE_CHANGED', '{}', '[]', 'PENDING_VALIDATION', TS);
  } finally {
    db.close();
  }
}

test('STG-08 回填：v18 旧库四表旧行回填 default，主键含 org_id，旧行仍可查', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-stg08-backfill-'));
  const path = join(root, 'knowledge.sqlite');
  try {
    createV18LegacyDb(path);
    new KnowledgeStore(path).close();
    // 迁移幂等：再次打开不重建表、不丢行。
    new KnowledgeStore(path).close();
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get()!.user_version), 21);
      for (const table of DERIVED_TABLES) {
        const pk = pkColumns(db, table);
        assert.equal(pk[0], 'org_id', `${table}: 主键第一列必须是 org_id（实际 ${pk.join(',')}）`);
        for (const name of ['org_id', 'region']) {
          const column = columns(db, table).find((row) => row.name === name);
          assert.ok(column, `${table}: 缺 ${name} 列`);
          assert.equal(Number(column!.notnull), 1, `${table}: ${name} 必须 NOT NULL`);
          assert.match(String(column!.dflt_value), /'default'/, `${table}: ${name} 默认值应为 'default'`);
        }
        const tenants = db.prepare(`SELECT org_id, region FROM ${table} ORDER BY org_id, region`).all() as unknown as Array<{
          org_id: string;
          region: string;
        }>;
        assert.equal(tenants.length, 2, `${table}: 旧行数必须保留`);
        assert.ok(
          tenants.every((row) => row.org_id === 'default' && row.region === 'default'),
          `${table}: 无租户修订的旧行必须回填 'default'`,
        );
      }
      const events = db
        .prepare('SELECT sequence, id, operation, details FROM knowledge_events ORDER BY sequence')
        .all() as unknown as Array<{ sequence: number; id: string; operation: string; details: string }>;
      assert.deepEqual(
        events.map((row) => [Number(row.sequence), row.id, row.operation, row.details]),
        [
          [1, 'legacy-a', 'CANDIDATE_CAPTURED', '{"a":1}'],
          [2, 'legacy-b', 'CANDIDATE_CAPTURED', '{"b":1}'],
        ],
        '事件旧序号与正文必须原样保留',
      );
      const tags = db
        .prepare('SELECT id, revision, facet, value FROM knowledge_tags ORDER BY id')
        .all() as unknown as Array<{ id: string; revision: number; facet: string; value: string }>;
      assert.deepEqual(
        tags.map((row) => [row.id, Number(row.revision), row.facet, row.value]),
        [
          ['legacy-a', 1, 'topics', 't1'],
          ['legacy-b', 1, 'topics', 't2'],
        ],
      );
      const citations = db
        .prepare('SELECT run_id, knowledge_id, digest FROM knowledge_citations ORDER BY run_id')
        .all() as unknown as Array<{ run_id: string; knowledge_id: string; digest: string }>;
      assert.deepEqual(
        citations.map((row) => [row.run_id, row.knowledge_id, row.digest]),
        [
          ['run-1', 'legacy-a', 'd1'],
          ['run-2', 'legacy-b', 'd2'],
        ],
      );
      const impacts = db
        .prepare('SELECT impact_id, knowledge_id, change_kind, status FROM knowledge_impact_index ORDER BY impact_id')
        .all() as unknown as Array<{ impact_id: string; knowledge_id: string; change_kind: string; status: string }>;
      assert.deepEqual(
        impacts.map((row) => [row.impact_id, row.knowledge_id, row.change_kind, row.status]),
        [
          ['impact-1', 'legacy-a', 'SUITE_CHANGED', 'PENDING_VALIDATION'],
          ['impact-2', 'legacy-b', 'SUITE_CHANGED', 'PENDING_VALIDATION'],
        ],
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
