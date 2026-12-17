/** KNW-11：具名业务负责人绑定通道（项目 × 业务用途）的 PG 版。
 *
 *  与 SQLite 侧 consumption/business-owners.ts 的 createBusinessOwnerBindingStore 同语义：
 *  - 绑定身份（项目、负责人、用途、租户）SHA-256 决定 binding_id，同组合重复登记覆盖写并清除撤销标记；
 *  - ownersFor：现行（未撤销、未过期）负责人去重排序；purpose 过滤含项目级（''）行；
 *  - 表 business_owner_bindings 由 pg/knowledge-schema.sql 建出。
 *  SQLite 口语句构造期预编译，PG 口逐次执行——行为一致（连接契约无预编译通道）。
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../claims/claim-digest.js';
import type { BusinessOwnerBinding, BusinessOwnerBindingInput, BusinessOwnerBindingStore } from '../../consumption/business-owners.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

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
function decode(row: PgRow): BusinessOwnerBinding {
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

/** 建绑定通道读写面：行为与 schema-business-owners.ts 的表结构对应。 */
export function createBusinessOwnerBindingStore(conn: PgKnowledgeConn): BusinessOwnerBindingStore {
  const ownersFor = (projectId: string, purpose?: string): readonly string[] | undefined => {
    const today = new Date().toISOString().slice(0, 10);
    const rows = purpose === undefined
      ? conn.query(
        `SELECT DISTINCT owner FROM business_owner_bindings
         WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?) ORDER BY owner`,
        [projectId, today],
      )
      : conn.query(
        `SELECT DISTINCT owner FROM business_owner_bindings
         WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?)
           AND (purpose='' OR purpose=?) ORDER BY owner`,
        [projectId, today, purpose],
      );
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
      conn.execute(
        `INSERT INTO business_owner_bindings(binding_id,project_id,owner,purpose,org_id,region,bound_by,bound_at,valid_until,revoked_at)
         VALUES(?,?,?,?,?,?,?,?,?,NULL)
         ON CONFLICT(binding_id) DO UPDATE SET
           bound_by=excluded.bound_by,bound_at=excluded.bound_at,valid_until=excluded.valid_until,revoked_at=NULL`,
        [bindingId, projectId, owner, purpose, orgId, region, boundBy, at, validUntil],
      );
      return {
        bindingId, projectId, owner, purpose, orgId, region, boundBy, boundAt: at,
        ...(validUntil === null ? {} : { validUntil }),
      };
    },
    revoke(projectId, owner, purpose, at) {
      return conn.execute(
        'UPDATE business_owner_bindings SET revoked_at=? WHERE project_id=? AND owner=? AND purpose=? AND revoked_at IS NULL',
        [at, projectId, owner, purpose],
      ) === 1;
    },
    ownersFor,
    list(filter = {}) {
      return conn
        .query('SELECT * FROM business_owner_bindings ORDER BY project_id,purpose,owner')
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
