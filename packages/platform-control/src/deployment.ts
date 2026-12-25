/** Data-only deployment inputs; never load a domain plugin into the control process. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { GuidanceDifference } from '@ec-clinical/platform-runtime';
import { validateConfig, type Config } from './config.js';
import { PlatformError } from './registry.js';
import type { AppReleaseDraft } from './store.js';
import { validateModelCatalog, type ModelCatalogDraft } from './models.js';
import { parseControlledFileManifest, type ControlledFileManifest } from './controlled-files.js';
import { requireProductionGuidance, verifyClinicalGuidanceProduction } from './release-manifest.js';

export interface WorkbenchDeployment {
  config: Config;
  applications: AppReleaseDraft[];
  catalog: ModelCatalogDraft;
  /** KT-0h：可选的受控文件清单声明（IT/执行环境资产）。缺省=读取边界未生效，如实标注。 */
  readBoundary: ControlledFileManifest | null;
  /** EL-07/J3：部署期快照声明与逐跳校验记录（默认关只记录，严格模式在启动前抛 GUIDANCE_SNAPSHOT_MISMATCH）。 */
  clinicalRoleSnapshot: {
    declared: string | null;
    verification: {
      verified: boolean;
      strict: boolean;
      digest?: string;
      differences: readonly GuidanceDifference[];
    };
  };
}

/** 把相对声明解析到部署根内；越界/空路径返回 undefined（防路径穿越）。 */
const insideRoot = (root: string, candidate: string): string | undefined => {
  const resolved = resolve(root, candidate);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return resolved;
};

/** EL-07/J8b：受管知识端点只允许回环主机；secretRef 只允许严格环境变量标识符（env:IDENT）。 */
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];
const ENV_SECRET_REF = /^env:[A-Za-z_][A-Za-z0-9_]*$/;

/** 受管端点端口：显式端口优先，否则按协议默认端口（http=80、https=443）；非 HTTP(S) 返回 undefined。 */
const endpointPort = (url: URL): number | undefined => {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
};

interface KnowledgeServicePointer {
  config: string;
  releasePolicy?: string;
  releasePolicyDigest?: string;
}

/** EL-07/J7（CR02）：解析 deployment.json 的 knowledgeService 同代指针（封闭形状）。 */
const parseKnowledgePointer = (value: unknown): KnowledgeServicePointer => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService');
  }
  const pointer = value as Record<string, unknown>;
  for (const key of Object.keys(pointer)) {
    if (key !== 'config' && key !== 'releasePolicy' && key !== 'releasePolicyDigest') {
      throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', `knowledgeService.${key}`);
    }
  }
  if (typeof pointer.config !== 'string' || !pointer.config.trim()) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.config');
  }
  if (pointer.releasePolicy !== undefined && (typeof pointer.releasePolicy !== 'string' || !pointer.releasePolicy.trim())) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.releasePolicy');
  }
  if (pointer.releasePolicyDigest !== undefined
      && (typeof pointer.releasePolicyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(pointer.releasePolicyDigest))) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.releasePolicyDigest');
  }
  if ((pointer.releasePolicy === undefined) !== (pointer.releasePolicyDigest === undefined)) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.releasePolicy');
  }
  return {
    config: pointer.config,
    ...(pointer.releasePolicy !== undefined ? {
      releasePolicy: pointer.releasePolicy as string,
      releasePolicyDigest: pointer.releasePolicyDigest as string,
    } : {}),
  };
};

/** EL-07/J7（CR02）：验证同代 knowledge 配置、封套路径、策略文件真实摘要与指针一致；
 *  旧非代部署（无 knowledgeService 指针）保持兼容。错误只含字段标签，绝不回显凭据或文件内容。 */
