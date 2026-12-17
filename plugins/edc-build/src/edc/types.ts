/** EDC 构建适配器接口：族 → BuildSpec 双向转换＋基准维度（10 维，见 kernel/benchmark.ts）。
 *  未实现族的方法实现必须抛 code='EDC_ADAPTER_NOT_IMPLEMENTED'（fail-closed），绝不猜测族格式。 */
import type { BuildSpec } from '../model/build-spec.js';

export interface DimensionResult { id: string; convention: string; a: string; b: string; consistent: boolean }

export interface EdcBuildAdapter {
  readonly familyId: string;
  /** false=占位适配器：parseTemplate/emit/dimensions 全部抛 EDC_ADAPTER_NOT_IMPLEMENTED。 */
  readonly isImplemented: boolean;
  /** 解析该族导出的模板/已建 ALS（Buffer）→ 规范化 BuildSpec。 */
  parseTemplate(buffer: Buffer): Promise<BuildSpec>;
  /** 把 BuildSpec 写出为该族可导入的模板包。 */
  emit(spec: BuildSpec): Promise<Buffer>;
  /** 该族视角下的 10 维处理方式对比（通常转调内核 benchmark）。 */
  dimensions(a: BuildSpec, b: BuildSpec): DimensionResult[];
}
