/** KNW-11：业务裁定通道编排——具名业务负责人以 A1 决定包把 project_decision 修订裁为 ACTIVE，
 *  并给每个受众主体登记一份消费许可；全程留痕（裁定覆盖写 + ACTIVE 事件三摘要 + 待裁定痕迹）。
 *
 *  纯编排：不 import 服务、不碰存储，全部读写经 BusinessDecisionPorts 端口。
 *  判定按固定顺序逐条检查：前面不过就不进后面，除「负责人缺失」的待裁定留痕外，
 *  任何拒绝都发生在第一次写入之前。
 */
import { activationEvidence } from '../claims/activation-evidence.js';
import { decideActivation, nextLifecycle } from './activation.js';
import type { ConsumptionLicense, RevisionLifecycle } from './license.js';
import type { RevisionLifecycleRecord } from './consumption-store.js';
import type { KnowledgePrincipal } from '../identity-scope.js';
import type { KnowledgeRecord } from '../schema.js';

/** 业务裁定请求：修订标识、决定凭据与用途/范围/依据/复评条件、受众与消费许可绑定字段。 */
export interface BusinessDecisionInput {
  knowledgeId: string;
  revision: number;
  /** 决定凭据引用（受控记录编号；只记标识，不记正文）。 */
  decisionRef: string;
  purpose: string;
  objectScope: readonly string[];
  basis: readonly string[];
  reevaluateWhen: string;
  /** 受众主体列表：每个主体各登记一份消费许可，并作为激活证据的覆盖 caseIds。 */
  audience: readonly string[];
  consumerRole: string;
  region: string;
  validUntil: string;
}

/** 业务裁定端口：由服务层把 store 与负责人映射接进来；纯模块只面向这些方法。 */
export interface BusinessDecisionPorts {
  /** 读一条修订的完整记录；不存在返回 undefined。 */
  recordOf(knowledgeId: string, revision: number): KnowledgeRecord | undefined;
  /** 项目业务负责人名单（可再按业务用途收窄）；项目未配置负责人返回 undefined（待裁定）。 */
  projectOwnersOf(projectId: string, purpose?: string): readonly string[] | undefined;
  /** 读一条修订的现行裁定；从未裁定时返回 undefined。 */
  lifecycleOf(knowledgeId: string, revision: number): RevisionLifecycleRecord | undefined;
  /** 覆盖写一条修订的现行裁定。 */
  lifecyclePut(record: RevisionLifecycleRecord): void;
  /** 登记一份消费许可（同文档幂等）。 */
  licenseInsert(knowledgeId: string, license: ConsumptionLicense, createdAt: string): { licenseId: string; inserted: boolean };
  /** 把修订置为 ACTIVE 并写事件（三摘要随详情留痕）。 */
  activate(id: string, revision: number, details: unknown): void;
  /** 可选：负责人缺失时留一条待裁定痕迹（审计事件）。 */
  notePending?(id: string, revision: number, details: unknown): void;
  /** 当前时间（ISO 字符串）：裁定的 decidedAt 与许可的 notBefore。 */
  now(): string;
}

/** 业务裁定结果：裁定的修订、最终生命周期、登记的许可 id 与决定凭据。 */
export interface BusinessDecisionResult {
  knowledgeId: string;
  revision: number;
  lifecycle: RevisionLifecycle;
  licenseIds: string[];
  decidedBy: string;
  decisionRef: string;
}

/** 判断字符串去掉首尾空白后是否为空。 */
function blank(value: string): boolean {
  return value.trim() === '';
}

/** 执行一次业务裁定；判定顺序与拒绝码见模块注释，全程只有第 10 步产生写入。
 *  @param ports 存储与负责人映射端口。
 *  @param principal 发起裁定的主体：必须为 operator 且在项目负责人名单内。
 *  @param input 裁定请求。
 *  @returns 裁定结果（修订、生命周期、许可 id、决定凭据）。
 *  @throws Error code=KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN（主体不是 operator 或不在名单内）、
 *          code=KNOWLEDGE_NOT_FOUND（修订不存在）、
 *          code=KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE（记录不是 project_decision/无项目，或已撤销不能重裁）、
 *          code=KNOWLEDGE_DECISION_REF_REQUIRED / KNOWLEDGE_BUSINESS_AUDIENCE_REQUIRED / KNOWLEDGE_BUSINESS_DECISION_INVALID（请求字段缺失）、
 *          code=KNOWLEDGE_BUSINESS_OWNER_MISSING（项目未配置负责人；装配了痕迹端口时先留痕）、
 *          code=KNOWLEDGE_BUSINESS_DECISION_REJECTED（A1 决定包拒绝；error.detail 带内核拒绝码）。 */
