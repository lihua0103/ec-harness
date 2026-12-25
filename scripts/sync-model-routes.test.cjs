// 模型路由同步：渲染、部署合并、运行期合并与 CLI 行为的合成夹具测试。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { createSource, loadSource, validateKnowledgeModelChannel } = require('./lib/model-route-sync/source.cjs');
const { workerPatch, webPatch } = require('./lib/model-route-sync/render.cjs');
const { mergeDeployment } = require('./lib/model-route-sync/deployment.cjs');
const { LivePatchParseError, mergeWebPatch } = require('./lib/model-route-sync/merge.cjs');

const SCRIPT = join(__dirname, 'sync-model-routes.cjs');

const ROUTES = {
  providers: {
    'placeholder-provider': {
      api: 'openai-completions',
      baseURL: 'https://placeholder.invalid/v1',
      apiKeyEnv: 'PLACEHOLDER_API_KEY',
      models: [
        {
          id: 'placeholder/model-one',
          name: 'Placeholder Model One',
          contextWindow: 4096,
          maxTokens: 512,
          input: ['text'],
          reasoningEfforts: ['low', 'high'],
          defaultEffort: 'low',
        },
      ],
    },
  },
  default: { provider: 'placeholder-provider', model: 'placeholder/model-one', reasoningEffort: 'high' },
  catalog: { catalogId: 'placeholder-catalog', adapter: 'placeholder-adapter', adapterVersion: '0.0.1' },
};

const EXTRA_PROVIDER_LINES = [
  '      extra-provider:',
  '        api: openai-completions',
  '        baseURL: "https://extra.invalid/v1"',
  '        apiKeyEnv: EXTRA_API_KEY',
  '        models:',
  '          - id: extra/model-x',
  '            name: "Extra Model X"',
  '            contextWindow: 2048',
  '            maxTokens: 256',
  '            input: [text]',
];

const PLACEHOLDER_PROVIDER_LINES = [
  '      placeholder-provider:',
  '        api: openai-completions',
  '        baseURL: "https://placeholder.invalid/v1"',
  '        apiKeyEnv: PLACEHOLDER_API_KEY',
  '        models:',
  '          - id: placeholder/model-one',
  '            name: "Placeholder Model One"',
  '            contextWindow: 4096',
  '            maxTokens: 512',
  '            input: [text]',
];

function liveTextWith({ providersLines, defaultProvider, defaultModel, defaultReasoningEffort, tail = [] }) {
  const lines = ['- id: llm-pi-ai', '  config:', '    providers:', ...providersLines];
  if (defaultProvider !== undefined) {
    lines.push(
      '- id: agent-default-model',
      '  config:',
      `    provider: ${defaultProvider}`,
      `    model: ${defaultModel}`,
    );
    if (defaultReasoningEffort !== undefined) lines.push(`    reasoningEffort: ${defaultReasoningEffort}`);
  }
  lines.push(...tail);
  return lines.join('\n');
}

function makeTempRoot(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'model-route-sync-'));
  const runtime = join(root, '.runtime');
  mkdirSync(join(runtime, 'platform-live'), { recursive: true });
  mkdirSync(join(runtime, 'nw-platform-web', 'profiles', 'web'), { recursive: true });
  writeFileSync(join(runtime, 'model-routes.json'), JSON.stringify(overrides.routes ?? ROUTES, null, 2));
  writeFileSync(
    join(runtime, 'platform-live', 'deployment.json'),
    JSON.stringify(
      overrides.deployment ?? { catalog: { catalogId: 'existing-catalog', entries: [] }, config: {} },
      null,
      2,
    ),
  );
  if (overrides.liveText !== undefined) {
    writeFileSync(join(runtime, 'nw-platform-web', 'profiles', 'web', 'cordis.patch.yml'), overrides.liveText);
  }
  return root;
}

function runCli(root, extraArgs = []) {
  return spawnSync(process.execPath, [SCRIPT, '--root', root, ...extraArgs], { encoding: 'utf8' });
}

test('知识 http 配置包含 reviewSecurity.configFile', () => {
  const routes = {
    ...ROUTES,
    knowledge: {
      enforceReleasePolicy: false,
      http: {
        host: '127.0.0.1', port: 3098, token: 'env:UNIT_TOKEN',
        reviewSecurity: { configFile: 'D:/runtime/review-server.json' },
      },
      cataloguePath: 'D:/runtime/catalogue.json',
    },
  };
  const text = webPatch(createSource(routes));
  assert.ok(text.includes(['      reviewSecurity:', '        configFile: "D:/runtime/review-server.json"'].join(String.fromCharCode(10))));
});

