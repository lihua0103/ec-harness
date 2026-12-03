/** KT-0h / 架构 §15：读取边界的实现口径。
 *
 *  边界目标是"生成 Run 不用标准答案"，实现方式是**部署层受控文件清单**：
 *  清单由 IT/执行环境声明（部署资产，不是插件配置、不进知识库），按 Run 声明可读面；
 *  识别以内容摘要为准——文件名/路径/改名/移动都不影响判定，也不存在"按名称拒读"。
 *  插件工具保持零判定（如实读取）；平台只声明"该 Run 的可读面是什么"并留审计。
 *
 *  失败关闭但不退回拒读：清单缺失/损坏 → BOUNDARY_NOT_ENFORCED（如实标注能力未生效），
 *  不阻断正常生成，也不由插件兜底拦截。
 */
import { createHash } from 'node:crypto';
import { PlatformError } from './registry.js';

export interface ControlledFileEntry {
  /** 逻辑名（人读标识，不参与判定）。 */
  logicalName: string;
  /** 文件内容 sha256（小写 hex）；判定只看这个，改名/移动不失效。 */
  contentDigest: string;
  /** 可见的 Run 范围：runId 列表，或 '*' 表示评分端跨 Run 可见。 */
  visibleRunScopes: string[];
}

export interface ControlledFileManifest {
  entries: ControlledFileEntry[];
  /** 清单摘要（规范化后的条目串 sha256）：回执与漂移检测用。 */
  digest: string;
}

export type BoundaryStatus = 'DECLARED' | 'BOUNDARY_NOT_ENFORCED';

export interface RunReadScope {
  status: BoundaryStatus;
  manifestDigest: string | null;
  /** 该 Run 可见的逻辑名（不含内容）。 */
  visible: string[];
  /** 该 Run 不可见的逻辑名（仅标识，用于核对母本是否被正确排除）。 */
  excluded: string[];
}

const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);

/** 部署清单的封闭校验：未知形状/重复/空范围一律拒绝，不做静默容错。 */
export function parseControlledFileManifest(raw: unknown): ControlledFileManifest {
  if (raw === undefined || raw === null) throw new PlatformError('CONTROLLED_FILES_INVALID');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlatformError('CONTROLLED_FILES_INVALID');
  const files = (raw as Record<string, unknown>).files;
  if (!Array.isArray(files) || files.length === 0) throw new PlatformError('CONTROLLED_FILES_INVALID');
  const entries: ControlledFileEntry[] = [];
  const names = new Set<string>();
  for (const item of files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new PlatformError('CONTROLLED_FILES_INVALID');
    const entry = item as Record<string, unknown>;
    const { logicalName, contentDigest, visibleRunScopes } = entry;
    if (typeof logicalName !== 'string' || !logicalName.trim() || logicalName.length > 200) {
      throw new PlatformError('CONTROLLED_FILES_INVALID');
    }
    if (!isDigest(contentDigest)) throw new PlatformError('CONTROLLED_FILES_INVALID');
    if (!Array.isArray(visibleRunScopes) || visibleRunScopes.length === 0
        || visibleRunScopes.some((scope) => typeof scope !== 'string' || !scope.trim())) {
      throw new PlatformError('CONTROLLED_FILES_INVALID');
    }
    const name = logicalName.trim();
    if (names.has(name)) throw new PlatformError('CONTROLLED_FILES_DUPLICATE');
    names.add(name);
    entries.push({
      logicalName: name,
      contentDigest: contentDigest.toLowerCase(),
      visibleRunScopes: [...new Set(visibleRunScopes.map((scope) => (scope as string).trim()))],
    });
  }
  const normalized = entries
    .map((entry) => [entry.logicalName, entry.contentDigest, [...entry.visibleRunScopes].sort()])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  return { entries, digest };
}

/** 解析某 Run 的可读面。清单缺失 → BOUNDARY_NOT_ENFORCED（诚实标注，不猜）。 */
export function resolveRunReadScope(manifest: ControlledFileManifest | null, runId: string): RunReadScope {
  if (!manifest) return { status: 'BOUNDARY_NOT_ENFORCED', manifestDigest: null, visible: [], excluded: [] };
  const visible: string[] = [];
  const excluded: string[] = [];
  for (const entry of manifest.entries) {
    const scoped = entry.visibleRunScopes.includes('*') || entry.visibleRunScopes.includes(runId);
    (scoped ? visible : excluded).push(entry.logicalName);
  }
  return { status: 'DECLARED', manifestDigest: manifest.digest, visible, excluded };
}

