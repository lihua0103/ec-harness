/** 基准内核（维度表驱动）：维度定义在 benchmark-dimensions.ts（19 维盲定义，2026-12-16 换入；
 *  口径已冻结，调整须经重新盲定义与重新测量）。本文件只遍历维度表：consistent = describe(a) === describe(b)；
 *  每维是单个 spec 的类别描述，与项目大小无关。 */
import type { BuildSpec } from '../model/build-spec.js';
import type { DimensionResult } from '../edc/types.js';
import { BENCHMARK_DIMENSIONS } from './benchmark-dimensions.js';

export type { DimensionResult };

export interface Residual { id: string; convention: string; a: string; b: string }
export interface BenchmarkResult {
  dimensions: DimensionResult[];
  consistencyRate: number;
  residuals: Residual[];
}

export function benchmark(a: BuildSpec, b: BuildSpec): BenchmarkResult {
  const dimensions = BENCHMARK_DIMENSIONS.map(({ id, convention, describe }) => {
    const va = describe(a);
    const vb = describe(b);
    return { id, convention, a: va, b: vb, consistent: va === vb };
  });
  const consistent = dimensions.filter((dimension) => dimension.consistent).length;
  const residuals = dimensions
    .filter((dimension) => !dimension.consistent)
    .map(({ id, convention, a: va, b: vb }) => ({ id, convention, a: va, b: vb }));
  return { dimensions, consistencyRate: Number((consistent / dimensions.length).toFixed(4)), residuals };
}

/** 供框架测试断言维度表规模/顺序。 */
export { BENCHMARK_DIMENSIONS };
