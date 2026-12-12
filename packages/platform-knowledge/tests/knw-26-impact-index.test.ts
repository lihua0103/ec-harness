// KNW-26：变更事件触发有范围重评——撤回发布后影响索引落库（含影响范围与待验证状态），
// 受影响知识发重评请求（复用既有 REVALIDATION_REQUESTED 队列）；旧回执跨正文/修订仍被拒。
// 全部为合成数据：插件、知识、租户均为编造，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  KnowledgeStore,
  createValidationReceipt,
  createValidationRequest,
  digest,
  verifyValidationReceipt,
} from '../src/index.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const context = (overrides = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...overrides });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const manager = (overrides = {}) => ({ actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu', ...overrides });

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw26-'));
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

test('KNW-26：撤回发布落影响索引（有范围 + PENDING_VALIDATION）并复用重评队列', async () => {
  const { root, service } = makeService();
  try {
    const r1 = await activate(service, 'knw26.k1');
    const r2 = await activate(service, 'knw26.k2');
    const first = service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [{ knowledgeId: 'knw26.k1', revision: r1.revision }],
      expectedVersion: 0,
    });
    const second = service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [
        { knowledgeId: 'knw26.k1', revision: r1.revision },
        { knowledgeId: 'knw26.k2', revision: r2.revision },
      ],
      expectedVersion: 1,
    });
    const withdrawn = service.withdrawRelease(manager(), second.release.releaseId, '合成退化：误报上升');
    assert.deepEqual(withdrawn.affectedReleases, [first.release.releaseId], '共享同一 knowledge@revision 的清单进入影响范围');

    const store = new KnowledgeStore(service.storePath);
    try {
      const rows = store.impactIndexList();
      assert.equal(rows.length, 2, '受影响知识各一条影响索引');
      const byKnowledge = new Map(rows.map((row) => [row.knowledgeId, row]));
      const k1 = byKnowledge.get('knw26.k1');
      const k2 = byKnowledge.get('knw26.k2');
      assert.ok(k1 && k2, '两条受影响知识都落库');
      assert.equal(k1.revision, r1.revision);
      assert.equal(k1.changeKind, 'RELEASE_WITHDRAWN');
      assert.deepEqual(k1.scope, { audiences: ['org:acme'], regions: ['eu'], projects: [] }, '影响范围取自发布受众/区域/项目');
      assert.deepEqual(k1.affectedReleaseIds, [first.release.releaseId]);
      assert.deepEqual(k2.affectedReleaseIds, []);
      assert.ok(rows.every((row) => row.status === 'PENDING_VALIDATION'), '受影响知识置为待验证');
      // 重评请求进了既有队列（OPEN），不是第二条队列；事件也落在既有事件流。
      const requests = store.revalidationList(undefined, 'OPEN');
      assert.deepEqual(requests.map((row) => row.knowledgeId).sort(), ['knw26.k1', 'knw26.k2']);
      assert.ok(requests.every((row) => row.reasonCode === 'OUTDATED'));
      const operations = store.recentEvents('knw26.k1', 0, 50).map((event) => event.operation);
      assert.ok(operations.includes('REVALIDATION_REQUESTED'), '重评请求写入既有 REVALIDATION_REQUESTED 事件');
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：旧回执跨正文/修订仍被拒（revision + digest 绑定）', () => {
  const base = {
    actor: 'release:manager', pluginId: 'demo', knowledgeId: 'knw26.k1',
    validatorId: 'suite-knw26', validatorVersion: '1', validatorDigest: digest({ suite: 1 }),
    caseSetDigest: digest({ cases: 1 }), executionEpoch: 1, issuedAt: '2026-01-01T00:00:00.000Z',
  };
  const oldRequest = createValidationRequest({
    ...base, requestId: 'req-old', revision: 1, candidateDigest: digest('body-one'),
  });
  const oldReceipt = createValidationReceipt(oldRequest, 'executor-1', [
    { id: 'pos', group: 'positive', passed: true, actualDigest: digest(1), expectedDigest: digest(1) },
  ], { exit: { outcome: 'COMPLETED', code: 0 } });
  assert.deepEqual(verifyValidationReceipt(oldRequest, oldReceipt, ['executor-1']), { ok: true }, '原请求+原回执可核验');

  // 新正文（新修订 + 新摘要）下，旧回执不得沿用。
  const newRequest = createValidationRequest({
    ...base, requestId: 'req-new', revision: 2, candidateDigest: digest('body-two'),
  });
  assert.deepEqual(
    verifyValidationReceipt(newRequest, oldReceipt, ['executor-1']),
    { ok: false, reason: 'REQUEST_BINDING_MISMATCH' },
    '旧回执跨正文仍被拒',
  );
});
