/** 控制面 → 工作台的覆盖矩阵入参纯映射（只做字段映射，不读库、不写库、无副作用）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/coverage-matrix.ts 的
 *  `CoverageMatrixInput`（`buildCoverageMatrix` 的入参同构）。控制面不 import 工作台包，
 *  这里只做结构相同的镜像；覆盖事实形状同知识包的覆盖事实（同构镜像，不 import 知识包）。
 *  知识包响应里的 skipped（因知识缺失被跳过的条目数）不属于矩阵入参形状，不在响应体中携带。
 */

/** 一条覆盖事实（同知识包 CoverageFact 的镜像形状）。 */
export interface CoverageFact {
  /** 插件 id。 */
  readonly pluginId: string;
  /** 场景族。 */
  readonly scenarioFamily: string;
  /** 页集合（EC/FEC/MR/Dynamic/FORMAT 等）。 */
  readonly pageSet: string;
  /** EDC 族。 */
  readonly edcFamily: string;
  /** 规则行状态：ACTIVE 已生效，CANDIDATE 候选。 */
  readonly state: 'ACTIVE' | 'CANDIDATE';
  /** 所属知识条目 id。 */
  readonly knowledgeId: string;
  /** 该行的验证器清单。 */
  readonly validators: readonly string[];
}

/** 一格的覆盖事实（工作台 CoverageMatrixFact 的镜像形状）。 */
export interface CoverageMatrixFact {
  /** 插件 id。 */
  readonly pluginId: string;
  /** 场景族。 */
  readonly scenarioFamily: string;
  /** 页集合。 */
  readonly pageSet: string;
  /** EDC 族。 */
  readonly edcFamily: string;
  /** ACTIVE 基数。 */
  readonly active: number;
  /** CANDIDATE 基数。 */
  readonly candidate: number;
  /** 验证器清单（该格 ACTIVE 行并集去重升序；没有则不给）。 */
  readonly validators?: readonly string[];
  /** 分母：该 (插件, 场景族) 下页集合 × EDC 族的组合数。 */
  readonly denominator: number;
}

/** 覆盖矩阵输入（工作台 CoverageMatrixInput 的镜像形状）：四个维度的轴与已知事实。 */
export interface CoverageMatrixInput {
  /** 插件轴（去重升序）。 */
  readonly pluginIds: readonly string[];
  /** 场景族轴（去重升序）。 */
  readonly scenarioFamilies: readonly string[];
  /** 页集合轴（去重升序）。 */
  readonly pageSets: readonly string[];
  /** EDC 族轴（去重升序）。 */
  readonly edcFamilies: readonly string[];
  /** 聚合后的一格一条事实；没有事实为空数组。 */
  readonly facts?: readonly CoverageMatrixFact[];
}

/** 去重并升序。 */
function ascending(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** 聚合中的一格：按状态计基数，验证器只收 ACTIVE 行。 */
interface UnitAggregate {
  readonly pluginId: string;
  readonly scenarioFamily: string;
  readonly pageSet: string;
  readonly edcFamily: string;
  active: number;
  candidate: number;
  readonly validators: Set<string>;
}

/** 由知识包覆盖事实推导工作台矩阵入参：四轴取事实中出现过的值（去重升序），同一
 *  (插件, 场景族, 页集合, EDC 族) 聚合为一格——active/candidate 按状态计数，验证器取
 *  ACTIVE 行并集（去重升序，空则不给），分母为该 (插件, 场景族) 下页集合 × EDC 族的
 *  组合数。没有任何事实时四轴与 facts 都是空数组。纯函数，任何输入都不抛错。 */
export function coverageMatrixInputOf(input: { facts: readonly CoverageFact[]; skipped: number }): CoverageMatrixInput {
  const pluginIds = ascending(input.facts.map((fact) => fact.pluginId));
  const scenarioFamilies = ascending(input.facts.map((fact) => fact.scenarioFamily));
  const pageSets = ascending(input.facts.map((fact) => fact.pageSet));
  const edcFamilies = ascending(input.facts.map((fact) => fact.edcFamily));

  // (插件, 场景族) → 该组下出现过的页集合与 EDC 族集合，分母为两者大小的乘积。
  const groupDims = new Map<string, { pageSets: Set<string>; edcFamilies: Set<string> }>();
  const units = new Map<string, UnitAggregate>();
  for (const fact of input.facts) {
    const groupKey = `${fact.pluginId}|${fact.scenarioFamily}`;
    const group = groupDims.get(groupKey);
    if (group === undefined) {
      groupDims.set(groupKey, { pageSets: new Set([fact.pageSet]), edcFamilies: new Set([fact.edcFamily]) });
    } else {
      group.pageSets.add(fact.pageSet);
      group.edcFamilies.add(fact.edcFamily);
    }
    const unitKey = `${groupKey}|${fact.pageSet}|${fact.edcFamily}`;
    let unit = units.get(unitKey);
    if (unit === undefined) {
      unit = {
        pluginId: fact.pluginId, scenarioFamily: fact.scenarioFamily,
        pageSet: fact.pageSet, edcFamily: fact.edcFamily,
        active: 0, candidate: 0, validators: new Set(),
      };
      units.set(unitKey, unit);
    }
    if (fact.state === 'ACTIVE') {
      unit.active += 1;
      for (const validator of fact.validators) unit.validators.add(validator);
    } else {
      unit.candidate += 1;
    }
  }

  const facts: CoverageMatrixFact[] = [...units.values()]
    .sort((a, b) =>
      a.pluginId.localeCompare(b.pluginId) || a.scenarioFamily.localeCompare(b.scenarioFamily)
      || a.pageSet.localeCompare(b.pageSet) || a.edcFamily.localeCompare(b.edcFamily))
    .map((unit) => {
      const group = groupDims.get(`${unit.pluginId}|${unit.scenarioFamily}`);
      const validators = [...unit.validators].sort();
      const fact: CoverageMatrixFact = {
        pluginId: unit.pluginId,
        scenarioFamily: unit.scenarioFamily,
        pageSet: unit.pageSet,
        edcFamily: unit.edcFamily,
        active: unit.active,
        candidate: unit.candidate,
        denominator: (group?.pageSets.size ?? 0) * (group?.edcFamilies.size ?? 0),
      };
      if (validators.length > 0) {
        return { ...fact, validators };
      }
      return fact;
    });
  return { pluginIds, scenarioFamilies, pageSets, edcFamilies, facts };
}
