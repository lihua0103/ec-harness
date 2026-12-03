// L01 正向路径的独立合成白名单：每条抽象由人手工编写、固定不变，绝不从待测输入、
// 请求体或捕获的事故中派生。检查器是精确允许列表（不是脱敏检测器），未列出的形态一律 REJECT。
// facet topics 同样是目录自带的元数据：种子只能带目录里审定的 topics，调用方不能自选。
import { createApprovedAbstractionChecker } from '../../src/safety.ts';

const base = {
  applicability: ['Synthetic demo records only'],
  method: 'Apply the synthetic demo transformation',
  validationStrategy: 'synthetic method claim',
  limitations: ['Not a real clinical rule'],
  syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
  version: '1.0.0',
};
const variant = (over) => Object.freeze({
  ...base,
  ...over,
  syntheticCases: Object.freeze((over.syntheticCases ?? base.syntheticCases).map((c) => Object.freeze({ ...c }))),
  ...{
    applicability: Object.freeze([...(over.applicability ?? base.applicability)]),
    limitations: Object.freeze([...(over.limitations ?? base.limitations)]),
  },
});

/** 固定的合成抽象目录：键名只用于测试挑选，不参与安全检查语义。 */
export const SAFE_ABSTRACTIONS = Object.freeze({
  generic: variant({}),
  revised: variant({ method: 'Apply the synthetic demo transformation, revision two', version: '2.0.0' }),
  claimA: variant({ validationStrategy: 'claim-a' }),
  claimLegacy: variant({ validationStrategy: 'claim-legacy' }),
  claimK1: variant({ validationStrategy: 'claim k1' }),
  credChain: variant({ validationStrategy: 'cred-chain' }),
  narrowClaim: variant({ validationStrategy: 'narrow claim' }),
  extraClaim: variant({ validationStrategy: 'extra claim' }),
  acceptanceTail: variant({ validationStrategy: 'tail rate is 100 percent' }),
  backupMethod: variant({ method: 'VACUUM INTO consistent backup', validationStrategy: 'backup consistency claim' }),
  tenantMarker: variant({
    applicability: ['重复标记保留所有行'],
    method: '按明确键标记每个重复成员',
    validationStrategy: '重复标记 claim',
  }),
  faceted: variant({ method: 'Apply the synthetic facet transformation', validationStrategy: 'synthetic facet claim' }),
});

/** 目录自带的 facet topics（独立编写，不由请求或被检输入派生）。 */
export const SAFE_TOPICS = Object.freeze({
  generic: Object.freeze([]),
  revised: Object.freeze([]),
  claimA: Object.freeze([]),
  claimLegacy: Object.freeze([]),
  claimK1: Object.freeze([]),
  credChain: Object.freeze([]),
  narrowClaim: Object.freeze([]),
  extraClaim: Object.freeze([]),
  acceptanceTail: Object.freeze([]),
  backupMethod: Object.freeze([]),
  tenantMarker: Object.freeze(['row-logic']),
  faceted: Object.freeze(['synthetic.facet', 'synthetic.facet-alt']),
});

/** 审定的安装目录：抽象 + 它的 topics 一起构成允许列表键。 */
export const SAFE_CATALOGUE = Object.freeze(
  Object.keys(SAFE_ABSTRACTIONS).map((name) => Object.freeze({
    abstraction: SAFE_ABSTRACTIONS[name],
    topics: SAFE_TOPICS[name],
  })),
);

export const safeChecker = createApprovedAbstractionChecker(SAFE_CATALOGUE);

/** 固定合成 SafeSeed：白名单条目按名字选取并克隆，调用方不能改写目录本体。
 *  KT-1 起种子必须显式声明 cardMeta：合成夹具一律 null（非卡）。 */
export const safeSeed = (knowledgeId, name = 'generic') => ({
  knowledgeId,
  topics: [...SAFE_TOPICS[name]],
  cardMeta: null,
  abstraction: structuredClone(SAFE_ABSTRACTIONS[name]),
});
