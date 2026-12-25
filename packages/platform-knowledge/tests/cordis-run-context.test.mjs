/** worker 读取器 Run 上下文：ctx.get('clinicalWorkerKnowledge') 暴露绑定 runId 与按 runId 查检索记录。
 *  合成夹具（临时存储、合成绑定文件与假服务），不读真实知识库或临床资料。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerKnowledgeReader } from '../src/cordis.ts';
import { digest } from '../src/schema.ts';

const pluginId = 'demo';
const orgId = 'acme';
const region = 'eu';
const projectId = 'P-1';
const context = { pluginId, orgId, region, projectId };
const scope = { pluginId, orgId, region, projectIds: [projectId] };

const bindingBody = (runId, records = []) => ({
  runId,
  context,
  snapshotDigest: digest({ context, records }),
  records,
  expiresAt: '2999-01-01T00:00:00.000Z',
});

function writeBindingTemp(t, binding) {
  const root = mkdtempSync(join(tmpdir(), 'pk-reader-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const path = join(root, 'knowledge-binding.json');
  writeFileSync(path, JSON.stringify(binding));
  return root;
}

const sampleRow = (runId, over = {}) => ({
  callId: 'call-1',
  runId,
  roleId: 'agent',
  query: 'synthetic query',
  hits: [{ knowledgeId: 'k.synthetic', revision: 1 }],
  loaded: [{ knowledgeId: 'k.synthetic', revision: 1 }],
  filters: '{}',
  snapshotDigest: digest('snapshot'),
  resultDigest: digest('result'),
  at: '2026-12-19T00:00:00.000Z',
  dictionaryVersion: 'dsh.role-dictionary/1',
  retrievalVersion: 'dsh.retrieval/1',
  ...over,
});

test('有绑定文件时 ctx.get("clinicalWorkerKnowledge").runId 等于绑定文件顶层 runId', (t) => {
  const service = { readPinned() { throw new Error('not used'); } };
  const root = writeBindingTemp(t, bindingBody('run-bound-ctx'));
  const reader = createWorkerKnowledgeReader(join(root, 'knowledge-binding.json'), service, [scope]);
  const ctx = { get: (name) => (name === 'clinicalWorkerKnowledge' ? reader : undefined) };
  const provided = ctx.get('clinicalWorkerKnowledge');
  assert.ok(provided, 'ctx 通道应返回绑定 Run 读取器');
  assert.equal(provided.runId, 'run-bound-ctx');
  assert.equal(typeof provided.runId, 'string');
  assert.equal(provided.searchPinnedForRun, reader.searchPinnedForRun);
});

test('读取器 retrievalCalls 读取自身绑定的 runId 并返回检索记录', async (t) => {
  const seen = [];
  const row = sampleRow('run-bound');
  const service = {
    readPinned() { throw new Error('not used'); },
    retrievalCalls(runId) { seen.push(runId); return [row]; },
  };
  const root = writeBindingTemp(t, bindingBody('run-bound'));
  const reader = createWorkerKnowledgeReader(join(root, 'knowledge-binding.json'), service, [scope]);
  const result = await reader.retrievalCalls('run-bound');
  assert.deepEqual(seen, ['run-bound']);
  assert.deepEqual(result, [{
    callId: row.callId,
    runId: row.runId,
    roleId: row.roleId,
    query: row.query,
    hits: row.hits,
    loaded: row.loaded,
    createdAt: row.at,
  }]);
});

test('传入与绑定不同的 runId 时抛 KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN 且不访问服务', async (t) => {
  const seen = [];
  const service = {
    readPinned() { throw new Error('not used'); },
    retrievalCalls(runId) { seen.push(runId); return [sampleRow(runId)]; },
  };
  const root = writeBindingTemp(t, bindingBody('run-bound'));
  const reader = createWorkerKnowledgeReader(join(root, 'knowledge-binding.json'), service, [scope]);
  await assert.rejects(
    () => reader.retrievalCalls('run-other'),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN');
      return true;
    },
  );
  assert.deepEqual(seen, []);
  const noBinding = createWorkerKnowledgeReader(join(root, 'missing.json'), service, [scope]);
  await assert.rejects(
    () => noBinding.retrievalCalls('run-any'),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN');
      return true;
    },
  );
});

test('服务缺少 retrievalCalls 方法时读取器拒绝并抛 KNOWLEDGE_ 前缀错误', async (t) => {
  const service = { readPinned() { throw new Error('not used'); } };
  const root = writeBindingTemp(t, bindingBody('run-bound'));
  const reader = createWorkerKnowledgeReader(join(root, 'knowledge-binding.json'), service, [scope]);
  await assert.rejects(() => reader.retrievalCalls('run-bound'), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^KNOWLEDGE_/);
    return true;
  });
});

test('服务 retrievalCalls 抛错时读取器以 KNOWLEDGE_ 前缀错误失败且不泄露服务文本', async (t) => {
  const service = {
    readPinned() { throw new Error('not used'); },
    retrievalCalls() { throw new Error('private backend detail'); },
  };
  const root = writeBindingTemp(t, bindingBody('run-bound'));
  const reader = createWorkerKnowledgeReader(join(root, 'knowledge-binding.json'), service, [scope]);
  await assert.rejects(() => reader.retrievalCalls('run-bound'), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^KNOWLEDGE_/);
    assert.doesNotMatch(error.message, /private backend detail/);
    return true;
  });
});

test('绑定文件 runId 为空字符串或文件缺失时 reader.runId 为空字符串', (t) => {
  const service = { readPinned() { throw new Error('not used'); } };
  const root = writeBindingTemp(t, bindingBody(''));
  assert.equal(createWorkerKnowledgeReader(join(root, 'knowledge-binding.json'), service, [scope]).runId, '');
  assert.equal(createWorkerKnowledgeReader(join(root, 'missing.json'), service, [scope]).runId, '');
});

test('读取器 learningCaseOpen 按绑定上下文调用服务新开个案，并拒绝越界上下文', async (t) => {
  const seen = [];
  const service = {
    readPinned() { throw new Error('not used'); },
    learningCaseOpen(context, input) {
      seen.push({ context, input });
      return { case: { caseId: 'case-1', status: 'PENDING' }, duplicate: false };
    },
  };
  const root = writeBindingTemp(t, bindingBody('run-bound'));
  const reader = createWorkerKnowledgeReader(join(root, 'knowledge-binding.json'), service, [scope]);
  const input = {
    sourceEvent: {
      eventId: 'learning-fresh:run-bound:1', contributor: 'dm-dvp', projectionVersion: 'l01-case/1',
      kind: 'run.succeeded', runId: 'run-bound',
    },
    hypothesisKey: 'PENDING_ANALYSIS',
  };
  const opened = await reader.learningCaseOpen({ pluginId, projectId }, input);
  assert.equal(opened.case.caseId, 'case-1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].context.pluginId, pluginId);
  assert.equal(seen[0].context.projectId, projectId);
  assert.equal(seen[0].input.hypothesisKey, 'PENDING_ANALYSIS');
  await assert.rejects(
    () => reader.learningCaseOpen({ pluginId, projectId: 'P-other' }, input),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
  );
});
