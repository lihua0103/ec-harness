/** Platform adapter: installed once as its own Cordis bundle, independent of any business plugin.
 *  M1-01：工具参数只能收窄查询；插件身份/租户/区域/允许项目来自部署装配方声明的可信范围，
 *  未声明范围的插件调用一律失败关闭（KNOWLEDGE_SCOPE_UNAVAILABLE），不回落到模型自报身份。 */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolve } from 'node:path';
import { KnowledgeService } from './service.js';
import type { SafetyChecker } from './safety.js';
import { KnowledgeScopeBoundary, validateScopeDeclaration, type KnowledgeScopeDeclaration } from './scope.js';
import type { KnowledgeSnapshot } from './snapshot-readonly.js';
import type { KnowledgeDraft } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { ProjectionOutcome } from './store.js';
import { createKnowledgeServiceServer, credentialAuthenticator, headerIdentityAuthenticator } from './http.js';
import { CONSUME_MODE, PinnedKnowledgeConsumer, validateConsumeConfig, type KnowledgeConsumeConfig } from './consume.js';
import type { Server } from 'node:http';

export const name = 'ec-platform-knowledge';
export const inject = ['tools'];
/** D29 legacy 收口：模型/员工工具面的固定主体。工具调用方永远不是独立验证执行域，
 *  因此 platform_knowledge_validate 只能得到 KNOWLEDGE_ACTIVATION_NOT_ALLOWED；
 *  激活只来自 D23 V-01/V-02 回执链路（独立验证执行域、一次性权限、CAS）。
 *  固定字面量而不是配置项：不给模型面留"装配成 validator 就能自激活"的旋钮。 */
const MODEL_SURFACE_PRINCIPAL: KnowledgePrincipal = Object.freeze({
  actorId: 'tool:platform_knowledge_validate',
  kind: 'agent',
});
declare module '@deepseek-ai/cordis' {
  interface Context {
    clinicalKnowledge: KnowledgeService;
    /** Installed code only; absence disables experience writes, not ordinary task tools. */
    clinicalKnowledgeSafetyChecker: SafetyChecker;
  }
}
export interface KnowledgeServiceCredentialConfig {
  /** Bearer 凭据值；支持 `env:VAR` 引用环境变量（DSH-007：实际密钥只在启动解析结果中，不写配置、不进日志）。 */
  token: string;
  /** 凭据映射的固定主体标识；客户端自报的 kind/actor/org 一律不采信（DSH-006）。 */
  actorId: string;
  /** 固定主体种类（封闭集合）；模型面 agent 不在服务间凭据的合法种类内。 */
  kind: 'operator' | 'service' | 'validator';
  orgId?: string;
  region?: string;
}
export interface ResolvedHttpConfig {
  port: number;
  host?: string;
  token?: string;
  serviceCredentials?: KnowledgeServiceCredentialConfig[];
}
export interface Config {
  /** Absolute, or relative to `DSH_HOME`. Defaults to `platform/knowledge.sqlite`. */
  storePath?: string;
  /** 可信授权范围（按插件）。未列出的插件不可通过工具访问知识服务。 */
  scopes?: KnowledgeScopeDeclaration[];
  /** 语料入口默认前缀；每个 scope 可覆盖。未声明则语料检索整体拒绝。 */
  corpusDocPrefixes?: string[];
  /** L1 权威服务 HTTP 面（可选）：让控制面/工作台经认证访问同一服务实例（§3）。
   *  token 校验通道；主体来自上游认证方转发的 x-dsh-subject 头（合同见 ADR-0004）。
   *  serviceCredentials（DSH-006）：服务间路由（绑定/发布写/回执）的封闭凭据映射，
   *  配置后这些路由只接受映射主体，员工通道 token 不再可用（分权）。
   *  非回环监听必须带 token；无 token 仅显式受控回环开发模式（DSH-007，启动时强制）。 */
  http?: {
    port: number;
    token?: string;
    host?: string;
    serviceCredentials?: KnowledgeServiceCredentialConfig[];
  };
  /** D17 Worker 固定消费（跨 home/机器）：配置后本进程不建/不读本机活库，
   *  知识检索只走中心服务的 R-01 readPinned。未配置 knowledgePluginId = 应用声明不消费知识。 */
  consume?: KnowledgeConsumeConfig;
}
const resolveSecretRef = (value: string, field: string): string => {
  if (!value.startsWith('env:')) return value;
  const name = value.slice('env:'.length);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`KNOWLEDGE_CONFIG_INVALID:${field}`);
  const actual = process.env[name];
  if (actual === undefined || actual === '') throw new Error(`KNOWLEDGE_CONFIG_INVALID:${field}`);
  return actual;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** DSH-007 启动前解析与校验（在 validateConfig/apply 内强制执行，配置错误拒绝启动）：
 *  - `env:VAR` secretRef 就地解析；env 缺失拒绝。解析值只存在于返回对象，不写回配置、不进日志。
 *  - 非回环监听必须带通道 token；无 token 仅显式受控回环开发模式（缺省绑 127.0.0.1）。
 *  - 服务凭据映射封闭校验：1..N、kind ∈ operator/service/validator、actorId/org/region 非空有界、
 *    解析后 token 不重复、员工通道与服务凭据不同值（通道隔离是"普通 token 不进服务路由"的前提）。
 *  返回解析后的 http 配置段；`config.http` 未配置时返回 undefined。 */
