/** 角色推理校验器：判断一条待入库的「经验」是不是真正的角色推理，而不是人工交付件字段/标识/原文的照抄。
 *  R1 形状：适用前提与不适用边界各至少一条非空，方法正文与验证办法达到最小长度。
 *  R2 决策线索：方法正文必须含条件或依据线索词，才说明它给出了可复用的判断。
 *  R3 不照抄：经验文本不得整段（≥30 字）、连续 40 字滑窗片段或成批（≥3 条、每条 ≥12 字）照抄人工交付件的参照片段。
 *  R4 不带项目专有标识：经验文本不得出现形如 SUBJ.SUBJID 的大写点号路径标识（排除版本号/日期/小数）。 */

export interface RoleReasoningInput {
  applicability: string[];
  method: string;
  validationStrategy: string;
  limitations: string[];
}

export interface RoleReasoningOptions {
  referenceTexts?: string[];
}

export interface RoleReasoningIssue {
  code: string;
  field: string;
  detail: string;
}

const SHAPE_INVALID = 'KNOWLEDGE_REASONING_SHAPE_INVALID';
const NO_DECISION = 'KNOWLEDGE_REASONING_NO_DECISION';
const VERBATIM = 'KNOWLEDGE_REASONING_VERBATIM';
const PROJECT_IDENTIFIER = 'KNOWLEDGE_REASONING_PROJECT_IDENTIFIER';

const MIN_METHOD_CHARS = 80;
const MIN_VALIDATION_CHARS = 20;
const VERBATIM_FULL_MIN = 30;
const VERBATIM_FRAGMENT_MIN = 12;
const VERBATIM_FRAGMENT_COUNT = 3;
const VERBATIM_WINDOW_LENGTH = 40;

const CHINESE_CONDITION_CUE = /如果|若|除非|除外|否则|当[^。；\n]{0,30}(?:时|则)/;
const CHINESE_BASIS_CUE = /因为|由于|基于|依据|根据|按照|遵循|以便|避免|防止|确保|必须|应当|应该/;
const ENGLISH_DECISION_CUE = /\b(?:if|when|should|must|then|because|unless|otherwise)\b/i;
const PROJECT_IDENTIFIER_PATTERN = /[A-Za-z]+[A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*\.[A-Za-z0-9_]+/g;
const PROJECT_IDENTIFIER_PARTS_PATTERN = /^([A-Za-z]+[A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*)\.([A-Za-z0-9_]+)$/;
const SDTM_VARIABLE_PATTERN = /^[A-Z]{2}\.[A-Z0-9_]{1,8}$/;
const VERSION_NUMBER_PATTERN = /^[vV]?\d+(\.\d+)+$/;
const DATE_NUMBER_PATTERN = /^\d{4}[.\-/]\d{1,2}([.\-/]\d{1,2})?$/;
const WHITESPACE_PATTERN = /\s+/g;
const WHITESPACE_AND_PUNCTUATION_PATTERN = /[\s\p{P}]+/gu;

/** 全角字符转半角（含全角空格），其余字符原样保留。 */
function toHalfWidth(text: string): string {
  let result = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code === 0x3000) result += ' ';
    else if (code >= 0xff01 && code <= 0xff5e) result += String.fromCharCode(code - 0xfee0);
    else result += char;
  }
  return result;
}

/** 照抄比对前的统一归一：全角转半角、去所有空白与标点、转小写。 */
function normalizeForComparison(text: string): string {
  return toHalfWidth(text).replace(WHITESPACE_AND_PUNCTUATION_PATTERN, '').toLowerCase();
}

