/** (i) Run 知识绑定随单投递——执行端与对话路径同源解析。
 *
 *  worker 宿主的控制存储是刻意分离的（worker-home）：其本地 getRun 查不到权威控制面里的 Run，
 *  快照解析器（setRunSnapshotResolver）本地未命中 → KNOWLEDGE_RUN_BINDING_UNAVAILABLE——
 *  对话路径（web 宿主同进程可见权威 Run）正常、执行端全挂，即缺陷 i。
 *
 *  修法走既有 per-run patches 通道（与 model-route.patch.yml 同机制）：
 *  dispatch 时把本 Run 的知识绑定（只含标识与摘要，无知识正文）写进 job 目录的
 *  knowledge-binding.json，并生成 cordis patch（ec-platform-knowledge.runBindingFile=<路径>，
 *  即 worker profile 中真实存在、承载快照解析器的 bundle）交给 worker 宿主——快照解析器
 *  本地未命中时同步读该文件还原绑定（legacy 内嵌快照形态）。
 *
 *  失败关闭：文件缺失/损坏/形状不符 → undefined → KNOWLEDGE_RUN_BINDING_UNAVAILABLE，
 *  绝不静默造快照。FR-004 OFF 臂的 run.knowledge.records 恒空——文件照写，快照如实为空。 */
import { readFileSync } from 'node:fs';
import { PlatformError } from './registry.js';
import type { RunRecord } from './store.js';
import type { RunBindingResolution } from '@ec-clinical/platform-knowledge/binding';

/** worker profile 中实际存在、且承载 Run 快照解析器的知识 bundle id。
 *  per-run patch 必须指向真实存在的实体——历史上写死 `ec-platform-control`，但 worker profile
 *  刻意保持最小 bundle 集（不含 platform-control），patch 指向空目标被 loader 跳过，
 *  runBindingFile 从未生效。解析器实际住在 `ec-platform-knowledge`，patch 目标必须是它。 */
export const KNOWLEDGE_BUNDLE_ID = 'ec-platform-knowledge';

/** 绑定文件封闭形状：只含标识与摘要（KA 纪律：不把知识正文/运行产物内容复制进投递通道）。
 *  `expiresAt` 为知识绑定的 `validUntil`（REG-05）：执行端解析器据此拒绝过期/撤回后的旧快照。 */
export interface KnowledgeBindingFile {
  runId: string;
  context: { pluginId: string; projectId?: string; orgId?: string; region?: string };
  snapshotDigest: string;
  records: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  inputManifest?: RunRecord['inputManifest'];
  expiresAt?: string;
}

/** dispatch 时生成绑定工件：run 未绑定知识（run.knowledge 缺席）返回 undefined（不写文件、
 *  不出 patch——绑定不可用是如实语义）；已绑定则返回文件对象与 per-run patch yml。
 *  patch 的 target id 由 `bundleId` 决定（缺省 = worker profile 中真实存在的知识 bundle），
 *  调用方应传入与实际 profile 一致的 id；不一致即 patch 指向空目标、绑定不生效。 */