export function resolveHttpConfig(config: Config): ResolvedHttpConfig | undefined {
  const http = config.http;
  if (http === undefined) return undefined;
  if (!http || typeof http !== 'object' || Array.isArray(http)) throw new Error('KNOWLEDGE_CONFIG_INVALID:http');
  for (const key of Object.keys(http)) {
    if (key !== 'port' && key !== 'token' && key !== 'host' && key !== 'serviceCredentials') {
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:http.${key}`);
    }
  }
  if (!Number.isSafeInteger(http.port) || http.port < 1 || http.port > 65535) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.port');
  }
  if (http.host !== undefined && (typeof http.host !== 'string' || !http.host)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.host');
  }
  if (http.token !== undefined && (typeof http.token !== 'string' || !http.token)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.token');
  }
  const token = http.token !== undefined ? resolveSecretRef(http.token, 'http.token') : undefined;
  const rawCredentials = http.serviceCredentials;
  if (rawCredentials !== undefined && (!Array.isArray(rawCredentials) || rawCredentials.length === 0)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials');
  }
  const serviceCredentials = rawCredentials?.map((credential) => {
    if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials');
    }
    if (typeof credential.token !== 'string' || !credential.token) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.token');
    }
    if (typeof credential.actorId !== 'string' || !credential.actorId || credential.actorId.length > 160) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.actorId');
    }
    if (credential.kind !== 'operator' && credential.kind !== 'service' && credential.kind !== 'validator') {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.kind');
    }
    for (const key of ['orgId', 'region'] as const) {
      const value = credential[key];
      if (value !== undefined && (typeof value !== 'string' || !value || value.length > 160)) {
        throw new Error(`KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.${key}`);
      }
    }
    return {
      token: resolveSecretRef(credential.token, 'http.serviceCredentials.token'),
      actorId: credential.actorId,
      kind: credential.kind,
      ...(credential.orgId !== undefined ? { orgId: credential.orgId } : {}),
      ...(credential.region !== undefined ? { region: credential.region } : {}),
    };
  });
  const host = http.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host) && token === undefined) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.token');
  }
  const credentialTokens = (serviceCredentials ?? []).map((credential) => credential.token);
  if (token !== undefined && credentialTokens.includes(token)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials');
  }
  if (new Set(credentialTokens).size !== credentialTokens.length) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.duplicate');
  }
  return {
    port: http.port,
    ...(http.host !== undefined ? { host: http.host } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(serviceCredentials !== undefined ? { serviceCredentials } : {}),
  };
}

const validateConfig = (
  config: Config,
): {
  storePath: string;
  scopes: KnowledgeScopeDeclaration[];
  http?: ResolvedHttpConfig;
  consume?: KnowledgeConsumeConfig;
} => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('KNOWLEDGE_CONFIG_INVALID');
  for (const key of Object.keys(config))
    if (key !== 'storePath' && key !== 'scopes' && key !== 'corpusDocPrefixes' && key !== 'http' && key !== 'consume')
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:${key}`);
  if (config.storePath !== undefined && (typeof config.storePath !== 'string' || !config.storePath.trim())) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:storePath');
  }
  const http = resolveHttpConfig(config);
  const scopes = config.scopes ?? [];
  if (!Array.isArray(scopes)) throw new Error('KNOWLEDGE_CONFIG_INVALID:scopes');
  if (config.consume !== undefined) validateConsumeConfig(config.consume);
  const prefixDefaults = config.corpusDocPrefixes;
  if (prefixDefaults !== undefined && (!Array.isArray(prefixDefaults) || prefixDefaults.some((p) => typeof p !== 'string')))
    throw new Error('KNOWLEDGE_CONFIG_INVALID:corpusDocPrefixes');
  const byPlugin = new Map<string, KnowledgeScopeDeclaration>();
  for (const scope of scopes) {
    validateScopeDeclaration(scope);
    if (byPlugin.has(scope.pluginId)) throw new Error('KNOWLEDGE_CONFIG_INVALID:duplicate-scope');
    byPlugin.set(scope.pluginId, {
      ...scope,
      ...(scope.corpusDocPrefixes === undefined && prefixDefaults?.length ? { corpusDocPrefixes: prefixDefaults } : {}),
    });
  }
  const home = resolve(process.env.DSH_HOME ?? '.runtime/dsh-home');
  return {
    storePath: config.storePath ? resolve(home, config.storePath) : resolve(home, 'platform', 'knowledge.sqlite'),
    scopes: [...byPlugin.values()],
    ...(http !== undefined ? { http } : {}),
    ...(config.consume !== undefined ? { consume: config.consume } : {}),
  };
};