function stripWhitespace(text: string): string {
  return text.replace(WHITESPACE_PATTERN, '');
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asTextArray(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.filter((value): value is string => typeof value === 'string');
}

function nonEmptyEntries(values: readonly string[]): string[] {
  return values.filter((value) => value.trim().length > 0);
}

/** 经验文本：本次提供的各字段原文按固定顺序拼接。 */
function experienceText(input: RoleReasoningInput): string {
  const applicability = asTextArray(input.applicability).join('\n');
  const method = asText(input.method);
  const validationStrategy = asText(input.validationStrategy);
  const limitations = asTextArray(input.limitations).join('\n');
  return [applicability, method, validationStrategy, limitations].join('\n');
}

function collectShapeIssues(input: RoleReasoningInput): RoleReasoningIssue[] {
  const issues: RoleReasoningIssue[] = [];
  if (nonEmptyEntries(asTextArray(input.applicability)).length === 0) {
    issues.push({ code: SHAPE_INVALID, field: 'applicability', detail: 'applicability 至少需要 1 条非空适用前提' });
  }
  if (nonEmptyEntries(asTextArray(input.limitations)).length === 0) {
    issues.push({ code: SHAPE_INVALID, field: 'limitations', detail: 'limitations 至少需要 1 条非空不适用边界' });
  }
  const methodLength = stripWhitespace(asText(input.method)).length;
  if (methodLength < MIN_METHOD_CHARS) {
    issues.push({
      code: SHAPE_INVALID,
      field: 'method',
      detail: `method 去空白后需不少于 ${MIN_METHOD_CHARS} 个字符（当前 ${methodLength}）`,
    });
  }
  const validationLength = stripWhitespace(asText(input.validationStrategy)).length;
  if (validationLength < MIN_VALIDATION_CHARS) {
    issues.push({
      code: SHAPE_INVALID,
      field: 'validationStrategy',
      detail: `validationStrategy 去空白后需不少于 ${MIN_VALIDATION_CHARS} 个字符（当前 ${validationLength}）`,
    });
  }
  return issues;
}

/** 决策线索：中文条件/依据线索按词或句式匹配，英文线索词按单词不区分大小写匹配。 */
function hasDecisionCue(method: string): boolean {
  return CHINESE_CONDITION_CUE.test(method) || CHINESE_BASIS_CUE.test(method) || ENGLISH_DECISION_CUE.test(method);
}

/** 照抄检查：长片段整段命中，或成批短片段命中。 */
function collectVerbatimIssue(input: RoleReasoningInput, referenceTexts: readonly string[] | undefined): RoleReasoningIssue | undefined {
  if (!Array.isArray(referenceTexts) || referenceTexts.length === 0) return undefined;
  const experience = normalizeForComparison(experienceText(input));
  const normalizedRefs = [...new Set(
    asTextArray(referenceTexts)
      .map(normalizeForComparison)
      .filter((reference) => reference.length > 0),
  )];
  if (normalizedRefs.length === 0) return undefined;
  if (normalizedRefs.some((reference) => reference.length >= VERBATIM_FULL_MIN && experience.includes(reference))) {
    return {
      code: VERBATIM,
      field: 'text',
      detail: `经验文本整段照抄了参考原文片段（归一后长度 ≥ ${VERBATIM_FULL_MIN}）`,
    };
  }
  const windowMatch = normalizedRefs.some((reference) => {
    if (reference.length < VERBATIM_WINDOW_LENGTH) return false;
    for (let start = 0; start + VERBATIM_WINDOW_LENGTH <= reference.length; start += 1) {
      if (experience.includes(reference.slice(start, start + VERBATIM_WINDOW_LENGTH))) return true;
    }
    return false;
  });
  if (windowMatch) {
    return {
      code: VERBATIM,
      field: 'text',
      detail: `经验文本照抄了参考原文的连续片段（归一后滑窗长度 ${VERBATIM_WINDOW_LENGTH}）`,
    };
  }
  const shortMatches = normalizedRefs.filter(
    (reference) => reference.length >= VERBATIM_FRAGMENT_MIN && experience.includes(reference),
  ).length;
  if (shortMatches >= VERBATIM_FRAGMENT_COUNT) {
    return {
      code: VERBATIM,
      field: 'text',
      detail: `经验文本照抄了至少 ${VERBATIM_FRAGMENT_COUNT} 条参考原文片段（归一后长度 ≥ ${VERBATIM_FRAGMENT_MIN}）`,
    };
  }
  return undefined;
}

/** 仅当点号左侧或右侧至少含一个大写字母，且整体不是版本号/日期/小数时算项目标识；
 *  SDTM 风格「2 位大写域代码.变量名（≤8 字符）」先排除，不当作项目标识。 */
function isProjectIdentifier(candidate: string): boolean {
  const parts = PROJECT_IDENTIFIER_PARTS_PATTERN.exec(candidate);
  if (!parts) return false;
  if (SDTM_VARIABLE_PATTERN.test(candidate)) return false;
  if (!/[A-Z]/.test(parts[1]) && !/[A-Z]/.test(parts[2])) return false;
  if (VERSION_NUMBER_PATTERN.test(candidate) || DATE_NUMBER_PATTERN.test(candidate)) return false;
  return true;
}

function collectProjectIdentifierIssue(input: RoleReasoningInput): RoleReasoningIssue | undefined {
  const matches = (experienceText(input).match(PROJECT_IDENTIFIER_PATTERN) ?? []).filter(isProjectIdentifier);
  if (matches.length === 0) return undefined;
  return {
    code: PROJECT_IDENTIFIER,
    field: 'text',
    detail: `经验文本出现 ${matches.length} 处点号路径标识（疑似项目专有变量路径，如 SUBJ.SUBJID）`,
  };
}

/** 校验一条角色推理；执行全部规则后一次性返回，ok 当且仅当没有任何 issue。 */
export function validateRoleReasoning(input: RoleReasoningInput, options?: RoleReasoningOptions): { ok: boolean; issues: RoleReasoningIssue[] } {
  const issues: RoleReasoningIssue[] = [];
  issues.push(...collectShapeIssues(input));
  if (!hasDecisionCue(asText(input.method))) {
    issues.push({ code: NO_DECISION, field: 'method', detail: 'method 缺少条件或因果线索词，不是可复用的角色推理' });
  }
  const verbatim = collectVerbatimIssue(input, options?.referenceTexts);
  if (verbatim) issues.push(verbatim);
  const identifier = collectProjectIdentifierIssue(input);
  if (identifier) issues.push(identifier);
  return { ok: issues.length === 0, issues };
}
