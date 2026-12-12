/** KNW-18：知识形态升级纯函数内核。
 *
 *  知识三形态：卡片、判定卡与检查清单、技能。卡片升级为判定卡或技能
 *  必须走软件变更与发布流程，模型不得自行升级：
 *  - requester 为 model 的一律拒绝，不论是否带发布引用与变更引用；
 *  - 只有升级方向合法且带 releaseId 与 changeRef 的操作者请求才通过；
 *  - 只做判定，不 import 服务、存储、网络；按固定顺序逐条检查，
 *    命中即返回稳定拒绝码，不抛异常。
 */

/** 知识形态：卡片最低，判定卡与检查清单同级，技能最高。 */
export type KnowledgeForm = 'card' | 'decision-card' | 'checklist' | 'skill';

/** 形态等级表（只读）：card 最低，decision-card 与 checklist 同级，skill 最高。 */
const FORM_RANK: Readonly<Record<KnowledgeForm, number>> = Object.freeze({
  card: 0,
  'decision-card': 1,
  checklist: 1,
  skill: 2,
});

/** 全部合法知识形态，用于入参校验。 */
const KNOWLEDGE_FORMS: readonly KnowledgeForm[] = Object.freeze(['card', 'decision-card', 'checklist', 'skill']);

/** 判断取值是否为合法知识形态。
 *  @param value 待判断的取值（运行期可能来自未类型化的调用方）。
 *  @returns 属于四种形态之一时为 true。 */
function isKnowledgeForm(value: unknown): value is KnowledgeForm {
  return typeof value === 'string' && (KNOWLEDGE_FORMS as readonly string[]).includes(value);
}

/** 形态升级请求：对象知识、目标修订、来源/目标形态、请求方与发布绑定信息。
 *  请求方为 model 时无论引用是否齐全都会被拒绝。 */
export interface FormPromotionRequest {
  knowledgeId: string;
  revision: number;
  from: KnowledgeForm;
  to: KnowledgeForm;
  requester: 'model' | 'operator';
  releaseId?: string;
  changeRef?: string;
}

/** 形态升级拒绝码：每个码对应一种稳定拒绝原因。 */
export type FormPromotionDenyCode =
  | 'KNOWLEDGE_FORM_PROMOTION_INPUT_INVALID'
  | 'KNOWLEDGE_FORM_PROMOTION_MODEL_DRIVEN'
  | 'KNOWLEDGE_FORM_PROMOTION_NOT_AN_UPGRADE'
  | 'KNOWLEDGE_FORM_PROMOTION_RELEASE_REQUIRED'
  | 'KNOWLEDGE_FORM_PROMOTION_CHANGE_REQUIRED';

/** 形态升级结果：通过时带软件发布路径与原样带出的两个引用，否则只带稳定拒绝码。 */
export type FormPromotionDecision =
  | {
      ok: true;
      via: 'software-release';
      knowledgeId: string;
      revision: number;
      from: KnowledgeForm;
      to: KnowledgeForm;
      releaseId: string;
      changeRef: string;
    }
  | { ok: false; code: FormPromotionDenyCode };

/** 判断一次形态变化是否为严格升级。
 *  @param from 来源形态。
 *  @param to 目标形态。
 *  @returns 目标等级严格高于来源时为 true；相同形态或同级/降级均为 false。 */
export function isFormUpgrade(from: KnowledgeForm, to: KnowledgeForm): boolean {
  return FORM_RANK[to] > FORM_RANK[from];
}

/** 从已落库知识记录派生当前形态（发布/复核路径的记录口径）：
 *  业务裁定与带证据槽位的判定卡 → decision-card；只带分诊规则的清单 → checklist；其余非卡记录 → card。
 *  技能不在记录形状里自报（模型不得自升），只经显式升级请求进入发布清单。 */
export function formOfRecord(record: {
  kind?: string;
  cardMeta?: { evidenceSlots?: readonly unknown[]; triage?: readonly unknown[] } | null;
}): KnowledgeForm {
  if (record.kind === 'project_decision') return 'decision-card';
  const meta = record.cardMeta;
  if (meta && Array.isArray(meta.evidenceSlots) && meta.evidenceSlots.length > 0) return 'decision-card';
  if (meta && Array.isArray(meta.triage) && meta.triage.length > 0) return 'checklist';
  return 'card';
}

/** 判定一份形态升级请求能否走软件变更与发布流程。
 *
 *  判定顺序：入参合法 → 请求方不是模型 → 确为升级 → 发布引用存在
 *  → 变更引用存在。任何一步命中即返回该步的拒绝码；
 *  通过时两个引用按请求原样带出，不做改写。
 *
 *  @param request 形态升级请求。
 *  @returns `ok: true` 时带软件发布路径；否则返回稳定拒绝码。不抛异常。 */
export function decideFormPromotion(request: FormPromotionRequest): FormPromotionDecision {
  // ① 入参必须完整：知识 ID 非空、修订号从 1 起、形态在四种之内。
  if (
    request.knowledgeId.trim() === '' ||
    !(Number.isInteger(request.revision) && request.revision >= 1) ||
    !isKnowledgeForm(request.from) ||
    !isKnowledgeForm(request.to)
  ) {
    return { ok: false, code: 'KNOWLEDGE_FORM_PROMOTION_INPUT_INVALID' };
  }
  // ② 模型不得自升形态：即使带齐发布与变更引用也拒绝。
  if (request.requester === 'model') return { ok: false, code: 'KNOWLEDGE_FORM_PROMOTION_MODEL_DRIVEN' };
  // ③ 只受理升级：相同形态、同级互转与降级都不走发布流程。
  if (!isFormUpgrade(request.from, request.to)) return { ok: false, code: 'KNOWLEDGE_FORM_PROMOTION_NOT_AN_UPGRADE' };
  // ④ 升级必须绑定软件发布。
  if (request.releaseId === undefined || request.releaseId.trim() === '') {
    return { ok: false, code: 'KNOWLEDGE_FORM_PROMOTION_RELEASE_REQUIRED' };
  }
  // ⑤ 升级必须绑定变更引用。
  if (request.changeRef === undefined || request.changeRef.trim() === '') {
    return { ok: false, code: 'KNOWLEDGE_FORM_PROMOTION_CHANGE_REQUIRED' };
  }
  // ⑥ 全部通过，沿软件发布路径带出原引用。
  return {
    ok: true,
    via: 'software-release',
    knowledgeId: request.knowledgeId,
    revision: request.revision,
    from: request.from,
    to: request.to,
    releaseId: request.releaseId,
    changeRef: request.changeRef,
  };
}
