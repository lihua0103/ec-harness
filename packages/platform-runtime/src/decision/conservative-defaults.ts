/** 拿不准时的保守默认集：全局默认档位、场景声明覆盖，以及「不得使用保守默认」的四类情形。
 *  标注文案带中英双语，供决策记录与审计直接引用；本文件只做解析与查询，不做判定。 */
import type { AutonomyLevel } from './decision-policy.js';

/** 全局保守默认：缺策略、缺场景声明时一律具名待批。 */
export const GLOBAL_CONSERVATIVE_DEFAULT: AutonomyLevel = 'A1';

export interface ConservativeDefaultAnnotation {
  zh: string;
  en: string;
}

export type NoConservativeDefaultSituation =
  | 'release_conclusion_gap'
  | 'low_confidence_profile_value'
  | 'outbound_send'
  | 'regulated_record_write';

export const NO_CONSERVATIVE_DEFAULT_SITUATIONS: Readonly<Record<NoConservativeDefaultSituation, ConservativeDefaultAnnotation>> = {
  release_conclusion_gap: {
    zh: '存在会改变放行结论的缺口，不得以保守默认放行，须人工复核。',
    en: 'A gap that could change the release conclusion exists; the conservative default must not be used to release.',
  },
  low_confidence_profile_value: {
    zh: '项目档案值为低置信数据，不得以保守默认采信。',
    en: 'The project profile value is low-confidence; the conservative default must not be relied on.',
  },
  outbound_send: {
    zh: '涉及对外发送，不得以保守默认放行。',
    en: 'This involves an outbound send; the conservative default must not be used to release.',
  },
  regulated_record_write: {
    zh: '涉及写入受监管记录，不得以保守默认放行。',
    en: 'This involves writing regulated records; the conservative default must not be used to release.',
  },
};

export const GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION: ConservativeDefaultAnnotation = {
  zh: '未命中策略规则，回退全局保守默认 A1：具名待批，须人工批准后执行。',
  en: 'No policy rule matched; falling back to the global conservative default A1 (named pending approval).',
};

export interface DecisionScenario {
  id: string;
  /** 场景声明的默认档位；缺省时回退全局保守默认。 */
  defaultAutonomy?: AutonomyLevel;
}

export interface ScenarioDefaultResolution {
  level: AutonomyLevel;
  /** 仅在回退全局保守默认时携带标注文案；场景自带默认值时为 undefined。 */
  annotation?: ConservativeDefaultAnnotation;
}

const situationAnnotations = new Map<string, ConservativeDefaultAnnotation>(
  Object.entries(NO_CONSERVATIVE_DEFAULT_SITUATIONS),
);

/** 返回 uncertainSituations 中第一个命中「不得使用保守默认」情形的文案键；未命中返回 undefined。 */
export function matchNoConservativeDefaultSituation(situations: readonly string[]): string | undefined {
  for (const situation of situations) {
    if (situationAnnotations.has(situation)) return situation;
  }
  return undefined;
}

/** 场景声明了 defaultAutonomy 就用场景的；否则回退全局保守默认 A1 并附全局标注文案。 */
export function resolveScenarioDefault(scenario?: DecisionScenario): ScenarioDefaultResolution {
  const declared = scenario?.defaultAutonomy;
  if (declared !== undefined) return { level: declared };
  return { level: GLOBAL_CONSERVATIVE_DEFAULT, annotation: GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION };
}
