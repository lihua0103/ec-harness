// D23 · D05 §3.2/§3.3 CAS 激活与拒绝语义：非空覆盖才激活；空覆盖/覆盖不足不激活；
// 事务内重读候选（修订漂移、撤回台账）只留 stale 回执；固定 helper 通过只记 TOOL_REGRESSION_ONLY。
// 负测对照 PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT K03/K04。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  KnowledgeService,
  createValidationReceiptV2,
  digest,
} from '../lib/index.js';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-receipt-cas-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  return { root, dbPath: join(root, 'knowledge.sqlite'), service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...over });
const dispatcher = (over = {}) => ({ actorId: 'dispatch:coordinator', kind: 'operator', orgId: 'acme', region: 'eu', ...over });
const executor = (over = {}) => ({ actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu', ...over });

import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';
import { KnowledgeStore } from '../src/store.ts';
const draft = (id, claims, over = {}) => {
  assert.deepEqual(claims, ['claim-a']);
  return receiptSeed(id, over.method === 'm2' ? 2 : 1);
};
// Historical malformed/multi-claim candidates remain readable; build only in this temporary DB.
const historicalClaims = (service, id, claims) => {
  const template = service.capture({pluginId:'demo',orgId:'acme',region:'eu'}, receiptSeed(id + '.template'));
  const {revision,contentDigest,state,createdAt,...body} = template;
  const store = new KnowledgeStore(service.storePath);
  try { return store.insert({...body,knowledgeId:id,claims}, 0); } finally { store.close(); }
};

const suiteFor = (knowledgeId, candidateDigest, claims = ['claim-a'], overrides = {}) => ({
  id: 'receipt-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims }],
  ...overrides,
});

const executeCases = (suite) => suite.cases.map((testCase) => ({
  id: testCase.id,
  group: testCase.group,
  passed: true,
  actualDigest: digest(testCase.input),
  expectedDigest: digest(testCase.expected),
}));

const issue = (service, knowledgeId, revision, extra = {}) => service.issueValidationRequest(dispatcher(), {
  pluginId: 'demo', projectId: 'P-1', knowledgeId, revision,
  validatorId: 'receipt-suite', executionEpoch: 1, executorId: 'exec-1', ...extra,
});

const apply = (service, request, receipt) => service.applyValidationReceipt(executor(), {
  requestId: request.requestId,
  executionEpoch: request.executionEpoch,
  permissionId: request.receiptPermission.permissionId,
  receipt,
});

test('K03 空覆盖不激活：空 results 与 0 claims 都只留回执证据并报 COVERAGE_EMPTY', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId:'demo',orgId:'acme',region:'eu'}, draft('cas.empty', ['claim-a']));
    const suite = suiteFor('cas.empty', record.contentDigest);
    s.service.registerValidator('demo', suite);
    const request = issue(s.service, 'cas.empty', record.revision);
    const empty = createValidationReceiptV2(request, 'exec-1', []);
    assert.throws(() => apply(s.service, request, empty), /KNOWLEDGE_RECEIPT_COVERAGE_EMPTY/, 'D05 #17：0 results 不激活');
    assert.equal(s.service.get(ctx(), 'cas.empty').state, 'CANDIDATE');
    // 回执仍然留痕：重放返回原结局而不是再报错，投影里有 RETRY。
    const replay = apply(s.service, request, empty);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.reason, 'COVERAGE_EMPTY');
    const outcome = s.service.queryValidationOutcome(dispatcher(), { pluginId: 'demo', knowledgeId: 'cas.empty' });
    assert.equal(outcome.outcomes[0].kind, 'RETRY');
    assert.equal(outcome.lastActivation, undefined);

    // 候选 0 claims：没有可验证的内容主张，固定用例全通过也不得激活。
    const bare = historicalClaims(s.service, 'cas.noclaims', []);
    s.service.registerValidator('demo', suiteFor('cas.noclaims', bare.contentDigest, ['claim-a'], { id: 'bare-suite' }));
    const bareRequest = issue(s.service, 'cas.noclaims', bare.revision, { validatorId: 'bare-suite' });
    const bareSuite = { cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ] };
    assert.throws(
      () => apply(s.service, bareRequest, createValidationReceiptV2(bareRequest, 'exec-1', executeCases(bareSuite))),
      /KNOWLEDGE_RECEIPT_COVERAGE_EMPTY/,
    );
    assert.equal(s.service.get(ctx(), 'cas.noclaims').state, 'CANDIDATE');
  } finally {
    s.close();
  }
});

test('覆盖不足：用例全通过但 claims 未被套件覆盖 → 只记 TOOL_REGRESSION_ONLY，不激活', () => {
  const s = makeService();
  try {
    const record = historicalClaims(s.service, 'cas.partial', ['claim-a','claim-b']);
    const suite = suiteFor('cas.partial', record.contentDigest, ['claim-a']);
    s.service.registerValidator('demo', suite);
    const request = issue(s.service, 'cas.partial', record.revision);
    const applied = apply(s.service, request, createValidationReceiptV2(request, 'exec-1', executeCases(suite), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } }));
    assert.equal(applied.state, 'CANDIDATE');
    assert.equal(applied.validationScope, 'TOOL_REGRESSION_ONLY');
    assert.equal(applied.reason, 'VALIDATION_SCOPE_INSUFFICIENT');
    assert.equal(s.service.get(ctx(), 'cas.partial').state, 'CANDIDATE');
    const events = s.service.events(ctx(), 'cas.partial').items;
    assert.ok(events.some((event) => event.operation === 'VALIDATION_SCOPE_INSUFFICIENT'), '固定 helper 通过只证明工具回归');
    const outcome = s.service.queryValidationOutcome(dispatcher(), { pluginId: 'demo', knowledgeId: 'cas.partial' });
    assert.equal(outcome.outcomes[0].kind, 'NO_OUTPUT');
    assert.equal(outcome.lastActivation, undefined);
  } finally {
    s.close();
  }
});

