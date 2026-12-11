/** 交付事实四轴：知识状态（发布应用版本）、批准受众、QC/UAT、临床批准；
 *  四轴各自保存与展示、互不推导，本模块只做读取与投影，不给出任何总体结论。 */

/** 交付事实轴名：四个互不推导的轴，键序固定。 */
export type DeliveryFactAxis = 'knowledgeState' | 'audienceRelease' | 'qcUat' | 'clinicalApproval';

/** 交付事实轴的固定键序，供展示与遍历使用。 */
export const DELIVERY_FACT_AXES: readonly DeliveryFactAxis[] = ['knowledgeState', 'audienceRelease', 'qcUat', 'clinicalApproval'];

/** 知识状态轴取值：候选、生效、冲突、被替代、已撤销。 */
export type KnowledgeStateFact = 'CANDIDATE' | 'ACTIVE' | 'CONFLICT' | 'SUPERSEDED' | 'REVOKED';

/** QC/UAT 轴取值：未运行、通过、失败。 */
export type QcUatFact = 'NOT_RUN' | 'PASSED' | 'FAILED';

/** 临床批准轴取值：未提交、已批准、已拒绝。 */
export type ClinicalApprovalFact = 'NOT_SUBMITTED' | 'APPROVED' | 'REJECTED';

/** 批准受众轴：是否已向受众发布及对应修订号（修订可缺）。 */
export interface AudienceReleaseFact {
  released: boolean;
  revision?: number;
}

/** 交付事实：四轴都可缺，缺就如实缺，不从其他轴或总体结论推导。 */
export interface DeliveryFacts {
  knowledgeState?: KnowledgeStateFact;
  audienceRelease?: AudienceReleaseFact;
  qcUat?: QcUatFact;
  clinicalApproval?: ClinicalApprovalFact;
}

/** 各轴完备性报告：逐轴是否有值，不含任何总体结论。 */
export interface DeliveryFactsCompleteness {
  knowledgeState: boolean;
  audienceRelease: boolean;
  qcUat: boolean;
  clinicalApproval: boolean;
}

const KNOWLEDGE_STATES: readonly KnowledgeStateFact[] = ['CANDIDATE', 'ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'];
const QC_UAT_STATES: readonly QcUatFact[] = ['NOT_RUN', 'PASSED', 'FAILED'];
const CLINICAL_APPROVALS: readonly ClinicalApprovalFact[] = ['NOT_SUBMITTED', 'APPROVED', 'REJECTED'];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 枚举轴取值校验：字符串且在允许值内才返回，否则返回 undefined（非法取值丢弃）。 */
const pickEnum = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => {
  if (typeof value !== 'string') return undefined;
  return allowed.find((candidate) => candidate === value);
};

/** 批准受众轴校验：released 必须是布尔（否则整轴丢弃）；revision 只有是数字才保留。 */
const pickAudienceRelease = (value: unknown): AudienceReleaseFact | undefined => {
  if (!isPlainObject(value) || typeof value.released !== 'boolean') return undefined;
  const fact: AudienceReleaseFact = { released: value.released };
  if (typeof value.revision === 'number') fact.revision = value.revision;
  return fact;
};

/** 投影四个交付事实轴：逐轴 typeof/枚举校验，非法取值丢弃；`overall` 等其他键一律不带出。 */
export function pickDeliveryFacts(value: unknown): DeliveryFacts {
  const source: Record<string, unknown> = isPlainObject(value) ? value : {};
  const facts: DeliveryFacts = {};
  const knowledgeState = pickEnum(source.knowledgeState, KNOWLEDGE_STATES);
  if (knowledgeState !== undefined) facts.knowledgeState = knowledgeState;
  const audienceRelease = pickAudienceRelease(source.audienceRelease);
  if (audienceRelease !== undefined) facts.audienceRelease = audienceRelease;
  const qcUat = pickEnum(source.qcUat, QC_UAT_STATES);
  if (qcUat !== undefined) facts.qcUat = qcUat;
  const clinicalApproval = pickEnum(source.clinicalApproval, CLINICAL_APPROVALS);
  if (clinicalApproval !== undefined) facts.clinicalApproval = clinicalApproval;
  return facts;
}

/** 逐轴完备性报告：各轴是否有值，缺轴如实报 false，不做任何总体结论。 */
export function factsComplete(facts: DeliveryFacts): DeliveryFactsCompleteness {
  return {
    knowledgeState: facts.knowledgeState !== undefined,
    audienceRelease: facts.audienceRelease !== undefined,
    qcUat: facts.qcUat !== undefined,
    clinicalApproval: facts.clinicalApproval !== undefined,
  };
}
