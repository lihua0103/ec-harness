import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { deriveKeyRef, hostProviderCatalog, mergeCatalogEntries, routeSyncCapability, saveModelRoutes, syncHostDefaultModel } from '../src/model-route-host.js';

type Mutate = (ns: string, ops: readonly { op: 'set'; path: string[]; value: unknown }[]) => Promise<void>;

interface FakeHost {
  ctx: Context
  mutateCalls: Array<{ ns: string; ops: readonly { op: 'set'; path: string[]; value: unknown }[] }>
  credentialCalls: Array<{ ref: string; value: string }>
  catalogCalls: Array<{ url: string; body: unknown }>
  getCalls: number
  putStatus: number
}

/** 控制面现有目录条目（合并保留用）。 */
interface ExistingEntry {
  selectionId: string
  provider: string
  model: string
  displayName: string
  enabled: boolean
  adapter: string
  capabilities?: { contextWindow?: number; maxOutputTokens?: number; modalities?: string[] }
}

/** 构造一个宿主替身：settings.mutate / credentials.set / fetch 控制面（GET 目录 + PUT 目录）。
 *
 *  `hostProviders` 模拟宿主 `llm-pi-ai` 已注册的 provider（describe() 读到活配置）。
 *  传入时 mutate 只会让 describe() 看到对应写；`dropProviderWrites` 模拟宿主静默丢弃写入。
 */
function fakeHost(options: {
  settings?: boolean
  credentials?: boolean
  mutateError?: string
  existingDigest?: string
  existingEntries?: ExistingEntry[]
  existingDefault?: string | null
  putStatus?: number
  /** undefined = 不提供 describe（跳过校验）；{} = 空注册表。 */
  hostProviders?: Record<string, { models?: Array<{ id: string }>; apiKeyEnv?: string; displayName?: string; baseURL?: string } | Record<string, never>>
  /** 模拟宿主丢弃 llm-pi-ai 写入（不报错但也不注册）。 */
  dropProviderWrites?: boolean
  /** 模拟 GET /api/models 失败状态码（读现有目录失败）。 */
  getStatus?: number
  /** 为 true 时 GET /api/models 返回 { catalog: null }（目录可读但为空）。 */
  emptyCatalog?: boolean
} = {}): FakeHost {
  const mutateCalls: FakeHost['mutateCalls'] = [];
  const credentialCalls: FakeHost['credentialCalls'] = [];
  const catalogCalls: FakeHost['catalogCalls'] = [];
  let getCalls = 0;
  // 活注册表：初始由 hostProviders 播种，mutate 写入 providers 后随之更新。
  const liveProviders: Record<string, unknown> = { ...(options.hostProviders ?? {}) };
  const settings = options.settings === false ? undefined : {
    mutate: async (ns: string, ops: FakeHost['mutateCalls'][number]['ops']) => {
      if (options.mutateError) throw new Error(options.mutateError);
      mutateCalls.push({ ns, ops });
      if (ns === 'llm-pi-ai' && options.dropProviderWrites !== true) {
        for (const op of ops) {
          if (op.op === 'set' && op.path[0] === 'providers' && op.path[1]) {
            liveProviders[op.path[1]] = op.value;
          }
        }
      }
    },
    ...(options.hostProviders === undefined && options.dropProviderWrites === undefined
      ? {}
      : {
        describe: () => [
          { ns: 'llm-pi-ai', value: { providers: { ...liveProviders } } },
        ],
      }),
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
  // 拦截 fetch：GET /api/models 返回现有目录；PUT /api/models/catalog 记录并按 putStatus 回。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: { method?: string; body?: string }) => {
    const url = String(input);
    if ((init?.method ?? 'GET') === 'GET') {
      getCalls += 1;
      if (options.getStatus !== undefined && options.getStatus >= 400) {
        return new Response(JSON.stringify({ error: 'unavailable' }), { status: options.getStatus });
      }
      if (options.emptyCatalog === true) {
        return new Response(JSON.stringify({ catalog: null }), { status: 200 });
      }
      return new Response(JSON.stringify({
        catalog: {
          runtimeBundleDigest: options.existingDigest ?? 'a'.repeat(64),
          defaultSelectionId: options.existingDefault ?? null,
          entries: options.existingEntries ?? [],
        },
      }), { status: 200 });
    }
    catalogCalls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response('{}', { status: options.putStatus ?? 200 });
  }) as typeof fetch;
  void originalFetch;
  return { ctx, mutateCalls, credentialCalls, catalogCalls, get getCalls() { return getCalls; }, putStatus: options.putStatus ?? 200 };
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
  // 派生目录回控制面，并派生 maxOutputTokens
  assert.equal(host.catalogCalls.length, 1);
  assert.equal(result.catalogEntries, 1);
  assert.deepEqual(result.providers, ['zai-coding-cn']);
  const sent = (host.catalogCalls[0]?.body as { catalog: { entries: Array<{ capabilities?: { maxOutputTokens?: number } }> } }).catalog;
  assert.equal(sent.entries[0]?.capabilities?.maxOutputTokens, 32768);
});

