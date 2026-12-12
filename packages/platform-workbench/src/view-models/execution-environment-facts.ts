/** WB-08 执行环境区块的视图模型（纯数据，不依赖 React）。
 *
 *  设置页展示控制面 `GET /api/execution-environment` 给出的执行目录、执行节点与隔离方式。
 *  控制面尚未提供该路由（404）时入参为 null，provided 为 false，由界面明确显示「未提供」，
 *  不把「路由未提供」伪装成「未记录」或编造默认值。路径只是展示引用，不作授权依据。
 */

/** 执行环境展示字段标识。 */
export type ExecutionEnvironmentFactsKey = 'env.executionDirectory' | 'env.node' | 'env.isolation';

/** 字段顺序：执行目录、执行节点、隔离方式。 */
const FIELD_KEYS: readonly ExecutionEnvironmentFactsKey[] = [
  'env.executionDirectory',
  'env.node',
  'env.isolation',
];

/** 控制面返回的执行环境事实；字段缺省即该字段未记录。 */
export interface ExecutionEnvironmentFactsInput {
  /** 执行端执行目录（执行端事实，仅展示）。 */
  executionDirectory?: string;
  /** 执行节点标识。 */
  node?: string;
  /** 隔离方式（如容器、本机进程）。 */
  isolation?: string;
}

/** 一项展示字段：value 为 null 表示该项未记录。 */
export interface ExecutionEnvironmentFactsField {
  key: ExecutionEnvironmentFactsKey;
  value: string | null;
}

/** 视图：provided 为 false 表示控制面根本没有提供执行环境事实。 */
export interface ExecutionEnvironmentFactsView {
  provided: boolean;
  fields: readonly ExecutionEnvironmentFactsField[];
}

/** 显示值：非空字符串原样保留；缺省、空串一律 null，不编造内容。 */
function displayValue(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 三项执行环境事实；入参为 null 时 provided 为 false，三项值均为 null。 */
export function executionEnvironmentFactsView(
  input: ExecutionEnvironmentFactsInput | null,
): ExecutionEnvironmentFactsView {
  const values: Record<ExecutionEnvironmentFactsKey, string | undefined> = {
    'env.executionDirectory': input?.executionDirectory,
    'env.node': input?.node,
    'env.isolation': input?.isolation,
  };
  return {
    provided: input !== null,
    fields: FIELD_KEYS.map((key) => ({ key, value: displayValue(values[key]) })),
  };
}