test('K04 修订漂移：签发后候选被新修订替代 → 事务内重读拒绝激活，回执留 stale', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId:'demo',orgId:'acme',region:'eu'}, draft('cas.drift', ['claim-a']));
    const suite = suiteFor('cas.drift', record.contentDigest);
    s.service.registerValidator('demo', suite);
    const request = issue(s.service, 'cas.drift', record.revision);
    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suite), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } });
    // 验证期间候选被修改为新修订；旧修订仍是 CANDIDATE，但当前修订已不是回执绑定的那一版。
    const newer = s.service.capture({pluginId:'demo',orgId:'acme',region:'eu'}, draft('cas.drift', ['claim-a'], { method: 'm2' }), record.revision);
    assert.equal(newer.revision, record.revision + 1);
    assert.throws(() => apply(s.service, request, receipt), /KNOWLEDGE_RECEIPT_REVISION_DRIFT/, 'D05 #18');
    assert.equal(s.service.get(ctx(), 'cas.drift').state, 'CANDIDATE', '新修订不得被旧回执激活');
    const events = s.service.events(ctx(), 'cas.drift').items;
    assert.ok(events.some((event) => event.operation === 'VALIDATION_RECEIPT_STALE'), 'stale 回执留痕');
    const outcome = s.service.queryValidationOutcome(dispatcher(), { pluginId: 'demo', knowledgeId: 'cas.drift' });
    assert.equal(outcome.revision, newer.revision);
    assert.equal(outcome.outcomes[0].kind, 'RETRY');
    assert.equal(outcome.lastActivation, undefined);
    // 同一回执重放幂等返回原结局（一次性回执已消费）。
    const replay = apply(s.service, request, receipt);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.reason, 'REVISION_DRIFT');
  } finally {
    s.close();
  }
});

test('撤回台账命中：回执不得激活已撤回的修订', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId:'demo',orgId:'acme',region:'eu'}, draft('cas.withdrawn', ['claim-a']));
    const suite = suiteFor('cas.withdrawn', record.contentDigest);
    s.service.registerValidator('demo', suite);
    const request = issue(s.service, 'cas.withdrawn', record.revision);
    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suite), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } });
    // 台账由发布撤回写入；这里直接写台账行，验证 CAS "撤回优先于任何重建/激活"。
    const db = new DatabaseSync(s.dbPath);
    try {
      db.prepare('INSERT INTO knowledge_release_withdrawals(release_id,knowledge_id,revision,reason,withdrawn_at) VALUES(?,?,?,?,?)')
        .run('release-1', 'cas.withdrawn', record.revision, '业务撤回', new Date().toISOString());
    } finally {
      db.close();
    }
    assert.throws(() => apply(s.service, request, receipt), /KNOWLEDGE_RECEIPT_REVISION_DRIFT/);
    assert.equal(s.service.get(ctx(), 'cas.withdrawn').state, 'CANDIDATE');
    const stale = s.service.events(ctx(), 'cas.withdrawn').items.find((event) => event.operation === 'VALIDATION_RECEIPT_STALE');
    assert.equal(stale.details.reason, 'WITHDRAWN');
  } finally {
    s.close();
  }
});

test('已撤回正文不可再取：固定绑定读取把撤回条目逐条排除', async () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId:'demo',orgId:'acme',region:'eu'}, draft('cas.publish', ['claim-a']));
    const suite = suiteFor('cas.publish', record.contentDigest);
    s.service.registerValidator('demo', suite);
    const validated = await s.service.validate(ctx(), 'cas.publish', record.revision, 'receipt-suite', executor());
    assert.equal(validated.state, 'ACTIVE');
    const { release } = s.service.publishRelease(dispatcher(), {
      pluginId: 'demo', audience: 'clinical-team',
      entries: [{ knowledgeId: 'cas.publish', revision: record.revision }], expectedVersion: 0,
    });
    const bind = s.service.bindKnowledge(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0',
      releaseDigest: 'release-digest-1', idempotencyKey: 'bind:withdraw:1',
    });
    assert.equal(bind.snapshot.total, 1);
    s.service.setRunBindingResolver((runId) => (runId === 'run-withdraw' ? { bindId: bind.bindId, context: ctx() } : undefined));
    const before = s.service.readPinned(ctx(), { runId: 'run-withdraw', pluginId: 'demo', projectId: 'P-1' });
    assert.equal(before.items.length, 1);
    assert.equal(before.evidence.status, 'BOUND');

    s.service.withdrawRelease(dispatcher(), release.releaseId, '安全性问题');
    const after = s.service.readPinned(ctx(), { runId: 'run-withdraw', pluginId: 'demo', projectId: 'P-1' });
    assert.equal(after.items.length, 0, '撤回后不得再取失效正文');
    assert.equal(after.evidence.status, 'DEGRADED');
    assert.ok(after.evidence.excluded.some((entry) => entry.knowledgeId === 'cas.publish' && entry.reason === 'WITHDRAWN'));
  } finally {
    s.close();
  }
});