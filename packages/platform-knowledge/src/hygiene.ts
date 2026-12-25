/** ADR-0005 D4：学习候选卫生检查（平台通用实现，自 dm-dvp knowledge-hygiene.ts 上移）。
 *  裁决归代码：命中只回报类别计数，绝不回显命中原文。
 *  范围纪律：项目专属的观察/裁定落 project scope（仅该项目可见）；跨项目通用方法才落 plugin scope。
 *  plugin scope 的记录对该插件的所有项目可见——项目代号写进去，就等于跨项目可见。
 *  敏感内容：本机路径 / UNC / 邮箱 / 手机号 / 证件号在任何 scope 都不是方法知识；项目代号只允许 project scope。
 *  真实项目信息/数据（真实项目名/代号、方案/研究编号、中心、受试者/患者标识、日期、凭据、真实业务
 *  计数）在本文件 REAL_DATA_PATTERNS 单一事实源定义，captureSafeAbstract 与自动验收共用同一套规则，
 *  任何 scope 一律拦截；泛化的 EDC 系统类型、项目类型/分期、疾病/场景类别与抽象方法不触发。
 *  检测是启发式的（计数用于提示与拦截，不是审计结论）；没有命中的正文仍须由提案者保证已去项目化。 */
import type { SafeAbstraction } from './safety.js';

export type HygieneCategory =
  | 'LOCAL_PATH' | 'UNC_PATH' | 'EMAIL' | 'PHONE' | 'ID_NUMBER' | 'PROJECT_CODE'
  | 'SUBJECT_ID' | 'SUBJECT_ID_ZH' | 'PATIENT_INFO_ZH' | 'STUDY_CODE' | 'STUDY_CODE_ZH' | 'LABELED_ID_ZH'
  | 'SITE_ID' | 'SITE_ZH' | 'DATE' | 'CREDENTIAL' | 'REAL_COUNT' | 'REAL_COUNT_ZH';
export type HygieneHits = Partial<Record<HygieneCategory, number>>;

/** 学习候选卫生检查合同（ADR-0005 D4）：输入受限形状的待检文本，输出只有允许/拒绝与类别计数。 */
export type HygieneChecker = (input: {
  knowledgeId: string;
  text: string;
  scope: 'plugin' | 'project';
}) => { decision: 'ALLOW' | 'REJECT'; hits: HygieneHits };

type SensitiveCategory = 'LOCAL_PATH' | 'UNC_PATH' | 'EMAIL' | 'PHONE' | 'ID_NUMBER' | 'PROJECT_CODE';
type RealDataCategory = Exclude<HygieneCategory, SensitiveCategory>;

