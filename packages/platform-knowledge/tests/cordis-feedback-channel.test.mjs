/** Phase 0 反馈账生产写入通道接线（PG-free 形状测试，全部合成数据，不建存储/不起服务）：
 *  - productionPluginKnowledge / 插件 facade（Proxy）透传 recordFeedback：租户/项目由 Run 绑定
 *    盖章，主体固定 service 种类、actorId 取绑定校验后的插件身份（调用方自报 actorId/kind 不采信）；
 *  - worker reader recordFeedback：绑定文件缺失/变更/插件越权一律失败关闭；
 *  - 固定消费（consume）reader recordFeedback：只接受绑定插件与绑定 Run，访问实现缺席显式报
 *    KNOWLEDGE_FEEDBACK_CHANNEL_UNAVAILABLE（与 dm-dvp feedback-writer 鸭子通道同形）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerKnowledgeReader, productionPluginKnowledge } from '../src/cordis.ts';
import { openClinicalConsumer } from '../src/consume-plugin.ts';
import { digest } from '../src/schema.ts';

const pluginId = 'demo';
const orgId = 'acme';
const region = 'eu';
const projectId = 'P-1';
const runId = 'run-feedback-1';
const context = { pluginId, orgId, region, projectId };
const scope = { pluginId, orgId, region, projectIds: [projectId] };
const input = { knowledgeId: 'fb.k1', revision: 1, kind: 'RETRIEVED', runId };

const stubService = (capture) => ({
  registerContribution: () => () => {},
  registerAgentManifest: () => () => {},
  registerValidator: () => () => {},
  importSeeds: () => ({}),
  validatorIds: () => [],
  searchPinnedForRun: () => { throw new Error('NOT_USED'); },
  recordFeedback: (stampedContext, principal, feedbackInput) => {
    capture.push({ context: stampedContext, principal, input: feedbackInput });
    return { feedbackId: 'fb-1', duplicate: false };
  },
});

const bindingFile = (records, over = {}) => ({
  runId,
  context,
  snapshotDigest: digest({ context, records }),
  records,
  expiresAt: '2999-01-01T00:00:00.000Z',
  ...over,
});

const withRoot = (t, files = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-feedback-channel-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), JSON.stringify(body));
  return root;
};

test('生产插件面透传 recordFeedback：无绑定文件时原样委托，主体盖为 service/插件身份', (t) => {
  const capture = [];
  const face = productionPluginKnowledge(stubService(capture));
  const outcome = face.recordFeedback(
    { pluginId, projectId }, { actorId: 'spoofed-actor', kind: 'operator' }, input,
  );
  assert.equal(outcome.duplicate, false);
  assert.equal(capture.length, 1);
  assert.deepEqual(capture[0].context, { pluginId, projectId });
  assert.deepEqual(capture[0].principal, { actorId: `plugin:${pluginId}`, kind: 'service' });
  assert.equal(capture[0].input, input);
});

test('生产插件面 recordFeedback 按 Run 绑定盖章租户；插件越权插件名/租户一律拒绝', (t) => {
  const capture = [];
  const root = withRoot(t, { 'knowledge-binding.json': bindingFile([]) });
  const bindingPath = join(root, 'knowledge-binding.json');
  const face = productionPluginKnowledge(stubService(capture), bindingPath);
  face.recordFeedback({ pluginId, projectId }, { actorId: 'x' }, input);
  assert.equal(capture[0].context.orgId, orgId);
  assert.equal(capture[0].context.region, region);
  assert.deepEqual(capture[0].principal, { actorId: `plugin:${pluginId}`, kind: 'service' });
  assert.throws(
    () => face.recordFeedback({ pluginId: 'other', projectId }, { actorId: 'x' }, input),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => face.recordFeedback({ pluginId, projectId, orgId: 'rogue', region: 'us' }, { actorId: 'x' }, input),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.equal(capture.length, 1, '越权调用不得落账');
});

test('worker reader recordFeedback：绑定盖章落服务账；文件变更/缺绑定/越权失败关闭', (t) => {
  const capture = [];
  const root = withRoot(t, { 'knowledge-binding.json': bindingFile([]) });
  const bindingPath = join(root, 'knowledge-binding.json');
  const worker = createWorkerKnowledgeReader(bindingPath, stubService(capture), [scope]);
  worker.recordFeedback({ pluginId, projectId }, { actorId: 'x', kind: 'service' }, input);
  assert.equal(capture[0].context.orgId, orgId);
  assert.equal(capture[0].context.region, region);
  assert.deepEqual(capture[0].principal, { actorId: `plugin:${pluginId}`, kind: 'service' });
  assert.throws(
    () => worker.recordFeedback({ pluginId: 'other', projectId }, { actorId: 'x' }, input),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // 绑定文件在 worker 生命周期内被改写 → 失败关闭。
  writeFileSync(bindingPath, JSON.stringify(bindingFile([{ knowledgeId: 'fb.k9', revision: 1, contentDigest: 'x' }])));
  assert.throws(
    () => worker.recordFeedback({ pluginId, projectId }, { actorId: 'x' }, input),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
  );
  // 缺绑定文件：worker 创建后通道一律不可用。
  const missing = createWorkerKnowledgeReader(join(root, 'absent.json'), stubService(capture), [scope]);
  assert.throws(
    () => missing.recordFeedback({ pluginId, projectId }, { actorId: 'x' }, input),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
  );
  assert.equal(capture.length, 1, '失败关闭路径不得落账');
});

test('消费面 reader recordFeedback：只接受绑定插件与绑定 Run；访问实现缺席显式报通道不可用', async (t) => {
  const root = withRoot(t, {
    'knowledge-binding.json': bindingFile(
      [{ knowledgeId: 'fb.k1', revision: 1, contentDigest: digest({ k: 1 }) }],
      { bindingMode: 'service', bindId: 'fb-bind-1', bindDigest: digest('fb-bind'), bindingEpoch: 1 },
    ),
  });
  const config = {
    baseUrl: 'http://127.0.0.1:1', token: 'consume-token', knowledgePluginId: pluginId,
    principal: { actorId: `plugin:${pluginId}`, orgId, region },
  };
  const posted = [];
  const access = {
    readPinned: async () => { throw new Error('NOT_USED'); },
    recordFeedback: (principal, feedbackInput) => {
      posted.push({ principal, input: feedbackInput });
      return Promise.resolve({ feedbackId: 'fb-http-1', duplicate: false });
    },
  };
  const consumer = openClinicalConsumer(config, join(root, 'knowledge-binding.json'), [scope], undefined, access);
  const outcome = await consumer.reader.recordFeedback(
    { pluginId }, { actorId: `plugin:${pluginId}`, kind: 'service' },
    { knowledgeId: 'fb.k1', revision: 1, kind: 'RETRIEVED', runId },
  );
  assert.equal(outcome.duplicate, false);
  assert.deepEqual(posted[0].input, { knowledgeId: 'fb.k1', revision: 1, kind: 'RETRIEVED', runId });
  await assert.rejects(
    async () => await consumer.reader.recordFeedback(
      { pluginId: 'other' }, { actorId: 'x', kind: 'service' },
      { knowledgeId: 'fb.k1', revision: 1, kind: 'RETRIEVED', runId },
    ),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  await assert.rejects(
    async () => await consumer.reader.recordFeedback(
      { pluginId }, { actorId: 'x', kind: 'service' },
      { knowledgeId: 'fb.k1', revision: 1, kind: 'RETRIEVED', runId: 'run-other' },
    ),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
  );
  const bare = openClinicalConsumer(config, join(root, 'knowledge-binding.json'), [scope], undefined, {
    readPinned: async () => { throw new Error('NOT_USED'); },
  });
  await assert.rejects(
    async () => await bare.reader.recordFeedback(
      { pluginId }, { actorId: 'x', kind: 'service' },
      { knowledgeId: 'fb.k1', revision: 1, kind: 'RETRIEVED', runId },
    ),
    /KNOWLEDGE_FEEDBACK_CHANNEL_UNAVAILABLE/,
  );
  assert.equal(posted.length, 1, '失败关闭路径不得外发');
});
