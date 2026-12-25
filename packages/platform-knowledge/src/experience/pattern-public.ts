/** EL-10 公开最小纯校验子入口（D9）：只转发权威 experience-pattern/v1 封闭校验与准入判定，
 *  不新增/复制规则、不依赖存储或服务。供脚本侧经正式构建产物 lib/experience/pattern-public.js
 *  （package.json exports "./experience-pattern"）使用；勿直接加载 TS 或注册全局解析钩子。 */
export {
  EXPERIENCE_PATTERN_SCHEMA_VERSION,
  PATTERN_SCHEMA_INVALID,
  PATTERN_SCHEMA_UNSUPPORTED,
  PATTERN_RISK_LEVELS,
  PATTERN_STATUSES,
  parseExperiencePatternV1,
  isEligibleForValidation,
  samePatternDomain,
} from './pattern-v1.js';
export {
  canonicalEvidenceContent,
  candidateEvidenceDigest,
} from './candidate-pattern.js';
export type {
  ExperiencePatternV1,
  ValidationEligibility,
} from './pattern-v1.js';
