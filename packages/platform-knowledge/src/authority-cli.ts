/** 部署级常驻知识权威服务入口（D05 §3 拓扑：控制面/工作台经认证 HTTP 访问同一权威实例）。
 *  与 cordis bundle 内的临时装配（platform-knowledge/cordis）使用同一 KnowledgeService 与
 *  HTTP 服务实现；本入口是独立进程形态，由部署装配方生成 knowledge-service.json 并常驻启动：
 *    node packages/platform-knowledge/lib/authority-cli.js --config <knowledge-service.json>
 *
 *  边界：本进程是知识库唯一写者（KA11：控制面只读）；凭据只经 `env:VAR` secretRef 就地解析，
 *  绝不写入配置文件或日志（与 resolveHttpConfig 同一原则）。配置缺字段/未知字段/端口非法
 *  一律拒绝启动，失败关闭优于带病运行。 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createKnowledgeServiceServer, installedHttpSecurity, type KnowledgeHttpSecurity } from './http.js';
import { learningRoleResolverOfRegistry, type LearningRoleRequest } from './retrieval/learning-role-resolver.js';
import { createKnowledgeAuthorityStore } from './authority-store.js';
import { KnowledgeService } from './service.js';
import type { RunBindingResolution } from './binding.js';
import { parseKnowledgeManifest } from './manifest.js';
import { trustedDigestRef, validateReleasePolicyShape } from './release.js';
import type { NextRoundAuthorityLookup } from './feedback/next-round-authority.js';
import { resolveHybridSearchConfig, type EmbeddingEndpointConfigInput, type HybridSearchConfigInput, type RerankEndpointConfigInput } from './embedding/index.js';

export interface KnowledgeAuthorityConfig {
  /** PG 命名空间派生路径（KnowledgeStore 门面命名契约）：显式传入才按该路径派生命名空间；缺省走权威存储工厂（PG 连接串），缺配置启动失败。 */
  storePath?: string;
  port: number;
  host?: string;
  /** 通道 token：字面量或 `env:VAR` secretRef。回环监听可缺省（受控回环开发模式）。 */
  token?: string;
  templateTenant?: { orgId?: string; region?: string };
  /** 带 token 的部署必须显式声明（REG-02：不再有「忘了配 = 策略门静默关闭」）。 */
  enforceReleasePolicy?: boolean;
  /** 已签组织策略（内联对象）。与 releasePolicyFile 互斥。 */
  releasePolicy?: Record<string, unknown>;
  /** 受管供给（2026-12-07 缺陷修复）：签署策略文件路径。文件内容按封闭形状校验后进入服务。 */
  releasePolicyFile?: string;
  /** 策略文件封印摘要（SHA-256，64-hex 或 sha256: 前缀）：权威启动时按文件字节复算，
   *  不匹配即拒绝启动——文件被改而封印未更新不可能悄悄生效。 */
  releasePolicyDigest?: string;
  auditAnchorFile?: string;
  /** EL-08/CR02：学习面受信岗位来源（可选）：部署/中心下发的 Run 绑定文件路径，其顶层
   *  role 作为权威岗位；未配置时解析器返回 undefined（自报岗位保持拒绝），不硬编码岗位。 */
  runBindingFile?: string;
  /** 混合检索（部署数据，可选，2026-12-27 接入权威服务）：与知识插件 cordis 配置同键同义。
   *  评测门禁不通过/通道不可用 → 词法 + DEGRADED，绝不静默放行向量通道。 */
  hybridSearch?: HybridSearchConfigInput['hybridSearch'];
  embedding?: EmbeddingEndpointConfigInput;
  rerank?: RerankEndpointConfigInput;
  /** 召回评测基线文件（放行向量通道的门禁依据）。 */
  evalBaselineFile?: string;
  /** 语义命中相似度下限（0..1）。 */
  semanticMinScore?: number;
}