export function knowledgeBindingArtifact(
  run: Pick<RunRecord, 'runId' | 'knowledge' | 'inputManifest'>,
  bindingPath: string,
  bundleId: string = KNOWLEDGE_BUNDLE_ID,
): { file: KnowledgeBindingFile; patchYaml: string } | undefined {
  const knowledge = run.knowledge as (NonNullable<RunRecord['knowledge']> & { validUntil?: unknown }) | undefined;
  if (!knowledge || typeof knowledge.pluginId !== 'string' || !knowledge.pluginId) return undefined;
  const expiresAt = typeof knowledge.validUntil === 'string' && knowledge.validUntil ? knowledge.validUntil : undefined;
  const file: KnowledgeBindingFile = {
    runId: run.runId,
    context: {
      pluginId: knowledge.pluginId,
      ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
      ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
      ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
    },
    snapshotDigest: knowledge.snapshotDigest,
    records: (knowledge.records ?? []).map((entry) => ({
      knowledgeId: entry.knowledgeId,
      revision: entry.revision,
      contentDigest: entry.contentDigest,
    })),
    ...(run.inputManifest !== undefined ? { inputManifest: run.inputManifest } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  // 显式配置了 target 却与 profile 实际 bundle 不一致 → 可诊断错误（不静默产出空目标 patch）。
  if (bundleId !== KNOWLEDGE_BUNDLE_ID) {
    throw new PlatformError(
      'KNOWLEDGE_BINDING_TARGET_MISMATCH',
      `patch target=${bundleId}, profile bundle=${KNOWLEDGE_BUNDLE_ID}`,
    );
  }
  // JSON.stringify 产出的是合法 YAML 流标量（双引号转义），路径含反斜杠/空格安全。
  const patchYaml = `- id: ${KNOWLEDGE_BUNDLE_ID}\n  config:\n    runBindingFile: ${JSON.stringify(bindingPath)}\n`;
  return { file, patchYaml };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 快照解析器的同步文件回退：读绑定文件 → legacy 内嵌快照形态的 RunBindingResolution。
 *  任何缺失/损坏/形状不符都返回 undefined（失败关闭），由服务层显式报绑定不可用。
 *  H01-01：expectedRunId 提供时逐字校验文件 runId——A 文件 + B 请求 → undefined，
 *  绝不跨 Run 串用；缓存不得绕过身份/scope/epoch/runId 校验。 */
export function resolveRunBindingFile(
  path: string,
  readFile: typeof readFileSync = readFileSync,
  expectedRunId?: string,
): RunBindingResolution | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const runId = parsed.runId;
  const rawContext = parsed.context;
  const digest = parsed.snapshotDigest;
  if (typeof runId !== 'string' || !runId || !isRecord(rawContext) || typeof digest !== 'string' || !digest) {
    return undefined;
  }
  // H01-01/REG-05：请求 runId 与文件 runId 不一致 → 拒绝（同 scope 热缓存串用的根因）。
  if (expectedRunId !== undefined && runId !== expectedRunId) return undefined;
  // H01-01/REG-05：绑定有效期（dispatch 写入 Run 绑定的 validUntil）。过期即失败关闭——
  // 授权到期/撤回后不得继续用旧快照；字段缺席按 legacy 兼容处理，形状错误则拒绝。
  // 与 `@ec-clinical/platform-knowledge` 的读取器共享同一组向量（fixtures/run-binding-vectors.json）。
  const expiresAt = parsed.expiresAt;
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== 'string') return undefined;
    const until = Date.parse(expiresAt);
    if (!Number.isFinite(until) || until <= Date.now()) return undefined;
  }
  const pluginId = rawContext.pluginId;
  if (typeof pluginId !== 'string' || !pluginId) return undefined;
  const context = {
    pluginId,
    ...((rawContext as { projectId?: unknown }).projectId !== undefined
      ? { projectId: String((rawContext as { projectId: unknown }).projectId) }
      : {}),
    ...((rawContext as { orgId?: unknown }).orgId !== undefined
      ? { orgId: String((rawContext as { orgId: unknown }).orgId) }
      : {}),
    ...((rawContext as { region?: unknown }).region !== undefined
      ? { region: String((rawContext as { region: unknown }).region) }
      : {}),
  };
  const rawRecords = parsed.records;
  if (!Array.isArray(rawRecords)) return undefined;
  const records: Array<{ knowledgeId: string; revision: number; contentDigest: string }> = [];
  for (const entry of rawRecords) {
    if (!isRecord(entry)) return undefined;
    const knowledgeId = entry.knowledgeId;
    const revision = entry.revision;
    const contentDigest = entry.contentDigest;
    if (typeof knowledgeId !== 'string' || !knowledgeId) return undefined;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return undefined;
    if (typeof contentDigest !== 'string' || !contentDigest) return undefined;
    records.push({ knowledgeId, revision, contentDigest });
  }
  const rawManifest = parsed.inputManifest;
  return {
    snapshot: { context, records, snapshotDigest: digest },
    context,
    ...(isRecord(rawManifest) ? { inputManifest: rawManifest as unknown as RunRecord['inputManifest'] } : {}),
  };
}