/** D17 固定消费模式的工具面：只注册按 Run 读取固定修订的工具；
 *  活库检索与客户端快照显式拒绝（不注册半可用的本地工具，也不静默缺失）。 */
function registerConsumeTools(ctx: Context, config: KnowledgeConsumeConfig): void {
  const consumer = new PinnedKnowledgeConsumer(config);
  const string = { type: 'string' as const };
  const scope = { pluginId: string, projectId: string, scenario: string, edc: string, locale: string };
  const output = {
    schema: { type: 'string' as const },
    render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
  };
  const run = async (action: () => unknown | Promise<unknown>) => {
    try {
      return JSON.stringify(await action());
    } catch (error) {
      return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_run',
      description:
        '在指定 Run 服务端绑定的知识固定集合内检索（runId）：走中心知识服务 readPinned，按可信 Run 引用解析固定修订。'
        + 'projectId 必须与 Run 绑定项目一致（该 Run 的记录所属项目）。'
        + '本执行端不读本机知识库、不回落活库 FTS 或客户端快照；绑定缺失/过期/跨 scope/服务不可达返回结构化错误（fallback=NONE）。'
        + '返回 evidence：固定集合、实际返回、被排除（撤回/撤权/不可用/已发布撤回）逐条可对账。',
      parameters: {
        ...scope,
        runId: { ...string, required: true },
        query: string,
        topic: string,
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) => run(() => consumer.searchRun({
        runId: args.runId,
        ...(typeof args.pluginId === 'string' ? { pluginId: args.pluginId } : {}),
        ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
        ...(typeof args.scenario === 'string' ? { scenario: args.scenario } : {}),
        ...(typeof args.edc === 'string' ? { edc: args.edc } : {}),
        ...(typeof args.locale === 'string' ? { locale: args.locale } : {}),
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
        ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      })),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search',
      description:
        '固定消费模式下不可用：本执行端没有活库，也不允许回落活库 FTS。请改用 platform_knowledge_search_run（按 Run 读取固定修订）。',
      parameters: { ...scope, query: string, topic: string, includeCandidates: { type: 'boolean' } },
      output,
      execute: async () => run(() => consumer.liveSearchRefused()),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_pinned',
      description:
        '固定消费模式下不可用：不信任客户端自带快照。请改用 platform_knowledge_search_run（服务端按 Run 解析固定集合）。',
      parameters: { ...scope, snapshotJson: { ...string, required: true }, query: string, topic: string },
      output,
      execute: async () => run(() => consumer.localSnapshotRefused()),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_status',
      description: `当前知识消费模式（${CONSUME_MODE}）与应用是否声明消费知识；不代表业务已验证。`,
      parameters: scope,
      output,
      execute: async () => run(() => consumer.status()),
    }),
  );
}

