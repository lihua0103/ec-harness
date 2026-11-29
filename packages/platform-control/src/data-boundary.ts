/** 数据安全开关的服务端读写（平台设置页用）。与模型无关，由用户自己决定开/关。
 *
 *  开关文件与命令行（`.runtime/data-boundary.cjs on|off|status`）和 dm-dvp 插件
 *  （`plugins/dm-dvp/src/data-boundary.ts`）共用同一个文件：`.runtime/data-boundary.json`
 *    { "_comment": "...", "dataSecurity": true | false }
 *  - true（默认；文件缺失或损坏也按此）：脱敏边界生效——Cover / Approval 不读，
 *    TEST CASE 受试者号与 DM/DBD 评审意见只计数，通用读取工具拒读 DVP 模板工作簿；
 *  - false：全量可读，以上内容原值返回。
 *
 *  F03 配置链（两端逐字一致的约定，改一处必须同步 plugins/dm-dvp/src/data-boundary.ts）：
 *  1. `EC_DATA_BOUNDARY_FILE`（平台/部署显式路径）
 *  2. `DM_DATA_BOUNDARY_FILE`（历史变量，同一含义，仅作兼容）
 *  3. 仓库根 `.runtime/data-boundary.json`
 *  DVP 端另有测试专用 `DM_DATA_BOUNDARY=full|redacted`，只覆盖模式、不改变文件；它是否生效
 *  由消费端状态文件（`data-boundary.status.json`）如实上报，平台不会假装确认。
 *
 *  保存设置 ≠ 执行端已采用：工具描述与插件提示词在插件加载时按开关选定，所以改完要重启
 *  WebUI 才完全生效。`readDataBoundaryConsumer` 读取执行端加载时写下的状态，用于界面区分
 *  「已保存」「待重新加载」「执行端已确认」。 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DATA_BOUNDARY_COMMENT = '数据安全开关（手动维护，与模型无关）。dataSecurity=true：脱敏边界生效（Cover/Approval 不读，TEST CASE 与 DM/DBD 评审意见只计数，通用读取工具拒读 DVP 模板）；false：全量可读。改后需重启 WebUI 才完全生效。改法：平台设置页「数据安全」卡片，或命令 node .runtime/data-boundary.cjs on|off|status [--restart]';

/** 仓库根下的开关文件；源码（src/）与构建产物（dist/）到仓库根的相对深度相同。 */
const repoDataBoundaryFile = (): string =>
  fileURLToPath(new URL('../../../.runtime/data-boundary.json', import.meta.url));

/** 兼容导出：模块加载时的默认路径。读取/写入请用 `resolveDataBoundaryFile()`（调用时解析）。 */
export const DEFAULT_DATA_BOUNDARY_FILE = process.env.EC_DATA_BOUNDARY_FILE || repoDataBoundaryFile();

export type DataBoundarySource = 'argument' | 'env:EC_DATA_BOUNDARY_FILE' | 'env:DM_DATA_BOUNDARY_FILE' | 'default';

export interface DataBoundaryState {
  /** true = 数据安全开启（脱敏边界生效）。 */
  dataSecurity: boolean;
  file: string;
  /** 解析出的文件来源，界面据此说明「保存到哪里」。 */
  source: DataBoundarySource;
  /** 开关文件是否存在；不存在时按开启处理。 */
  exists: boolean;
  /** 文件字节的 SHA-256；文件缺失或不可读时为 null。执行端确认以摘要比对，不只看布尔值。 */
  digest: string | null;
  /** 文件最后修改时间（ISO）；文件缺失时为 null。 */
  savedAt: string | null;
}

/** One precedence chain for the control plane and the DVP executor (F03). */
export function resolveDataBoundaryFile(file?: string): { file: string; source: DataBoundarySource } {
  if (file) return { file: resolve(file), source: 'argument' };
  const explicit = process.env.EC_DATA_BOUNDARY_FILE;
  if (explicit) return { file: resolve(explicit), source: 'env:EC_DATA_BOUNDARY_FILE' };
  const legacy = process.env.DM_DATA_BOUNDARY_FILE;
  if (legacy) return { file: resolve(legacy), source: 'env:DM_DATA_BOUNDARY_FILE' };
  return { file: repoDataBoundaryFile(), source: 'default' };
}

/** 执行端（dm-dvp 插件）加载时写下的状态文件；与开关文件同目录。 */
export function dataBoundaryStatusFile(file: string): string {
  return join(dirname(file), 'data-boundary.status.json');
}