test('未输入 key 时不写凭据、不覆盖 apiKeyEnv', async () => {
  const host = fakeHost({ hostProviders: {} }); // describe 可用（W-02 起未提交 key 且读不到现值时拒绝写入）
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
  const host = fakeHost({ mutateError: 'Config field "providers.x" is not volatile', hostProviders: {} });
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

// ── 新增：非法 id 拒绝且零写入 ─────────────────────────────────────────────

test('模型 id 含 / 时拒绝保存且零写入（不写凭据/路由/目录）', async () => {
  const host = fakeHost();
  await assert.rejects(
    () => saveModelRoutes(host.ctx, {
      draft: {
        provider: 'openai',
        displayName: 'OpenAI',
        models: [{ id: 'openai/gpt-4' }],
      },
      apiKey: 'sk-x',
      controlUrl,
    }),
    /模型 id 非法|含非法字符/,
  );
  assert.deepEqual(host.credentialCalls, []);
  assert.deepEqual(host.mutateCalls, []);
  assert.deepEqual(host.catalogCalls, []);
});

// ── 新增：留空 key 保留已有 apiKeyEnv（草稿显式携带 apiKeyEnv） ─────────────

test('留空 key 且草稿带 apiKeyEnv 时保留该引用名', async () => {
  const host = fakeHost();
  await saveModelRoutes(host.ctx, {
    draft: {
      provider: 'zai-coding-cn',
      displayName: '智谱直连',
      apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
      models: [{ id: 'glm-5.3-flash' }],
    },
    controlUrl,
  });
  assert.deepEqual(host.credentialCalls, []);
  const op = host.mutateCalls[0]?.ops[0];
  assert.equal((op?.value as { apiKeyEnv?: string })?.apiKeyEnv, 'ZAI_CODING_CN_API_KEY');
});

// ── 新增：目录合并保留其他 provider 条目与默认项 ───────────────────────────

test('目录 PUT 合并保留其他 provider 条目与仍存在的 defaultSelectionId', async () => {
  const host = fakeHost({
    hostProviders: {},
    existingDefault: 'other-provider.other-model',
    existingEntries: [
      { selectionId: 'other-provider.other-model', provider: 'other-provider', model: 'other-model', displayName: 'Other', enabled: true, adapter: 'pi-ai' },
    ],
  });
  await saveModelRoutes(host.ctx, {
    draft: { provider: 'zai-coding-cn', displayName: '智谱', models: [{ id: 'glm-5.3-flash' }] },
    controlUrl,
  });
  const sent = (host.catalogCalls[0]?.body as {
    catalog: { defaultSelectionId?: string; entries: Array<{ selectionId: string }> };
  }).catalog;
  const ids = sent.entries.map((e) => e.selectionId);
  assert.ok(ids.includes('other-provider.other-model'), '其他 provider 条目应保留');
  assert.ok(ids.includes('model.glm-5.3-flash'), '新 provider 条目应写入');
  assert.equal(sent.defaultSelectionId, 'other-provider.other-model', '默认项仍存在时保留');
});

test('目录 PUT 在默认项已不存在时改选派生条目', async () => {
  const host = fakeHost({
    hostProviders: {},
    existingDefault: 'gone.model',
    existingEntries: [
      { selectionId: 'gone.model', provider: 'gone', model: 'model', displayName: 'Gone', enabled: false, adapter: 'pi-ai' },
    ],
  });
  await saveModelRoutes(host.ctx, {
    draft: { provider: 'p', displayName: 'P', models: [{ id: 'm' }] },
    controlUrl,
  });
  const sent = (host.catalogCalls[0]?.body as { catalog: { defaultSelectionId?: string } }).catalog;
  assert.equal(sent.defaultSelectionId, 'model.m');
});

// ── 新增：控制面鉴权失败在目录阶段暴露，且凭据/路由零写入 ──────────────────

test('控制面鉴权失败时在目录阶段抛出且凭据/路由零写入', async () => {
  const host = fakeHost();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL, init?: { method?: string }) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ catalog: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 'PLATFORM_AUTHORIZATION_DENIED' }), { status: 403 });
  }) as typeof fetch;
  try {
    await assert.rejects(
      () => saveModelRoutes(host.ctx, {
        draft: { provider: 'p', displayName: 'P', models: [{ id: 'm' }] },
        apiKey: 'sk-x',
        controlUrl,
      }),
      /\[控制面目录\].*403|authorization/i,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  // 目录是最后一步：鉴权失败时凭据/路由可能已写，但目录零写入、错误可识别。
  assert.deepEqual(host.catalogCalls, []);
  assert.equal(host.mutateCalls.length, 1);
});