const verifyKnowledgeServicePointer = async (
  root: string,
  value: Record<string, unknown>,
  config: Config,
  rawConfig: Record<string, unknown>,
): Promise<void> => {
  if (value.knowledgeService === undefined) return;
  const pointer = parseKnowledgePointer(value.knowledgeService);
  const configPath = insideRoot(root, pointer.config);
  if (!configPath) throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.config');
  const generationDir = dirname(configPath);
  // EL-07/J8b：封套路径只按合同 root 解析，不跟随 cwd 漂移（绝对路径约束仍由 config 校验保持）。
  const envelopePath = config.worker?.releaseEnvelope?.path;
  const resolvedEnvelope = typeof envelopePath === 'string' ? insideRoot(root, envelopePath) : undefined;
  if (!resolvedEnvelope || dirname(resolvedEnvelope) !== generationDir) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.envelope');
  }
  let knowledge: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await readFile(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not-object');
    knowledge = parsed as Record<string, unknown>;
  } catch {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISSING', 'knowledgeService.config');
  }
  if (typeof knowledge.port !== 'number' || !Number.isSafeInteger(knowledge.port) || knowledge.port < 1 || knowledge.port > 65535) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.port');
  }
  if (knowledge.host !== undefined && !LOOPBACK_HOSTS.includes(String(knowledge.host))) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.host');
  }
  if (config.knowledgeServiceUrl !== undefined) {
    let url: URL;
    try {
      url = new URL(config.knowledgeServiceUrl);
    } catch {
      throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.url');
    }
    // EL-07/J8b：受管指针存在时端点必须是回环 HTTP(S)，按协议默认端口比对，不固定按 80。
    if (url.username || url.password || !LOOPBACK_HOSTS.includes(url.hostname) || endpointPort(url) !== knowledge.port) {
      throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.url');
    }
  }
  if (typeof knowledge.storePath === 'string' && config.knowledgeStorePath !== undefined
      && resolve(root, knowledge.storePath) !== resolve(root, config.knowledgeStorePath)) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.storePath');
  }
  // EL-07/J8b：token 必须是严格环境变量引用（env:IDENT），且 knowledge-service.json 与 deployment
  // config 原始声明双端一致（config 校验已另行解析 env 值）；错误只含字段标签，绝不回显凭据。
  if (knowledge.token !== undefined && (typeof knowledge.token !== 'string' || !ENV_SECRET_REF.test(knowledge.token))) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.token');
  }
  const rawTokenRef = rawConfig.knowledgeServiceToken;
  if (rawTokenRef !== undefined && (typeof rawTokenRef !== 'string' || !ENV_SECRET_REF.test(rawTokenRef))) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.token');
  }
  if (knowledge.token !== rawTokenRef) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.token');
  }
  if (knowledge.enforceReleasePolicy !== undefined && typeof knowledge.enforceReleasePolicy !== 'boolean') {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.enforceReleasePolicy');
  }
  const enforce = knowledge.enforceReleasePolicy === true;
  const configPolicyFile = knowledge.releasePolicyFile;
  const configPolicyDigest = knowledge.releasePolicyDigest;
  if (!enforce) {
    if (pointer.releasePolicy !== undefined || pointer.releasePolicyDigest !== undefined
        || configPolicyFile !== undefined || configPolicyDigest !== undefined) {
      throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.releasePolicy');
    }
    return;
  }
  if (typeof configPolicyFile !== 'string' || !configPolicyFile.trim()
      || typeof configPolicyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(configPolicyDigest)) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.releasePolicy');
  }
  if (pointer.releasePolicy === undefined || pointer.releasePolicyDigest === undefined) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.releasePolicy');
  }
  const policyPath = insideRoot(root, pointer.releasePolicy);
  // EL-07/J8b：知识配置里的策略路径同样只按合同 root 解析，且必须落在同一代目录（不放松同代/越界约束）。
  const resolvedConfigPolicy = insideRoot(root, configPolicyFile);
  if (!policyPath || dirname(policyPath) !== generationDir
      || !resolvedConfigPolicy || dirname(resolvedConfigPolicy) !== generationDir || resolvedConfigPolicy !== policyPath) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.releasePolicy');
  }
  if (pointer.releasePolicyDigest !== configPolicyDigest) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.releasePolicyDigest');
  }
  let policyBytes: Buffer;
  try {
    policyBytes = await readFile(policyPath);
  } catch {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISSING', 'knowledgeService.releasePolicy');
  }
  if (createHash('sha256').update(policyBytes).digest('hex') !== configPolicyDigest) {
    throw new PlatformError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.releasePolicyDigest');
  }
};
export async function readDeployment(file: string): Promise<WorkbenchDeployment> {
  const root = dirname(resolve(file));
  const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlatformError('DEPLOYMENT_INVALID');
  const value = raw as Record<string, unknown>;
  const rawConfig = (value.config && typeof value.config === 'object' && !Array.isArray(value.config))
    ? value.config as Record<string, unknown>
    : {};
  const config = validateConfig(value.config);
  if (!config.worker) throw new PlatformError('DEPLOYMENT_WORKER_REQUIRED');
  // EL-07/J4：把权威 deployment 文件绝对路径传给执行器（api-cli --deployment / PLATFORM_WORKBENCH_DEPLOYMENT → 此处），
  // 执行器只认此路径读取部署声明与 release 文件，不再从 workspace/patch 猜目录。
  config.worker.deploymentPath = resolve(file);
  // EL-07/J7（CR02）：先校验同代 knowledge 指针/封套/策略真实摘要，再读任何 release 文件。
  await verifyKnowledgeServicePointer(root, value, config, rawConfig);
  if (!Array.isArray(value.applications) || value.applications.length === 0) throw new PlatformError('DEPLOYMENT_APPLICATIONS_REQUIRED');
  const applications: AppReleaseDraft[] = [];
  for (const entry of value.applications) {
    if (typeof entry !== 'string') throw new PlatformError('DEPLOYMENT_APPLICATION_INVALID');
    // Registration validates every descriptor/plan; these are JSON, never imports of executable code.
    applications.push(JSON.parse(await readFile(resolve(root, entry), 'utf8')) as AppReleaseDraft);
  }
  const catalog = validateModelCatalog(value.catalog);
  // KT-0h：清单是部署声明，损坏即拒绝启动（否则会把"本该生效的控制"静默降级成未生效）。
  const readBoundary = value.readBoundary === undefined ? null : parseControlledFileManifest(value.readBoundary);
  if (catalog.runtimeBundleDigest !== config.worker.runtimeBundleDigest ||
      applications.some((app) => app.runtimeBundleDigest !== config.worker!.runtimeBundleDigest)) {
    throw new PlatformError('DEPLOYMENT_RUNTIME_MISMATCH');
  }
  // EL-07/J3：实际部署的 release 文件从磁盘读入后，按部署声明的受信包根独立读盘重算快照并逐跳核对；
  // 声明缺失/损坏或任一跳漂移时严格模式在这里拒绝（服务启动/派发之前），默认关保留差异记录。
  let declared: string | null = null;
  let declaration: unknown;
  if (value.clinicalRoleSnapshot !== undefined) {
    if (typeof value.clinicalRoleSnapshot !== 'string' || !value.clinicalRoleSnapshot.trim()) {
      throw new PlatformError('DEPLOYMENT_INVALID', 'clinicalRoleSnapshot');
    }
    const declarationPath = resolve(root, value.clinicalRoleSnapshot);
    const rel = relative(root, declarationPath);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new PlatformError('DEPLOYMENT_INVALID', 'clinicalRoleSnapshot');
    declared = value.clinicalRoleSnapshot;
    try {
      declaration = JSON.parse(await readFile(declarationPath, 'utf8'));
    } catch {
      declaration = undefined;
    }
  }
  const guidanceResults = applications.map((application) => verifyClinicalGuidanceProduction({
    declaration,
    release: application,
    hops: ['manifest', 'deploymentRoles', 'releaseRoles'],
    env: process.env,
  }));
  const blocked = guidanceResults.find((result) => !result.ok);
  if (blocked) requireProductionGuidance(blocked);
  const firstResult = guidanceResults[0];
  const digest = guidanceResults.find((result) => result.digest !== undefined)?.digest;
  const clinicalRoleSnapshot = {
    declared,
    verification: {
      verified: guidanceResults.every((result) => result.verified),
      strict: firstResult?.strict ?? false,
      ...(digest !== undefined ? { digest } : {}),
      differences: guidanceResults.flatMap((result) => result.differences),
    },
  };
  return { config, applications, catalog, readBoundary, clinicalRoleSnapshot };
}