test('渲染结果包含源里的供应商名、模型 id 和默认模型', () => {
  const source = createSource(ROUTES);
  for (const text of [workerPatch(source), webPatch(source)]) {
    assert.ok(text.includes('placeholder-provider'), '缺少供应商名');
    assert.ok(text.includes('placeholder/model-one'), '缺少模型 id');
    assert.ok(text.includes(`provider: ${ROUTES.default.provider}`), '缺少默认 provider');
    assert.ok(text.includes(`model: ${ROUTES.default.model}`), '缺少默认 model');
    assert.ok(text.includes(`reasoningEffort: ${ROUTES.default.reasoningEffort}`), '缺少默认 reasoningEffort');
  }
});

test('部署合并保留源里没有的现有目录条目，默认采用源默认模型', () => {
  const source = createSource(ROUTES);
  const deployment = {
    catalog: {
      catalogId: 'existing-catalog',
      defaultSelectionId: 'model.legacy-model',
      entries: [{ selectionId: 'model.legacy-model', provider: 'legacy', model: 'legacy-model' }],
    },
    config: {},
  };
  const entries = mergeDeployment(source, deployment);
  assert.ok(entries.some((e) => e.selectionId === 'model.legacy-model'), '现有条目应保留');
  assert.ok(entries.some((e) => e.selectionId === 'model.placeholder-model-one'), '源模型应补入');
  assert.equal(deployment.catalog.defaultSelectionId, 'model.placeholder-model-one');
  assert.equal(deployment.catalog.catalogId, ROUTES.catalog.catalogId);
});

test('运行期合并：源外供应商及其模型保留，live 其它内容不带入', () => {
  const source = createSource(ROUTES);
  const renderedText = webPatch(source);
  const liveText = liveTextWith({
    providersLines: [...PLACEHOLDER_PROVIDER_LINES, ...EXTRA_PROVIDER_LINES],
    defaultProvider: 'placeholder-provider',
    defaultModel: 'placeholder/model-one',
    defaultReasoningEffort: 'high',
    tail: ['- id: ui-settings-general', '  config:', '    liveOnly: true'],
  });
  const result = mergeWebPatch({
    renderedText,
    liveText,
    source,
    lastSourceDefault: { provider: ROUTES.default.provider, model: ROUTES.default.model },
  });
  assert.ok(result.text.includes('extra-provider:'));
  assert.ok(result.text.includes('extra/model-x'));
  assert.ok(result.text.includes('Extra Model X'));
  assert.deepEqual(result.kept, { providers: ['extra-provider'], models: ['extra/model-x'] });
  assert.equal(result.defaultSource, 'source');
  assert.deepEqual(result.default, ROUTES.default);
  assert.ok(!result.text.includes('liveOnly'), 'live 的其它内容不应带入');
});

test('运行期合并：源内供应商下界面新增模型保留，同 id 以源为准', () => {
  const source = createSource(ROUTES);
  const renderedText = webPatch(source);
  const liveText = liveTextWith({
    providersLines: [
      '      placeholder-provider:',
      '        api: openai-completions',
      '        baseURL: "https://placeholder.invalid/v1"',
      '        apiKeyEnv: PLACEHOLDER_API_KEY',
      '        models:',
      '          - id: placeholder/model-one',
      '            name: "Hijacked Name"',
      '            contextWindow: 1',
      '            maxTokens: 1',
      '            input: [text]',
      '          - id: placeholder/model-two',
      '            name: "Placeholder Model Two"',
      '            contextWindow: 8192',
      '            maxTokens: 1024',
      '            input: [text]',
    ],
    defaultProvider: 'placeholder-provider',
    defaultModel: 'placeholder/model-one',
    defaultReasoningEffort: 'high',
  });
  const result = mergeWebPatch({
    renderedText,
    liveText,
    source,
    lastSourceDefault: { provider: ROUTES.default.provider, model: ROUTES.default.model },
  });
  assert.deepEqual(result.kept.providers, []);
  assert.deepEqual(result.kept.models, ['placeholder/model-two']);
  assert.ok(result.text.includes('placeholder/model-two'));
  assert.ok(result.text.includes('Placeholder Model Two'));
  assert.ok(result.text.includes('Placeholder Model One'));
  assert.ok(!result.text.includes('Hijacked Name'), '同 id 应以源定义为准');
  assert.ok(result.text.includes('contextWindow: 4096'));
});