// ── 新增：目录 PUT 被拒给出可识别阶段信息 ──────────────────────────────────

test('目录 PUT 被拒时抛出带阶段信息的错误', async () => {
  const host = fakeHost({ putStatus: 400, hostProviders: {} });
  await assert.rejects(
    () => saveModelRoutes(host.ctx, {
      draft: { provider: 'p', displayName: 'P', models: [{ id: 'm' }] },
      controlUrl,
    }),
    /\[控制面目录\]/,
  );
});

// ── 新增：控制面目录读不到时立即中止（零写入、不发 PUT） ─────────────────────

test('控制面模型目录不可读时立即中止：不写凭据、不改宿主设置、不发 PUT', async () => {
  const host = fakeHost({ getStatus: 503 });
  await assert.rejects(
    () => saveModelRoutes(host.ctx, {
      draft: { provider: 'p', displayName: 'P', models: [{ id: 'm' }] },
      apiKey: 'sk-x',
      setDefault: true,
      controlUrl,
    }),
    /控制面模型目录不可读.*503/,
  );
  assert.equal(host.getCalls, 1, '只读一次目录');
  assert.deepEqual(host.credentialCalls, [], '读目录失败不得写凭据');
  assert.deepEqual(
    host.mutateCalls.filter((c) => c.ns === 'llm-pi-ai' || c.ns === 'agent-default-model'),
    [],
    'llm-pi-ai 与 agent-default-model 均未被 mutate，值与调用前相同',
  );
  assert.deepEqual(host.catalogCalls, [], '读目录失败不得发出目录 PUT');
});

test('控制面目录可读但为空（catalog 为 null）时照常保存并 PUT 派生条目', async () => {
  const host = fakeHost({ emptyCatalog: true, hostProviders: {} });
  const result = await saveModelRoutes(host.ctx, {
    draft: { provider: 'zai-coding-cn', displayName: '智谱', models: [{ id: 'glm-5.3-flash' }] },
    controlUrl,
  });
  assert.equal(host.getCalls, 1);
  assert.equal(host.catalogCalls.length, 1);
  assert.equal(result.catalogEntries, 1);
  const sent = (host.catalogCalls[0]?.body as {
    catalog: { entries: Array<{ selectionId: string }> };
  }).catalog;
  assert.deepEqual(sent.entries.map((e) => e.selectionId), ['model.glm-5.3-flash']);
});

// ── mergeCatalogEntries 纯函数 ────────────────────────────────────────────

test('mergeCatalogEntries 同 selectionId 用派生覆盖、其余保留', () => {
  const merged = mergeCatalogEntries(
    [
      { selectionId: 'p.m', provider: 'p', model: 'm', displayName: '旧', enabled: true, adapter: 'pi-ai' },
      { selectionId: 'q.n', provider: 'q', model: 'n', displayName: 'N', enabled: true, adapter: 'pi-ai' },
    ],
    [{ selectionId: 'p.m', provider: 'p', model: 'm', displayName: '新', enabled: true, adapter: 'pi-ai' }],
    null,
  );
  const byId = new Map(merged.entries.map((e) => [e.selectionId, e]));
  assert.equal(byId.get('p.m')?.displayName, '新');
  assert.equal(byId.get('q.n')?.displayName, 'N');
  assert.equal(merged.defaultSelectionId, 'p.m');
});

// ── 新增：宿主 provider 校验 + 目录条目自愈（「设为默认」不静默回落） ─────────