export interface DataBoundaryConsumerStatus {
  schemaVersion: 1;
  pluginId: string;
  pluginVersion?: string;
  /** 执行端实际采用的模式（环境覆盖时可能不同于文件值）。 */
  mode: 'redacted' | 'full';
  dataSecurity: boolean;
  source: string;
  file: string;
  fileDigest: string | null;
  fileSavedAt: string | null;
  loadedAt: string;
  modeOverride: 'full' | 'redacted' | null;
}

const fileDigest = (file: string): { digest: string | null; savedAt: string | null } => {
  try {
    return {
      digest: createHash('sha256').update(readFileSync(file)).digest('hex'),
      savedAt: statSync(file).mtime.toISOString(),
    };
  } catch {
    return { digest: null, savedAt: null };
  }
};

export function readDataBoundary(file?: string): DataBoundaryState {
  const resolved = resolveDataBoundaryFile(file);
  let dataSecurity = true;
  try {
    dataSecurity = JSON.parse(readFileSync(resolved.file, 'utf8'))?.dataSecurity !== false;
  } catch {
    dataSecurity = true; // 文件缺失或损坏 = 数据安全开启（安全默认）
  }
  return { dataSecurity, ...resolved, exists: existsSync(resolved.file), ...fileDigest(resolved.file) };
}

/** 读取执行端状态。缺失、损坏或形状不符时返回 null——界面只能显示「未上报」，不能推断已生效。 */
export function readDataBoundaryConsumer(file?: string): DataBoundaryConsumerStatus | null {
  const resolved = resolveDataBoundaryFile(file);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(dataBoundaryStatusFile(resolved.file), 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const mode = value.mode;
  if (
    value.schemaVersion !== 1 ||
    typeof value.pluginId !== 'string' ||
    value.pluginId.length === 0 ||
    (mode !== 'redacted' && mode !== 'full') ||
    typeof value.dataSecurity !== 'boolean' ||
    typeof value.source !== 'string' ||
    typeof value.file !== 'string' ||
    !isAbsolute(value.file) ||
    typeof value.loadedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.loadedAt)) ||
    !(value.fileDigest === null || (typeof value.fileDigest === 'string' && /^[a-f0-9]{64}$/.test(value.fileDigest))) ||
    !(value.fileSavedAt === null || typeof value.fileSavedAt === 'string') ||
    !(value.modeOverride === null || value.modeOverride === 'full' || value.modeOverride === 'redacted')
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    pluginId: value.pluginId,
    ...(typeof value.pluginVersion === 'string' ? { pluginVersion: value.pluginVersion } : {}),
    mode,
    dataSecurity: value.dataSecurity,
    source: value.source,
    file: value.file,
    fileDigest: value.fileDigest as string | null,
    fileSavedAt: value.fileSavedAt as string | null,
    loadedAt: value.loadedAt,
    modeOverride: value.modeOverride as 'full' | 'redacted' | null,
  };
}

export type DataBoundaryConfirmationReason =
  | 'CONSUMER_STATUS_MISSING'
  | 'CONSUMER_FILE_MISMATCH'
  | 'CONSUMER_RELOAD_REQUIRED'
  | 'CONSUMER_MODE_MISMATCH';

/** 保存值是否已被执行端实际采用。只有摘要与模式都一致才算确认；其余一律给出具体原因。 */
export function confirmDataBoundary(
  state: DataBoundaryState,
  consumer: DataBoundaryConsumerStatus | null,
): { confirmed: boolean; reason: DataBoundaryConfirmationReason | null } {
  if (!consumer) return { confirmed: false, reason: 'CONSUMER_STATUS_MISSING' };
  if (consumer.file !== state.file) return { confirmed: false, reason: 'CONSUMER_FILE_MISMATCH' };
  if (consumer.fileDigest !== state.digest) return { confirmed: false, reason: 'CONSUMER_RELOAD_REQUIRED' };
  if (consumer.dataSecurity !== state.dataSecurity) return { confirmed: false, reason: 'CONSUMER_MODE_MISMATCH' };
  return { confirmed: true, reason: null };
}

/** 写入开关（保留文件里的其他键；原子写）。返回写入后的状态。 */
export function writeDataBoundary(dataSecurity: boolean, file?: string): DataBoundaryState {
  const resolved = resolveDataBoundaryFile(file);
  let extra: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(resolved.file, 'utf8')) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object') {
      extra = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== '_comment' && key !== 'dataSecurity'));
    }
  } catch {
    /* 没有旧文件或旧文件损坏：按全新写入 */
  }
  mkdirSync(dirname(resolved.file), { recursive: true });
  const tmp = `${resolved.file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ _comment: DATA_BOUNDARY_COMMENT, ...extra, dataSecurity }, null, 2)}\n`);
  renameSync(tmp, resolved.file);
  return readDataBoundary(resolved.file);
}