test('运行期合并：界面改过默认且目标存在时保留 live 默认', () => {
  const source = createSource(ROUTES);
  const renderedText = webPatch(source);
  const providersLines = [...PLACEHOLDER_PROVIDER_LINES, ...EXTRA_PROVIDER_LINES];
  const lastSourceDefault = { provider: ROUTES.default.provider, model: ROUTES.default.model };
  const liveText = liveTextWith({
    providersLines,
    defaultProvider: 'extra-provider',
    defaultModel: 'extra/model-x',
    defaultReasoningEffort: 'medium',
  });
  const result = mergeWebPatch({ renderedText, liveText, source, lastSourceDefault });
  assert.equal(result.defaultSource, 'runtime');
  assert.deepEqual(result.default, { provider: 'extra-provider', model: 'extra/model-x', reasoningEffort: 'medium' });
  assert.ok(result.text.includes('provider: extra-provider'));
  assert.ok(result.text.includes('model: extra/model-x'));
  assert.ok(result.text.includes('reasoningEffort: medium'));

  const withoutEffort = liveTextWith({
    providersLines,
    defaultProvider: 'extra-provider',
    defaultModel: 'extra/model-x',
  });
  const fallback = mergeWebPatch({ renderedText, liveText: withoutEffort, source, lastSourceDefault });
  assert.equal(fallback.default.reasoningEffort, ROUTES.default.reasoningEffort, '缺省 reasoningEffort 用源默认');
});

test('运行期合并：live 默认等于 lastSourceDefault 时跟随源默认', () => {
  const source = createSource(ROUTES);
  const renderedText = webPatch(source);
  const liveText = liveTextWith({
    providersLines: [...PLACEHOLDER_PROVIDER_LINES, ...EXTRA_PROVIDER_LINES],
    defaultProvider: 'extra-provider',
    defaultModel: 'extra/model-x',
    defaultReasoningEffort: 'medium',
  });
  const result = mergeWebPatch({
    renderedText,
    liveText,
    source,
    lastSourceDefault: { provider: 'extra-provider', model: 'extra/model-x' },
  });
  assert.equal(result.defaultSource, 'source');
  assert.deepEqual(result.default, ROUTES.default);
  assert.deepEqual(result.kept, { providers: ['extra-provider'], models: ['extra/model-x'] });
  assert.ok(result.text.includes('provider: placeholder-provider'));
  assert.ok(result.text.includes('model: placeholder/model-one'));
});

test('运行期合并：live 默认指向不存在的供应商或模型时回落源默认', () => {
  const source = createSource(ROUTES);
  const renderedText = webPatch(source);
  const lastSourceDefault = { provider: ROUTES.default.provider, model: ROUTES.default.model };

  const missingProvider = mergeWebPatch({
    renderedText,
    liveText: liveTextWith({
      providersLines: PLACEHOLDER_PROVIDER_LINES,
      defaultProvider: 'ghost-provider',
      defaultModel: 'ghost-model',
      defaultReasoningEffort: 'low',
    }),
    source,
    lastSourceDefault,
  });
  assert.equal(missingProvider.defaultSource, 'source');
  assert.deepEqual(missingProvider.default, ROUTES.default);

  const missingModel = mergeWebPatch({
    renderedText,
    liveText: liveTextWith({
      providersLines: PLACEHOLDER_PROVIDER_LINES,
      defaultProvider: 'placeholder-provider',
      defaultModel: 'placeholder/missing',
      defaultReasoningEffort: 'low',
    }),
    source,
    lastSourceDefault,
  });
  assert.equal(missingModel.defaultSource, 'source');
  assert.deepEqual(missingModel.default, ROUTES.default);
});

test('运行期合并：无保留项且默认取源时返回 renderedText 原字符串', () => {
  const source = createSource(ROUTES);
  const renderedText = webPatch(source);
  const result = mergeWebPatch({
    renderedText,
    liveText: renderedText,
    source,
    lastSourceDefault: { provider: ROUTES.default.provider, model: ROUTES.default.model },
  });
  assert.equal(result.text, renderedText);
  assert.deepEqual(result.kept, { providers: [], models: [] });
  assert.equal(result.defaultSource, 'source');
});