const NOT_IN_PATH = '\\s"\'<>|，。；';
const PATTERNS: Record<SensitiveCategory, RegExp> = {
  // 盘符绝对路径与类 Unix 家目录；冒号前是字母的不算（排除 http:// 这类 URL）。
  LOCAL_PATH: new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/][^${NOT_IN_PATH}]{3,}|(?<![\\w/.-])/(?:home|Users|mnt|media|srv|opt)/[^${NOT_IN_PATH}]{3,}`, 'g'),
  UNC_PATH: /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|，。；]{2,}/g,
  EMAIL: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
  // 中国大陆手机号 / 18 位证件号；前后不紧邻字母数字，避免命中十六进制摘要里的数字片段。
  PHONE: /(?<![0-9A-Za-z-])1[3-9]\d{9}(?![0-9A-Za-z-])/g,
  ID_NUMBER: /(?<![0-9A-Za-z-])\d{17}[0-9Xx](?![0-9A-Za-z-])/g,
  // 项目代号形态：大写字母 + 连字符 + 数字。两位数字须再接分段（排除 ICD-10 这类标准词），三位以上直接命中。
  PROJECT_CODE: /(?<![A-Za-z0-9_-])[A-Z]{2,8}-\d{3,}(?:-[A-Z0-9]{1,8})*|(?<![A-Za-z0-9_-])[A-Z]{2,8}-\d{2}(?:-[A-Z0-9]{1,8})+(?![A-Za-z0-9_-])/g,
};

/** 高风险真实项目信息/数据模式：capture_safe 与自动验收共用（只判定命中，不回显命中值）。
 *  召回优先只适用于已去项目化/脱敏的抽象经验，不放宽卫生闸：真实项目名/代号、方案号/研究编号、
 *  中心/受试者/患者标识、真实业务计数或记录、真实日期与凭据一律拦截；泛化的 EDC 系统类型、
 *  项目类型/分期、疾病/场景类别与抽象方法不触发（不误杀合规候选）。 */
const REAL_DATA_PATTERNS: Record<RealDataCategory, RegExp> = {
  SUBJECT_ID: /\b(?:SUBJ|SUBJECT|PATIENT|PAT|SCR|SCREEN|SUB)[-_]?\d{2,}(?:[-_]\d{1,4})?\b/i,
  SUBJECT_ID_ZH: /(?:受试者|患者|病人|筛选号|入组号)\s*(?:编号|号|ID|id)?\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/,
  PATIENT_INFO_ZH: /(?:受试者|患者|病人)\s*(?:姓名|名字|性别|年龄|出生日期|出生|电话|手机|住址|地址|身份|证件|信息|资料)\s*[:：=#-]\s*\S+/,
  STUDY_CODE: /\b(?:study|protocol|scheme|trial)\s*(?:id|no\.?|number|code)?\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/i,
  STUDY_CODE_ZH: /(?:项目|方案|研究)\s*(?:编号|号)\s*[:：=#-]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{2,}/,
  LABELED_ID_ZH: /(?:项目名称|项目代号|项目编号|项目编码|方案名称|方案编号|方案号|研究名称|研究编号|中心名称|中心编号|中心名|站点名称|医院名称|受试者编号|受试者姓名|患者编号|患者姓名)\s*[:：=#-]\s*\S+/,
  SITE_ID: /\b(?:site|center|centre)\s*(?:no\.?|number|id)?\s*[:：=#-]?\s*\d{2,}\b/i,
  // 中文中心：中心编号/号/ID、中心：名称、或紧跟数字的“中心07”（排除“中心3期”这类分期表述）。
  SITE_ZH: /(?:研究中心|中心|站点|医院)\s*(?:编号|号|ID|id)\s*[:：=#-]?\s*[A-Za-z0-9][A-Za-z0-9._-]*|(?:研究中心|中心|站点|医院)\s*[:：=#-]\s*\S+|(?:研究中心|中心|站点|医院)\d{1,4}(?!\s*期)/,
  DATE: /\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b|(?:19|20)\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/,
  CREDENTIAL: /(?:password|passwd|pwd|secret|api[\s_-]?key|token|bearer|authorization)\s*[:：=＝]\s*\S{4,}|(?:密码|口令|令牌|密钥|秘钥|凭证)\s*[:：=＝]\s*\S{3,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  REAL_COUNT: /\b\d+\s*(?:patients?|subjects?|participants?|sites?|centers?|centres?)\b/i,
  REAL_COUNT_ZH: /(?:患者|受试者|病例|中心)\s*\d+\s*(?:例|名|个|人|家)?(?!\s*期)|\d+\s*(?:例|名|位|个)\s*(?:患者|受试者|病人|病例|中心|研究中心)|(?:入组|筛选|随机)\s*(?:人数|例数)?\s*[:：=]?\s*\d+\s*(?:例|名|人|位)/,
};
const REAL_DATA_CATEGORIES = Object.keys(REAL_DATA_PATTERNS) as RealDataCategory[];

/** 知识 ID 分段里的「字母紧跟数字」形态（项目代号常被写进 ID，如 <代号><年份>）。 */
const ID_CODE_SEGMENT = /(^|\.)[a-z]{2,6}\d{2,4}(?=\.|$)/gi;

/** 任何 scope 都不该出现的类别；PROJECT_CODE 只在跨项目可见的 plugin scope 才拦截。 */
const FATAL_ANY_SCOPE: ReadonlySet<HygieneCategory> = new Set<HygieneCategory>([
  'LOCAL_PATH', 'UNC_PATH', 'EMAIL', 'PHONE', 'ID_NUMBER',
  ...REAL_DATA_CATEGORIES,
]);

const countMatches = (text: string, pattern: RegExp): number => {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return (text.match(global) ?? []).length;
};

/** 真实项目信息/数据扫描：只回报各类别命中次数（不含命中值本身）。 */
export function scanRealDataHits(text: string): HygieneHits {
  const hits: HygieneHits = {};
  for (const category of REAL_DATA_CATEGORIES) {
    const count = countMatches(text, REAL_DATA_PATTERNS[category]);
    if (count > 0) hits[category] = count;
  }
  return hits;
}

/** 是否存在真实项目信息/数据标记（只返回布尔，不回显命中值）。 */
export function hasRealDataMarkers(text: string): boolean {
  return REAL_DATA_CATEGORIES.some((category) => REAL_DATA_PATTERNS[category].test(text));
}

/** 合并多份类别计数（同一类别取较大值，避免默认 checker 与独立扫描重复计数）。 */
export function mergeHygieneHits(...parts: readonly (HygieneHits | undefined)[]): HygieneHits {
  const merged: HygieneHits = {};
  for (const part of parts) {
    if (!part) continue;
    for (const category of Object.keys(part) as HygieneCategory[]) {
      const count = part[category] ?? 0;
      if (count > (merged[category] ?? 0)) merged[category] = count;
    }
  }
  return merged;
}

/** 体检：返回各类别命中次数（不含命中值本身）。 */
function scanSensitive(text: string, knowledgeId: string): HygieneHits {
  const hits: HygieneHits = {};
  const add = (category: HygieneCategory, count: number): void => {
    if (count > 0) hits[category] = (hits[category] ?? 0) + count;
  };
  for (const category of Object.keys(PATTERNS) as SensitiveCategory[]) add(category, countMatches(text, PATTERNS[category]));
  for (const category of REAL_DATA_CATEGORIES) add(category, countMatches(text, REAL_DATA_PATTERNS[category]));
  add('PROJECT_CODE', (knowledgeId.match(ID_CODE_SEGMENT) ?? []).length);
  return hits;
}

/** 平台默认卫生检查器：命中拦截类别即拒绝；PROJECT_CODE 只在跨项目可见的 plugin scope 拦截，
 *  其余敏感类别与真实项目信息/数据类别在任何 scope 都拦截。 */
export function createSensitiveContentHygieneChecker(): HygieneChecker {
  return (input) => {
    const hits = scanSensitive(input.text, input.knowledgeId);
    const fatal = (Object.keys(hits) as HygieneCategory[]).some(
      (category) => (hits[category] ?? 0) > 0
        && (FATAL_ANY_SCOPE.has(category) || (input.scope === 'plugin' && category === 'PROJECT_CODE')),
    );
    return { decision: fatal ? 'REJECT' : 'ALLOW', hits };
  };
}

/** 待检文本：抽象的全部字符串字段拼接（适用条件、方法、验证策略、局限、合成用例、版本）。
 *  只用于卫生扫描，不进入任何持久化介质。 */
export function abstractionText(value: SafeAbstraction): string {
  return [
    ...value.applicability,
    value.method,
    value.validationStrategy,
    ...value.limitations,
    ...value.syntheticCases.flatMap((testCase) => [testCase.input, testCase.expected]),
    value.version,
  ].join('\n');
}
