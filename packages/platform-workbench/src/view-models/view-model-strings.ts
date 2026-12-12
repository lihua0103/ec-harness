/** 工作台视图模型文案（I18-01 / NFR-10）：中英双语各一份，缺条目回退另一语言并标注。
 *
 *  与 src/client/i18n.ts 同一套「双语字典 + 缺失回退」机制，但不依赖 React：视图模型是
 *  纯数据，页面渲染时才把键交给 translateViewModelString 换成当前语言的文案。键完全
 *  缺失时如实返回键名本身，绝不渲染空串或编造文案。
 */

import type { ExecutionEnvironmentFieldKey } from './execution-environment.js';
import type { KnowledgeCitationElementKey } from './knowledge-citation.js';
import type { PlanActivityOriginKey } from './plan-activity.js';
import type { CoverageMatrixStatusKey } from './coverage-matrix.js';
import type {
  ProfileFieldCopyKey,
  ProfileStatusCopyKey,
  ProjectPhaseCopyKey,
  SwitchReasonCopyKey,
} from './project-profile-panel.js';

/** 视图模型文案的语言。 */
export type ViewModelLang = 'zh' | 'en';

/** 一条翻译结果：fallback 为 true 表示请求语言缺失，文本取自另一语言或键名本身。 */
export interface TranslatedViewModelString {
  text: string;
  fallback: boolean;
}

/** 视图模型用到的文案键全集（执行环境六项、引用四要素、问题四类、模型路由五态、
 *  计划活动证据来源、覆盖矩阵状态、项目档案字段与状态、阶段、项目切换原因、通用未知）。 */
export type ViewModelStringKey =
  | ExecutionEnvironmentFieldKey
  | KnowledgeCitationElementKey
  | 'issue.category.clarification'
  | 'issue.category.native-authorization'
  | 'issue.category.environment-failure'
  | 'issue.category.business-review'
  | 'model.route.declared'
  | 'model.route.configured'
  | 'model.route.probed'
  | 'model.route.succeeded'
  | 'model.route.unknown'
  | PlanActivityOriginKey
  | CoverageMatrixStatusKey
  | ProfileFieldCopyKey
  | ProfileStatusCopyKey
  | ProjectPhaseCopyKey
  | SwitchReasonCopyKey
  | 'common.unknown';

/** 单语言字典：按字符串键取词，缺哪个键由 viewModelStringKeys 与测试兜底。 */
export interface ViewModelStringDictionary {
  readonly [key: string]: string | undefined;
}

/** 双语字典。 */
export type ViewModelStringTables = Record<ViewModelLang, ViewModelStringDictionary>;

/** 文案键全集；zh 与 en 必须覆盖同一集合（测试循环断言）。 */
const STRING_KEYS: readonly ViewModelStringKey[] = [
  'env.node',
  'env.location',
  'env.workDirectory',
  'env.executionDirectory',
  'env.materialReferences',
  'env.outputPath',
  'citation.source',
  'citation.applicability',
  'citation.counterExamples',
  'citation.validationScope',
  'issue.category.clarification',
  'issue.category.native-authorization',
  'issue.category.environment-failure',
  'issue.category.business-review',
  'model.route.declared',
  'model.route.configured',
  'model.route.probed',
  'model.route.succeeded',
  'model.route.unknown',
  'plan.activity.origin.modelSuggestion',
  'plan.activity.origin.executedToolResult',
  'coverage.matrix.notEstimable',
  'profile.status.confirmed',
  'profile.status.pendingConfirmation',
  'profile.field.edcFamilyVersion',
  'profile.field.studyType',
  'profile.field.phase',
  'profile.field.design',
  'profile.field.visitStructureSummary',
  'profile.field.therapeuticArea',
  'profile.field.deliveryLanguage',
  'profile.field.protocolVersion',
  'profile.field.alsVersion',
  'profile.phase',
  'profile.switch.reason.sameProject',
  'profile.switch.reason.targetMissing',
  'common.unknown',
];

