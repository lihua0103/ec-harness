/** A01-01 r8 返工：显式宿主检索上下文（retrievalContext）真实装配契约——
 *  1) 装配闭包同款：有 bindingPath → 走与 clinicalWorkerKnowledge 相同的权威绑定 reader
 *     （真实 worker facade 正例：BOUND + runId + 绑定-only 账）；绑定缺失 → BOUND{runId:''}
 *     由门禁按 UNVERIFIED 拒绝（此处只证上下文形状）；
 *  2) 无 bindingPath → 生产/非生产两 face 都显式 NOT_APPLICABLE；
 *  3) 未注入闭包 → retrievalContext 缺席（裸面，插件门禁按未知宿主拒绝，绝不代推非 Run）；
 *  4) consume reader 显式 retrievalContext（本绑定 runId；文件被改 → runId 空串 fail-closed）；
 *  5) facade 仍不开放任意 run 账查询（retrievalCalls 隐藏）。
 *  全部用合成桩与临时目录，不读真实项目数据、不建 lib、不跑 PG、不动锁。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkerKnowledgeReader, pluginKnowledgeFacade, productionPluginKnowledge,
} from '../lib/cordis.js';
import { openClinicalConsumer } from '../lib/consume-plugin.js';
import { digest } from '../lib/schema.js';

const context = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
const records = [{ knowledgeId: 'demo.k1', revision: 1, contentDigest: 'a'.repeat(64) }];
const config = {
  knowledgePluginId: 'demo',
  principal: { actorId: 'svc:worker', orgId: 'acme', region: 'eu' },
  baseUrl: 'http://127.0.0.1:1',
  token: 'svc-token',
};
const scopes = [{ pluginId: 'demo', orgId: 'acme', region: 'eu', projectIds: ['P-1'] }];
const accountRow = (runId) => ({
  callId: 'c1', runId, roleId: 'dm',
  hits: [{ knowledgeId: 'demo.k1', revision: 1 }], loaded: [],
  createdAt: '2026-12-25T00:00:00Z',
});

function writeBinding(dir, name, runId) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify({
    runId,
    context,
    bindId: 'bind-1',
    bindDigest: 'b'.repeat(64),
    bindingEpoch: 0,
    snapshotDigest: digest({ context, records }),
    records,
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  }));
  return path;
}

function accessWith(retrievalCalls) {
  return {
    readPinned: async () => { throw new Error('NO_ACCESS'); },
    ...(retrievalCalls !== undefined ? { retrievalCalls } : {}),
  };
}

function stubService(retrievalCalls) {
  return {
    registerContribution: () => () => {},
    registerAgentManifest: () => {},
    registerValidator: () => () => {},
    importSeeds: () => ({}),
    validatorIds: () => [],
    searchPinnedForRun: async () => ({ items: [], total: 0, nextOffset: null }),
    recordFeedback: async () => ({}),
    retrievalCalls,
  };
}

test('真实 worker facade 正例：装配闭包 → BOUND，账经权威绑定 reader 且仅认绑定 id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-ctx-real-'));
  try {
    const path = writeBinding(dir, 'run-real.json', 'run-fixed-1');
    const service = stubService(async (runId) => [accountRow(runId)]);
    // 与 cordis.ts 装配闭包同构：reader 共享、闭包只包 BOUND/NA 两态。
    const workerReader = createWorkerKnowledgeReader(path, service, scopes, {});
    const retrievalContextOf = () => workerReader
      ? { status: 'BOUND', runId: workerReader.runId, retrievalCalls: (runId) => workerReader.retrievalCalls(runId) }
      : { status: 'NOT_APPLICABLE' };
    for (const face of [pluginKnowledgeFacade(service, path, retrievalContextOf),
      productionPluginKnowledge(service, path, retrievalContextOf)]) {
      const declared = face.retrievalContext();
      assert.deepEqual(
        { status: declared.status, runId: declared.runId },
        { status: 'BOUND', runId: 'run-fixed-1' },
      );
      const rows = await declared.retrievalCalls('run-fixed-1');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].runId, 'run-fixed-1');
      await assert.rejects(
        declared.retrievalCalls('run-other'),
        /KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN/,
        '绑定 reader 拒绝非绑定 id',
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('绑定缺失（文件不存在）：装配闭包仍 BOUND 但 runId 为空串（门禁按 UNVERIFIED 拒绝的形状）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-ctx-missing-'));
  try {
    const missing = join(dir, 'no-such-binding.json');
    const service = stubService(async () => []);
    const workerReader = createWorkerKnowledgeReader(missing, service, scopes, {});
    const retrievalContextOf = () => workerReader
      ? { status: 'BOUND', runId: workerReader.runId, retrievalCalls: (runId) => workerReader.retrievalCalls(runId) }
      : { status: 'NOT_APPLICABLE' };
    const declared = pluginKnowledgeFacade(service, missing, retrievalContextOf).retrievalContext();
    assert.deepEqual({ status: declared.status, runId: declared.runId }, { status: 'BOUND', runId: '' });
    const production = productionPluginKnowledge(service, missing, retrievalContextOf).retrievalContext();
    assert.equal(production.runId, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('无 bindingPath：生产/非生产两 face 都显式 NOT_APPLICABLE；未注入闭包则属性缺席（裸面）', () => {
  const service = stubService(async () => []);
  const naClosure = () => ({ status: 'NOT_APPLICABLE' });
  const facade = pluginKnowledgeFacade(service, undefined, naClosure);
  const production = productionPluginKnowledge(service, undefined, naClosure);
  assert.deepEqual(facade.retrievalContext(), { status: 'NOT_APPLICABLE' });
  assert.deepEqual(production.retrievalContext(), { status: 'NOT_APPLICABLE' });
  // 未注入闭包：属性缺席 → 插件门禁按未知宿主拒绝，绝不代推非 Run。
  const bare = pluginKnowledgeFacade(service, undefined);
  assert.equal(bare.retrievalContext, undefined);
  assert.equal(productionPluginKnowledge(service, undefined).retrievalContext, undefined);
});

test('consume reader 显式 retrievalContext：本绑定 runId；文件被改 → runId 空串（fail-closed）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-ctx-consume-'));
  try {
    const path = writeBinding(dir, 'run-c.json', 'run-fixed-2');
    const seen = [];
    const job = openClinicalConsumer(config, path, scopes, undefined,
      accessWith(async (runId) => { seen.push(runId); return [accountRow(runId)]; }));
    const declared = job.reader.retrievalContext();
    assert.deepEqual(
      { status: declared.status, runId: declared.runId },
      { status: 'BOUND', runId: 'run-fixed-2' },
    );
    const rows = await declared.retrievalCalls('run-fixed-2');
    assert.equal(rows.length, 1);
    assert.deepEqual(seen, ['run-fixed-2']);
    await assert.rejects(declared.retrievalCalls('run-other'), /KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN/);
    const mutated = JSON.parse(readFileSync(path, 'utf8'));
    mutated.records = [];
    writeFileSync(path, JSON.stringify(mutated));
    const broken = job.reader.retrievalContext();
    assert.equal(broken.status, 'BOUND');
    assert.equal(broken.runId, '', '绑定失效后 runId 空串，由门禁按 UNVERIFIED 拒绝');
    await assert.rejects(broken.retrievalCalls('run-fixed-2'), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('facade 仍不开放任意 run 账查询：retrievalCalls 属性保持隐藏，受管检索透传不受影响', () => {
  const service = stubService(async () => [{ callId: 'should-not-leak' }]);
  const facade = pluginKnowledgeFacade(service, undefined, () => ({ status: 'NOT_APPLICABLE' }));
  assert.equal(facade.retrievalCalls, undefined, 'facade 必须隐藏任意 id 账查询');
  assert.equal(typeof facade.searchPinnedForRun, 'function', '受管检索透传不受影响');
});
