// KA11：Run 创建时绑定只读知识快照。绑定语义、无源缺省、在途不漂移与只读性。纯函数级断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSyntheticSeed } from './synthetic-seed.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { bindKnowledgeSnapshotPg, resolveKnowledgeFacadeUrl } from '../src/bootstrap.js';
import type { Config } from '../src/config.js';
import { draft } from './helpers.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { PgKnowledgeStore } from '@ec-clinical/platform-knowledge/pg';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'session:knowledge-test', kind: 'operator' };
const runBoundSeed: SafeSeed = {
  knowledgeId: 'dm-listing.run-bound',
  topics: ['run-bound'],
  cardMeta: null,
  abstraction: {
    applicability: ['Run knowledge binding synthetic fixture'],
    method: 'Validate one synthetic claim against a fixed positive, negative and boundary suite.',
    validationStrategy: 'run-bound claim',
    limitations: ['Not a clinical or production claim.'],
    syntheticCases: [{ input: '1,2,3', expected: '1,2,3' }],
    version: '1.0.0',
  },
};
const validatorPrincipal = { actorId: 'exec:control-suite', kind: 'validator' as const };
const checker = createApprovedAbstractionChecker([{
  abstraction: runBoundSeed.abstraction,
  topics: runBoundSeed.topics,
}]);

class NoopExecutor implements RunExecutor {
  readonly kind = 'noop';
  async dispatch() {
    return { launchId: 'launch-knowledge-1', fencingToken: 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('run creation binds a read-only knowledge snapshot for apps declaring knowledgePluginId', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-knowledge-'));
  const knowledgePath = join(root, 'knowledge.sqlite');
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  let knowledgeStore: PgKnowledgeStore | undefined;
  try {
    const release = draft('listing');
    release.descriptor.knowledgePluginId = 'dm-listing';
    service.registerApp(release, operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    // 知识库先存在（空库）：0 条也是有效绑定；库不存在则如实缺省。
    const bootstrap = new KnowledgeService(knowledgePath);
    bootstrap.close();
    // 文件版快照只读口已删：快照源走 PG 门面库（与 bootstrap 同一派生规则，同库口径）。
    const facadeUrl = resolveKnowledgeFacadeUrl(
      { knowledgeStorePath: knowledgePath } as Config,
      process.env.KNOWLEDGE_PG_URL ?? process.env.EC_CLINICAL_PG_URL!,
    );
    assert.ok(facadeUrl, 'bootstrap KnowledgeService 已按同一路径建好门面库');
    knowledgeStore = new PgKnowledgeStore({ connectionString: facadeUrl });
    const snapshotStore = knowledgeStore;
    // D04：无发布指针不再回退活库快照；先发布合法空清单（与生产切换后一致）。
    snapshotStore.getConnection().execute(
      `INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,approver,state,stage,created_at)
       VALUES('rel-empty','dm-listing','','','org:default','[]','m-empty','approver','CURRENT','ACTIVE','2026-12-20T00:00:00.000Z')`,
    );
    snapshotStore.getConnection().execute(
      `INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at)
       VALUES('dm-listing','','','rel-empty',1,'2026-12-20T00:00:00.000Z')`,
    );
    service.setKnowledgeSnapshotSource((app, projectId, scope, options) =>
      bindKnowledgeSnapshotPg(snapshotStore.getConnection(), app, projectId, scope, options),
    );

    const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '知识绑定' }, operator);
    const run = service.createWorkRun(work.workId, {}, operator);
    assert.ok(run.knowledge, '声明知识域的应用必须绑定快照（0 条也是有效绑定）');
    assert.equal(run.knowledge.pluginId, 'dm-listing');
    assert.equal(run.knowledge.projectId, 'SYN-001');
    assert.equal(run.knowledge.total, 0, '空知识库绑定为 0 条，不伪造');
    assert.deepEqual(run.knowledge.records, [], '空集合也是可重放的实际修订集合');

    // 运行详情与 Work 视图都暴露绑定（不泄露输入）
    assert.equal(service.getRun(run.runId, operator).knowledge?.snapshotDigest, run.knowledge.snapshotDigest);
    assert.ok(service.runsForWork(work.workId, 0, 10, operator).items[0].knowledge);

    // 知识更新后：旧 Run 的绑定不变（在途不漂移），新 Run 绑定新摘要
    const knowledge = new KnowledgeService(knowledgePath, { safetyChecker: checker });
    try {
      const captured = captureSyntheticSeed(knowledge, { pluginId: 'dm-listing' }, runBoundSeed);
      assert.ok(captured.claims?.length, 'capture must expose the abstraction claim');
      knowledge.registerValidator('dm-listing', {
        id: 'run-bound-suite', version: '1', knowledgeIds: ['dm-listing.run-bound'],
        coverage: [{ knowledgeId: 'dm-listing.run-bound', candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
        cases: [
          { id: 'pos', group: 'positive', input: 1, expected: 1 },
          { id: 'neg', group: 'negative', input: 2, expected: 2 },
          { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
        ],
        execute: async (_r, c) => c.input,
      });
      const receipt = await knowledge.validate({ pluginId: 'dm-listing' }, 'dm-listing.run-bound', captured.revision, 'run-bound-suite', validatorPrincipal);
      assert.equal(receipt.state, 'ACTIVE', '前置：窄声明候选已激活');
    } finally {
      knowledge.close();
    }
    // 发布包含新激活修订的新清单（新 Run 绑定新摘要；旧 Run 不漂移）。
    const publishedRecord = snapshotStore.getConnection().query(
      `SELECT id, revision, digest FROM knowledge_revisions WHERE id='dm-listing.run-bound' ORDER BY revision DESC`,
    )[0] as { id: string; revision: string | number; digest: string } | undefined;
    assert.ok(publishedRecord, '已激活修订行存在');
    snapshotStore.getConnection().execute(
      `INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,approver,state,stage,created_at)
       VALUES('rel-2','dm-listing','','','org:default',?,'m-2','approver','CURRENT','ACTIVE','2026-12-21T00:00:00.000Z')`,
      [JSON.stringify([{ knowledgeId: String(publishedRecord.id), revision: Number(publishedRecord.revision), contentDigest: String(publishedRecord.digest) }])],
    );
    snapshotStore.getConnection().execute(
      `UPDATE knowledge_release_pointers SET release_id='rel-2', version=2, updated_at='2026-12-21T00:00:00.000Z' WHERE plugin_id='dm-listing' AND org_id='' AND region=''`,
    );
    const run2Work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '知识绑定二' }, operator);
    const run2 = service.createWorkRun(run2Work.workId, {}, operator);
    assert.notEqual(run2.knowledge?.snapshotDigest, run.knowledge.snapshotDigest, '知识变化后新 Run 绑定新摘要');
    assert.equal(run2.knowledge?.records?.length, 1, '新 Run 带上实际修订集合');
    assert.equal(run2.knowledge?.records?.[0].knowledgeId, 'dm-listing.run-bound');
    assert.equal(service.getRun(run.runId, operator).knowledge?.snapshotDigest, run.knowledge.snapshotDigest);
  } finally {
    service.close();
    knowledgeStore?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('apps without knowledgePluginId and services without a source stay unbound, never guessed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-knowledge-none-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  try {
    service.registerApp(draft('listing'), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '无绑定' }, operator);
    const run = service.createWorkRun(work.workId, {}, operator);
    assert.equal(run.knowledge, undefined, '未声明知识域/未配置源时缺省，不伪造绑定');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});