/** 视图模型文案：中英两份，键集合一致。 */
export const VIEW_MODEL_STRINGS: ViewModelStringTables = {
  zh: {
    'env.node': '执行节点',
    'env.location': '执行位置',
    'env.workDirectory': '工作目录',
    'env.executionDirectory': '执行目录',
    'env.materialReferences': '资料引用',
    'env.outputPath': '输出路径',
    'citation.source': '来源',
    'citation.applicability': '适用性',
    'citation.counterExamples': '反例',
    'citation.validationScope': '验证范围',
    'issue.category.clarification': '澄清',
    'issue.category.native-authorization': '原生授权',
    'issue.category.environment-failure': '环境故障',
    'issue.category.business-review': '业务复核',
    'model.route.declared': '已声明',
    'model.route.configured': '已配置',
    'model.route.probed': '已探测',
    'model.route.succeeded': '本次成功',
    'model.route.unknown': '状态未知',
    'plan.activity.origin.modelSuggestion': '模型建议',
    'plan.activity.origin.executedToolResult': '已执行的工具结果',
    'coverage.matrix.notEstimable': '不可估计',
    'profile.status.confirmed': '已确认',
    'profile.status.pendingConfirmation': '待确认',
    'profile.field.edcFamilyVersion': 'EDC 族与版本',
    'profile.field.studyType': '研究类型',
    'profile.field.phase': '分期',
    'profile.field.design': '设计',
    'profile.field.visitStructureSummary': '访视结构摘要',
    'profile.field.therapeuticArea': '治疗领域',
    'profile.field.deliveryLanguage': '交付语言',
    'profile.field.protocolVersion': '方案版本',
    'profile.field.alsVersion': 'ALS 版本',
    'profile.phase': '项目阶段',
    'profile.switch.reason.sameProject': '已是当前项目',
    'profile.switch.reason.targetMissing': '未指定目标项目',
    'common.unknown': '未知',
  },
  en: {
    'env.node': 'Execution node',
    'env.location': 'Location',
    'env.workDirectory': 'Working directory',
    'env.executionDirectory': 'Execution directory',
    'env.materialReferences': 'Material references',
    'env.outputPath': 'Output path',
    'citation.source': 'Source',
    'citation.applicability': 'Applicability',
    'citation.counterExamples': 'Counter-examples',
    'citation.validationScope': 'Validation scope',
    'issue.category.clarification': 'Clarification',
    'issue.category.native-authorization': 'Native authorization',
    'issue.category.environment-failure': 'Environment failure',
    'issue.category.business-review': 'Business review',
    'model.route.declared': 'Declared',
    'model.route.configured': 'Configured',
    'model.route.probed': 'Probed',
    'model.route.succeeded': 'Succeeded this run',
    'model.route.unknown': 'State unknown',
    'plan.activity.origin.modelSuggestion': 'Model suggestion',
    'plan.activity.origin.executedToolResult': 'Executed tool result',
    'coverage.matrix.notEstimable': 'Not estimable',
    'profile.status.confirmed': 'Confirmed',
    'profile.status.pendingConfirmation': 'Pending confirmation',
    'profile.field.edcFamilyVersion': 'EDC family and version',
    'profile.field.studyType': 'Study type',
    'profile.field.phase': 'Phase',
    'profile.field.design': 'Design',
    'profile.field.visitStructureSummary': 'Visit structure summary',
    'profile.field.therapeuticArea': 'Therapeutic area',
    'profile.field.deliveryLanguage': 'Delivery language',
    'profile.field.protocolVersion': 'Protocol version',
    'profile.field.alsVersion': 'ALS version',
    'profile.phase': 'Project phase',
    'profile.switch.reason.sameProject': 'Already the current project',
    'profile.switch.reason.targetMissing': 'No target project given',
    'common.unknown': 'Unknown',
  },
};

const OTHER_LANG: Record<ViewModelLang, ViewModelLang> = { zh: 'en', en: 'zh' };

