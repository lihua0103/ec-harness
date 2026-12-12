/** 批次 3 FAL-10：区域撤回水位守卫。
 *  - 纯判定：无撤回台账放行；有台账但水位缺失/落后关闭读取；水位够则放行；
 *  - 服务：撤回后未登记水位 → 固定读（含副本/内嵌快照命中）关闭并给稳定码；
 *  - 登记：只升不降；登记到台账最大修订后读取恢复。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, regionWatermarkVerdict } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const context = (overrides = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...overrides });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const manager = { actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' };

test('FAL-10：没有撤回台账就放行；登记外部水位的区域缺失/落后才关闭', () => {
  assert.deepEqual(regionWatermarkVerdict({ revocations: 0, floor: 0, enrolled: true }), { status: 'OPEN' });
  assert.deepEqual(regionWatermarkVerdict({ revocations: 2, floor: 5, enrolled: false }), { status: 'OPEN' });
  assert.deepEqual(regionWatermarkVerdict({ revocations: 2, floor: 5, enrolled: true }), {
    status: 'CLOSED',
    code: 'KNOWLEDGE_REGION_WATERMARK_UNTRUSTED',
    detail: 'MISSING',
  });
  assert.deepEqual(regionWatermarkVerdict({ revocations: 2, floor: 5, watermark: 4, enrolled: true }), {
    status: 'CLOSED',
    code: 'KNOWLEDGE_REGION_WATERMARK_UNTRUSTED',
    detail: 'STALE',
  });
  assert.deepEqual(regionWatermarkVerdict({ revocations: 2, floor: 5, watermark: 5, enrolled: true }), { status: 'OPEN' });
});

/** 激活一条记录并发布，返回快照与发布 id（合成数据）。 */
const publish = async (service, knowledgeId) => {
  const writeContext = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
  const captured = service.capture(writeContext, safeSeed(knowledgeId));
  service.registerValidator('demo', {
    id: `suite-${knowledgeId}`,
    version: '1',
    knowledgeIds: [knowledgeId],
    coverage: [{ knowledgeId, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  const active = await service.validate({ ...context(), ...writeContext }, knowledgeId, captured.revision, `suite-${knowledgeId}`, validator);
  const before = service.snapshot(context(), 'run-fal10');
  const published = service.publishRelease(manager, {
    pluginId: 'demo',
    audience: 'org:acme',
    entries: [{ knowledgeId, revision: active.revision }],
    expectedVersion: 0,
  });
  return { before, releaseId: published.release.releaseId, revision: active.revision };
};

test('FAL-10：登记外部水位的区域在撤回后若水位落后，副本命中被关闭；水位对齐才恢复', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-fal10-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  try {
    const { before, releaseId, revision } = await publish(service, 'fal10.k1');
    // 该区域登记过外部撤回水位（外部撤回馈送），当前水位 0。
    service.recordRevocationWatermark(manager, { orgId: 'acme', region: 'eu', watermark: 0 });
    service.withdrawRelease(manager, releaseId, '合成撤回：误报上升', 'SAFETY');
    // 副本命中：Run 手里是撤回前的内嵌快照，区域水位落后于台账最大修订 → 关闭读取。
    service.setRunSnapshotResolver(() => ({ snapshot: before, context: context() }));
    assert.throws(
      () => service.readPinned(context(), { runId: 'run-fal10', pluginId: 'demo' }, {}),
      /KNOWLEDGE_REGION_WATERMARK_UNTRUSTED/,
    );
    // 水位对齐台账最大修订：读取恢复（撤回条目由既有失效口径处理，不放宽）。
    const recorded = service.recordRevocationWatermark(manager, { orgId: 'acme', region: 'eu', watermark: revision });
    assert.equal(recorded.raised, true);
    const after = service.readPinned(context(), { runId: 'run-fal10', pluginId: 'demo' }, {});
    assert.equal(after.items.length, 0, '撤回条目不再返回正文');
    // 只升不降：回退水位被忽略，仍按已登记水位判定。
    const lowered = service.recordRevocationWatermark(manager, { orgId: 'acme', region: 'eu', watermark: 0 });
    assert.equal(lowered.watermark, revision);
    assert.equal(lowered.raised, false);
    // 别的区域没有撤回台账：不受本区域水位影响。
    const otherRegion = service.snapshot(context({ region: 'us' }), 'run-fal10-us');
    assert.equal(typeof otherRegion.snapshotDigest, 'string');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
