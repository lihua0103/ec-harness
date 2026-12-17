/** D17 Worker 固定消费（跨 home/机器）：
 *  知识检索只经中心服务的 R-01 readPinned（按受信 Run 引用，服务端解析固定修订集合）。
 *  本进程不创建、不打开、不读取本机 knowledge.sqlite，也不回落活库 FTS 或客户端自带快照；
 *  绑定缺失/过期/跨 scope/服务不可达一律返回结构化失败（errorDetail.fallback 恒为 'NONE'）。
 *
 *  应用声明不消费知识（配置里没有 knowledgePluginId）时，工具如实返回 applicable:false，
 *  而不是伪装成“查过了”的空结果或报错。绑定由控制面/中心服务生成，本类只读。
 */
import { HttpKnowledgeAccess, type KnowledgeAccess } from './access.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { ReadPinnedInput } from './binding.js';
import { identifier } from './schema.js';

export const CONSUME_MODE = 'PINNED_SERVICE' as const;

export interface KnowledgeConsumeConfig {
  /** 中心知识服务 HTTP 面（服务凭据通道）。 */
  baseUrl: string;
  /** 服务凭据 token（中心 authenticator 校验；缺省=无 token 的受控开发态）。 */
  token?: string;
  /** 本应用声明的知识插件身份；缺省=声明不消费知识（declared-none）。 */
  knowledgePluginId?: string;
  /** 受信主体（部署装配方声明，模型参数不可改写）。org/region 必填：绑定按租户校验。 */
  principal: { actorId: string; orgId: string; region: string };
}

export type ConsumeErrorFamily = 'BINDING' | 'AUTH' | 'SCOPE' | 'SERVICE' | 'CONSUME' | 'OTHER';

export interface ConsumeErrorDetail {
  code: string;
  family: ConsumeErrorFamily;
  /** 同一请求重试可能成功（仅服务不可达类）；绑定缺失/过期不重试。 */
  retryable: boolean;
  /** 固定消费绝不回落：恒为 'NONE'，字段存在以便调用方与日志机械核对。 */
  fallback: 'NONE';
  message: string;
}
export interface ConsumeFailure {
  ok: false;
  error: string;
  errorDetail: ConsumeErrorDetail;
}
export interface ConsumeNotApplicable {
  ok: true;
  applicable: false;
  mode: typeof CONSUME_MODE;
  message: string;
}
export interface ConsumeStatus {
  ok: true;
  applicable: boolean;
  mode: typeof CONSUME_MODE;
  knowledgePluginId?: string;
  localStore: 'none';
  bindingSource: 'center:readPinned';
  message?: string;
}

export interface ConsumeSearchParams {
  runId: string;
  /** 只能等于部署声明的 knowledgePluginId（模型不能自报插件身份）。 */
  pluginId?: string;
  projectId?: string;
  scenario?: string;
  edc?: string;
  locale?: string;
  query?: string;
  topic?: string;
  offset?: number;
  limit?: number;
}

const CONFIG_KEYS = new Set(['baseUrl', 'token', 'knowledgePluginId', 'principal']);

export function validateConsumeConfig(config: KnowledgeConsumeConfig): void {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('KNOWLEDGE_CONFIG_INVALID:consume');
  for (const key of Object.keys(config as unknown as Record<string, unknown>)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.${key}`);
  }
  if (typeof config.baseUrl !== 'string' || !config.baseUrl.trim()) throw new Error('KNOWLEDGE_CONFIG_INVALID:consume.baseUrl');
  let parsed: URL;
  try {
    parsed = new URL(config.baseUrl);
  } catch {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:consume.baseUrl');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('KNOWLEDGE_CONFIG_INVALID:consume.baseUrl');
  if (config.token !== undefined && (typeof config.token !== 'string' || !config.token)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:consume.token');
  }
  if (config.knowledgePluginId !== undefined) {
    try {
      identifier(config.knowledgePluginId);
    } catch {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:consume.knowledgePluginId');
    }
  }
  const principal = config.principal as unknown as Record<string, unknown>;
  if (!principal || typeof principal !== 'object' || Array.isArray(principal)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:consume.principal');
  }
  for (const key of Object.keys(principal)) {
    if (key !== 'actorId' && key !== 'orgId' && key !== 'region') {
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.principal.${key}`);
    }
  }
  for (const key of ['actorId', 'orgId', 'region']) {
    const value = principal[key];
    if (typeof value !== 'string' || !value) throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.principal.${key}`);
    try {
      identifier(value);
    } catch {
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.principal.${key}`);
    }
  }
}

