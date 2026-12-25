/** 按 region 的处理面驻留约束（I18-02）：部署、备份、日志、索引、模型处理五类面各自声明
 *  允许落位的区域集合；跨区只允许 KNW-25 的获准副本区域；副本内容必须与源一致（过期副本
 *  拒绝访问）；异地模型路由（模型处理区 ≠ 请求区且未获准）拒绝。全部为纯函数与判定返回值，
 *  不抛错、不改入参；拒绝原因以文本如实给出，由调用方转译为各自的错误语义。 */

/** 五类处理面：物理部署、备份、日志、索引、模型处理。 */
export type ResidencySurface = 'deployment' | 'backup' | 'log' | 'index' | 'model-processing';

export const RESIDENCY_SURFACES: readonly ResidencySurface[] = [
  'deployment', 'backup', 'log', 'index', 'model-processing',
];

/** 部署声明的区域驻留计划：每类处理面给出允许落位的区域集合；跨区副本只允许
 *  approvedCopyRegions（KNW-25 获准副本所在区域）。区域名为非空字符串，集合可空。 */
export interface RegionResidencyPlan {
  readonly surfaces: Readonly<Record<ResidencySurface, readonly string[]>>;
  readonly approvedCopyRegions: readonly string[];
}

/** 一条处理面落位判定：target 是否在该面的允许集合内。 */
export interface SurfaceResidencyVerdict {
  readonly status: 'allow' | 'deny';
  readonly reason?: string;
}

const isNonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** 校验计划形状：五面齐全、区域集合全为非空字符串。不合法抛 ResidencyPlanInvalid。 */
export function assertResidencyPlan(plan: RegionResidencyPlan): void {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new TypeError('RegionResidencyPlan 必须是对象');
  }
  for (const surface of RESIDENCY_SURFACES) {
    const allowed = plan.surfaces?.[surface];
    if (!Array.isArray(allowed)) {
      throw new TypeError(`surfaces.${surface} 必须是区域数组`);
    }
    if (!allowed.every(isNonEmptyText)) {
      throw new TypeError(`surfaces.${surface} 的区域必须是非空字符串`);
    }
  }
  if (!Array.isArray(plan.approvedCopyRegions) || !plan.approvedCopyRegions.every(isNonEmptyText)) {
    throw new TypeError('approvedCopyRegions 必须是非空字符串数组');
  }
}

/** 处理面落位判定：target 区域必须在该面声明的允许集合内（各自落盘、缓存、备份及
 *  处理位置的物理约束）。集合未声明该面视同不允许任何异地落位。 */
export function surfaceResidencyVerdict(input: {
  plan: RegionResidencyPlan;
  surface: ResidencySurface;
  targetRegion: string;
}): SurfaceResidencyVerdict {
  const allowed = input.plan.surfaces[input.surface] ?? [];
  if (allowed.includes(input.targetRegion)) return { status: 'allow' };
  return {
    status: 'deny',
    reason: `处理面 ${input.surface} 不允许落位到区域 ${input.targetRegion}（允许：${allowed.join(', ') || '无'}）`,
  };
}

/** 跨区复制判定（KNW-25）：目标区域必须是获准副本区域，否则拒绝——错误目的地复制被拒。 */
export function crossRegionCopyVerdict(input: {
  plan: RegionResidencyPlan;
  sourceRegion: string;
  targetRegion: string;
}): SurfaceResidencyVerdict {
  if (input.sourceRegion === input.targetRegion) return { status: 'allow' };
  if (input.plan.approvedCopyRegions.includes(input.targetRegion)) return { status: 'allow' };
  return {
    status: 'deny',
    reason: `跨区复制 ${input.sourceRegion} → ${input.targetRegion} 被拒：目标区域不在获准副本清单（${input.plan.approvedCopyRegions.join(', ') || '无'}）`,
  };
}

/** 过期副本判定：副本全文摘要必须与源一致；不一致即过期副本，拒绝访问。 */
export function staleReplicaVerdict(input: {
  sourceDigest: string;
  copyDigest: string;
}): SurfaceResidencyVerdict {
  if (input.sourceDigest === input.copyDigest) return { status: 'allow' };
  return {
    status: 'deny',
    reason: `副本摘要 ${input.copyDigest} 与源 ${input.sourceDigest} 不一致（过期副本，拒绝访问）`,
  };
}

/** 异地模型路由判定（I18-02）：模型处理区域 ≠ 请求区域且请求区域不在获准副本清单时拒绝。
 *  K-12：任一侧未声明区域时无法成立驻留判定，fail-closed 拒绝（原 fail-open allow 已撤销）；
 *  部署方必须显式声明两侧区域或把请求区域列入获准副本清单。 */
export function decideModelRouteResidency(input: {
  entryRegion: string | undefined;
  requestRegion: string | undefined;
  approvedCopyRegions: readonly string[];
}): SurfaceResidencyVerdict {
  if (input.entryRegion === undefined || input.requestRegion === undefined)
    return {
      status: 'deny',
      reason: `异地模型路由被拒：${input.entryRegion === undefined ? '模型处理区域未声明' : '请求区域未声明'}，驻留判定无法成立（fail-closed）`,
    };
  if (input.entryRegion === input.requestRegion) return { status: 'allow' };
  if (input.approvedCopyRegions.includes(input.requestRegion)) return { status: 'allow' };
  return {
    status: 'deny',
    reason: `异地模型路由被拒：模型处理区域 ${input.entryRegion} ≠ 请求区域 ${input.requestRegion}，且请求区域不在获准副本清单（${input.approvedCopyRegions.join(', ') || '无'}）`,
  };
}

/** 一条取证记录：某区域某处理面的允许落位集合与自洽性（本区是否在自己允许的落位集合内——
 *  不自洽即计划本身矛盾，该面的本区落盘也会被拒）。 */
export interface RegionResidencyEvidenceItem {
  readonly region: string;
  readonly surface: ResidencySurface;
  readonly allowedRegions: readonly string[];
  readonly selfCompliant: boolean;
}

/** 多区域 × 五面取证（验收「在两区域取证各自落盘、缓存、备份及处理位置」）：对每个区域
 *  逐一给出五类处理面的允许集合与自洽性；纯派生，任何计划形状错误先经 assertResidencyPlan。 */
export function regionResidencyEvidence(
  plan: RegionResidencyPlan,
  regions: readonly string[],
): RegionResidencyEvidenceItem[] {
  assertResidencyPlan(plan);
  const items: RegionResidencyEvidenceItem[] = [];
  for (const region of regions) {
    if (!isNonEmptyText(region)) continue;
    for (const surface of RESIDENCY_SURFACES) {
      const allowedRegions = plan.surfaces[surface] ?? [];
      items.push({
        region,
        surface,
        allowedRegions,
        selfCompliant: allowedRegions.includes(region),
      });
    }
  }
  return items;
}
