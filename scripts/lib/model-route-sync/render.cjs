// 三项产物的文本渲染：worker 路由补丁、WebUI profile 补丁、平台目录条目。
const { q, requireSecretRef } = require('./source.cjs');

// ① worker 路由补丁
function workerPatch(source) {
  const { routes, providersYaml } = source;
  return [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    providersYaml(6),
    '- id: agent-default-model',
    '  config:',
    `    provider: ${routes.default.provider}`,
    `    model: ${routes.default.model}`,
    `    reasoningEffort: ${routes.default.reasoningEffort}`,
    '',
  ].join('\n');
}

// ② WebUI profile 补丁（静态段 + 生成段；静态段是本地隔离 home 的既有装配）
// ADR-0005 知识管线：routes.knowledge 存在时给知识 bundle 附 http 面（权威服务 L1）并给
// 批准目录 bundle 附部署路径（缺失时目录 bundle 按合同抛错、种子导入失败关闭）。

// KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1（D1/D5）：embedding/rerank 可选段渲染进 ec-platform-knowledge
// bundle 配置（键与 cordis Config 白名单一致）。缺省段不渲染 = 未配置 = disabled（flag 默认 off，
// 行为与现状一致）；混合检索总开关（hybridSearch）走环境变量/后续配置，覆盖率 100% + 评测门禁
// 通过后才打开（D5）。凭据只以 env: 引用渲染（S-04）；隐私门禁已在 source.validateRoutes 前置。
function knowledgeChannelYaml(channel, indent, field) {
  const pad = ' '.repeat(indent);
  const lines = [
    `${pad}endpoint: ${q(channel.endpoint)}`,
    `${pad}model: ${q(channel.model)}`,
    ...(channel.dim !== undefined ? [`${pad}dim: ${channel.dim}`] : []),
    `${pad}version: ${q(channel.version)}`,
    ...(channel.apiKeyEnv !== undefined ? [`${pad}apiKeyEnv: ${q(requireSecretRef(channel.apiKeyEnv, `routes.${field}.apiKeyEnv`))}`] : []),
    ...(channel.timeoutMs !== undefined ? [`${pad}timeoutMs: ${channel.timeoutMs}`] : []),
    ...(channel.maxRetries !== undefined ? [`${pad}maxRetries: ${channel.maxRetries}`] : []),
    ...(channel.allowExternal !== undefined ? [`${pad}allowExternal: ${channel.allowExternal}`] : []),
    ...(channel.privacyApprovalRef !== undefined ? [`${pad}privacyApprovalRef: ${q(channel.privacyApprovalRef)}`] : []),
  ];
  return lines;
}
function webPatch(source) {
  const { routes, providersYaml } = source;
  const knowledge = routes.knowledge;
  // S-15：enforceReleasePolicy 必须是布尔值——源里缺失或笔误（如字符串 "true"、数字）时
  // 拒绝渲染，绝不静默生成 false（那会让知识服务以策略门关闭状态启动，与 REG-02 相反）。
  if (knowledge && typeof knowledge.enforceReleasePolicy !== 'boolean') {
    throw new Error(
      `routes.knowledge.enforceReleasePolicy 必须是布尔值 true/false，收到：${
        knowledge.enforceReleasePolicy === undefined ? '缺省' : JSON.stringify(knowledge.enforceReleasePolicy)
      }；缺省会被渲染成策略门关闭的 false，拒绝生成（REG-02）`,
    );
  }
  // 默认模型：model-routes.json 是唯一源，每次同步都按源文件重写 agent-default-model。
  // （2026-12-18：旧逻辑优先读 patch 里的现存值，换源后会被 patch 残留的旧默认卡住。）
  const effectiveDefault = routes.default;
  return [
    '# 由 .runtime/sync-model-routes.cjs 生成：勿手改，改 .runtime/model-routes.json 后重跑。',
    '- id: ui-settings-general',
    '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
    '  config:',
    '    welcomeNoticeVersion: 2026-09-28.1',
    '- id: llm-deepseek',
    '  disabled: true',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    providersYaml(6),
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${effectiveDefault.provider}`,
    `    model: ${effectiveDefault.model}`,
    `    reasoningEffort: ${effectiveDefault.reasoningEffort}`,
    '- id: web-runtime',
    '  config:',
    '    openBrowser: false',
    '    printUrl: true',
    ...(knowledge ? [
      '- id: ec-platform-knowledge',
      '  config:',
      ...(knowledge.storePath ? [`    storePath: ${q(knowledge.storePath)}`] : []),
      ...(knowledge.runBindingDir ? [`    runBindingDir: ${q(knowledge.runBindingDir)}`] : []),
      ...(routes.embedding ? ['    embedding:', ...knowledgeChannelYaml(routes.embedding, 6, 'embedding')] : []),
      ...(routes.rerank ? ['    rerank:', ...knowledgeChannelYaml(routes.rerank, 6, 'rerank')] : []),
      ...(knowledge.scopes?.length ? [
        '    corpusDocPrefixes:',
        ...(knowledge.corpusDocPrefixes ?? ['docs/']).map((prefix) => `      - ${prefix}`),
        '    scopes:',
        ...knowledge.scopes.flatMap((scope) => [
          `      - pluginId: ${scope.pluginId}`,
          ...(scope.allProjects ? ['        allProjects: true'] : []),
          ...(scope.projectIds ? [`        projectIds: [${scope.projectIds.map((p) => q(p)).join(', ')}]`] : []),
        ]),
      ] : []),
      // REG-02：带 token 的服务部署必须显式声明 enforceReleasePolicy，缺省会被知识服务拒绝启动。
      // S-15：走到这里说明已通过布尔校验，原样输出声明值。
      `    enforceReleasePolicy: ${knowledge.enforceReleasePolicy}`,
      '    http:',
      `      host: ${knowledge.http.host}`,
      `      port: ${knowledge.http.port}`,
      // S-04：web 补丁与 deployment.json 同一口径，token 只以 `env:<变量名>` 引用落盘
      // （web 宿主里的 knowledge 插件启动期就地解析 env:VAR，env 缺失拒绝启动），明文值拒绝渲染。
      `      token: ${q(requireSecretRef(knowledge.http.token, 'routes.knowledge.http.token'))}`,
      ...(knowledge.http.reviewSecurity?.configFile ? [
        '      reviewSecurity:',
        `        configFile: ${q(knowledge.http.reviewSecurity.configFile)}`,
      ] : []),
      ...(knowledge.http.serviceCredentials ? [
        '      serviceCredentials:',
        ...knowledge.http.serviceCredentials.flatMap((credential, index) => [
          `        - token: ${q(requireSecretRef(credential.token, `routes.knowledge.http.serviceCredentials[${index}].token`))}`,
          `          actorId: ${credential.principal.actorId}`,
          `          kind: ${credential.principal.kind}`,
          ...(credential.principal.orgId ? [`          orgId: ${credential.principal.orgId}`] : []),
          ...(credential.principal.region ? [`          region: ${credential.principal.region}`] : []),
        ]),
      ] : []),
      '- id: ec-platform-knowledge-catalogue',
      '  config:',
      `    path: ${knowledge.cataloguePath}`,
    ] : []),
    '- insert:',
    '    - id: ec-platform-workbench',
    '      name: "@ec-clinical/platform-workbench"',
    '',
  ].join('\n');
}

// ③ 平台模型目录条目：只补入源文件声明、且目录里还没有的条目。
function catalogEntries(source, existingEntries) {
  const { routes, providerEntries } = source;
  const { adapter, adapterVersion } = routes.catalog;
  const entries = [...existingEntries];
  const existingIds = new Set(existingEntries.map((e) => e.selectionId));
  for (const [provider, p] of providerEntries) {
    for (const m of p.models) {
      const selectionId = `model.${m.id.replace(/\//g, '-')}`;
      if (existingIds.has(selectionId)) continue;
      const entry = {
        selectionId,
        provider,
        model: m.id,
        displayName: m.name,
        description: '部署配置的模型路由；可用性以实际运行结果为准。',
        adapter,
        adapterVersion,
        enabled: true,
        verification: 'provider-declared',
        capabilities: { contextWindow: m.contextWindow, modalities: ['text'] },
        parameters: {
          maxTokens: true,
          ...(m.reasoningEfforts ? { reasoningEffort: m.reasoningEfforts } : {}),
        },
        ...(m.reasoningEfforts ? { modelOptions: { reasoningEffort: m.defaultEffort || m.reasoningEfforts[0] } } : {}),
      };
      entries.push(entry);
    }
  }
  return entries;
}

module.exports = { workerPatch, webPatch, catalogEntries };
