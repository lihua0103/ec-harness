/** WB-10「工作索引多视图」的分面视图模型（纯函数，不依赖 React）。
 *
 *  控制面 `GET /api/works/facets` 只报告它真正统计到的分面桶：某个维度缺失时，下拉一律拿空
 *  数组——界面显示「全部」，绝不凭空补一个选项。列表查询串只带非空筛选，未选的维度不出现，
 *  以免把空字符串当成筛选值发给控制面。
 */
import type { WorkFacets } from '../api.js';

/** 五个筛选维度，与 `WorkFacets` 的字段名一一对应。 */
export type WorkFacetDimension = keyof WorkFacets;

/** 一个下拉选项：控制面记录的键与携带该键的工作数；`label` 是控制面给该键的显示名（空间有），
 *  缺省时界面显示 `key` 本身。 */
export interface WorkFacetOption {
  key: string;
  count: number;
  label?: string;
}

/** 列表筛选的取值集合：与工作索引筛选区一致，全部可选。 */
export interface WorkListFilters {
  query?: string;
  state?: 'active' | 'archived' | 'all';
  sort?: 'recent' | 'title' | 'project';
  projectId?: string;
  appId?: string;
  batch?: string;
  workspaceId?: string;
  offset?: number;
  limit?: number;
}

/** 状态筛选 → 控制面枚举；`all` 表示不按状态筛选，因此不出现在查询串里。 */
const STATE_VALUES: Record<'active' | 'archived', string> = {
  active: 'ACTIVE',
  archived: 'ARCHIVED',
};

/**
 * 契约：取一个维度的下拉选项。
 * - `facets` 为 null / undefined（未加载或加载失败）或该维度缺失时返回 `[]`；
 * - 返回项保持控制面给出的顺序，不做排序、去重或补零；
 * - `key` 原样透出，`count` 必须是控制面报告的数字，`label` 有则原样透出、无则不出该字段。
 */
export function facetOptions(facets: WorkFacets | null | undefined, dimension: WorkFacetDimension): WorkFacetOption[] {
  const buckets = facets?.[dimension];
  if (!Array.isArray(buckets)) return [];
  return buckets.map((bucket) => ({ key: bucket.key, count: bucket.count, ...(bucket.label ? { label: bucket.label } : {}) }));
}

/**
 * 契约：把工作索引筛选翻成列表查询串。
 * - 只带非空项：`undefined`、空串与纯空白的字符串都不进查询串；
 * - 参数名与工作列表方法一致：state、projectId、appId、batch、workspaceId、query、sort、offset、limit；
 * - `state` 的 active / archived 映射为控制面枚举 ACTIVE / ARCHIVED，`all` 不带该参数；
 * - `offset` / `limit` 按数字透出，0 也是有效值。
 */
export function workListQuery(filters: WorkListFilters = {}): URLSearchParams {
  const query = new URLSearchParams();
  const text = (value: string | undefined): string => (typeof value === 'string' ? value.trim() : '');
  const state = filters.state && filters.state !== 'all' ? STATE_VALUES[filters.state] : undefined;
  if (state) query.set('state', state);
  if (text(filters.projectId)) query.set('projectId', text(filters.projectId));
  if (text(filters.appId)) query.set('appId', text(filters.appId));
  if (text(filters.batch)) query.set('batch', text(filters.batch));
  if (text(filters.workspaceId)) query.set('workspaceId', text(filters.workspaceId));
  if (text(filters.query)) query.set('query', text(filters.query));
  if (text(filters.sort)) query.set('sort', text(filters.sort));
  if (typeof filters.offset === 'number') query.set('offset', String(filters.offset));
  if (typeof filters.limit === 'number') query.set('limit', String(filters.limit));
  return query;
}
