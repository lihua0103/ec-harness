import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveCatalog, isValidModelId, isValidSelectionId, planRouteSync, summarizeSync } from '../src/model-route-sync.js';

test('完整路由映射成宿主 provider 路由（协议/端点/凭据引用名/模型清单）', () => {
  const plan = planRouteSync({
    provider: 'zai-coding-cn',
    displayName: '智谱直连',
    api: 'anthropic-messages',
    baseURL: 'https://open.bigmodel.cn/api/anthropic',
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
    models: [
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 32768, modalities: ['text'] },
    ],
  });
  assert.equal(plan.routes.length, 1);
  const route = plan.routes[0]!;
  assert.equal(route.provider, 'zai-coding-cn');
  assert.equal(route.api, 'anthropic-messages');
  assert.equal(route.baseURL, 'https://open.bigmodel.cn/api/anthropic');
  assert.equal(route.apiKeyEnv, 'ZAI_CODING_CN_API_KEY');
  assert.deepEqual(route.models, [
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 32768, input: ['text'] },
  ]);
  assert.deepEqual(plan.unmappable, []);
  assert.deepEqual(plan.invalidModels, []);
});

test('缺 provider 键如实报告，不写入', () => {
  const plan = planRouteSync({ provider: '', displayName: '', models: [] });
  assert.equal(plan.routes.length, 0);
  assert.deepEqual(plan.unmappable, ['<缺少 provider 路由键>']);
});

test('缺模型 id 的条目被跳过并报告', () => {
  const plan = planRouteSync({
    provider: 'p',
    displayName: 'P',
    models: [
      { id: 'ok' },
      { id: '' },
      { id: '  ' },
    ],
  });
  assert.equal(plan.routes[0]?.models?.length, 1);
  assert.deepEqual(plan.invalidModels, ['p：缺少模型 id', 'p：缺少模型 id']);
});

test('派生扁平目录：selectionId/provider/model/displayName 齐全', () => {
  const entries = deriveCatalog([
    {
      provider: 'zai-coding-cn',
      models: [
        { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 32768 },
        { id: 'glm-5.2', name: 'GLM-5.2' },
      ],
    },
  ]);
  assert.deepEqual(entries, [
    {
      selectionId: 'model.glm-5.3-flash',
      provider: 'zai-coding-cn',
      model: 'glm-5.3-flash',
      displayName: 'GLM-5.3-Flash',
      enabled: true,
      adapter: 'pi-ai',
      capabilities: { contextWindow: 1000000, maxOutputTokens: 32768, modalities: ['text'] },
    },
    {
      selectionId: 'model.glm-5.2',
      provider: 'zai-coding-cn',
      model: 'glm-5.2',
      displayName: 'GLM-5.2',
      enabled: true,
      adapter: 'pi-ai',
      capabilities: { modalities: ['text'] },
    },
  ]);
});

test('派生目录把 maxTokens 派生为 capabilities.maxOutputTokens', () => {
  const entries = deriveCatalog([
    { provider: 'p', models: [{ id: 'm', maxTokens: 4096 }] },
  ]);
  assert.deepEqual(entries[0]?.capabilities, { maxOutputTokens: 4096, modalities: ['text'] });
});

test('派生目录对重复 model id 去重', () => {
  const entries = deriveCatalog([
    { provider: 'p', models: [{ id: 'm' }, { id: 'm' }] },
    { provider: 'p', models: [{ id: 'm' }] },
  ]);
  assert.equal(entries.length, 1);
});

test('summarizeSync 汇总写入路由与跳过原因', () => {
  const plan = planRouteSync({
    provider: 'p',
    displayName: 'P',
    models: [{ id: 'm' }, { id: '' }],
  });
  const outcome = summarizeSync(plan);
  assert.deepEqual(outcome.providers, ['p']);
  assert.deepEqual(outcome.invalidModels, ['p：缺少模型 id']);
});

test('模型能力只保留宿主认识的模态', () => {
  const plan = planRouteSync({
    provider: 'p',
    displayName: 'P',
    models: [{ id: 'm', modalities: ['text', 'image', 'audio'] }],
  });
  assert.deepEqual(plan.routes[0]?.models?.[0]?.input, ['text', 'image']);
});

// ── selectionId 合法性（含 / 等非法字符拒绝） ───────────────────────────────

test('selectionId 合法形状：首字符字母数字，其余允许 . _ : -，不含 /', () => {
  assert.equal(isValidSelectionId('model.glm-5.3-flash'), true);
  assert.equal(isValidSelectionId('glm-5.3-flash'), true);
  assert.equal(isValidSelectionId('a.b-c_d:e'), true);
  assert.equal(isValidSelectionId('Z'), true);
});

test('selectionId 非法：含 /、空、以分隔符开头、超长', () => {
  assert.equal(isValidSelectionId('zai/coding'), false);
  assert.equal(isValidSelectionId('openai/gpt-4'), false);
  assert.equal(isValidSelectionId(''), false);
  assert.equal(isValidSelectionId('.leading'), false);
  assert.equal(isValidSelectionId('-trailing'), false);
  assert.equal(isValidSelectionId('a'.repeat(161)), false);
});

test('模型 id 含 / 在 planRouteSync 阶段被拒绝并报告，不进入路由写入', () => {
  const plan = planRouteSync({
    provider: 'p',
    displayName: 'P',
    models: [{ id: 'openai/gpt-4' }, { id: 'valid-id' }],
  });
  // 非法 id 被剔除并报告；合法 id 仍保留在路由中（写入阶段由调用方按 invalidModels 拒绝）。
  assert.equal(plan.routes[0]?.models?.length, 1);
  assert.equal(plan.invalidModels.length, 1);
  assert.match(plan.invalidModels[0] ?? '', /openai\/gpt-4/);
});