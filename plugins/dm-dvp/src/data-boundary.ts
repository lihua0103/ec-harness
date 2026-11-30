/** 数据安全开关（手动维护，与模型无关）。
 *
 *  2026-11-24 用户定调：数据安全应是用户自己决定开/关的开关，不该跟着"模型是不是公司的"自动变。
 *  （之前按模型目录自动判定的做法已废弃——换模型会悄悄改变行为，等于替用户做了决定。）
 *
 *  开关文件：`.runtime/data-boundary.json`（仓库根下，手动维护）
 *    { "dataSecurity": true | false }
 *    - true（默认；文件缺失或写错也按此）：脱敏边界生效——Cover / Approval 不读，
 *      TEST CASE 受试者号与 DM/DBD 评审意见只计数，通用读取工具拒读 DVP 模板工作簿；
 *    - false：全量可读，以上内容原值返回。
 *  改开关：node .runtime/data-boundary.cjs on|off|status [--restart]
 *  工具描述与插件提示词在插件加载时按开关选定，所以改完要重启 WebUI 才完全生效；
 *  解析/读取类函数每次调用都读开关。环境变量 DM_DATA_BOUNDARY=full|redacted 仅用于测试覆盖。
 *
 *  F03 配置链（与 packages/platform-control/src/data-boundary.ts 逐字一致，改一处必须同步）：
 *  1. `EC_DATA_BOUNDARY_FILE`（平台/部署显式路径）
 *  2. `DM_DATA_BOUNDARY_FILE`（历史变量，同一含义，仅作兼容）
 *  3. 仓库根 `.runtime/data-boundary.json`
 *  DM_DATA_BOUNDARY 只覆盖模式、不改文件；插件加载时会写下 `data-boundary.status.json`，
 *  平台设置页据此区分「已保存」「待重新加载」「执行端已确认」，不再把保存值当作生效证明。 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DataBoundaryMode = 'redacted' | 'full';
export type DataBoundarySource = 'env:EC_DATA_BOUNDARY_FILE' | 'env:DM_DATA_BOUNDARY_FILE' | 'default';

/** 仓库根下的开关文件；源码（src/）与构建产物（dist/）到仓库根的相对深度相同。 */
const repoDataBoundaryFile = (): string =>
  fileURLToPath(new URL('../../../.runtime/data-boundary.json', import.meta.url));

/** 兼容导出：模块加载时的默认路径。读取请用调用时解析的 `dataBoundaryConfig()`。 */
export const DATA_BOUNDARY_FILE = process.env.DM_DATA_BOUNDARY_FILE || repoDataBoundaryFile();

export interface DataBoundaryConfig {
  file: string;
  source: DataBoundarySource;
  exists: boolean;
  /** 文件里保存的值（缺失/损坏按 true）。 */
  dataSecurity: boolean;
  /** 文件字节的 SHA-256；缺失时为 null。 */
  digest: string | null;
  savedAt: string | null;
  /** 实际采用的模式：DM_DATA_BOUNDARY 覆盖优先，否则取文件值。 */
  mode: DataBoundaryMode;
  modeOverride: 'full' | 'redacted' | null;
}

export interface DataBoundaryLoadStatus {
  schemaVersion: 1;
  pluginId: string;
  pluginVersion?: string;
  mode: DataBoundaryMode;
  dataSecurity: boolean;
  source: string;
  file: string;
  fileDigest: string | null;
  fileSavedAt: string | null;
  loadedAt: string;
  modeOverride: 'full' | 'redacted' | null;
}

/** 与平台端相同的解析顺序；`DM_DATA_BOUNDARY` 只影响模式，不改变文件来源。 */
export function dataBoundaryConfig(): DataBoundaryConfig {
  const explicit = process.env.EC_DATA_BOUNDARY_FILE;
  const legacy = process.env.DM_DATA_BOUNDARY_FILE;
  const file = explicit
    ? resolve(explicit)
    : legacy
      ? resolve(legacy)
      : repoDataBoundaryFile();
  const source: DataBoundarySource = explicit
    ? 'env:EC_DATA_BOUNDARY_FILE'
    : legacy
      ? 'env:DM_DATA_BOUNDARY_FILE'
      : 'default';
  let dataSecurity = true;
  let digest: string | null = null;
  let savedAt: string | null = null;
  try {
    const bytes = readFileSync(file);
    dataSecurity = JSON.parse(bytes.toString('utf8'))?.dataSecurity !== false;
    digest = createHash('sha256').update(bytes).digest('hex');
    savedAt = statSync(file).mtime.toISOString();
  } catch {
    /* 没有开关文件或文件损坏 = 数据安全开启（安全默认） */
  }
  const env = process.env.DM_DATA_BOUNDARY;
  const modeOverride = env === 'full' || env === 'redacted' ? env : null;
  return {
    file,
    source,
    exists: digest !== null,
    dataSecurity,
    digest,
    savedAt,
    mode: modeOverride ?? (dataSecurity ? 'redacted' : 'full'),
    modeOverride,
  };
}

export function dataBoundaryMode(): DataBoundaryMode {
  return dataBoundaryConfig().mode;
}

/** 关闭数据安全时为 true：工作簿内容（含 Cover / Approval / TEST CASE / 评审意见）原值返回。 */
export const fullAccess = (): boolean => dataBoundaryMode() === 'full';

export const DATA_BOUNDARY_FULL_NOTICE =
  'DATA_BOUNDARY_FULL：本部署已关闭数据安全开关（.runtime/data-boundary.json 的 dataSecurity=false），工作簿内容（含 Cover / Approval / TEST CASE / 评审意见）全量返回。';

/** 状态文件位置：与开关文件同目录，平台端读取同一位置。 */
export function dataBoundaryStatusFile(file: string): string {
  return join(dirname(file), 'data-boundary.status.json');
}

/** 插件加载时写下实际采用的配置与文件摘要。best-effort：写不进去只影响界面确认，绝不影响
 *  数据边界本身（开关仍按文件读取）。带 `DM_DATA_BOUNDARY` 环境覆盖时不写——那是测试/诊断
 *  逃逸口，不是部署配置文件；平台应看到「未上报」，而不是一个假的「已确认」。 */
export function recordDataBoundaryLoad(pluginId: string, pluginVersion?: string): DataBoundaryLoadStatus {
  const config = dataBoundaryConfig();
  const status: DataBoundaryLoadStatus = {
    schemaVersion: 1,
    pluginId,
    ...(pluginVersion ? { pluginVersion } : {}),
    mode: config.mode,
    dataSecurity: config.mode !== 'full',
    source: config.source,
    file: isAbsolute(config.file) ? config.file : resolve(config.file),
    fileDigest: config.digest,
    fileSavedAt: config.savedAt,
    loadedAt: new Date().toISOString(),
    modeOverride: config.modeOverride,
  };
  if (config.modeOverride !== null) return status;
  try {
    const target = dataBoundaryStatusFile(config.file);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`);
    renameSync(tmp, target);
  } catch {
    /* 状态文件写失败：如实留给平台显示「未上报」，不伪报执行端已确认 */
  }
  return status;
}