/** 构造控制面目录 GET 替身：只回目录，不记录 PUT（这些用例不保存路由）。 */
function withCatalog(entries: ExistingEntry[]): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    catalog: { runtimeBundleDigest: 'a'.repeat(64), defaultSelectionId: null, entries },
  }), { status: 200 })) as typeof fetch;
  return () => { globalThis.fetch = originalFetch; };
}

const pollutedEntry: ExistingEntry = {
  // 用户把 provider 手填成显示名（GLM-5.4），而宿主真实路由键是 zai-coding-cn。
  selectionId: 'model.glm-5.4',
  provider: 'GLM-5.4',
  model: 'glm-5.4',
  displayName: 'GLM-5.4',
  enabled: true,
  adapter: 'pi-ai',
};

test('hostProviderCatalog 读 describe() 的 llm-pi-ai providers（含显式模型清单）', () => {
  const host = fakeHost({ hostProviders: { 'zai-coding-cn': { models: [{ id: 'glm-5.4' }] } } });
  const settings = (host.ctx.get('settings') as unknown) as Parameters<typeof hostProviderCatalog>[0];
  const catalog = hostProviderCatalog(settings);
  assert.ok(catalog, 'describe 可用时应读到注册表');
  assert.deepEqual([...catalog.providers.keys()], ['zai-coding-cn']);
  assert.equal(catalog.providers.get('zai-coding-cn')?.modelIds?.has('glm-5.4'), true);
});

test('目录 provider 不在宿主注册表中且无唯一可自愈键时拒绝，并列出已注册 provider（零写入）', async () => {
  const host = fakeHost({
    hostProviders: { 'zai-coding-cn': { models: [{ id: 'glm-5.4' }] }, 'openai': { models: [{ id: 'gpt-4' }] } },
  });
  const restore = withCatalog([pollutedEntry]);
  try {
    const result = await syncHostDefaultModel(host.ctx, { selectionId: 'model.glm-5.4', controlUrl });
    assert.equal(result.synced, false);
    assert.match(result.reason ?? '', /GLM-5\.4/);
    assert.match(result.reason ?? '', /已注册：zai-coding-cn、openai/);
  } finally {
    restore();
  }
  // 绝不写入宿主默认模型。
  assert.deepEqual(host.mutateCalls, []);
});

test('单 provider 且该 provider 承载该模型时，按真实路由键自愈并写入', async () => {
  const host = fakeHost({ hostProviders: { 'zai-coding-cn': { models: [{ id: 'glm-5.4' }] } } });
  const restore = withCatalog([pollutedEntry]);
  let result: Awaited<ReturnType<typeof syncHostDefaultModel>>;
  try {
    result = await syncHostDefaultModel(host.ctx, { selectionId: 'model.glm-5.4', controlUrl });
  } finally {
    restore();
  }
  assert.equal(result.synced, true);
  assert.equal(result.corrected, true);
  assert.equal(result.provider, 'zai-coding-cn');
  assert.equal(result.model, 'glm-5.4');
  assert.match(result.note ?? '', /纠正|zai-coding-cn/);
  assert.equal(host.mutateCalls.length, 1);
  assert.equal(host.mutateCalls[0]?.ns, 'agent-default-model');
  assert.deepEqual(host.mutateCalls[0]?.ops.map((op) => [op.path[0], op.value]), [
    ['provider', 'zai-coding-cn'],
    ['model', 'glm-5.4'],
  ]);
});

test('单 provider 但显式模型清单不含该模型时拒绝自愈（不猜）', async () => {
  const host = fakeHost({ hostProviders: { 'zai-coding-cn': { models: [{ id: 'glm-5.3-flash' }] } } });
  const restore = withCatalog([pollutedEntry]);
  try {
    const result = await syncHostDefaultModel(host.ctx, { selectionId: 'model.glm-5.4', controlUrl });
    assert.equal(result.synced, false);
    assert.match(result.reason ?? '', /glm-5\.4/);
    assert.match(result.reason ?? '', /模型清单不含/);
  } finally {
    restore();
  }
  assert.deepEqual(host.mutateCalls, []);
});

