/** WB-08 执行环境与目录可见性的视图模型（纯数据，不依赖 React）。
 *
 *  客户端传入的路径只是待校验的引用，不作为授权依据；授权由执行端在运行前按执行端
 *  事实另行完成。本模块不做授权，返回结构里只有展示字段，没有任何授权相关字段。
 */

/** 一次运行的执行环境来源信息；各字段都可能缺省，缺省即如实显示「未知」。 */
export interface ExecutionEnvironmentInput {
  /** 执行节点标识。 */
  node?: string;
  /** 执行位置描述。 */
  location?: string;
  /** 执行端工作目录（执行端事实，仅展示）。 */
  workDirectory?: string;
  /** 执行端执行目录（执行端事实，仅展示；与工作目录、执行位置分开记录）。 */
  executionDirectory?: string;
  /** 资料引用列表（客户端引用不等于授权路径）。 */
  materialReferences?: readonly string[];
  /** 输出路径（执行端事实，仅展示）。 */
  outputPath?: string;
}

/** 展示字段的文案键（与 view-model-strings 的键一致）。 */
export type ExecutionEnvironmentFieldKey =
  | 'env.node'
  | 'env.location'
  | 'env.workDirectory'
  | 'env.executionDirectory'
  | 'env.materialReferences'
  | 'env.outputPath';

/** 展示字段：value 为 null 表示该项未记录，界面显示「未知」。 */
export interface ExecutionEnvironmentField {
  key: ExecutionEnvironmentFieldKey;
  value: string | null;
}

const FIELD_KEYS: readonly ExecutionEnvironmentFieldKey[] = [
  'env.node',
  'env.location',
  'env.workDirectory',
  'env.executionDirectory',
  'env.materialReferences',
  'env.outputPath',
];

/** 显示值：非空字符串原样保留；缺省、空串、空列表一律 null，不编造内容。 */
function displayValue(value: string | readonly string[] | undefined): string | null {
  if (typeof value === 'string') return value.trim() !== '' ? value : null;
  if (Array.isArray(value)) {
    const items = value.filter((item) => typeof item === 'string' && item.trim() !== '');
    return items.length > 0 ? items.join('; ') : null;
  }
  return null;
}

/** 六项执行环境信息（节点/位置/工作目录/执行目录/资料引用/输出路径）各占一条；缺项如实为 null。 */
export function executionEnvironmentView(run: ExecutionEnvironmentInput): ExecutionEnvironmentField[] {
  const values: Record<ExecutionEnvironmentFieldKey, string | readonly string[] | undefined> = {
    'env.node': run.node,
    'env.location': run.location,
    'env.workDirectory': run.workDirectory,
    'env.executionDirectory': run.executionDirectory,
    'env.materialReferences': run.materialReferences,
    'env.outputPath': run.outputPath,
  };
  return FIELD_KEYS.map((key) => ({ key, value: displayValue(values[key]) }));
}