export function apply(ctx: Context, config: Config = {}): void {
  const validated = validateConfig(config);
  // D17：worker 固定消费模式不创建 KnowledgeService——没有 storePath，也就没有可回落的活库。
  // 同一 profile 里若已有本地活库服务，固定消费会静默退回活库语义，因此这里显式冲突失败，不默默降级。
  if (validated.consume) {
    if (ctx.get('clinicalKnowledge')) throw new Error('KNOWLEDGE_CONSUME_CONFLICT_LOCAL_SERVICE');
    registerConsumeTools(ctx, validated.consume);
    return;
  }
  // A profile may still carry a legacy business-plugin copy of this adapter. Never create a second
  // writable service: the first installed provider owns the store for the whole profile.
  if (ctx.get('clinicalKnowledge')) return;
  const installedChecker = ctx.get('clinicalKnowledgeSafetyChecker');
  const service = new KnowledgeService(validated.storePath, {
    safetyChecker: typeof installedChecker === 'function' ? installedChecker : undefined,
  });
  ctx.provide('clinicalKnowledge', service);
  ctx.effect(() => () => service.close());
  // L1 权威服务 HTTP 面（可选）：控制面/工作台经认证访问同一服务实例（§3）。
  // token 校验通道；主体来自上游认证方转发的 x-dsh-subject 头（合同见 ADR-0004）。
  // 服务间路由（DSH-006）：配置 serviceCredentials 时走封闭凭据映射——主体种类/身份来自
  // 服务器配置，绝不采信请求自报；员工通道 token 不再进入服务专属路由（分权）。
  if (validated.http) {
    const server = createKnowledgeServiceServer({
      service,
      authenticator: headerIdentityAuthenticator({ token: validated.http.token }),
      ...(validated.http.serviceCredentials
        ? {
            serviceAuthenticator: credentialAuthenticator(
              validated.http.serviceCredentials.map((credential) => ({
                token: credential.token,
                principal: {
                  actorId: credential.actorId,
                  kind: credential.kind,
                  ...(credential.orgId !== undefined ? { orgId: credential.orgId } : {}),
                  ...(credential.region !== undefined ? { region: credential.region } : {}),
                },
              })),
            ),
          }
        : {}),
    });
    server.listen(validated.http.port, validated.http.host ?? '127.0.0.1');
    ctx.effect(() => () => server.close());
  }
  const boundaries = new Map<string, KnowledgeScopeBoundary>(
    validated.scopes.map((scope) => [scope.pluginId, new KnowledgeScopeBoundary(service, scope)]),
  );
  const boundaryFor = (pluginId: unknown): KnowledgeScopeBoundary => {
    if (typeof pluginId !== 'string' || !boundaries.has(pluginId)) throw new Error('KNOWLEDGE_SCOPE_UNAVAILABLE');
    return boundaries.get(pluginId)!;
  };
  const reachable = (): KnowledgeScopeBoundary | undefined => boundaries.values().next().value;
  const string = { type: 'string' as const };
  // 参数只保留收窄面：插件身份是范围选择器；org/region 不再暴露给模型。
  const scope = {
    pluginId: { ...string, required: true as const },
    projectId: string,
    scenario: string,
    edc: string,
    locale: string,
  };
  const output = {
    schema: { type: 'string' as const },
    render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
  };
  const request = (args: Record<string, unknown>) =>
    ({
      pluginId: args.pluginId,
      ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
      ...(typeof args.scenario === 'string' ? { scenario: args.scenario } : {}),
      ...(typeof args.edc === 'string' ? { edc: args.edc } : {}),
      ...(typeof args.locale === 'string' ? { locale: args.locale } : {}),
    }) as { pluginId: string; projectId?: string; scenario?: string; edc?: string; locale?: string };
  const run = async (action: () => unknown | Promise<unknown>) => {
    try {
      return JSON.stringify(await action());
    } catch (error) {
      return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search',
      description:
        '按插件/当前项目/场景检索经验。默认ACTIVE；includeCandidates显式查看未验证候选。范围由平台部署声明，参数只能收窄；无执行或数据读取门禁。',
      parameters: {
        ...scope,
        query: string,
        topic: string,
        includeCandidates: { type: 'boolean' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() =>
          boundaryFor(args.pluginId).search(request(args), {
            query: args.query,
            topics: args.topic ? [args.topic] : undefined,
            states: args.includeCandidates ? ['ACTIVE', 'CANDIDATE', 'CONFLICT'] : undefined,
            offset: args.offset,
            limit: args.limit,
          }),
        ),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_pinned',
      description:
        '在 Run 创建时绑定的知识快照内检索（snapshotJson=snapshot 对象）。返回 evidence：固定集合、实际返回、被排除（撤回/撤权/不可用）。不读取活库、不换新版。',
      parameters: {
        ...scope,
        snapshotJson: { ...string, required: true },
        query: string,
        topic: string,
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const snapshot = JSON.parse(args.snapshotJson) as KnowledgeSnapshot;
          return boundaryFor(args.pluginId).searchPinned(request(args), snapshot, {
            query: args.query,
            topics: args.topic ? [args.topic] : undefined,
            offset: args.offset,
            limit: args.limit,
          });
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_run',
      description:
        '在指定 Run 服务端绑定的知识快照内检索（runId）。快照由服务端按 Run 还原，不信任客户端自带快照；参数只能收窄查询。返回 evidence：实际返回与被排除（撤回/撤权/不可用/已发布撤回）逐条可对账。',
      parameters: {
        ...scope,
        runId: { ...string, required: true },
        query: string,
        topic: string,
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() =>
          boundaryFor(args.pluginId).searchPinnedForRun(request(args), args.runId, {
            query: args.query,
            topics: args.topic ? [args.topic] : undefined,
            offset: args.offset,
            limit: args.limit,
          }),
        ),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_cite',
      description:
        '记录答案最终引用了快照中的哪些修订（refsJson=[{knowledgeId,revision}]）。引用必须来自同一快照；未引用不冒称采纳。',
      parameters: {
        ...scope,
        runId: { ...string, required: true },
        snapshotJson: { ...string, required: true },
        refsJson: { ...string, required: true },
      },
      output,
      execute: async (args) =>
        run(() => {
          const snapshot = JSON.parse(args.snapshotJson) as KnowledgeSnapshot;
          const refs = JSON.parse(args.refsJson) as Array<{ knowledgeId: string; revision: number; contentDigest?: string }>;
          if (!Array.isArray(refs)) throw new Error('KNOWLEDGE_CITATION_INVALID');
          return boundaryFor(args.pluginId).cite(request(args), args.runId, snapshot, refs);
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_get',
      description: '读取明确知识修订，返回实际状态/前提/反例/可验证claims。',
      parameters: { ...scope, knowledgeId: { ...string, required: true }, revision: { type: 'number' } },
      output,
      execute: async (args) => run(() => boundaryFor(args.pluginId).get(request(args), args.knowledgeId, args.revision)),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_capture',
      description:
        '旧项目经验格式已关闭。请用 platform_knowledge_capture_safe 提交受限、独立合成的通用方法抽象；业务事实留在业务域。',
      parameters: { ...scope, draftJson: { ...string, required: true }, expectedRevision: { type: 'number' } },
      output,
      execute: async (args) =>
        run(() => {
          if (args.draftJson.length > 200000) throw new Error('KNOWLEDGE_DRAFT_TOO_LARGE');
          return boundaryFor(args.pluginId).capture(
            request(args),
            JSON.parse(args.draftJson) as KnowledgeDraft,
            args.expectedRevision ?? 0,
          );
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_capture_safe',
      description: '提交受限通用方法抽象。inputJson={schemaVersion:1,idempotencyKey:UUIDv4,abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}。仅可信安装checker批准的内容可保存为CANDIDATE；无checker为UNAVAILABLE，不阻断普通任务。禁止项目/来源标识、原文、路径、数据样本和自报批准；激活另需独立合成验证。',
      parameters: { pluginId: { ...string, required: true }, inputJson: { ...string, required: true } },
      output,
      execute: async (args) => {
        if (typeof args.inputJson !== 'string' || args.inputJson.length > 32000)
          return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' });
        let input: Parameters<KnowledgeService['captureSafeAbstract']>[1];
        try { input = JSON.parse(args.inputJson); }
        catch { return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' }); }
        return run(() => boundaryFor(args.pluginId).captureSafeAbstract({ pluginId: args.pluginId }, input));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_validate',
      description:
        '不可用于激活：候选激活只接受独立验证执行域经中心 V-01 签发请求 → V-02 一次性回执（权限/epoch/覆盖/CAS）完成，'
        + '模型与员工工具面属于普通 Agent 主体，调用一律返回 KNOWLEDGE_ACTIVATION_NOT_ALLOWED。'
        + '提交候选请用 platform_knowledge_capture；需要独立验证时由控制面签发验证请求，不要在本工具重试。',
      parameters: {
        ...scope,
        knowledgeId: { ...string, required: true },
        revision: { type: 'number', required: true },
        validatorId: { ...string, required: true },
      },
      output,
      execute: async (args) => {
        try {
          const boundary = boundaryFor(args.pluginId);
          const result = await service.validate(
            boundary.context(request(args)),
            args.knowledgeId,
            args.revision,
            args.validatorId,
            MODEL_SURFACE_PRINCIPAL,
          );
          return JSON.stringify(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return JSON.stringify({
            ok: false,
            error: message,
            ...(message === 'KNOWLEDGE_ACTIVATION_NOT_ALLOWED'
              ? {
                  hint:
                    '工具面是普通 Agent 主体，没有激活权。候选激活走控制面 V-01 issueValidationRequest → '
                    + '独立验证执行域 V-02 applyValidationReceipt；不要自行提交"已验证"结论。',
                  fallback: 'NONE',
                }
              : {}),
          });
        }
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_check_snapshot',
      description:
        '检查知识快照引用的方法是否已被撤回/冲突/新修订替代（KA14）。传入 snapshot.records=[{knowledgeId,revision}]；不修改快照与历史。',
      parameters: { ...scope, snapshotJson: { ...string, required: true, description: 'KnowledgeService.snapshot() 结果 JSON' } },
      output,
      execute: async (args) =>
        run(() => {
          const parsed = JSON.parse(args.snapshotJson) as { records?: Array<{ knowledgeId: string; revision: number }> };
          if (!parsed || !Array.isArray(parsed.records)) throw new Error('KNOWLEDGE_SNAPSHOT_INVALID');
          return boundaryFor(args.pluginId).checkSnapshotImpact(request(args), { records: parsed.records });
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_docs_search',
      description:
        '检索平台文档语料（受声明前缀约束的分片）。返回带 doc_path#行号 的可点击引用与摘录；引用不替代原文，重要结论应打开原文件核对。',
      parameters: {
        query: { ...string, required: true, description: '检索词（≥3 个字符走全文索引；短词走降级扫描）' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const boundary = reachable();
          if (!boundary) throw new Error('KNOWLEDGE_SCOPE_UNAVAILABLE');
          return boundary.searchCorpus({ query: args.query, offset: args.offset, limit: args.limit });
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_agent',
      description:
        '已注册插件知识智能体定义清单（身份/版本/负责人/激活状态）。多版本并存时按发布版本解析；Run 不默认换用新版。',
      parameters: { pluginId: string },
      output,
      execute: async (args) =>
        run(() => {
          const agents = service.agents.list();
          return { agents: args.pluginId ? agents.filter((agent) => agent.pluginId === args.pluginId) : agents };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_projections',
      description:
        '本插件的可信事件投影台账（M2-02）：run 失败/未知或复核决定会留下 PENDING_ANALYSIS，供智能体提炼候选。只读；同 (eventId,contributor,version) 只记一次；提出候选仍走 capture 与验证器，不接受自报通过。',
      parameters: {
        ...scope,
        outcome: { type: 'string', enum: ['PENDING_ANALYSIS', 'CANDIDATE', 'NO_REUSABLE_CONCLUSION', 'CONFLICT', 'RETRY_REQUIRED'] },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const boundary = boundaryFor(args.pluginId);
          const projections = service.listProjections(request(args), {
            ...(args.outcome ? { outcome: args.outcome as ProjectionOutcome } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          });
          // 边界只负责建立/校验范围；投影本身按 pluginId 过滤，不回传其他插件的事故。
          void boundary;
          return { projections };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_status',
      description: '当前插件/项目知识状态与检索实现，不代表业务已验证。',
      parameters: scope,
      output,
      execute: async (args) =>
        run(() => {
          const boundary = boundaryFor(args.pluginId);
          return {
            active: boundary.search(request(args)).total,
            candidates: boundary.search(request(args), { states: ['CANDIDATE'] }).total,
            searchMode: service.searchMode,
            learning: 'activation requires declared claims fully covered by an installed validator',
          };
        }),
    }),
  );
}