test('单 provider 未声明模型清单时按唯一 provider 自愈（沿用已装目录）', async () => {
  const host = fakeHost({ hostProviders: { 'zai-coding-cn': {} } });
  const restore = withCatalog([pollutedEntry]);
  let result: Awaited<ReturnType<typeof syncHostDefaultModel>>;
  try {
    result = await syncHostDefaultModel(host.ctx, { selectionId: 'model.glm-5.4', controlUrl });
  } finally {
    restore();
  }
  assert.equal(result.synced, true);
  assert.equal(result.provider, 'zai-coding-cn');
  assert.equal(result.corrected, true);
});

test('describe 不可用时不猜、按目录条目原样写入（校验跳过而非拒绝）', async () => {
  const host = fakeHost(); // 无 describe
  const restore = withCatalog([pollutedEntry]);
  try {
    const result = await syncHostDefaultModel(host.ctx, { selectionId: 'model.glm-5.4', controlUrl });
    assert.equal(result.synced, true);
    assert.equal(result.provider, 'GLM-5.4');
    assert.equal(result.corrected, undefined);
  } finally {
    restore();
  }
});

test('保存路由：宿主丢弃写入时写后核对失败并列出已注册 provider（不谎报成功）', async () => {
  const host = fakeHost({
    hostProviders: { 'zai-coding-cn': { models: [{ id: 'glm-5.3-flash' }] } },
    dropProviderWrites: true,
  });
  // 控制面 GET 照常返回；不该走到 PUT 目录。
  const restore = withCatalog([]);
  try {
    await assert.rejects(
      () => saveModelRoutes(host.ctx, {
        draft: { provider: 'new-provider', displayName: 'New', models: [{ id: 'm1' }] },
        controlUrl,
      }),
      /写入后宿主 llm-pi-ai 仍未注册 provider「new-provider」（已注册：zai-coding-cn）/,
    );
  } finally {
    restore();
  }
  assert.deepEqual(host.catalogCalls, [], '宿主未采纳路由时不得把目录写进控制面');
});

test('保存路由：宿主采纳后 provider 出现在注册表中则成功', async () => {
  const host = fakeHost({ hostProviders: {} });
  await saveModelRoutes(host.ctx, {
    draft: { provider: 'new-provider', displayName: 'New', models: [{ id: 'm1' }] },
    controlUrl,
  });
  const settings = (host.ctx.get('settings') as unknown) as Parameters<typeof hostProviderCatalog>[0];
  assert.equal(hostProviderCatalog(settings)?.providers.has('new-provider'), true);
});

test('留空 key 编辑既有 provider 时浅合并保留既有 apiKeyEnv 与未提交字段（W-02）', async () => {
  const host = fakeHost({
    hostProviders: {
      'zai-coding-cn': { apiKeyEnv: 'ZAI_CODING_CN_API_KEY', baseURL: 'https://old.example/v1', models: [{ id: 'glm-5.3-flash' }] },
    },
  });
  await saveModelRoutes(host.ctx, {
    // 草稿不带 apiKeyEnv、不带 baseURL、未提交 key：写入不得抹掉既有 apiKeyEnv/baseURL。
    draft: { provider: 'zai-coding-cn', displayName: '新名', models: [{ id: 'm-new' }] },
    controlUrl,
  });
  assert.deepEqual(host.credentialCalls, []);
  const op = host.mutateCalls[0]?.ops[0];
  assert.equal(op?.path[1], 'zai-coding-cn');
  assert.equal((op?.value as { apiKeyEnv?: string }).apiKeyEnv, 'ZAI_CODING_CN_API_KEY', '既有 apiKeyEnv 不得被留空 key 抹掉');
  assert.equal((op?.value as { baseURL?: string }).baseURL, 'https://old.example/v1', '未提交字段浅合并保留');
  assert.equal((op?.value as { displayName?: string }).displayName, '新名', '本次提交的字段覆盖旧值');
  assert.deepEqual((op?.value as { models?: unknown }).models, [{ id: 'm-new' }]);
});

test('describe 不可用且未提交 key 时拒绝整值替换且零写入（W-02 fail-closed）', async () => {
  const host = fakeHost(); // 无 describe
  await assert.rejects(
    () => saveModelRoutes(host.ctx, {
      draft: { provider: 'p', displayName: 'P', models: [{ id: 'm' }] },
      controlUrl,
    }),
    /无法读取宿主现有 llm-pi-ai providers/,
  );
  assert.deepEqual(host.mutateCalls, [], 'fail-closed 时不得写宿主路由');
  assert.deepEqual(host.credentialCalls, []);
  assert.deepEqual(host.catalogCalls, [], '不得把目录写进控制面');
});