const AUTHORITY_ALLOWED_KEYS = new Set([
  'storePath', 'port', 'host', 'token', 'templateTenant',
  'enforceReleasePolicy', 'releasePolicy', 'releasePolicyFile', 'releasePolicyDigest', 'auditAnchorFile',
  'runBindingFile',
  'hybridSearch', 'embedding', 'rerank', 'evalBaselineFile', 'semanticMinScore',
]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const authorityFail = (field: string): never => {
  throw new Error(`KNOWLEDGE_AUTHORITY_CONFIG_INVALID:${field}`);
};

const resolveSecretRef = (value: string, field: string): string => {
  if (!value.startsWith('env:')) return value;
  const name = value.slice('env:'.length);
  if (!ENV_NAME_PATTERN.test(name)) authorityFail(field);
  const actual = process.env[name];
  if (actual === undefined || actual === '') authorityFail(`${field} (env:${name} 未设置)`);
  return actual as string;
};

/** 启动前封闭校验（与知识插件 validateConfig 同一严格度）。 */
export function validateAuthorityConfig(value: unknown): Required<Pick<KnowledgeAuthorityConfig, 'port'>> & KnowledgeAuthorityConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) authorityFail('config');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!AUTHORITY_ALLOWED_KEYS.has(key)) authorityFail(key);
  }
  const storePath = record.storePath;
  if (storePath !== undefined && (typeof storePath !== 'string' || !storePath.trim())) authorityFail('storePath');
  const port = record.port;
  // port 0 仅用于测试/开发态的临时端口（OS 分配）；部署声明必须落在 1..65535。
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 0 || port > 65535) authorityFail('port');
  const host = record.host;
  if (host !== undefined && (typeof host !== 'string' || !host)) authorityFail('host');
  const tokenInput: string | undefined = typeof record.token === 'string' && record.token ? record.token : undefined;
  if (record.token !== undefined && tokenInput === undefined) authorityFail('token');
  const listenHost: string = typeof host === 'string' ? host : '127.0.0.1';
  const token: string | undefined = tokenInput !== undefined ? resolveSecretRef(tokenInput, 'token') : undefined;
  // 非回环监听必须带通道 token（与 resolveHttpConfig 同一规则）；回环缺省 = 受控回环开发模式。
  if (!LOOPBACK_HOSTS.has(listenHost) && token === undefined) authorityFail('token (非回环监听必须声明)');
  // REG-02：带 token 的部署必须显式声明策略强制位。
  if (token !== undefined && record.enforceReleasePolicy === undefined) {
    authorityFail('enforceReleasePolicy (带 token 的服务部署必须显式声明 true/false)');
  }
  if (record.enforceReleasePolicy !== undefined && typeof record.enforceReleasePolicy !== 'boolean') {
    authorityFail('enforceReleasePolicy');
  }
  const templateTenant = record.templateTenant;
  if (templateTenant !== undefined) {
    if (!templateTenant || typeof templateTenant !== 'object' || Array.isArray(templateTenant)) authorityFail('templateTenant');
    for (const key of Object.keys(templateTenant as Record<string, unknown>)) {
      if (key !== 'orgId' && key !== 'region') authorityFail(`templateTenant.${key}`);
    }
  }
  // 受管供给（2026-12-07 缺陷修复）：策略可内联声明，也可经 releasePolicyFile 提供签署策略文件，
  // 并以 releasePolicyDigest 封印（启动时按文件字节复算 SHA-256，绝不取信调用方声明）。
  // 两种来源共用 release.ts 的封闭形状校验——部署写错就启动失败，绝不静默不生效。
  if (record.releasePolicy !== undefined && record.releasePolicyFile !== undefined) {
    authorityFail('releasePolicy (内联对象与策略文件不可同时声明)');
  }
  let rawPolicy: Record<string, unknown> | undefined;
  if (record.releasePolicyFile !== undefined) {
    if (typeof record.releasePolicyFile !== 'string' || !record.releasePolicyFile.trim() || record.releasePolicyFile.length > 1024) {
      authorityFail('releasePolicyFile');
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(record.releasePolicyFile as string);
    } catch (error) {
      return authorityFail(`releasePolicyFile (不可读: ${error instanceof Error ? error.message : 'UNKNOWN'})`);
    }
    const declaredDigest = typeof record.releasePolicyDigest === 'string' ? trustedDigestRef(record.releasePolicyDigest) : undefined;
    if (record.releasePolicyDigest !== undefined && declaredDigest === undefined) authorityFail('releasePolicyDigest');
    if (declaredDigest !== undefined && declaredDigest !== createHash('sha256').update(bytes).digest('hex')) {
      authorityFail('releasePolicyDigest (策略文件字节与封印摘要不匹配)');
    }
    try {
      rawPolicy = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    } catch (error) {
      return authorityFail(`releasePolicyFile (JSON 不可解析: ${error instanceof Error ? error.message : 'UNKNOWN'})`);
    }
  } else if (record.releasePolicy !== undefined) {
    rawPolicy = record.releasePolicy as Record<string, unknown>;
  }
  const releasePolicy = rawPolicy !== undefined
    ? validateReleasePolicyShape(rawPolicy, (field) => authorityFail(`releasePolicy.${field}`))
    : undefined;
  // REG-02 收口：强制策略模式的权威必须真的拿到已签策略——「启动成功、发布必败」的带病运行不再允许。
  if (record.enforceReleasePolicy === true && releasePolicy === undefined) {
    authorityFail('releasePolicy (enforceReleasePolicy=true 必须提供已签策略：内联 releasePolicy 或 releasePolicyFile)');
  }
  const auditAnchorFile = record.auditAnchorFile;
  if (auditAnchorFile !== undefined && (typeof auditAnchorFile !== 'string' || !auditAnchorFile.trim() || auditAnchorFile.length > 1024)) {
    authorityFail('auditAnchorFile');
  }
  const runBindingFile = record.runBindingFile;
  if (runBindingFile !== undefined
    && (typeof runBindingFile !== 'string' || !runBindingFile.trim() || runBindingFile.length > 1024)) {
    authorityFail('runBindingFile');
  }
  // 混合检索（与知识插件 validateConfig 同一口径）：隐私门禁/形状由 resolveHybridSearchConfig 把关。
  if (record.hybridSearch !== undefined || record.embedding !== undefined || record.rerank !== undefined) {
    resolveHybridSearchConfig({
      hybridSearch: record.hybridSearch as HybridSearchConfigInput['hybridSearch'],
      embedding: record.embedding as EmbeddingEndpointConfigInput,
      rerank: record.rerank as RerankEndpointConfigInput,
    });
  }
  const evalBaselineFile = record.evalBaselineFile;
  if (evalBaselineFile !== undefined
    && (typeof evalBaselineFile !== 'string' || !evalBaselineFile.trim() || evalBaselineFile.length > 1024)) {
    authorityFail('evalBaselineFile');
  }
  const semanticMinScore = record.semanticMinScore;
  if (semanticMinScore !== undefined
    && (typeof semanticMinScore !== 'number' || !Number.isFinite(semanticMinScore) || semanticMinScore < 0 || semanticMinScore > 1)) {
    authorityFail('semanticMinScore');
  }
  return {
    ...(storePath !== undefined ? { storePath: storePath as string } : {}),
    port: port as number,
    host: listenHost,
    ...(token !== undefined ? { token } : {}),
    ...(templateTenant !== undefined ? { templateTenant: templateTenant as { orgId?: string; region?: string } } : {}),
    ...(record.enforceReleasePolicy !== undefined ? { enforceReleasePolicy: record.enforceReleasePolicy as boolean } : {}),
    ...(releasePolicy !== undefined ? { releasePolicy: releasePolicy as never } : {}),
    ...(auditAnchorFile !== undefined ? { auditAnchorFile: auditAnchorFile as string } : {}),
    ...(runBindingFile !== undefined ? { runBindingFile: runBindingFile as string } : {}),
    ...(record.hybridSearch !== undefined ? { hybridSearch: record.hybridSearch as HybridSearchConfigInput['hybridSearch'] } : {}),
    ...(record.embedding !== undefined ? { embedding: record.embedding as EmbeddingEndpointConfigInput } : {}),
    ...(record.rerank !== undefined ? { rerank: record.rerank as RerankEndpointConfigInput } : {}),
    ...(evalBaselineFile !== undefined ? { evalBaselineFile: evalBaselineFile as string } : {}),
    ...(semanticMinScore !== undefined ? { semanticMinScore: semanticMinScore as number } : {}),
  };
}

