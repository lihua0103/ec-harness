/** 可信投递 service 绑定开关：默认严格拒绝；显式开启且投递文件本地校验通过时，非生产 worker 可按快照投影读取。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/cordis.ts';
import { KnowledgeService } from '../src/service.ts';
import { digest } from '../src/schema.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const pluginId = 'demo';
const orgId = 'acme';
const region = 'eu';
const projectId = 'P-1';
const context = { pluginId, orgId, region, projectId };
const scope = { pluginId, orgId, region, projectIds: [projectId] };
const validator = { actorId: 'exec-1', kind: 'validator', orgId, region };
const runId = 'run-delivered-1';

async function prepareWorkerStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'pk-trust-binding-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const storePath = join(root, 'knowledge.sqlite');
  const source = new KnowledgeService(storePath, { safetyChecker: receiptChecker });
  try {
    const captured = source.capture({ pluginId, orgId, region }, receiptSeed('trust.k1'));
    source.registerValidator(pluginId, {
      id: 'suite-trust', version: '1', knowledgeIds: ['trust.k1'],
      coverage: [{ knowledgeId: 'trust.k1', candidateDigest: captured.contentDigest, claims: ['claim-a'] }],
      cases: [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ],
      execute: async (_record, testCase) => testCase.input,
    });
    const receipt = await source.validate(context, 'trust.k1', captured.revision, 'suite-trust', validator);
    assert.equal(receipt.state, 'ACTIVE');
    return {
      root,
      storePath,
      records: [{ knowledgeId: 'trust.k1', revision: captured.revision, contentDigest: captured.contentDigest }],
    };
  } finally {
    source.close();
  }
}

function deliveredFile(records, over = {}) {
  return {
    runId,
    bindingMode: 'service',
    bindId: 'delivered-bind-1',
    bindDigest: digest('delivered-bind'),
    bindingEpoch: 7,
    context,
    snapshotDigest: digest({ context, records }),
    records,
    expiresAt: '2999-01-01T00:00:00.000Z',
    ...over,
  };
}

function mount(t, root, storePath, bindingPath, extra = {}) {
  const previousHome = process.env.DSH_HOME;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.DSH_HOME = root;
  process.env.NODE_ENV = 'test';
  const provided = new Map();
  const disposers = [];
  apply({
    get: name => provided.get(name), provide: (name, value) => provided.set(name, value),
    tools: { register() {} }, effect: fn => disposers.push(fn()),
  }, { storePath, scopes: [scope], runBindingFile: bindingPath, ...extra });
  t.after(() => {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* 关闭失败不掩盖断言结果 */ }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
  });
  return provided;
}

test('默认关闭：投递的 service 绑定文件仍按严格语义拒绝（worker 与边界检索均不可用）', async (t) => {
  const { root, storePath, records } = await prepareWorkerStore(t);
  const bindingPath = join(root, 'knowledge-binding.json');
  writeFileSync(bindingPath, JSON.stringify(deliveredFile(records)));
  const provided = mount(t, root, storePath, bindingPath);
  const service = provided.get('clinicalKnowledge');
  const worker = provided.get('clinicalWorkerKnowledge');
  assert.ok(worker);
  assert.throws(() => service.searchPinnedForRun(context, runId, {}), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  assert.throws(() => worker.searchPinnedForRun(context, runId, { states: ['ACTIVE'] }), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
});

test('开关开启：本地校验通过的 service 绑定文件按快照投影读取，worker 与边界检索均成功', async (t) => {
  const { root, storePath, records } = await prepareWorkerStore(t);
  const bindingPath = join(root, 'knowledge-binding.json');
  writeFileSync(bindingPath, JSON.stringify(deliveredFile(records)));
  const provided = mount(t, root, storePath, bindingPath, { trustDeliveredServiceBinding: true });
  const service = provided.get('clinicalKnowledge');
  const worker = provided.get('clinicalWorkerKnowledge');
  const read = worker.read(pluginId, []);
  assert.equal(read.length, 1);
  assert.equal(read[0].knowledgeId, 'trust.k1');
  const searched = worker.searchPinnedForRun(context, runId, { states: ['ACTIVE'] });
  assert.equal(searched.items.length, 1);
  assert.equal(searched.items[0].knowledgeId, 'trust.k1');
  const direct = service.searchPinnedForRun(context, runId, {});
  assert.equal(direct.items.length, 1);
});

test('开关开启：过期或摘要不符的投递文件仍失败关闭', async (t) => {
  const expiredCase = await prepareWorkerStore(t);
  const expiredPath = join(expiredCase.root, 'knowledge-binding.json');
  writeFileSync(expiredPath, JSON.stringify(deliveredFile(expiredCase.records, { expiresAt: '2000-01-01T00:00:00.000Z' })));
  const expiredProvided = mount(t, expiredCase.root, expiredCase.storePath, expiredPath, { trustDeliveredServiceBinding: true });
  assert.throws(
    () => expiredProvided.get('clinicalKnowledge').searchPinnedForRun(context, runId, {}),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
  );
  const mismatchCase = await prepareWorkerStore(t);
  const mismatchPath = join(mismatchCase.root, 'knowledge-binding.json');
  writeFileSync(mismatchPath, JSON.stringify(deliveredFile(mismatchCase.records, { snapshotDigest: 'a'.repeat(64) })));
  const mismatchProvided = mount(t, mismatchCase.root, mismatchCase.storePath, mismatchPath, { trustDeliveredServiceBinding: true });
  assert.throws(
    () => mismatchProvided.get('clinicalKnowledge').searchPinnedForRun(context, runId, {}),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
  );
});
