/** Per-run Run 知识绑定文件读取器（worker 执行端）。
 *
 *  背景：worker 宿主的控制存储刻意与权威控制面分离（worker-home），本地 `getRun` 查不到
 *  权威 Run；dispatch 因此把本 Run 的绑定（只含标识与摘要，无知识正文）写进 job 目录，并经
 *  per-run cordis patch 把路径注入本 bundle（`ec-platform-knowledge.runBindingFile`）。
 *  本模块就是该配置项的读取器：本地解析器未命中时按路径还原绑定，与对话路径同源。
 *
 *  本包独立提供解析器。控制面的 knowledge-binding.ts 只适配参数顺序，
 *  Worker 无需安装控制面，双方共用同一份身份、有效期和场景还原逻辑。
 *
 *  失败关闭：文件缺失/不可读/坏 JSON/形状不符/`runId` 与请求不符 → undefined。服务层据此
 *  显式报 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，绝不静默造快照、绝不把别的 Run 的绑定串过来。
 */
import { readFileSync } from 'node:fs';
import { runBindingIdentity, type RunBindingResolution } from './binding.js';
import { validateContext } from './schema.js';
import type { RunInputManifest } from './retrieval.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 读绑定文件还原 Run 关联，中心身份必须整体保留。
 *  @param path 绑定文件绝对路径（dispatch 写进 job 目录）。
 *  @param expectedRunId 请求的 runId；提供时文件 `runId` 必须逐字相等，否则失败关闭。
 *  @param readFile 注入点（测试用；缺省同步读盘——解析器是同步接口）。 */
export function resolveRunBindingFile(
  path: string,
  expectedRunId?: string,
  readFile: (path: string, encoding: 'utf8') => string = readFileSync,
  requireService = false,
): RunBindingResolution | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
  return parseRunBindingFile(parsed, expectedRunId, requireService);
}

/** 仅读取绑定文件顶层 `runId`（工具分流用）；缺失/不可读/坏 JSON/非字符串或空白 → undefined。
 *  绑定整体有效性仍由 `resolveRunBindingFile` 与服务层失败关闭校验，不在此重复实现。 */
export function readRunBindingRunId(
  path: string,
  readFile: (path: string, encoding: 'utf8') => string = readFileSync,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const runId = parsed.runId;
  return typeof runId === 'string' && runId.trim() ? runId : undefined;
}

/** 绑定文件顶层 `role`：Run 的临床岗位。缺省→undefined；形状不符→null（失败关闭）。 */
function parseRunBindingRole(value: unknown): { roleId: string; roleVersion?: string } | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { roleId, roleVersion } = value;
  if (typeof roleId !== 'string' || !roleId.trim()) return null;
  if (roleVersion !== undefined && (typeof roleVersion !== 'string' || !roleVersion.trim())) return null;
  return Object.freeze({
    roleId: roleId.trim(),
    ...(roleVersion !== undefined ? { roleVersion } : {}),
  });
}

/** 控制面本地 Run 与两类 Worker 投递使用同一解码、有效期与身份检查。 */
export function parseRunBindingFile(
  parsed: unknown,
  expectedRunId?: string,
  requireService = false,
): RunBindingResolution | undefined {
  if (!isRecord(parsed)) return undefined;
  let identity;
  try { identity = runBindingIdentity(parsed, requireService); } catch { return undefined; }
  if (identity && parsed.expiresAt === undefined) return undefined;
  const runId = parsed.runId;
  if (typeof runId !== 'string' || !runId) return undefined;
  // 一个 job 目录只有一个 Run 的绑定文件；请求其他 Run 一律失败关闭，绝不跨 Run 复用。
  if (expectedRunId !== undefined && runId !== expectedRunId) return undefined;
  // H01-01/REG-05：绑定有效期（dispatch 写入 Run 绑定的 validUntil）。过期即失败关闭——
  // 授权到期/撤回后不得继续用旧快照；字段缺席按 legacy 兼容处理，形状错误则拒绝。
  const expiresAt = parsed.expiresAt;
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== 'string') return undefined;
    const until = Date.parse(expiresAt);
    if (!Number.isFinite(until) || until <= Date.now()) return undefined;
  }
  const rawContext = parsed.context;
  const digest = parsed.snapshotDigest;
  if (!isRecord(rawContext) || typeof digest !== 'string' || !digest) return undefined;
  const pluginId = rawContext.pluginId;
  if (typeof pluginId !== 'string' || !pluginId) return undefined;
  for (const key of ['orgId', 'region', 'projectId'] as const) {
    if (identity || rawContext[key] !== undefined) {
      if (typeof rawContext[key] !== 'string' || !rawContext[key].trim()) return undefined;
    }
  }
  if (identity && !/^[a-f0-9]{64}$/.test(digest)) return undefined;
  const { scenario, edc, locale } = rawContext;
  if ((scenario !== undefined && typeof scenario !== 'string')
      || (edc !== undefined && typeof edc !== 'string')
      || (locale !== undefined && typeof locale !== 'string')) return undefined;
  const context = {
    pluginId,
    ...(rawContext.projectId !== undefined ? { projectId: String(rawContext.projectId) } : {}),
    ...(rawContext.orgId !== undefined ? { orgId: String(rawContext.orgId) } : {}),
    ...(rawContext.region !== undefined ? { region: String(rawContext.region) } : {}),
    ...(scenario !== undefined ? { scenario } : {}),
    ...(edc !== undefined ? { edc } : {}),
    ...(locale !== undefined ? { locale } : {}),
  };
  try { validateContext(context); } catch { return undefined; }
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
  const role = parseRunBindingRole(parsed.role);
  if (role === null) return undefined;
  // inputManifest 原样交给服务层解析：形状/摘要不符由 parseRunInputManifest 失败关闭，
  // 这里不重复实现（槽位可满足性只按服务端解析结果评估）。
  const rawManifest = parsed.inputManifest;
  const projected = {
    snapshot: { context, records, snapshotDigest: digest },
    context,
    ...(role !== undefined ? { role } : {}),
    ...(isRecord(rawManifest) ? { inputManifest: rawManifest as unknown as RunInputManifest } : {}),
  };
  return identity ? { ...projected, ...identity, snapshotDigest: digest } : projected;
}
