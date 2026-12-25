/** 命名规范诊断（只查 AI 一侧）：表单 OID、字段 OID、码表 OID、variable、草稿名。 */
import type { AlsDesign } from '../../model/als-design.js';
import type { MetricValue, NamingDiagnosis, NamingRuleResult, NamingViolation } from './types.js';

// 2026-12-19 主会话设计裁定：表单 OID 允许序号数字——依据 9 个真实项目人工 ALS 统计
// （245 处、去重 116 个表单 OID 带数字，样例 PR4、PR2、VS2、VS3、LB10、LB1），改为全大写字母开头、
// 其后大写字母或数字、总长不超过 8。
const FORM_OID_PATTERN = /^[A-Z][A-Z0-9]{0,7}$/;
// 字段 / 码表 OID 与 variable：不超过 8 字符且全大写（允许数字与下划线）。
const SHORT_OID_PATTERN = /^[A-Z0-9_]{1,8}$/;
const MONTHS = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';

function draftNameTemplate(project: string): RegExp {
  const escaped = project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^DEV_${escaped}_V[\\d.]+_\\d{1,2}${MONTHS}\\d{4}$`);
}

interface CheckCandidate {
  target: string;
  value: string;
  passed: boolean;
  reason: string;
}

function summarizeRule(rule: string, label: string, candidates: readonly CheckCandidate[]): NamingRuleResult {
  const violations: NamingViolation[] = candidates
    .filter((candidate) => !candidate.passed)
    .map((candidate) => ({ target: candidate.target, value: candidate.value, reason: candidate.reason }));
  return {
    rule,
    label,
    skipped: candidates.length === 0,
    total: candidates.length,
    failed: violations.length,
    passed: violations.length === 0,
    violations,
  };
}

function checkDesignFormOids(design: AlsDesign): NamingRuleResult {
  const candidates: CheckCandidate[] = design.forms.map((form) => ({
    target: `forms.${form.oid}`,
    value: form.oid,
    passed: FORM_OID_PATTERN.test(form.oid.trim()),
    reason: '表单 OID 需全大写字母开头，其后大写字母或数字，总长不超过 8（^[A-Z][A-Z0-9]{0,7}$）',
  }));
  return summarizeRule('form-oid', '表单 OID 符合 ^[A-Z][A-Z0-9]{0,7}$', candidates);
}

function checkDesignFieldOids(design: AlsDesign): NamingRuleResult {
  const candidates: CheckCandidate[] = design.fields.map((field) => ({
    target: `fields.${field.formOid}.${field.oid}`,
    value: field.oid,
    passed: SHORT_OID_PATTERN.test(field.oid.trim()),
    reason: '字段 OID 需不超过 8 字符且全大写（允许数字与下划线，^[A-Z0-9_]{1,8}$）',
  }));
  return summarizeRule('field-oid', '字段 OID ≤8 字符且全大写', candidates);
}

function checkDesignDictionaryOids(design: AlsDesign): NamingRuleResult {
  const candidates: CheckCandidate[] = design.dictionaries.map((dictionary) => ({
    target: `dictionaries.${dictionary.oid}`,
    value: dictionary.oid,
    passed: SHORT_OID_PATTERN.test(dictionary.oid.trim()),
    reason: '码表 OID 需不超过 8 字符且全大写（允许数字与下划线，^[A-Z0-9_]{1,8}$）',
  }));
  return summarizeRule('dictionary-oid', '码表 OID ≤8 字符且全大写', candidates);
}

function checkDesignVariables(design: AlsDesign): NamingRuleResult {
  const candidates: CheckCandidate[] = design.fields
    .filter((field) => (field.variable ?? '').trim() !== '')
    .map((field) => {
      const variable = (field.variable ?? '').trim();
      return {
        target: `fields.${field.formOid}.${field.oid}.variable`,
        value: variable,
        passed: SHORT_OID_PATTERN.test(variable),
        reason: 'variable 需不超过 8 字符且全大写（允许数字与下划线，^[A-Z0-9_]{1,8}$）',
      };
    });
  return summarizeRule('variable-oid', 'variable ≤8 字符且全大写', candidates);
}

function checkDraftName(options: { project?: string; draftName?: string }): NamingRuleResult {
  const project = (options.project ?? '').trim();
  const draftName = (options.draftName ?? '').trim();
  if (!project || !draftName) {
    return summarizeRule('draft-name', '草稿名符合 DEV_<项目>_V<版本>_<DDMonYYYY>', []);
  }
  const passed = draftNameTemplate(project).test(draftName);
  return summarizeRule('draft-name', '草稿名符合 DEV_<项目>_V<版本>_<DDMonYYYY>', [
    {
      target: 'draftName',
      value: draftName,
      passed,
      reason: `草稿名需匹配 DEV_${project}_V<版本>_<DDMonYYYY>`,
    },
  ]);
}

/** 只查 AI（generated）一侧；未提供 project/draftName 时草稿名检查记为跳过。 */
export function diagnoseNaming(
  generated: AlsDesign,
  options: { project?: string; draftName?: string } = {},
): NamingDiagnosis {
  const rules: NamingRuleResult[] = [
    checkDesignFormOids(generated),
    checkDesignFieldOids(generated),
    checkDesignDictionaryOids(generated),
    checkDesignVariables(generated),
    checkDraftName(options),
  ];
  const evaluatedRules = rules.filter((rule) => !rule.skipped);
  const passed = evaluatedRules.filter((rule) => rule.passed).length;
  const conformity: MetricValue = evaluatedRules.length === 0 ? 'NA' : passed / evaluatedRules.length;
  return { rules, evaluated: evaluatedRules.length, passed, conformity };
}
