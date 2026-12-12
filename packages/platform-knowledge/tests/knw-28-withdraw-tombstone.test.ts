// KNW-28：紧急撤回写墓碑——记录水位、在途阻断（发布条目清单）与接收者；撤回后该发布不可再读；
// 重复撤回幂等，且不破坏 KNW-26 的影响索引。全部为合成数据：插件、知识、租户均为编造。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore } from '../src/index.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const context = (overrides = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...overrides });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const manager = (overrides = {}) => ({ actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu', ...overrides });

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw28-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service };
};

/** 激活一条受限合成记录（claims/coverage 合同；覆盖的 claims 取当次候选项声明）。 */
const activate = async (service, id) => {
  const writeContext = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
  const captured = service.capture(writeContext, safeSeed(id));
  service.registerValidator('demo', {
    id: `suite-${id}`, version: '1', knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  return service.validate({ ...context(), ...writeContext }, id, captured.revision, `suite-${id}`, validator);
};

test('KNW-28：撤回写墓碑（水位/接收者/在途阻断）且发布不可再读', async () => {
  const { root, service } = makeService();
  try {
    const r1 = await activate(service, 'knw28.k1');
    const published = service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [{ knowledgeId: 'knw28.k1', revision: r1.revision }],
      expectedVersion: 0,
    });
    const releaseId = published.release.releaseId;
    service.withdrawRelease(manager(), releaseId, '合成退化：误报上升', 'SAFETY');

    const store = new KnowledgeStore(service.storePath);
    try {
      const tombstones = store.releaseTombstones(releaseId);
      assert.equal(tombstones.length, 1, '一条被失效的发布条目对应一行墓碑');
      const row = tombstones[0];
      assert.equal(row.releaseId, releaseId);
      assert.equal(row.orgId, 'acme');
      assert.equal(row.region, 'eu');
      assert.equal(row.audience, 'org:acme');
      assert.equal(row.knowledgeId, 'knw28.k1');
      assert.equal(row.revision, r1.revision);
      assert.equal(row.watermark, r1.revision, '水位=撤回时刻库内该知识最高修订');
      assert.deepEqual(row.recipients, ['org:acme', 'region:eu'], '接收者=发布受众+租户标识');
      assert.equal(row.reason, '合成退化：误报上升');
      assert.equal(row.code, 'SAFETY');
      assert.equal(row.cacheInvalidated, false, '库内无发布缓存/按发布检索索引，如实记 false');
      assert.equal(row.inFlightBlocks.runBlocking, 'UNAVAILABLE');
      assert.equal(row.inFlightBlocks.releaseEntryCount, 1);
      assert.deepEqual(row.inFlightBlocks.releaseEntries, [{ knowledgeId: 'knw28.k1', revision: r1.revision }]);
    } finally {
      store.close();
    }

    // 沿用既有读取接口：撤回后新快照不再包含该发布条目。
    const after = service.snapshot(context(), 'run-knw28');
    assert.equal(after.records.length, 0, '撤回后该发布条目不可再读');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-28：重复撤回幂等，且 KNW-26 影响索引仍被写入', async () => {
  const { root, service } = makeService();
  try {
    const r1 = await activate(service, 'knw28.k2');
    const published = service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [{ knowledgeId: 'knw28.k2', revision: r1.revision }],
      expectedVersion: 0,
    });
    const releaseId = published.release.releaseId;
    service.withdrawRelease(manager(), releaseId, '合成退化：误报上升');

    const store = new KnowledgeStore(service.storePath);
    try {
      // 服务层重复撤回冲突（既有合同）；存储层重复撤回按 (release,knowledge,revision) 幂等，不追加墓碑。
      assert.throws(() => service.withdrawRelease(manager(), releaseId, 'again'), /RELEASE_ALREADY_WITHDRAWN/);
      store.releaseWithdraw(releaseId, published.release.entries, 'again');
      assert.equal(store.releaseTombstones(releaseId).length, 1, '重复撤回不重复插墓碑');
      const impact = store.impactIndexList().filter((item) => item.knowledgeId === 'knw28.k2');
      assert.equal(impact.length, 1, 'KNW-26 影响索引仍被写入');
      assert.equal(impact[0].changeKind, 'RELEASE_WITHDRAWN');
      assert.equal(impact[0].status, 'PENDING_VALIDATION');
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