const MESSAGES: Record<string, string> = {
  KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED:
    '该 Run 在中心没有知识绑定关联（未绑定或尚未关联）：不能读取固定修订；不回落本机活库、客户端快照或本地文件。',
  KNOWLEDGE_BIND_RUN_NOT_FOUND: '中心服务没有该 Run 的绑定记录；不回落本机活库或本地文件。',
  KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH: '该 Run 的绑定 scope 与调用方 scope 不一致（跨项目/租户）：拒绝读取。',
  KNOWLEDGE_BIND_PLUGIN_MISMATCH: '绑定所属插件与本应用声明的知识插件身份不一致：拒绝读取。',
  KNOWLEDGE_BIND_EXPIRED: '中心绑定已过期：需由控制面按可信 Run 重新绑定；不回落活库。',
  KNOWLEDGE_BIND_STALE: '绑定摘要与关联记录/服务返回不一致（版本漂移或响应被改动）：拒绝使用。',
  KNOWLEDGE_BIND_NOT_FOUND: '中心服务查无该绑定：不能按原引用消费；不回落活库。',
  KNOWLEDGE_BIND_SERVICE_UNAVAILABLE: '中心知识服务不可达：失败关闭，不回落本机活库或本地文件。',
  KNOWLEDGE_BIND_DECLARATION_REQUIRED: '应用声明消费知识但 Run 没有绑定：拒绝派发/读取；不回落活库。',
  KNOWLEDGE_AUTH_REQUIRED: '中心服务拒绝了服务凭据（token/主体断言）：检查部署配置的 consume.token 与 principal。',
  KNOWLEDGE_AUTH_SUBJECT_REQUIRED: '中心服务要求受信主体断言：检查部署配置的 consume.principal。',
  KNOWLEDGE_SCOPE_ESCALATION: '插件身份由部署声明，工具参数不能改写：拒绝本次调用。',
};

const RETRYABLE = new Set(['KNOWLEDGE_BIND_SERVICE_UNAVAILABLE']);
const retryableOf = (code: string): boolean => RETRYABLE.has(code) || /^KNOWLEDGE_HTTP_STATUS_5\d\d$/.test(code);

function familyOf(code: string): ConsumeErrorFamily {
  if (code === 'KNOWLEDGE_BIND_SERVICE_UNAVAILABLE') return 'SERVICE';
  if (code.startsWith('KNOWLEDGE_BIND_')) return 'BINDING';
  if (code.startsWith('KNOWLEDGE_AUTH_')) return 'AUTH';
  if (code === 'KNOWLEDGE_SCOPE_ESCALATION' || code.startsWith('KNOWLEDGE_SCOPE_') || code.startsWith('KNOWLEDGE_PROJECT_')) return 'SCOPE';
  if (code.startsWith('KNOWLEDGE_CONSUME_')) return 'CONSUME';
  if (code.startsWith('KNOWLEDGE_HTTP_STATUS_')) return 'SERVICE';
  return 'OTHER';
}

export function consumeFailure(code: string, message?: string): ConsumeFailure {
  return {
    ok: false,
    error: code,
    errorDetail: {
      code,
      family: familyOf(code),
      retryable: retryableOf(code),
      fallback: 'NONE',
      message: message ?? MESSAGES[code] ?? `固定消费失败：${code}`,
    },
  };
}

function errorCode(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const code = raw.split(':')[0] ?? raw;
  // 传输层失败（fetch failed / ECONNREFUSED / 非 JSON 响应）按中心不可达处理：失败关闭、可重试。
  return /^[A-Z0-9_]+$/.test(code) ? code : 'KNOWLEDGE_BIND_SERVICE_UNAVAILABLE';
}

/** 固定消费端：只持有中心访问面与受信主体；没有 storePath，也就没有可回落的活库。 */
export class PinnedKnowledgeConsumer {
  readonly mode = CONSUME_MODE;
  readonly knowledgePluginId?: string;
  private readonly access: KnowledgeAccess;
  private readonly principal: KnowledgePrincipal;

  constructor(config: KnowledgeConsumeConfig, access?: KnowledgeAccess) {
    validateConsumeConfig(config);
    this.knowledgePluginId = config.knowledgePluginId;
    this.principal = {
      actorId: config.principal.actorId,
      orgId: config.principal.orgId,
      region: config.principal.region,
    };
    this.access = access ?? new HttpKnowledgeAccess(config.baseUrl, config.token);
  }

  get applicable(): boolean {
    return this.knowledgePluginId !== undefined;
  }

