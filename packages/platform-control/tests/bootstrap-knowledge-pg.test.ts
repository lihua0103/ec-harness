/** 回归：控制面 PG 快照源（KA11）。用 stub PgKnowledgeConn（query 返回预设行）直接调
 *  bindKnowledgeSnapshotPg，验证产出的 Run.knowledge 与 SQLite 文件口同一形状；不依赖真实 PG。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindKnowledgeSnapshotPg } from '../src/bootstrap.js';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import type { PgKnowledgeConn, PgRow } from '@ec-clinical/platform-knowledge/pg';
import type { AppRecord } from '../src/store.js';

/** 只认表存在性/列清单/主查询/发布清单/偏好查询；其余按未配置表返回空。
 *  D04：无发布指针不再回退旧库活库 ACTIVE——快照来自发布清单。 */
class StubConn implements PgKnowledgeConn {
  readonly auditRetryLimit = 5;
  /** 锚点面状态（只读绑定不触碰）；全字段可选，空对象即满足契约。 */
  readonly anchorState: PgKnowledgeConn['anchorState'] = {};
  readonly queries: string[] = [];
  constructor(
    private readonly rows: PgRow[],
    private readonly tables: readonly string[] = ['knowledge_revisions'],
    private readonly preferences: PgRow[] = [],
  ) {}
  query(sql: string, params: unknown[] = []): PgRow[] {
    this.queries.push(sql);
    if (sql.includes('information_schema.tables')) {
      return this.tables.includes(String(params[0])) ? [{ present: 1 }] : [];
    }
    if (sql.includes('information_schema.columns')) {
      return ['id', 'revision', 'digest', 'state', 'scope', 'plugin_id', 'project_id', 'org_id', 'region'].map(
        (column_name) => ({ column_name }),
      );
    }
    if (sql.includes('FROM personal_settings')) return this.preferences;
    if (sql.includes('JOIN knowledge_releases')) {
      return [{ release_id: 'rel-1', version: '1', manifest_digest: 'm-1' }];
    }
    if (sql.includes('FROM knowledge_release_pointers')) return [{ release_id: 'rel-1' }];
    if (sql.includes('FROM knowledge_releases')) {
      return [{ entries: JSON.stringify([{ knowledgeId: 'kn.method', revision: 3, contentDigest: contentDigest }]) }];
    }
    if (sql.includes('FROM knowledge_revisions')) return this.rows;
    return [];
  }
  execute(): number {
    return 0;
  }
  transaction<T>(action: () => T): T {
    return action();
  }
}

/** 声明知识域的合成 AppRecord（只读绑定只需要 descriptor.knowledgePluginId）。 */
const appRecord = (pluginId?: string): AppRecord => ({
  appId: 'kn-app',
  appVersion: '1.0.0',
  state: 'ACTIVE',
  createdAt: '2026-01-01T00:00:00.000Z',
  draft: {
    descriptor: { appId: 'kn-app', version: '1.0.0', ...(pluginId !== undefined ? { knowledgePluginId: pluginId } : {}) },
    plan: null,
  } as unknown as AppRecord['draft'],
  plan: null as unknown as AppRecord['plan'],
  releaseDigest: 'r'.repeat(64),
});

const projectId = 'proj-1';
const scope = { orgId: 'acme', region: 'eu' };
const context = { pluginId: 'kn-p', projectId, ...scope };
const contentDigest = 'd'.repeat(64);

const releaseRow = (): PgRow => ({
  id: 'kn.method', revision: '3', digest: contentDigest, state: 'ACTIVE', scope: 'shared',
  plugin_id: 'kn-p', project_id: null, org_id: 'acme', region: 'eu',
});

test('D04 无发布指针不再回退活库 ACTIVE：仅有旧行时返回 undefined', () => {
  const conn = new StubConn([releaseRow()]);
  assert.equal(bindKnowledgeSnapshotPg(conn, appRecord('kn-p'), projectId, scope), undefined, '无发布清单不得回退旧库活库');
});

test('PG 快照源产出与文件口同形状的 Run.knowledge（发布清单条目）', () => {
  const conn = new StubConn([releaseRow()], ['knowledge_revisions', 'knowledge_release_pointers', 'knowledge_releases']);
  const knowledge = bindKnowledgeSnapshotPg(conn, appRecord('kn-p'), projectId, scope);
  assert.ok(knowledge, '快照存在时必须绑定');
  assert.equal(knowledge.pluginId, 'kn-p');
  assert.equal(knowledge.projectId, projectId);
  assert.equal(knowledge.orgId, 'acme');
  assert.equal(knowledge.region, 'eu');
  assert.equal(knowledge.total, 1);
  assert.deepEqual(knowledge.records, [{ knowledgeId: 'kn.method', revision: 3, contentDigest }]);
  assert.equal(
    knowledge.snapshotDigest,
    digest({ context, records: [{ knowledgeId: 'kn.method', revision: 3, contentDigest }] }),
    '摘要公式与文件口一致',
  );
  assert.equal(Number.isNaN(Date.parse(knowledge.boundAt)), false);
  assert.deepEqual(Object.keys(knowledge).sort(), [
    'boundAt', 'orgId', 'pluginId', 'projectId', 'records', 'region', 'release', 'snapshotDigest', 'total',
  ]);
});

test('PG 快照源：无知识库表时如实未绑定；无 pluginId 时直接 undefined', () => {
  const empty = new StubConn([], []);
  assert.equal(bindKnowledgeSnapshotPg(empty, appRecord('kn-p'), projectId, scope), undefined);
  const conn = new StubConn([{ id: 'kn.method', revision: '3', digest: contentDigest }]);
  assert.equal(bindKnowledgeSnapshotPg(conn, appRecord(), projectId, scope), undefined);
});

test('PG 快照源：actorId 时按 (conn, tenant, owner, pluginId) 取本人 ACTIVE 偏好引用', () => {
  const conn = new StubConn(
    [releaseRow()],
    ['knowledge_revisions', 'knowledge_release_pointers', 'knowledge_releases', 'personal_settings'],
    [{ key: 'tone', plugin_key: '', revision: '2' }],
  );
  const knowledge = bindKnowledgeSnapshotPg(conn, appRecord('kn-p'), projectId, scope, { actorId: 'user-1' });
  assert.deepEqual(knowledge?.preferences, [{ key: 'tone', pluginKey: '', revision: 2 }]);
  assert.equal(knowledge?.release?.releaseId, 'rel-1', '发布清单身份随绑定透出');
});