export interface KnowledgeAuthorityHandle {
  port: number;
  host: string;
  close(): Promise<void>;
}

/** 程序化启动（CLI 与测试共用）。解析后的 token 只存在于返回句柄的闭包里，不进日志。 */
export async function startKnowledgeAuthority(
  config: KnowledgeAuthorityConfig,
  installed?: KnowledgeHttpSecurity & {
    readonly topicVocabulary?: ReadonlySet<string>;
    /** 受信安装代码按 Run 查当前有效的绑定登记，配置文件不可指定。 */
    readonly resolveRunBinding?: (runId: string, request?: LearningRoleRequest) => RunBindingResolution | undefined;
    /** DE-08：下一轮验证回执独立服务端只读查证端口；仅受信安装代码可注入，配置文件不可指定。 */
    readonly nextRoundAuthority?: NextRoundAuthorityLookup;
  },
): Promise<KnowledgeAuthorityHandle> {
  const validated = validateAuthorityConfig(config);
  const security = installedHttpSecurity(validated, installed);
  // 词表仅由受信启动代码安装。拷贝为服务私有快照，禁止配置 JSON 或调用方动态改写。
  const vocabulary = installed?.topicVocabulary;
  if (vocabulary !== undefined && (typeof vocabulary.has !== 'function' ||
      typeof vocabulary[Symbol.iterator] !== 'function')) throw new Error('KNOWLEDGE_CONFIG_INVALID:topicVocabulary');
  const topicVocabulary = vocabulary === undefined ? undefined : new Set(vocabulary);
  // 审计链库外锚点（REG-07）：声明了锚点文件才有独立见证，损坏即拒绝启动。
  const { FileAuditAnchorSink } = await import('./audit-anchor-file.js');
  // WP-A：显式 storePath → 按路径派生 PG 命名空间（KnowledgeStore 门面）；缺省 → 权威存储工厂（PG 连接串）。
  // 工厂失败（如 AUTHORITY_STORE_PG_REQUIRED）原样上抛，由调用方（CLI 顶层 catch）打印错误码并非零退出。
  const service = new KnowledgeService(createKnowledgeAuthorityStore(
    validated.storePath !== undefined ? { storePath: validated.storePath } : {},
    installed?.nextRoundAuthority,
  ), {
    topicVocabulary,
    enforceReleasePolicy: validated.enforceReleasePolicy === true,
    ...(validated.releasePolicy !== undefined ? { releasePolicy: validated.releasePolicy as never } : {}),
    ...(validated.auditAnchorFile !== undefined ? { auditAnchorSink: new FileAuditAnchorSink(validated.auditAnchorFile) } : {}),
    // 混合检索：配置段 + 评测基线注入；基线文件不可读/不可解析 = 配置错误，启动显式失败（不静默）。
    ...(validated.hybridSearch !== undefined || validated.embedding !== undefined || validated.rerank !== undefined
      ? {
          hybridSearch: {
            config: { hybridSearch: validated.hybridSearch, embedding: validated.embedding, rerank: validated.rerank },
            ...(validated.evalBaselineFile !== undefined
              ? { evalBaseline: JSON.parse(readFileSync(validated.evalBaselineFile, 'utf8')) as unknown }
              : {}),
            ...(validated.semanticMinScore !== undefined ? { semanticMinScore: validated.semanticMinScore } : {}),
          },
        }
      : {}),
  });
  const resolver = installed?.resolveRunBinding;
  // G6/CR06：生产态必须注入真实绑定解析（缺 registered 即 () => undefined，登记查找失败关闭）；
  // 同一解析函数同时注入学习面受信岗位工厂（同实例权威登记逐请求取岗）。
  const production = process.env.NODE_ENV === 'production';
  if (resolver || production) service.setRunBindingResolver(resolver ?? (() => undefined));
  const witness = service.auditWitnessState();
  if (witness.problem) {
    service.close();
    throw new Error(witness.problem);
  }
  // 知识智能体清单与本权威服务同包交付：注册后 /agent/* 面与 bundle 形态一致。
  try {
    service.registerAgentManifest(
      parseKnowledgeManifest(JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8'))),
    );
  } catch {
    // 清单缺失只影响 agent 面，不影响偏好/话题/发布 HTTP 面；如实降级为无 agent 面。
  }
  if (validated.templateTenant !== undefined) service.setTemplateTenant(validated.templateTenant);
  // EL-08/CR02 + EL-12 D3 + G6/CR06：学习面受信岗位工厂改用同一实例权威 Run 登记
  // （installed.resolveRunBinding，生产缺注入即 () => undefined 登记未命中失败关闭），
  // 按「已认证主体 + 请求 runId」逐请求解析；受信激活上下文查询端口（真实存储查询，失败关闭）。
  // G10（CR03）：权威登记同时接收实际认证主体请求（resolver 第二参），生产缺注入失败关闭。
  const learningRegistry = resolver !== undefined
    ? (runId: string, request?: LearningRoleRequest) => resolver(runId, request)
    : production ? () => undefined : undefined;
  const server = createKnowledgeServiceServer({
    service,
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(learningRegistry, { production }),
    ...security,
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(validated.port, validated.host ?? '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : validated.port;
  // 运维发现面：单行 JSON 事件（不含 token/store 凭据语义字段之外的敏感内容）。
  console.log(JSON.stringify({ event: 'knowledge-authority-listening', port: actualPort, host: validated.host ?? '127.0.0.1', storePath: validated.storePath }));
  return {
    port: actualPort,
    host: validated.host ?? '127.0.0.1',
    close: async () => {
      // HTTP 客户端（undici keep-alive）持有空闲连接会阻塞 close：先关空闲/全部连接再等待。
      (server as unknown as { closeIdleConnections?: () => void }).closeIdleConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      service.close();
    },
  };
}

const isMain = process.argv[1] !== undefined && process.argv[1].replaceAll('\\', '/').endsWith('authority-cli.js');
if (isMain) {
  const argIndex = process.argv.indexOf('--config');
  const configPath = argIndex >= 0 ? process.argv[argIndex + 1] : undefined;
  if (!configPath) {
    console.error('usage: node authority-cli.js --config <knowledge-service.json>');
    process.exit(2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    console.error(`KNOWLEDGE_AUTHORITY_CONFIG_UNREADABLE: ${error instanceof Error ? error.message : 'UNKNOWN'}`);
    process.exit(2);
  }
  startKnowledgeAuthority(parsed as KnowledgeAuthorityConfig)
    .then((handle) => {
      const shutdown = (): void => {
        void handle.close().then(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((error: unknown) => {
      console.error(`KNOWLEDGE_AUTHORITY_START_FAILED: ${error instanceof Error ? error.message : 'UNKNOWN'}`);
      process.exit(2);
    });
}
