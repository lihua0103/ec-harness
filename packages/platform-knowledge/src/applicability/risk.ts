/** 显式知识风险分级（Phase 0 自动激活边界，KNOWLEDGE-UPGRADE-PLAN-20261221 P0 K-01/02/05）：
 *
 *  用户 2026-12-21 裁定：候选落库自动触发验证并自动 ACTIVE，但自动激活仅限低风险技术类；
 *  高风险医学/统计知识必须走人工复核边界。本模块给出**显式**的判定口径——按 kind 给出默认
 *  风险级别，未知 kind 一律 HIGH（失败关闭），绝不静默把所有东西当低风险。
 *
 *  默认口径（业务口径变更属裁定，不在代码内静默放宽）：
 *  - technical_method → LOW：受信装配验证器可用确定性套件机械验证的纯技术方法。
 *  - edc_method       → LOW：绑定 EDC 族的构建方法；族绑定只影响适用面（检索收窄），
 *                        不改变医学/统计裁量，方法本体仍须通过确定性套件（召回优先，2026-12-21 既有裁定）。
 *  - scenario_method  → MEDIUM：场景处置方法影响临床场景行为口径，自动验证不激活，走人工复核。
 *  - project_decision → HIGH：项目/业务决策（医学/统计裁量），现有闸门本就拒绝自动激活（auto-validation
 *                        白名单 + validation.ts drift 检查），此处再显式声明风险级别。
 *
 *  另一条既有人工复核边界：学习信号带临床语义（clinical source marker）的候选在 activation 时由
 *  learning/clinical-review.deferClinicalActivation 推迟（CLINICAL_REVIEW_REQUIRED），与本分级互补。 */
import type { KnowledgeRecord } from '../schema.js';

export type KnowledgeRisk = 'LOW' | 'MEDIUM' | 'HIGH';

export const KNOWLEDGE_RISK_LEVELS: readonly KnowledgeRisk[] = ['LOW', 'MEDIUM', 'HIGH'];

/** 自动激活风险上限：仅 LOW。调整边界属业务裁定，不得在调用点静默放宽。 */
export const AUTO_ACTIVATION_MAX_RISK: KnowledgeRisk = 'LOW';

const RISK_ORDER: Record<KnowledgeRisk, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };

/** kind → 默认风险级别（未知 kind 不在表内，classifyKnowledgeRisk 落 HIGH）。 */
const KIND_DEFAULT_RISK: Readonly<Record<string, KnowledgeRisk>> = {
  technical_method: 'LOW',
  edc_method: 'LOW',
  scenario_method: 'MEDIUM',
  project_decision: 'HIGH',
};

/** 显式风险判定：按 kind 给默认级别；未知/缺失 kind 一律 HIGH（失败关闭）。 */
export function classifyKnowledgeRisk(record: Pick<KnowledgeRecord, 'kind'>): KnowledgeRisk {
  return KIND_DEFAULT_RISK[record.kind] ?? 'HIGH';
}

/** 风险判定原因码（审计事件携带，可核对判定依据；未知 kind 显式标注）。 */
export function riskReasonOf(record: Pick<KnowledgeRecord, 'kind'>): string {
  return KIND_DEFAULT_RISK[record.kind] !== undefined
    ? `KIND_${String(record.kind).toUpperCase()}`
    : 'KIND_UNKNOWN';
}

/** 自动激活资格：风险不高于 AUTO_ACTIVATION_MAX_RISK。project_decision 之外的既有闸门
 *  （auto-validation 白名单、validation.ts drift 检查）继续生效，本判定只收紧不放宽。 */
export function autoActivationEligible(record: Pick<KnowledgeRecord, 'kind'>): boolean {
  return RISK_ORDER[classifyKnowledgeRisk(record)] <= RISK_ORDER[AUTO_ACTIVATION_MAX_RISK];
}
