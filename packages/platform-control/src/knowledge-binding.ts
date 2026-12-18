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
 *  本地未命中时同步读该文件还原绑定（中心引用优先，仅历史无身份文件使用内嵌快照）。
 *
 *  失败关闭：文件缺失/损坏/形状不符 → undefined → KNOWLEDGE_RUN_BINDING_UNAVAILABLE，
 *  绝不静默造快照。FR-004 OFF 臂的 run.knowledge.records 恒空——文件照写，快照如实为空。 */
import { readFileSync } from 'node:fs';
import { PlatformError } from './registry.js';
import type { RunRecord } from './store.js';
import { runBindingIdentity, type RunBindingIdentity, type RunBindingResolution, type KnowledgeBindingRecord } from '@ec-clinical/platform-knowledge/binding';
import { parseRunBindingFile, resolveRunBindingFile as resolveWorkerBinding } from '@ec-clinical/platform-knowledge/run-binding-file';

/** worker profile 中实际存在、且承载 Run 快照解析器的知识 bundle id。
 *  per-run patch 必须指向真实存在的实体——历史上写死 `ec-platform-control`，但 worker profile
 *  刻意保持最小 bundle 集（不含 platform-control），patch 指向空目标被 loader 跳过，
 *  runBindingFile 从未生效。解析器实际住在 `ec-platform-knowledge`，patch 目标必须是它。 */
export const KNOWLEDGE_BUNDLE_ID = 'ec-platform-knowledge';

/** 绑定文件封闭形状：只含标识与摘要（KA 纪律：不把知识正文/运行产物内容复制进投递通道）。
 *  `expiresAt` 为知识绑定的 `validUntil`（REG-05）：执行端解析器据此拒绝过期/撤回后的旧快照。 */
export interface KnowledgeBindingFile extends Partial<RunBindingIdentity> {
  bindingMode?: 'service';
  runId: string;
  context: { pluginId: string; projectId?: string; orgId?: string; region?: string; scenario?: string; edc?: string; locale?: string };
  snapshotDigest: string;
  records: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  inputManifest?: RunRecord['inputManifest'];
  expiresAt?: string;
}

/** 本地对话与异地 Worker 逐键恢复同一份绑定；绝不混入另行推断的 Run 场景。 */
export function frozenKnowledgeContext(knowledge: NonNullable<RunRecord['knowledge']>): KnowledgeBindingFile['context'] {
  return {
    pluginId: knowledge.pluginId,
    ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
    ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
    ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
    ...(knowledge.scenario !== undefined ? { scenario: knowledge.scenario } : {}),
    ...(knowledge.edc !== undefined ? { edc: knowledge.edc } : {}),
    ...(knowledge.locale !== undefined ? { locale: knowledge.locale } : {}),
  };
}

function projectRunKnowledge(
  run: Pick<RunRecord, 'runId' | 'knowledge' | 'inputManifest'>,
): KnowledgeBindingFile | undefined {
  const knowledge = run.knowledge as (NonNullable<RunRecord['knowledge']> & { validUntil?: unknown }) | undefined;
  if (!knowledge || typeof knowledge.pluginId !== 'string' || !knowledge.pluginId) return undefined;
  let identity;
  try { identity = runBindingIdentity(knowledge); }
  catch { throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '中心绑定身份不完整'); }
  const expiresAt = typeof knowledge.validUntil === 'string' && knowledge.validUntil ? knowledge.validUntil : undefined;
  const file: KnowledgeBindingFile = {
    runId: run.runId,
    ...(identity ? { bindingMode: 'service', ...identity } : {}),
    context: frozenKnowledgeContext(knowledge),
    snapshotDigest: knowledge.snapshotDigest,
    records: (knowledge.records ?? []).map((entry) => ({
      knowledgeId: entry.knowledgeId,
      revision: entry.revision,
      contentDigest: entry.contentDigest,
    })),
    ...(run.inputManifest !== undefined ? { inputManifest: run.inputManifest } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  if (identity && !parseRunBindingFile(file, run.runId, true))
    throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '绑定已过期或缺少必要的投递字段');
  return file;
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
  const file = projectRunKnowledge(run);
  if (!file) return undefined;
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

/** 只读本地权威 Run，中心绑定须与同一 Run 当前有效的登记相符。
 *  KNW-12 口径（service.assertDispatchKnowledge 同源）：登记表以 org/region 为必填列，只对
 *  企业作用域绑定核对权威台账，无登记/不符/查询失败一律 undefined（失败关闭）。本地（无
 *  企业范围）绑定不经要求 org/region 齐备的 worker 投递文件口——bind 时已按 D14 校验的
 *  冻结记录即权威，按旧契约还原内嵌快照形状：EMPTY_PINNED 即 records 为空，不编造 records。 */
export function resolveRunKnowledge(
  run: Pick<RunRecord, 'runId' | 'knowledge' | 'inputManifest'>,
  lookup: (runId: string) => KnowledgeBindingRecord | undefined,
): RunBindingResolution | undefined {
  const knowledge = run.knowledge as (NonNullable<RunRecord['knowledge']> & { validUntil?: unknown }) | undefined;
  if (!knowledge || typeof knowledge.pluginId !== 'string' || !knowledge.pluginId) return undefined;
  let identity;
  try { identity = runBindingIdentity(knowledge); }
  catch { throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '中心绑定身份不完整'); }
  if (identity && (knowledge as { bindingMode?: unknown }).bindingMode === 'service') {
    if (knowledge.orgId === undefined || knowledge.region === undefined) {
      if (typeof knowledge.snapshotDigest !== 'string' || !knowledge.snapshotDigest) return undefined;
      const context = frozenKnowledgeContext(knowledge);
      return {
        snapshot: {
          context,
          records: (knowledge.records ?? []).map((entry) => ({
            knowledgeId: entry.knowledgeId,
            revision: entry.revision,
            contentDigest: entry.contentDigest,
          })),
          snapshotDigest: knowledge.snapshotDigest,
        },
        context,
        ...(run.inputManifest !== undefined ? { inputManifest: run.inputManifest } : {}),
      };
    }
    let active;
    try { active = lookup(run.runId); } catch { return undefined; }
    if (!active || active.status !== 'active' || active.runId !== run.runId ||
        active.bindId !== identity.bindId || active.digest !== identity.bindDigest ||
        active.orgId !== knowledge.orgId || active.region !== knowledge.region ||
        active.pluginId !== knowledge.pluginId) return undefined;
  }
  const file = projectRunKnowledge(run);
  if (!file) return undefined;
  return parseRunBindingFile(file, run.runId);
}

/** 快照解析器的同步文件回退：读绑定文件 → RunBindingResolution。
 *  任何缺失/损坏/形状不符都返回 undefined（失败关闭），由服务层显式报绑定不可用。
 *  H01-01：expectedRunId 提供时逐字校验文件 runId——A 文件 + B 请求 → undefined，
 *  绝不跨 Run 串用；缓存不得绕过身份/scope/epoch/runId 校验。 */
export function resolveRunBindingFile(
  path: string,
  readFile: (path: string, encoding: 'utf8') => string = readFileSync,
  expectedRunId?: string,
  requireService = false,
): RunBindingResolution | undefined {
  // 保留控制侧参数顺序；两端共用 Worker 的解析与身份、有效期校验。
  return resolveWorkerBinding(path, expectedRunId, readFile, requireService);
}
