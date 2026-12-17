/** KNW-11：具名业务负责人绑定通道（项目 × 业务用途）。
 *
 *  只做行与对象之间的映射与幂等写入，不 import 服务、网络；
 *  业务裁定通道经 resolver 读取本表：未配置负责人即待裁定，工具或技术回执不能代填。
 *  purpose 为空串 = 项目级负责人（不限用途）；org_id/region 为空串 = 未限定租户。
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../claims/claim-digest.js';

/** 一条负责人绑定登记：谁（owner）在哪个项目、哪个业务用途上被谁（boundBy）登记。 */
export interface BusinessOwnerBinding {
  bindingId: string;
  projectId: string;
  owner: string;
  purpose: string;
  orgId: string;
  region: string;
  boundBy: string;
  boundAt: string;
  validUntil?: string;
  revokedAt?: string;
}

/** 登记请求：boundBy 由服务层取发起主体，不接受调用方自报。 */
export interface BusinessOwnerBindingInput {
  projectId: string;
  owner: string;
  purpose?: string;
  orgId?: string;
  region?: string;
  boundBy: string;
  validUntil?: string;
}

/** 绑定通道读写面：登记幂等、按项目/用途查负责人、撤销与供裁定通道使用的 resolver。 */
export interface BusinessOwnerBindingStore {
  /** 登记（或重登记）一条绑定：同一（项目、负责人、用途、租户）覆盖写并清除撤销标记。 */
  bind(input: BusinessOwnerBindingInput, at: string): BusinessOwnerBinding;
  /** 撤销一条绑定；命中未撤销行为 true，否则 false。 */
  revoke(projectId: string, owner: string, purpose: string, at: string): boolean;
  /** 按项目（可选用途）查现行负责人：无绑定时返回 undefined（待裁定），有则去重排序。 */
  ownersFor(projectId: string, purpose?: string): readonly string[] | undefined;
  /** 列出绑定登记，可按项目/用途过滤；按项目、用途、负责人排序。 */
  list(filter?: { projectId?: string; purpose?: string }): BusinessOwnerBinding[];
  /** 裁定通道端口：直接作为 projectOwnersOf 实现注入。 */
  resolver(): (projectId: string, purpose?: string) => readonly string[] | undefined;
}

/** 绑定身份：项目、负责人、用途、租户共同决定；同组合重复登记不产生第二行。 */
function bindingIdOf(input: BusinessOwnerBindingInput, purpose: string, orgId: string, region: string): string {
  return createHash('sha256').update(canonicalJson({ projectId: input.projectId, owner: input.owner, purpose, orgId, region })).digest('hex');
}

function bindingError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** 非空有界字符串：去首尾空白后返回；否则抛 KNOWLEDGE_BUSINESS_OWNER_INVALID[:field]。 */
function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 160) {
    throw bindingError(`KNOWLEDGE_BUSINESS_OWNER_INVALID:${field}`);
  }
  return value.trim();
}

/** 可选字符串：缺省返回空串，提供则去空白后非空。 */
function optional(value: unknown, field: string): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.trim() === '' || value.length > 160) {
    throw bindingError(`KNOWLEDGE_BUSINESS_OWNER_INVALID:${field}`);
  }
  return value.trim();
}

/** 行 → 绑定对象。 */
function decode(row: Record<string, unknown>): BusinessOwnerBinding {
  return {
    bindingId: String(row.binding_id),
    projectId: String(row.project_id),
    owner: String(row.owner),
    purpose: String(row.purpose),
    orgId: String(row.org_id),
    region: String(row.region),
    boundBy: String(row.bound_by),
    boundAt: String(row.bound_at),
    ...(row.valid_until === null || row.valid_until === undefined ? {} : { validUntil: String(row.valid_until) }),
    ...(row.revoked_at === null || row.revoked_at === undefined ? {} : { revokedAt: String(row.revoked_at) }),
  };
}

/** 建绑定通道读写面：语句在创建时预编译，行为与 schema-business-owners.ts 的表结构对应。 */