export function applyBusinessDecision(
  ports: BusinessDecisionPorts,
  principal: KnowledgePrincipal,
  input: BusinessDecisionInput,
): BusinessDecisionResult {
  // ① 只有 operator 可以发起业务裁定；agent/validator/service 一律拒绝。
  if ((principal.kind ?? 'agent') !== 'operator') throw new Error('KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN');
  // ② 修订必须存在。
  const record = ports.recordOf(input.knowledgeId, input.revision);
  if (!record) throw new Error('KNOWLEDGE_NOT_FOUND');
  // ③ 只适用于带项目的业务裁定记录。
  if (record.kind !== 'project_decision' || record.projectId === undefined || record.projectId === '') {
    throw new Error('KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE');
  }
  // ④ 决定凭据引用、受众、有效期、用途、区域与消费角色必须齐备。
  if (blank(input.decisionRef)) throw new Error('KNOWLEDGE_DECISION_REF_REQUIRED');
  if (input.audience.length === 0) throw new Error('KNOWLEDGE_BUSINESS_AUDIENCE_REQUIRED');
  if (blank(input.validUntil) || blank(input.purpose) || blank(input.region) || blank(input.consumerRole)) {
    throw new Error('KNOWLEDGE_BUSINESS_DECISION_INVALID');
  }
  // ⑤ 项目必须配置负责人；缺失即待裁定（可留痕），不得由其他角色代裁。
  const owners = ports.projectOwnersOf(record.projectId, input.purpose);
  if (owners === undefined || owners.length === 0) {
    if (ports.notePending) {
      ports.notePending(input.knowledgeId, input.revision, {
        pending: 'KNOWLEDGE_BUSINESS_OWNER_MISSING',
        decisionRef: input.decisionRef,
        projectId: record.projectId,
      });
    }
    throw new Error('KNOWLEDGE_BUSINESS_OWNER_MISSING');
  }
  // ⑥ 只有具名负责人本人可以裁定本项目的记录。
  if (!owners.includes(principal.actorId)) throw new Error('KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN');
  // ⑦ A1 决定包核验；决定绑定本项目、用途、范围、依据（含决定凭据引用）与受众。
  const decision = decideActivation({
    tier: 'PROJECT_DECISION',
    decidedBy: principal.actorId,
    autonomyLevel: 'A1',
    purpose: input.purpose,
    objectScope: input.objectScope,
    basis: [...input.basis, `decision:${input.decisionRef}`],
    reevaluateWhen: input.reevaluateWhen,
    audience: input.audience,
    validUntil: input.validUntil,
  });
  if (!decision.ok) {
    const rejected = new Error('KNOWLEDGE_BUSINESS_DECISION_REJECTED') as Error & { detail: string };
    rejected.detail = decision.code;
    throw rejected;
  }
  // ⑧ 撤销/被替代的修订视同 WITHDRAWN：不能靠重裁复活。
  const existing = ports.lifecycleOf(input.knowledgeId, input.revision);
  const current: RevisionLifecycle =
    existing?.lifecycle ?? (record.state === 'REVOKED' || record.state === 'SUPERSEDED' ? 'WITHDRAWN' : 'CANDIDATE');
  const lifecycle = nextLifecycle(current, { activation: decision });
  if (lifecycle === 'WITHDRAWN') throw new Error('KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE');
  // ⑨ 激活证据三件摘要：覆盖 = 裁定通道固定约定（suiteId 'business-decision'），受众作 caseIds。
  const evidence = activationEvidence({
    knowledgeId: input.knowledgeId,
    candidateRevision: input.revision,
    content: record,
    claims: record.claims ?? [],
    coverage: { suiteId: 'business-decision', suiteVersion: '1', caseIds: input.audience },
  });
  // ⑩ 留痕：裁定覆盖写 + 每个受众一份许可 + 首次裁定时置 ACTIVE（已 ACTIVE 只补裁定与许可）。
  const at = ports.now();
  ports.lifecyclePut({
    knowledgeId: input.knowledgeId,
    revision: input.revision,
    lifecycle,
    activation: decision.activation,
    decidedBy: principal.actorId,
    decisionRef: input.decisionRef,
    decidedAt: at,
  });
  const licenseIds: string[] = [];
  for (const subject of input.audience) {
    const { licenseId } = ports.licenseInsert(
      input.knowledgeId,
      {
        subject,
        role: input.consumerRole,
        purpose: input.purpose,
        revision: input.revision,
        notBefore: at,
        notAfter: input.validUntil,
        region: input.region,
        projectId: record.projectId,
      },
      at,
    );
    licenseIds.push(licenseId);
  }
  if (record.state !== 'ACTIVE') {
    ports.activate(input.knowledgeId, input.revision, {
      source: 'business-decision',
      activationEvidence: evidence,
      businessDecision: {
        decidedBy: principal.actorId,
        decisionRef: input.decisionRef,
        purpose: input.purpose,
        audience: [...input.audience],
        licenseIds,
      },
    });
  }
  return { knowledgeId: input.knowledgeId, revision: input.revision, lifecycle, licenseIds, decidedBy: principal.actorId, decisionRef: input.decisionRef };
}
