// M1-02：快照实际消费。Run 绑定固定修订集合：升级不漂移、撤回/撤权失败关闭、摘要可重算。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-a', orgId: 'org-a' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
// 写入上下文只含可信租户字段（L01 写入为 plugin 域）；读取按项目上下文验证绑定语义。
const writeCtx = { pluginId: 'p', orgId: 'org-a' };
const suiteFor = (knowledgeId, candidateDigest, claims) => ({
  id: 'pin-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims }],
});

const activate = async (service, id, name, expectedRevision = 0) => {
  const record = service.capture(writeCtx, safeSeed(id, name), expectedRevision);
  const dispose = service.registerValidator('p', suiteFor(id, record.contentDigest, [...record.claims]));
  try {
    const receipt = await service.validate(ctx, id, record.revision, 'pin-suite', validator);
    assert.equal(receipt.state, 'ACTIVE');
  } finally {
    dispose();
  }
  return record;
};


test('a snapshot bound to one tenant or project cannot be replayed under another', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-pinned-ctx-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  try {
    const record = await activate(service, 'pin.ctx', 'generic');
    service.publishRelease({ actorId: 'release:manager', kind: 'operator', orgId: 'org-a' }, {
      pluginId: 'p', audience: 'org:org-a', entries: [{ knowledgeId: 'pin.ctx', revision: record.revision }], expectedVersion: 0,
    });
    const snapshot = service.snapshot(ctx, 'run-ctx');
    assert.throws(
      () => service.searchPinned({ pluginId: 'p', projectId: 'proj-a' }, snapshot),
      /KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH/,
    );
    assert.throws(
      () => service.searchPinned({ pluginId: 'p', projectId: 'proj-b', orgId: 'org-a' }, snapshot),
      /KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH/,
    );
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});