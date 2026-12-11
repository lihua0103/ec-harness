/** WB-03 覆盖矩阵的视图模型（纯数据，不依赖 React）。
 *
 *  按 插件 × 场景族 × 页集合 × EDC 族 展示 ACTIVE/CANDIDATE 基数、验证器与空白格；
 *  分母来自基线完整规则行集，零分母格如实显示「不可估计」（not-estimable），
 *  缺事实的格如实为空白，不编造基数。
 */

/** 一格的覆盖事实（来自知识服务，输入只读）。 */
export interface CoverageMatrixFact {
  /** 插件 id。 */
  pluginId: string;
  /** 场景族。 */
  scenarioFamily: string;
  /** 页集合（EC/FEC/MR/Dynamic/FORMAT 等）。 */
  pageSet: string;
  /** EDC 族。 */
  edcFamily: string;
  /** ACTIVE 基数。 */
  active: number;
  /** CANDIDATE 基数。 */
  candidate: number;
  /** 验证器清单。 */
  validators?: readonly string[];
  /** 分母：基线完整规则行集的行数；0 表示没有可估分母。 */
  denominator: number;
}

/** 覆盖矩阵输入：四个维度的轴与已知事实。 */
export interface CoverageMatrixInput {
  pluginIds: readonly string[];
  scenarioFamilies: readonly string[];
  pageSets: readonly string[];
  edcFamilies: readonly string[];
  facts?: readonly CoverageMatrixFact[];
}

/** 格状态：counted 可估计；not-estimable 零分母（显示「不可估计」）。 */
export type CoverageCellStatus = 'counted' | 'not-estimable';

/** 不可估计状态的文案键（与 view-model-strings 的键一致）。 */
export type CoverageMatrixStatusKey = 'coverage.matrix.notEstimable';

/** 覆盖矩阵的一格。 */
export interface CoverageMatrixCell {
  /** 插件 id。 */
  pluginId: string;
  /** 场景族。 */
  scenarioFamily: string;
  /** 页集合。 */
  pageSet: string;
  /** EDC 族。 */
  edcFamily: string;
  /** ACTIVE 基数。 */
  active: number;
  /** CANDIDATE 基数。 */
  candidate: number;
  /** 验证器清单。 */
  validators: readonly string[];
  /** 空白格：ACTIVE 与 CANDIDATE 基数都为 0 且没有验证器。 */
  blank: boolean;
  /** 分母（基线完整规则行集行数）。 */
  denominator: number;
  /** 格状态。 */
  status: CoverageCellStatus;
}

const cellKey = (pluginId: string, scenarioFamily: string, pageSet: string, edcFamily: string): string =>
  `${pluginId}|${scenarioFamily}|${pageSet}|${edcFamily}`;

/** 维度轴：去空白项、去重，保持首次出现顺序。 */
function axis(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    list.push(trimmed);
  }
  return list;
}

/** 基数：非有限或负数一律按 0，不放大也不缩小。 */
function count(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/** 构建覆盖矩阵：四维笛卡尔积每格一条；缺事实的格为空白且不可估计；同格多条事实取首条。 */
export function buildCoverageMatrix(input: CoverageMatrixInput): CoverageMatrixCell[] {
  const facts = new Map<string, CoverageMatrixFact>();
  for (const fact of input.facts ?? []) {
    const dims = [fact.pluginId, fact.scenarioFamily, fact.pageSet, fact.edcFamily].map((dim) => dim.trim());
    if (dims.some((dim) => dim === '')) continue;
    const key = cellKey(dims[0], dims[1], dims[2], dims[3]);
    if (!facts.has(key)) facts.set(key, fact);
  }

  const cells: CoverageMatrixCell[] = [];
  for (const pluginId of axis(input.pluginIds)) {
    for (const scenarioFamily of axis(input.scenarioFamilies)) {
      for (const pageSet of axis(input.pageSets)) {
        for (const edcFamily of axis(input.edcFamilies)) {
          const fact = facts.get(cellKey(pluginId, scenarioFamily, pageSet, edcFamily));
          if (fact === undefined) {
            cells.push({
              pluginId,
              scenarioFamily,
              pageSet,
              edcFamily,
              active: 0,
              candidate: 0,
              validators: [],
              blank: true,
              denominator: 0,
              status: 'not-estimable',
            });
            continue;
          }
          const active = count(fact.active);
          const candidate = count(fact.candidate);
          const validators = (fact.validators ?? []).filter((validator) => validator.trim() !== '');
          const denominator = count(fact.denominator);
          cells.push({
            pluginId,
            scenarioFamily,
            pageSet,
            edcFamily,
            active,
            candidate,
            validators,
            blank: active === 0 && candidate === 0 && validators.length === 0,
            denominator,
            status: denominator > 0 ? 'counted' : 'not-estimable',
          });
        }
      }
    }
  }
  return cells;
}