export type FileVerification = 'MATCH' | 'MISMATCH' | 'NOT_DECLARED' | 'SCOPE_EXCLUDED';

/** 以内容摘要核对文件是否属于该 Run 的可读面（不看文件名/路径）。 */
export function verifyControlledFile(
  manifest: ControlledFileManifest | null,
  runId: string,
  logicalName: string,
  bytes: Uint8Array,
): FileVerification {
  if (!manifest) return 'NOT_DECLARED';
  const entry = manifest.entries.find((item) => item.logicalName === logicalName);
  if (!entry) return 'NOT_DECLARED';
  if (!entry.visibleRunScopes.includes('*') && !entry.visibleRunScopes.includes(runId)) return 'SCOPE_EXCLUDED';
  return createHash('sha256').update(bytes).digest('hex') === entry.contentDigest ? 'MATCH' : 'MISMATCH';
}

/** 读取事实登记：只留证（Run×工具×逻辑名×摘要×时刻），不阻断读取、不做门禁。 */
export interface ReadReceipt {
  runId: string;
  tool: string;
  logicalName: string;
  contentDigest: string;
  at: string;
}

const RECEIPT_KEYS = new Set(['runId', 'tool', 'logicalName', 'contentDigest', 'at']);

/** 回执封闭校验：未知键/缺字段/非摘要/非时刻一律拒绝；不做静默裁剪（留证必须是事实）。 */
export function parseReadReceipt(raw: unknown): ReadReceipt {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlatformError('READ_RECEIPT_INVALID');
  const value = raw as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!RECEIPT_KEYS.has(key)) throw new PlatformError('READ_RECEIPT_INVALID', `未知字段 ${key}`);
  }
  const { runId, tool, logicalName, contentDigest, at } = value;
  for (const field of [runId, tool, logicalName]) {
    if (typeof field !== 'string' || !field.trim() || field.length > 200) {
      throw new PlatformError('READ_RECEIPT_INVALID');
    }
  }
  if (!isDigest(contentDigest)) throw new PlatformError('READ_RECEIPT_INVALID', 'contentDigest 必须是 64 位十六进制摘要');
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new PlatformError('READ_RECEIPT_INVALID', 'at 必须是可解析的时刻');
  return {
    runId: (runId as string).trim(),
    tool: (tool as string).trim(),
    logicalName: (logicalName as string).trim(),
    contentDigest: contentDigest.toLowerCase(),
    at: new Date(at).toISOString(),
  };
}

/** 读取取证结论：把回执按内容摘要归到「可见读 / 排除读 / 清单外读」三档。
 *  排除读=该 Run 声明不可见的文件被读到（事实登记，不改判定）；清单缺失时全部落清单外。 */
export interface ReadEvidence {
  status: BoundaryStatus;
  manifestDigest: string | null;
  visibleRead: string[];
  excludedRead: string[];
  undeclaredRead: string[];
  receipts: number;
}

export function evaluateReadEvidence(
  manifest: ControlledFileManifest | null,
  runId: string,
  receipts: readonly ReadReceipt[],
): ReadEvidence {
  const visibleRead: string[] = [];
  const excludedRead: string[] = [];
  const undeclaredRead: string[] = [];
  for (const receipt of receipts) {
    const entry = manifest?.entries.find((item) => item.contentDigest === receipt.contentDigest);
    if (!entry) {
      undeclaredRead.push(receipt.logicalName);
      continue;
    }
    const scoped = entry.visibleRunScopes.includes('*') || entry.visibleRunScopes.includes(runId);
    (scoped ? visibleRead : excludedRead).push(receipt.logicalName);
  }
  return {
    status: manifest ? 'DECLARED' : 'BOUNDARY_NOT_ENFORCED',
    manifestDigest: manifest?.digest ?? null,
    visibleRead,
    excludedRead,
    undeclaredRead,
    receipts: receipts.length,
  };
}
