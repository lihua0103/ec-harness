/** KNW-10：验证镜头纯函数内核。
 *
 *  只做判定，不 import 服务、存储、网络：
 *  - 候选修订仅可经验证镜头被获本案授权的知识工程师、独立验证者与 QC 读取；
 *  - 生产提示、生产检索、导出与派生摘要一律排除候选与撤回修订；
 *  - 回流结构化发现只保留四个公开字段，绝不带受限细节与主体归属；
 *  - 判定按固定顺序逐条检查，命中即返回稳定拒绝码，不抛异常。
 */

import type { RevisionLifecycle } from '../consumption/license.js';

/** 知识读取通道。 */
export type KnowledgeChannel =
  | 'validation-lens'
  | 'production-search'
  | 'production-prompt'
  | 'export'
  | 'derived-summary';

/** 允许使用验证镜头的角色。 */
export type LensRole = 'knowledge-engineer' | 'independent-validator' | 'qc';

/** 验证镜头的观察者：主体、角色与该主体获本案授权的知识 ID。 */
export interface LensViewer {
  subject: string;
  role: string;
  caseAuthorizations: readonly string[];
}

/** 镜头中的一条知识修订：公开定位与描述，以及不得外泄的受限细节。 */
export interface LensRecord {
  knowledgeId: string;
  revision: number;
  lifecycle: RevisionLifecycle;
  ownerSubject: string;
  locator: string;
  description: string;
  restrictedDetail: string;
}

/** 镜头拒绝码：每个码对应一种稳定拒绝原因。 */
export type LensDenyCode =
  | 'KNOWLEDGE_WITHDRAWN'
  | 'KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED'
  | 'KNOWLEDGE_LENS_TENANT_MISMATCH'
  | 'KNOWLEDGE_LENS_ROLE_DENIED'
  | 'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED';

/** 镜头判定结果：可见，或带稳定拒绝码。 */
export type LensDecision = { visible: true } | { visible: false; code: LensDenyCode };

/** 回流结构化发现：只含公开定位与描述。 */
export interface LensFinding {
  knowledgeId: string;
  revision: number;
  locator: string;
  description: string;
}

/** 允许使用验证镜头的角色清单。 */
const LENS_ROLES: readonly LensRole[] = ['knowledge-engineer', 'independent-validator', 'qc'];

/** 判断某个角色字符串是否为合法镜头角色。
 *  @param role 待核验的角色字符串。
 *  @returns 属于知识工程师、独立验证者或 QC 时为 true。 */
function isLensRole(role: string): boolean {
  return LENS_ROLES.some((candidate) => candidate === role);
}

/** 递归冻结一个值及其所有嵌套对象。
 *  @param value 待冻结的值。
 *  @returns 同一个值，已被递归冻结。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/** 判定某观察者能否经指定通道读取一条知识修订。
 *
 *  判定顺序：撤回 → 非镜头通道读取候选 → 非镜头通道放行 → 主体归属
 *  → 角色资格 → 本案授权。任何一步命中即返回该步的拒绝码。
 *
 *  @param input 观察者、被读修订与读取通道。
 *  @returns 可见时 `visible: true`；否则返回稳定拒绝码。不抛异常。 */
export function decideLensVisibility(input: {
  viewer: LensViewer;
  record: LensRecord;
  channel: KnowledgeChannel;
}): LensDecision {
  const { viewer, record, channel } = input;

  // ① 撤回修订在任何通道都不可见。
  if (record.lifecycle === 'WITHDRAWN') return { visible: false, code: 'KNOWLEDGE_WITHDRAWN' };
  // ② 候选修订只能走验证镜头；生产提示、检索、导出与派生摘要一律拒绝。
  if (record.lifecycle === 'CANDIDATE' && channel !== 'validation-lens') {
    return { visible: false, code: 'KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED' };
  }
  // ③ 非镜头通道上的 ACTIVE 修订按生产可见性放行，不再检查镜头身份。
  if (channel !== 'validation-lens') return { visible: true };
  // ④ 镜头只对修订归属主体的租户开放。
  if (viewer.subject !== record.ownerSubject) return { visible: false, code: 'KNOWLEDGE_LENS_TENANT_MISMATCH' };
  // ⑤ 角色必须是知识工程师、独立验证者或 QC。
  if (!isLensRole(viewer.role)) return { visible: false, code: 'KNOWLEDGE_LENS_ROLE_DENIED' };
  // ⑥ 必须持有针对该知识 ID 的本案授权。
  if (!viewer.caseAuthorizations.includes(record.knowledgeId)) {
    return { visible: false, code: 'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED' };
  }
  // ⑦ 全部通过。
  return { visible: true };
}

/** 把镜头中的修订投影为可回流的结构化发现。
 *
 *  @param record 被读取的知识修订。
 *  @param decision 该次读取的镜头判定。
 *  @returns 可见时返回只含知识 ID、修订号、定位与描述的冻结对象；不可见时返回 null。
 *  返回值绝不包含 restrictedDetail 与 ownerSubject。 */
export function projectLensFinding(record: LensRecord, decision: LensDecision): LensFinding | null {
  if (!decision.visible) return null;
  const finding: LensFinding = {
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    locator: record.locator,
    description: record.description,
  };
  return deepFreeze(finding);
}
