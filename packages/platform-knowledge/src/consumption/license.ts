/** KNW-22：修订消费许可纯函数内核。
 *
 *  只做判定，不 import 服务、存储、网络：
 *  - 修订的生命周期、受众发布状态与激活决定共同决定该修订是否可以进入消费；
 *  - 消费许可把主体、角色、用途、修订、时间与区域绑定到某个消费者；
 *  - 判定按固定顺序逐条检查，命中即返回稳定拒绝码，不抛异常。
 */

/** 修订生命周期。 */
export type RevisionLifecycle = 'CANDIDATE' | 'ACTIVE' | 'WITHDRAWN';

/** 修订验证范围。 */
export type ValidationScope = 'TOOL_REGRESSION' | 'TECHNICAL_FULL_COVERAGE';

/** 激活层级。 */
export type ActivationTier = 'TOOL_REGRESSION' | 'PROJECT_DECISION' | 'BUSINESS_REVIEW';

/** 修订的激活决定：谁在什么用途与对象范围内、基于哪些依据批准，可带复评与失效时间。 */
export interface ActivationDecision {
  tier: ActivationTier;
  decidedBy: string;
  purpose: string;
  objectScope: readonly string[];
  basis: readonly string[];
  reevaluateWhen?: string;
  validUntil?: string;
}

/** 一条修订当前的消费状态：生命周期、验证范围、受众发布与激活决定。 */
export interface RevisionConsumptionState {
  knowledgeId: string;
  revision: number;
  lifecycle: RevisionLifecycle;
  validationScope: ValidationScope;
  audiencePublished: boolean;
  activation: ActivationDecision | null;
}

/** 消费许可：把某消费者可消费的用途、修订、时间与区域限定下来；projectId 可选。 */
export interface ConsumptionLicense {
  subject: string;
  role: string;
  purpose: string;
  revision: number;
  notBefore: string;
  notAfter: string;
  region: string;
  projectId?: string;
}

/** 消费请求：消费者身份与时间，加上要核验的许可和修订状态。 */
export interface ConsumptionRequest {
  consumer: {
    subject: string;
    role: string;
    purpose: string;
    region: string;
    projectId?: string;
  };
  at: string;
  license: ConsumptionLicense;
  state: RevisionConsumptionState;
}

/** 消费拒绝码：每个码对应一种稳定拒绝原因。 */
export type ConsumptionDenyCode =
  | 'KNOWLEDGE_REVISION_NOT_ACTIVE'
  | 'KNOWLEDGE_AUDIENCE_UNPUBLISHED'
  | 'KNOWLEDGE_ACTIVATION_MISSING'
  | 'KNOWLEDGE_ACTIVATION_EXPIRED'
  | 'KNOWLEDGE_PURPOSE_NOT_LICENSED'
  | 'KNOWLEDGE_LICENSE_SUBJECT_MISMATCH'
  | 'KNOWLEDGE_LICENSE_ROLE_MISMATCH'
  | 'KNOWLEDGE_LICENSE_PURPOSE_MISMATCH'
  | 'KNOWLEDGE_LICENSE_REGION_MISMATCH'
  | 'KNOWLEDGE_LICENSE_PROJECT_MISMATCH'
  | 'KNOWLEDGE_LICENSE_REVISION_MISMATCH'
  | 'KNOWLEDGE_LICENSE_TIME_INVALID';

/** 消费判定结果：允许时带知识、修订与用途；拒绝时只带稳定拒绝码。 */
export type ConsumptionDecision =
  | { allowed: true; knowledgeId: string; revision: number; purpose: string }
  | { allowed: false; code: ConsumptionDenyCode };

/** 构造拒绝结果。
 *  @param code 稳定拒绝码。
 *  @returns 只含拒绝码的判定结果。 */
function deny(code: ConsumptionDenyCode): ConsumptionDecision {
  return { allowed: false, code };
}

/** 判定一条修订能否被消费者在给定用途内消费。
 *
 *  判定顺序：修订是否激活 → 受众是否发布 → 激活决定是否存在 → 激活是否失效
 *  → 用途是否被激活决定许可 → 许可字段是否与消费者匹配 → 许可修订是否匹配
 *  → 许可时间是否有效。任何一步命中即返回该步的拒绝码。
 *
 *  @param request 消费者、消费时间、许可与修订状态。
 *  @returns 全部通过时 `allowed: true`，purpose 取消费者用途；否则返回稳定拒绝码。
 *  不抛异常：一切判断都通过返回值表达，时间比较用 Date.parse 的 NaN 结果覆盖非法时间。 */
export function decideConsumption(request: ConsumptionRequest): ConsumptionDecision {
  const { consumer, at, license, state } = request;
  const activation = state.activation;

  // ① 修订必须处于 ACTIVE。
  if (state.lifecycle !== 'ACTIVE') return deny('KNOWLEDGE_REVISION_NOT_ACTIVE');
  // ② 受众必须已发布。
  if (state.audiencePublished !== true) return deny('KNOWLEDGE_AUDIENCE_UNPUBLISHED');
  // ③ 必须有激活决定。
  if (activation === null || activation === undefined) return deny('KNOWLEDGE_ACTIVATION_MISSING');
  // ④ 激活决定带失效时间时，消费时间晚于它即失效；等于失效时间仍视为有效。
  if (activation.validUntil !== undefined && Date.parse(at) > Date.parse(activation.validUntil)) {
    return deny('KNOWLEDGE_ACTIVATION_EXPIRED');
  }
  // ⑤ 消费者用途必须被激活决定许可。
  if (consumer.purpose !== activation.purpose) return deny('KNOWLEDGE_PURPOSE_NOT_LICENSED');
  // ⑥ 许可的主体、角色、用途、区域与项目必须与消费者一致。
  if (license.subject !== consumer.subject) return deny('KNOWLEDGE_LICENSE_SUBJECT_MISMATCH');
  if (license.role !== consumer.role) return deny('KNOWLEDGE_LICENSE_ROLE_MISMATCH');
  if (license.purpose !== consumer.purpose) return deny('KNOWLEDGE_LICENSE_PURPOSE_MISMATCH');
  if (license.region !== consumer.region) return deny('KNOWLEDGE_LICENSE_REGION_MISMATCH');
  if (license.projectId !== undefined && license.projectId !== consumer.projectId) {
    return deny('KNOWLEDGE_LICENSE_PROJECT_MISMATCH');
  }
  // ⑦ 许可必须绑定当前修订。
  if (license.revision !== state.revision) return deny('KNOWLEDGE_LICENSE_REVISION_MISMATCH');
  // ⑧ 时间必须可解析，且消费时间落在闭区间 [notBefore, notAfter] 内。
  const atMillis = Date.parse(at);
  const notBeforeMillis = Date.parse(license.notBefore);
  const notAfterMillis = Date.parse(license.notAfter);
  if (Number.isNaN(atMillis) || Number.isNaN(notBeforeMillis) || Number.isNaN(notAfterMillis)) {
    return deny('KNOWLEDGE_LICENSE_TIME_INVALID');
  }
  if (atMillis < notBeforeMillis || atMillis > notAfterMillis) return deny('KNOWLEDGE_LICENSE_TIME_INVALID');
  // ⑨ 全部通过。
  return { allowed: true, knowledgeId: state.knowledgeId, revision: state.revision, purpose: consumer.purpose };
}
