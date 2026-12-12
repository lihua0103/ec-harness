/** I18-02 区域驻留展示视图模型（纯数据，不依赖 React）。
 *
 *  设置页只读展示当前区域、知识发布驻留与跨区消费状态。数据来自控制面的知识发布与
 *  区域端点；任一项缺失时值为 null，由界面显示「未知」，不根据其它字段推断驻留结论。
 */

/** 驻留展示字段的标识。 */
export type RegionResidencyFieldKey = 'residency.region' | 'residency.release' | 'residency.crossRegion';

/** 字段顺序：区域、发布驻留、跨区消费。 */
const FIELD_KEYS: readonly RegionResidencyFieldKey[] = [
  'residency.region',
  'residency.release',
  'residency.crossRegion',
];

/** 区域与发布驻留事实；全部字段可缺省，缺省即未知。 */
export interface RegionResidencyInput {
  /** 当前控制面所在区域 id。 */
  region?: string;
  /** 知识发布驻留的区域 id；与当前区域不同表示跨区驻留。 */
  releaseResidency?: string;
  /** 跨区消费状态（如 ALLOWED / DENIED）；原样保留，由界面翻译。 */
  crossRegionConsumption?: string;
}

/** 一条驻留展示字段：value 为 null 表示该项未记录，界面显示「未知」。 */
export interface RegionResidencyField {
  key: RegionResidencyFieldKey;
  value: string | null;
}

/** 显示值：非空字符串原样保留；缺省、空串一律 null，不编造驻留结论。 */
function displayValue(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 三项驻留字段各占一条；无数据源（路由未提供）时三项全部为 null。 */
export function regionResidencyView(input: RegionResidencyInput | null): RegionResidencyField[] {
  const values: Record<RegionResidencyFieldKey, string | undefined> = {
    'residency.region': input?.region,
    'residency.release': input?.releaseResidency,
    'residency.crossRegion': input?.crossRegionConsumption,
  };
  return FIELD_KEYS.map((key) => ({ key, value: displayValue(values[key]) }));
}