test('运行期合并：live 解析失败抛 LivePatchParseError', () => {
  const source = createSource(ROUTES);
  const renderedText = webPatch(source);
  assert.throws(
    () => mergeWebPatch({ renderedText, liveText: '[unclosed', source, lastSourceDefault: undefined }),
    (error) => error instanceof LivePatchParseError,
  );
});

test('CLI 在临时目录生成三个产物且重复运行内容不变', () => {
  const root = makeTempRoot();
  try {
    const runtime = join(root, '.runtime');
    const files = [
      join(runtime, 'platform-live', 'model-route.patch.yml'),
      join(runtime, 'nw-platform-web', 'profiles', 'web', 'cordis.patch.yml'),
      join(runtime, 'platform-live', 'deployment.json'),
    ];
    const first = runCli(root);
    assert.equal(first.status, 0, first.stderr);
    const afterFirst = files.map((file) => readFileSync(file, 'utf8'));
    const second = runCli(root);
    assert.equal(second.status, 0, second.stderr);
    for (let i = 0; i < files.length; i++) {
      assert.equal(readFileSync(files[i], 'utf8'), afterFirst[i], `${files[i]} 第二次运行不应变化`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 层：live 解析失败时保留 cordis、写另两个产物、退出码 2 且不写状态', () => {
  const root = makeTempRoot({ liveText: '[unclosed' });
  try {
    const runtime = join(root, '.runtime');
    const webFile = join(runtime, 'nw-platform-web', 'profiles', 'web', 'cordis.patch.yml');
    const workerFile = join(runtime, 'platform-live', 'model-route.patch.yml');
    const deploymentFile = join(runtime, 'platform-live', 'deployment.json');
    const stateFile = join(runtime, 'model-routes.sync-state.json');
    const badBefore = readFileSync(webFile, 'utf8');
    const run = runCli(root);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stdout, /web 补丁未写入：.*，已保留现有文件/);
    assert.equal(readFileSync(webFile, 'utf8'), badBefore);
    assert.equal(readFileSync(workerFile, 'utf8'), workerPatch(createSource(ROUTES)));
    const deployment = JSON.parse(readFileSync(deploymentFile, 'utf8'));
    assert.equal(deployment.catalog.defaultSelectionId, 'model.placeholder-model-one');
    assert.equal(existsSync(stateFile), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 层：成功后写入状态文件，--dry 不写', () => {
  const root = makeTempRoot();
  try {
    const runtime = join(root, '.runtime');
    const stateFile = join(runtime, 'model-routes.sync-state.json');
    const webFile = join(runtime, 'nw-platform-web', 'profiles', 'web', 'cordis.patch.yml');

    const dry = runCli(root, ['--dry']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(existsSync(stateFile), false);
    assert.equal(existsSync(webFile), false);

    const run = runCli(root);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(stateFile), true);
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.deepEqual(state.lastSourceDefault, {
      provider: ROUTES.default.provider,
      model: ROUTES.default.model,
    });
    assert.ok(typeof state.syncedAt === 'string' && !Number.isNaN(Date.parse(state.syncedAt)));
    assert.ok(run.stdout.includes('保留运行期新增: providers=[], models=[]'));
    assert.ok(run.stdout.includes('默认模型来源: 单一源'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- S-03 / S-04：deployment 合并的知识库路径派生与凭据不落盘 ---

const KNOWLEDGE_DEPLOYMENT = () => ({ catalog: { catalogId: 'existing-catalog', entries: [] }, config: {} });

test('S-03/S-04：storePath 按源声明派生，token 以 env 引用落盘', () => {
  const source = createSource({
    ...ROUTES,
    knowledge: {
      storePath: 'C:/tmp/knowledge.sqlite',
      enforceReleasePolicy: true,
      http: { host: '127.0.0.1', port: 3098, token: 'env:DSH_KNOWLEDGE_HTTP_TOKEN' },
      cataloguePath: 'C:/tmp/catalogue.json',
    },
  });
  const deployment = KNOWLEDGE_DEPLOYMENT();
  const entries = mergeDeployment(source, deployment, 'C:/somewhere');
  assert.equal(deployment.config.knowledgeStorePath, 'C:/tmp/knowledge.sqlite', '应优先用源声明的 storePath');
  assert.equal(deployment.config.knowledgeCaptureServiceUrl, 'http://127.0.0.1:3098');
  assert.equal(deployment.config.knowledgeServiceToken, 'env:DSH_KNOWLEDGE_HTTP_TOKEN', '凭据只以 env 引用落盘');
  assert.equal(entries.length > 0, true);
});

test('S-03：源缺 storePath 时回退 --root 派生；无 root 拒绝合并', () => {
  const routes = {
    ...ROUTES,
    knowledge: {
      enforceReleasePolicy: false,
      http: { host: '127.0.0.1', port: 3098, token: 'env:DSH_KNOWLEDGE_HTTP_TOKEN' },
      cataloguePath: 'C:/tmp/catalogue.json',
    },
  };
  const deployment = KNOWLEDGE_DEPLOYMENT();
  mergeDeployment(createSource(routes), deployment, 'C:/root');
  assert.equal(
    deployment.config.knowledgeStorePath,
    join('C:/root', '.runtime', 'nw-platform-web', 'platform', 'knowledge.sqlite'),
    '回退值必须随 --root 派生',
  );
  assert.throws(
    () => mergeDeployment(createSource(routes), KNOWLEDGE_DEPLOYMENT()),
    /storePath/,
    '无 storePath 也无 root 时必须拒绝合并',
  );
});

test('S-04：明文 token 拒绝写入 deployment.json', () => {
  const routes = {
    ...ROUTES,
    knowledge: {
      storePath: 'C:/tmp/knowledge.sqlite',
      enforceReleasePolicy: true,
      http: {
        host: '127.0.0.1', port: 3098, token: 'plain-secret',
        serviceCredentials: [{ token: 'route-secret', principal: { actorId: 'a', kind: 'service' } }],
      },
      cataloguePath: 'C:/tmp/catalogue.json',
    },
  };
  const deployment = KNOWLEDGE_DEPLOYMENT();
  assert.throws(
    () => mergeDeployment(createSource(routes), deployment, 'C:/root'),
    /env:<变量名>/,
    '明文 token 必须被拒绝',
  );
  assert.equal(deployment.config.knowledgeServiceToken, undefined, '拒绝后不得写入任何 token 值');
});

// --- S-15：webPatch 对 enforceReleasePolicy 的布尔强校验 ---

test('S-15：enforceReleasePolicy 缺失/非布尔时 webPatch 拒绝渲染，布尔时原样输出', () => {
  const base = {
    storePath: 'C:/tmp/knowledge.sqlite',
    http: { host: '127.0.0.1', port: 3098, token: 'env:DSH_KNOWLEDGE_HTTP_TOKEN' },
    cataloguePath: 'C:/tmp/catalogue.json',
  };
  for (const bad of [undefined, 'true', 1, null]) {
    const knowledge = { ...base };
    if (bad !== undefined) knowledge.enforceReleasePolicy = bad;
    assert.throws(
      () => webPatch(createSource({ ...ROUTES, knowledge })),
      /enforceReleasePolicy/,
      `非布尔值 ${String(bad)} 必须拒绝渲染`,
    );
  }
  assert.ok(
    webPatch(createSource({ ...ROUTES, knowledge: { ...base, enforceReleasePolicy: true } })).includes(
      'enforceReleasePolicy: true',
    ),
  );
  assert.ok(
    webPatch(createSource({ ...ROUTES, knowledge: { ...base, enforceReleasePolicy: false } })).includes(
      'enforceReleasePolicy: false',
    ),
  );
});

test('S-15 CLI 层：enforceReleasePolicy 非布尔时保留 cordis、写另两个产物、退出码 2', () => {
  const routes = {
    ...ROUTES,
    knowledge: {
      storePath: 'C:/tmp/knowledge.sqlite',
      enforceReleasePolicy: 'true',
      http: { host: '127.0.0.1', port: 3098, token: 'env:DSH_KNOWLEDGE_HTTP_TOKEN' },
      cataloguePath: 'C:/tmp/catalogue.json',
    },
  };
  const root = makeTempRoot({ routes });
  try {
    const runtime = join(root, '.runtime');
    const webFile = join(runtime, 'nw-platform-web', 'profiles', 'web', 'cordis.patch.yml');
    const workerFile = join(runtime, 'platform-live', 'model-route.patch.yml');
    const run = runCli(root);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stdout, /web 补丁未写入：.*enforceReleasePolicy/);
    assert.equal(existsSync(webFile), false, '渲染被拒绝时不得写出 web 补丁');
    const workerPatchText = readFileSync(workerFile, 'utf8');
    assert.ok(workerPatchText.includes('placeholder-provider'), 'worker 补丁应照常写出');
    const deployment = JSON.parse(readFileSync(join(runtime, 'platform-live', 'deployment.json'), 'utf8'));
    assert.equal(deployment.config.knowledgeServiceToken, 'env:DSH_KNOWLEDGE_HTTP_TOKEN');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- S-04（web 补丁）：cordis.patch.yml 不落明文 token ---
test('S-04：webPatch 拒绝明文 http.token / serviceCredentials token，env 引用原样渲染', () => {
  const base = {
    enforceReleasePolicy: false,
    storePath: 'C:/tmp/knowledge.sqlite',
    cataloguePath: 'C:/tmp/catalogue.json',
    http: { host: '127.0.0.1', port: 3098, token: 'env:DSH_KNOWLEDGE_HTTP_TOKEN' },
  };
  assert.throws(
    () => webPatch(createSource({ ...ROUTES, knowledge: { ...base, http: { ...base.http, token: 'plain-secret' } } })),
    /env:<变量名>/,
    '明文 http.token 必须被拒绝',
  );
  assert.throws(
    () => webPatch(createSource({
      ...ROUTES,
      knowledge: {
        ...base,
        http: {
          ...base.http,
          serviceCredentials: [{ token: 'route-secret', principal: { actorId: 'a', kind: 'service' } }],
        },
      },
    })),
    /env:<变量名>/,
    '明文 serviceCredentials token 必须被拒绝',
  );
  const text = webPatch(createSource({
    ...ROUTES,
    knowledge: {
      ...base,
      http: {
        ...base.http,
        serviceCredentials: [{ token: 'env:DSH_ROUTE_TOKEN', principal: { actorId: 'a', kind: 'service' } }],
      },
    },
  }));
  assert.ok(text.includes('      token: "env:DSH_KNOWLEDGE_HTTP_TOKEN"'), 'http.token 应以 env 引用渲染');
  assert.ok(text.includes('        - token: "env:DSH_ROUTE_TOKEN"'), 'serviceCredentials token 应以 env 引用渲染');
});

test('CLI 层：源里明文 knowledge token 时 fail-closed——不写任何产物，退出码 1', () => {
  const routes = {
    ...ROUTES,
    knowledge: {
      enforceReleasePolicy: false,
      storePath: 'C:/tmp/knowledge.sqlite',
      cataloguePath: 'C:/tmp/catalogue.json',
      http: { host: '127.0.0.1', port: 3098, token: 'plain-secret' },
    },
  };
  const root = makeTempRoot({ routes });
  try {
    const run = runCli(root);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /env:<变量名>/);
    assert.equal(
      existsSync(join(root, '.runtime', 'platform-live', 'model-route.patch.yml')),
      false,
      'worker 补丁不得写出',
    );
    assert.equal(
      existsSync(join(root, '.runtime', 'nw-platform-web', 'profiles', 'web', 'cordis.patch.yml')),
      false,
      'web 补丁不得写出',
    );
    assert.equal(existsSync(join(root, '.runtime', 'model-routes.sync-state.json')), false, '状态不得写出');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- DEV-03：开发形态 NOTICE（非 --managed 工作台产物的持久标记） ---
test('DEV-03：开发形态 NOTICE 文本与 workbench-deployment 接线', () => {
  const { DEVELOPMENT_FORM_NOTICE_FILENAME, developmentFormNoticeText } = require('./lib/model-route-sync/notice.cjs');
  assert.equal(DEVELOPMENT_FORM_NOTICE_FILENAME, 'DEVELOPMENT-FORM-NOTICE.txt');
  const text = developmentFormNoticeText();
  assert.match(text, /DEVELOPMENT workbench form/);
  assert.match(text, /NOT valid for managed dispatch or production/);
  assert.match(text, /regenerate with --managed/);
  const script = readFileSync(join(__dirname, 'workbench-deployment.cjs'), 'utf8');
  assert.ok(script.includes("./lib/model-route-sync/notice.cjs"), 'workbench-deployment 应引用 notice 模块');
  assert.ok(script.includes('DEVELOPMENT_FORM_NOTICE_FILENAME'), '产物 NOTICE 文件名应来自 notice 模块');
  assert.ok(script.includes('developmentFormNoticeText()'), '应写入 notice 模块的文本');
});

// ---- KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1（D1/D5）：embedding/rerank 可选段白名单（合成夹具） ----
const EMBED_ROUTES_KNOWLEDGE = {
  enforceReleasePolicy: false,
  cataloguePath: '/tmp/catalogue-fixture',
  http: { host: '127.0.0.1', port: 7460, token: 'env:KNOWLEDGE_TOKEN' },
};

test('routes.embedding/rerank：合法本地段过校验并渲染进 ec-platform-knowledge 配置', () => {
  const source = createSource({
    ...ROUTES,
    knowledge: EMBED_ROUTES_KNOWLEDGE,
    embedding: { endpoint: 'http://127.0.0.1:11434/v1', model: 'bge-m3', dim: 1024, version: 'v1', apiKeyEnv: 'env:EMBED_API_KEY' },
    rerank: { endpoint: 'http://127.0.0.1:8088', model: 'bge-reranker', version: 'v1', timeoutMs: 3000, maxRetries: 1 },
  });
  const text = webPatch(source);
  assert.match(text, /embedding:\n      endpoint: "http:\/\/127\.0\.0\.1:11434\/v1"/);
  assert.match(text, /model: "bge-m3"/);
  assert.match(text, /dim: 1024/);
  assert.match(text, /version: "v1"/);
  assert.match(text, /apiKeyEnv: "env:EMBED_API_KEY"/);
  assert.match(text, /rerank:\n      endpoint: "http:\/\/127\.0\.0\.1:8088"/);
  assert.match(text, /timeoutMs: 3000/);
});

test('routes.embedding：外部端点未审批拒绝校验（D1：默认本地/私有，失败关闭）', () => {
  const root = mkdtempSync(join(tmpdir(), 'mrs-embed-external-'));
  try {
    const file = join(root, '.runtime', 'model-routes.json');
    mkdirSync(join(root, '.runtime'), { recursive: true });
    writeFileSync(file, JSON.stringify({
      ...ROUTES,
      embedding: { endpoint: 'https://api.cloud.example/v1', model: 'm', dim: 2, version: 'v1' },
    }));
    assert.throws(() => loadSource(root), /allowExternal:true/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('routes.embedding：外部端点带 allowExternal 但审批引用为空拒绝校验', () => {
  assert.throws(
    () => validateKnowledgeModelChannel(
      { endpoint: 'https://api.cloud.example/v1', model: 'm', dim: 2, version: 'v1', allowExternal: true, privacyApprovalRef: '  ' },
      'embedding', 'fixture.json',
    ),
    /privacyApprovalRef 必须是非空审批引用/,
  );
});

test('routes.embedding：缺 dim / 未知键 / 明文 apiKeyEnv 拒绝校验', () => {
  assert.throws(
    () => validateKnowledgeModelChannel({ endpoint: 'http://127.0.0.1:11434/v1', model: 'm', version: 'v1' }, 'embedding', 'fixture.json'),
    /embedding\.dim 必须是正整数/,
  );
  assert.throws(
    () => validateKnowledgeModelChannel({ endpoint: 'http://127.0.0.1:11434/v1', model: 'm', dim: 2, version: 'v1', region: 'cn' }, 'embedding', 'fixture.json'),
    /embedding\.region 不在白名单/,
  );
  assert.throws(
    () => validateKnowledgeModelChannel({ endpoint: 'http://127.0.0.1:11434/v1', model: 'm', dim: 2, version: 'v1', apiKeyEnv: 'PLAINTEXT' }, 'embedding', 'fixture.json'),
    /env:<变量名>/,
  );
});

test('无 embedding/rerank 段的渲染输出不受影响（缺省 = disabled，与现状一致）', () => {
  const text = webPatch(createSource({ ...ROUTES, knowledge: EMBED_ROUTES_KNOWLEDGE }));
  assert.equal(text.includes('embedding:'), false);
  assert.equal(text.includes('rerank:'), false);
});
