/** KNW-11：具名业务负责人绑定通道（项目 × 业务用途）。
 *
 *  只做行与对象之间的映射与幂等写入，不 import 服务、网络；
 *  业务裁定通道经 resolver 读取本表：未配置负责人即待裁定，工具或技术回执不能代填。
 *  purpose 为空串 = 项目级负责人（不限用途）；org_id/region 为空串 = 未限定租户。
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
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
export function createBusinessOwnerBindingStore(db: DatabaseSync): BusinessOwnerBindingStore {
  const upsert = db.prepare(
    `INSERT INTO business_owner_bindings(binding_id,project_id,owner,purpose,org_id,region,bound_by,bound_at,valid_until,revoked_at)
     VALUES(?,?,?,?,?,?,?,?,?,NULL)
     ON CONFLICT(binding_id) DO UPDATE SET
       bound_by=excluded.bound_by,bound_at=excluded.bound_at,valid_until=excluded.valid_until,revoked_at=NULL`,
  );
  const revokeStmt = db.prepare(
    'UPDATE business_owner_bindings SET revoked_at=? WHERE project_id=? AND owner=? AND purpose=? AND revoked_at IS NULL',
  );
  const byProject = db.prepare(
    `SELECT DISTINCT owner FROM business_owner_bindings
     WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?) ORDER BY owner`,
  );
  const byProjectPurpose = db.prepare(
    `SELECT DISTINCT owner FROM business_owner_bindings
     WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?)
       AND (purpose='' OR purpose=?) ORDER BY owner`,
  );
  const selectAll = db.prepare(
    'SELECT * FROM business_owner_bindings ORDER BY project_id,purpose,owner',
  );

  const ownersFor = (projectId: string, purpose?: string): readonly string[] | undefined => {
    const today = new Date().toISOString().slice(0, 10);
    const rows = purpose === undefined
      ? (byProject.all(projectId, today) as Array<{ owner: string }>)
      : (byProjectPurpose.all(projectId, today, purpose) as Array<{ owner: string }>);
    return rows.length ? rows.map((row) => String(row.owner)) : undefined;
  };

  return {
    bind(input, at) {
      const projectId = required(input.projectId, 'projectId');
      const owner = required(input.owner, 'owner');
      const boundBy = required(input.boundBy, 'boundBy');
      const purpose = optional(input.purpose, 'purpose');
      const orgId = optional(input.orgId, 'orgId');
      const region = optional(input.region, 'region');
      if (input.validUntil !== undefined && Number.isNaN(Date.parse(input.validUntil))) {
        throw bindingError('KNOWLEDGE_BUSINESS_OWNER_INVALID:validUntil');
      }
      const validUntil = input.validUntil === undefined ? null : input.validUntil;
      const bindingId = bindingIdOf(input, purpose, orgId, region);
      upsert.run(bindingId, projectId, owner, purpose, orgId, region, boundBy, at, validUntil);
      return {
        bindingId, projectId, owner, purpose, orgId, region, boundBy, boundAt: at,
        ...(validUntil === null ? {} : { validUntil }),
      };
    },
    revoke(projectId, owner, purpose, at) {
      return Number(revokeStmt.run(at, projectId, owner, purpose).changes) === 1;
    },
    ownersFor,
    list(filter = {}) {
      return (selectAll.all() as Array<Record<string, unknown>>)
        .map(decode)
        .filter((row) =>
          (filter.projectId === undefined || row.projectId === filter.projectId) &&
          (filter.purpose === undefined || row.purpose === filter.purpose || row.purpose === ''));
    },
    resolver() {
      return ownersFor;
    },
  };
}