/** I18-01 角色与场景标签：三类对象（角色、场景、决定包）各有一份双语资源。
 *  角色/场景按 id 取岗位名与场景名，未知 id 回退另一语言，两边都缺则回退 id 本身并标
 *  fallback: true；决定包文案在 client/i18n.ts 的 COPY 里中英齐备。 */
export const ROLE_LABEL_STRINGS: ViewModelStringTables = {
  zh: {
    drafter: '起草人',
    writer: '撰写人',
    editor: '编辑',
    qc: '质控',
    reviewer: '复核人',
    'independent-reviewer': '独立复核人',
    auditor: '稽查员',
    'db-designer': '数据库设计师',
    operator: '操作者',
  },
  en: {
    drafter: 'Drafter',
    writer: 'Writer',
    editor: 'Editor',
    qc: 'Quality control',
    reviewer: 'Reviewer',
    'independent-reviewer': 'Independent reviewer',
    auditor: 'Auditor',
    'db-designer': 'Database designer',
    operator: 'Operator',
  },
};

/** 场景标签：工作台场景与场景族各一份双语名。 */
export const SCENARIO_LABEL_STRINGS: ViewModelStringTables = {
  zh: {
    workbench: '工作台',
    'form-design': '表单设计',
    'visit-design': '访视设计',
    'rule-design': '规则设计',
  },
  en: {
    workbench: 'Workbench',
    'form-design': 'Form design',
    'visit-design': 'Visit design',
    'rule-design': 'Rule design',
  },
};

/** 文案键全集（字符串），供双语完整性循环断言使用。 */
export function viewModelStringKeys(): readonly string[] {
  return STRING_KEYS;
}

/** 翻译一条视图模型文案：请求语言缺失时回退另一语言并标 fallback: true；
 *  两边都缺时如实返回键名本身并标 fallback: true。tables 仅测试注入。 */
export function translateViewModelString(
  lang: ViewModelLang,
  key: string,
  tables: ViewModelStringTables = VIEW_MODEL_STRINGS,
): TranslatedViewModelString {
  const own = tables[lang][key];
  if (typeof own === 'string') return { text: own, fallback: false };
  const other = tables[OTHER_LANG[lang]][key];
  if (typeof other === 'string') return { text: other, fallback: true };
  return { text: key, fallback: true };
}

/** 角色标签键全集，供双语完整性循环断言使用。 */
export function roleLabelKeys(): readonly string[] {
  return Object.keys(ROLE_LABEL_STRINGS.zh);
}

/** 场景标签键全集，供双语完整性循环断言使用。 */
export function scenarioLabelKeys(): readonly string[] {
  return Object.keys(SCENARIO_LABEL_STRINGS.zh);
}

/** 按 id 取标签：缺条目回退另一语言，两边都缺时回退 id 本身并标 fallback: true。 */
function translateLabel(
  tables: ViewModelStringTables,
  lang: ViewModelLang,
  id: string,
): TranslatedViewModelString {
  const own = tables[lang][id];
  if (typeof own === 'string') return { text: own, fallback: false };
  const other = tables[OTHER_LANG[lang]][id];
  if (typeof other === 'string') return { text: other, fallback: true };
  return { text: id, fallback: true };
}

/** 翻译一个角色 id 的岗位名；未知角色回退 id 本身并标注。tables 仅测试注入。 */
export function translateRoleLabel(
  lang: ViewModelLang,
  roleId: string,
  tables: ViewModelStringTables = ROLE_LABEL_STRINGS,
): TranslatedViewModelString {
  return translateLabel(tables, lang, roleId);
}

/** 翻译一个场景 id 的场景名；未知场景回退 id 本身并标注。tables 仅测试注入。 */
export function translateScenarioLabel(
  lang: ViewModelLang,
  scenarioId: string,
  tables: ViewModelStringTables = SCENARIO_LABEL_STRINGS,
): TranslatedViewModelString {
  return translateLabel(tables, lang, scenarioId);
}
