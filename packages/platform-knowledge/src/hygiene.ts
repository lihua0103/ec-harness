/** ADR-0005 D4：学习候选卫生检查（平台通用实现，自 dm-dvp knowledge-hygiene.ts 上移）。
 *  裁决归代码：命中只回报类别计数，绝不回显命中原文。
 *  范围纪律：项目专属的观察/裁定落 project scope（仅该项目可见）；跨项目通用方法才落 plugin scope。
 *  plugin scope 的记录对该插件的所有项目可见——项目代号写进去，就等于跨项目可见。
 *  敏感内容：本机路径 / UNC / 邮箱 / 手机号 / 证件号在任何 scope 都不是方法知识；项目代号只允许 project scope。
 *  检测是启发式的（计数用于提示与拦截，不是审计结论）；没有命中的正文仍须由提案者保证已去项目化。 */
import type { SafeAbstraction } from './safety.js';

export type HygieneCategory = 'LOCAL_PATH' | 'UNC_PATH' | 'EMAIL' | 'PHONE' | 'ID_NUMBER' | 'PROJECT_CODE';
export type HygieneHits = Partial<Record<HygieneCategory, number>>;

/** 学习候选卫生检查合同（ADR-0005 D4）：输入受限形状的待检文本，输出只有允许/拒绝与类别计数。 */
export type HygieneChecker = (input: {
  knowledgeId: string;
  text: string;
  scope: 'plugin' | 'project';
}) => { decision: 'ALLOW' | 'REJECT'; hits: HygieneHits };

const NOT_IN_PATH = '\\s"\'<>|，。；';
const PATTERNS: Record<HygieneCategory, RegExp> = {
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
/** 知识 ID 分段里的「字母紧跟数字」形态（项目代号常被写进 ID，如 <代号><年份>）。 */
const ID_CODE_SEGMENT = /(^|\.)[a-z]{2,6}\d{2,4}(?=\.|$)/gi;

/** 任何 scope 都不该出现的类别；PROJECT_CODE 只在跨项目可见的 plugin scope 才拦截。 */
const FATAL_ANY_SCOPE: ReadonlySet<HygieneCategory> = new Set<HygieneCategory>(['LOCAL_PATH', 'UNC_PATH', 'EMAIL', 'PHONE', 'ID_NUMBER']);

/** 体检：返回各类别命中次数（不含命中值本身）。 */
function scanSensitive(text: string, knowledgeId: string): HygieneHits {
  const hits: HygieneHits = {};
  const add = (category: HygieneCategory, count: number): void => {
    if (count > 0) hits[category] = (hits[category] ?? 0) + count;
  };
  for (const category of Object.keys(PATTERNS) as HygieneCategory[]) add(category, (text.match(PATTERNS[category]) ?? []).length);
  add('PROJECT_CODE', (knowledgeId.match(ID_CODE_SEGMENT) ?? []).length);
  return hits;
}

/** 平台默认卫生检查器：命中拦截类别即拒绝；PROJECT_CODE 只在跨项目可见的 plugin scope 拦截。 */
export function createSensitiveContentHygieneChecker(): HygieneChecker {
  return (input) => {
    const hits = scanSensitive(input.text, input.knowledgeId);
    const fatal = (Object.keys(PATTERNS) as HygieneCategory[]).some(
      (category) => (hits[category] ?? 0) > 0 && (FATAL_ANY_SCOPE.has(category) || (input.scope === 'plugin' && category === 'PROJECT_CODE')),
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