  notApplicable(): ConsumeNotApplicable {
    return {
      ok: true,
      applicable: false,
      mode: CONSUME_MODE,
      message:
        '本应用不适用知识：部署配置未声明 knowledgePluginId（declared-none），本应用不消费平台知识；'
        + '不读取本机活库，也不以空结果冒充“查过了”。',
    };
  }

  status(): ConsumeStatus {
    if (!this.applicable) {
      const message = this.notApplicable().message;
      return { ok: true, applicable: false, mode: CONSUME_MODE, localStore: 'none', bindingSource: 'center:readPinned', message };
    }
    return {
      ok: true,
      applicable: true,
      mode: CONSUME_MODE,
      knowledgePluginId: this.knowledgePluginId,
      localStore: 'none',
      bindingSource: 'center:readPinned',
    };
  }

  /** 活库检索在固定消费模式下不存在：显式拒绝，指向按 Run 读取。 */
  liveSearchRefused(): ConsumeFailure | ConsumeNotApplicable {
    if (!this.applicable) return this.notApplicable();
    return consumeFailure(
      'KNOWLEDGE_CONSUME_LIVE_LIBRARY_DISABLED',
      '固定消费模式不提供活库检索（本机无知识库、也不回落 FTS）：请用 platform_knowledge_search_run 按 Run 读取固定修订。',
    );
  }

  /** 客户端自带快照在固定消费模式下不可信：显式拒绝，只接受服务端按 Run 解析。 */
  localSnapshotRefused(): ConsumeFailure | ConsumeNotApplicable {
    if (!this.applicable) return this.notApplicable();
    return consumeFailure(
      'KNOWLEDGE_CONSUME_LOCAL_SNAPSHOT_DISABLED',
      '固定消费模式不信任客户端自带快照：请用 platform_knowledge_search_run（服务端按 Run 解析固定集合）。',
    );
  }

  private input(params: ConsumeSearchParams): ReadPinnedInput {
    const pluginId = params.pluginId ?? this.knowledgePluginId!;
    const input: ReadPinnedInput = { runId: params.runId, pluginId };
    if (params.projectId !== undefined) input.projectId = params.projectId;
    if (params.scenario !== undefined) input.scenario = params.scenario;
    if (params.edc !== undefined) input.edc = params.edc;
    if (params.locale !== undefined) input.locale = params.locale;
    if (params.query !== undefined) input.query = params.query;
    if (params.topic !== undefined) input.topics = [params.topic];
    if (params.offset !== undefined) input.offset = params.offset;
    if (params.limit !== undefined) input.limit = params.limit;
    return input;
  }

  /** R-01：按受信 Run 引用读取固定修订集合；失败一律结构化，绝不回落。 */
  async searchRun(params: ConsumeSearchParams): Promise<Record<string, unknown> | ConsumeFailure | ConsumeNotApplicable> {
    if (!this.applicable) return this.notApplicable();
    try {
      identifier(params.runId);
    } catch {
      return consumeFailure('KNOWLEDGE_CONSUME_RUN_REF_INVALID', 'runId 必须是可信 Run 引用（非空标识符）。');
    }
    if (params.pluginId !== undefined && params.pluginId !== this.knowledgePluginId) {
      return consumeFailure('KNOWLEDGE_SCOPE_ESCALATION');
    }
    let result: unknown;
    try {
      result = await this.access.readPinned(this.principal, this.input(params));
    } catch (error) {
      return consumeFailure(errorCode(error));
    }
    if (!result || typeof result !== 'object') {
      return consumeFailure('KNOWLEDGE_CONSUME_RESPONSE_INVALID', '中心服务未返回可用的固定修订集合。');
    }
    const body = result as Record<string, unknown>;
    const meta = body.bind as { snapshotDigest?: unknown } | undefined;
    const evidence = body.evidence as { snapshot?: { digest?: unknown } } | undefined;
    const metaDigest = meta?.snapshotDigest;
    const evidenceDigest = evidence?.snapshot?.digest;
    // 服务端实际摘要格式：sha256 hex（64 位小写）。
    const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    // 服务端返回的检索证据必须与绑定固定集合同一摘要：缺失/格式不合法/不一致都不进入答案（legacy 同样校验）。
    if (!isDigest(metaDigest) || !isDigest(evidenceDigest)) {
      return consumeFailure(
        'KNOWLEDGE_CONSUME_RESPONSE_INVALID',
        '中心服务响应缺少合法的快照摘要证明（bind.snapshotDigest 与 evidence.snapshot.digest 必须齐备且为 sha256 hex）。',
      );
    }
    if (metaDigest !== evidenceDigest) {
      return consumeFailure('KNOWLEDGE_BIND_STALE');
    }
    return { ok: true, applicable: true, mode: CONSUME_MODE, ...body };
  }
}