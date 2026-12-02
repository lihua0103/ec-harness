import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { deriveKeyRef, routeSyncCapability, saveModelRoutes } from '../src/model-route-host.js';

type Mutate = (ns: string, ops: readonly { op: 'set'; path: string[]; value: unknown }[]) => Promise<void>;

interface FakeHost {
  ctx: Context
  mutateCalls: Array<{ ns: string; ops: readonly { op: 'set'; path: string[]; value: unknown }[] }>
  credentialCalls: Array<{ ref: string; value: string }>
  catalogCalls: Array<{ url: string; body: unknown }>
}

/** 构造一个宿主替身：settings.mutate / credentials.set / fetch 控制面。 */
function fakeHost(options: {
  settings?: boolean
  credentials?: boolean
  mutateError?: string
  existingDigest?: string
} = {}): FakeHost {
  const mutateCalls: FakeHost['mutateCalls'] = [];
  const credentialCalls: FakeHost['credentialCalls'] = [];
  const catalogCalls: FakeHost['catalogCalls'] = [];
  const settings = options.settings === false ? undefined : {
    mutate: async (ns: string, ops: FakeHost['mutateCalls'][number]['ops']) => {
      if (options.mutateError) throw new Error(options.mutateError);
      mutateCalls.push({ ns, ops });
    },
  };
  const credentials = options.credentials === false ? undefined : {
    set: async (ref: string, value: string) => { credentialCalls.push({ ref, value }); },
  };
  const ctx = {
    get: (name: string) => {
      if (name === 'settings') return settings;
      if (name === 'credentials') return credentials;
      return undefined;
    },
  } as unknown as Context;
  // 拦截 fetch：GET /api/models 返回现有摘要，PUT /api/models/catalog 记录。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: { method?: string; body?: string }) => {
    const url = String(input);
    if ((init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ catalog: { runtimeBundleDigest: options.existingDigest ?? 'a'.repeat(64) } }), { status: 200 });
    }
    catalogCalls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  void originalFetch;
  return { ctx, mutateCalls, credentialCalls, catalogCalls };
}

const controlUrl = new URL('http://control.internal:8443');

test('无 ctx.settings 时如实报告不可用', () => {
  const capability = routeSyncCapability(fakeHost({ settings: false }).ctx);
  assert.equal(capability.available, false);
  assert.match(capability.reason ?? '', /ctx\.settings/);
});

test('保存完整路由：写凭据 + 写宿主 providers + 派生目录回控制面', async () => {
  const host = fakeHost();
  const result = await saveModelRoutes(host.ctx, {
    draft: {
      provider: 'zai-coding-cn',
      displayName: '智谱直连',
      api: 'anthropic-messages',
      baseURL: 'https://open.bigmodel.cn/api/anthropic',
      models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 32768 }],
    },
    apiKey: 'sk-secret',
    controlUrl,
  });
  // 凭据写入派生引用名
  assert.deepEqual(host.credentialCalls, [{ ref: 'ZAI_CODING_CN_API_KEY', value: 'sk-secret' }]);
  // 宿主路由写入 llm-pi-ai providers
  assert.equal(host.mutateCalls.length, 1);
  assert.equal(host.mutateCalls[0]?.ns, 'llm-pi-ai');
  const op = host.mutateCalls[0]?.ops[0];
  assert.equal(op?.path[0], 'providers');
  assert.equal(op?.path[1], 'zai-coding-cn');
  assert.deepEqual(op?.value, {
    displayName: '智谱直连',
    baseURL: 'https://open.bigmodel.cn/api/anthropic',
    api: 'anthropic-messages',
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
    models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 32768 }],
  });
  // 派生目录回控制面
  assert.equal(host.catalogCalls.length, 1);
  assert.equal(result.catalogEntries, 1);
  assert.deepEqual(result.providers, ['zai-coding-cn']);
});

test('未输入 key 时不写凭据、不覆盖 apiKeyEnv', async () => {
  const host = fakeHost();
  await saveModelRoutes(host.ctx, {
    draft: {
      provider: 'p',
      displayName: 'P',
      api: 'openai-completions',
      baseURL: 'https://x.example/v1',
      models: [{ id: 'm' }],
    },
    controlUrl,
  });
  assert.deepEqual(host.credentialCalls, []);
  const op = host.mutateCalls[0]?.ops[0];
  assert.equal((op?.value as { apiKeyEnv?: string })?.apiKeyEnv, undefined);
});

test('宿主拒绝写入时抛出，不谎报成功', async () => {
  const host = fakeHost({ mutateError: 'Config field "providers.x" is not volatile' });
  await assert.rejects(
    () => saveModelRoutes(host.ctx, {
      draft: { provider: 'p', displayName: 'P', models: [{ id: 'm' }] },
      controlUrl,
    }),
    /not volatile/,
  );
});

test('缺 provider 键时拒绝保存', async () => {
  const host = fakeHost();
  await assert.rejects(
    () => saveModelRoutes(host.ctx, {
      draft: { provider: '', displayName: '', models: [] },
      controlUrl,
    }),
    /缺少 provider 路由键/,
  );
});

test('deriveKeyRef 与官方一致：大写、非字母数字替换为下划线', () => {
  assert.equal(deriveKeyRef('zai-coding-cn'), 'ZAI_CODING_CN_API_KEY');
  assert.equal(deriveKeyRef('open.bigmodel'), 'OPEN_BIGMODEL_API_KEY');
});