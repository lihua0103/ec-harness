/** 首批五个场景（架构 §4.6）。数据声明：dvp.produce 的合著结构照架构定稿逐行写；
 *  其余四个场景按各应用已声明的职责做最小声明。业务与 QA 核验尚未发生，
 *  verification 一律 pending，未核验的事实写进 notes，不编造。 */
import type { AutonomyLevel } from '@ec-clinical/platform-runtime';
import type { Scenario } from './scenario-schema.js';

/** dvp.produce 的合著结构：主笔、四个供稿岗位（数据管理员/数据库设计师/生物统计师/医学审核员）、
 *  独立复核；可降级行降级后由主笔补位并标注，主笔与独立复核不可降级。 */
const dvpCoauthor: Scenario['coauthorStructure'] = {
  leadAuthor: {
    roleId: 'clinical.dm-programmer',
    section: '文档结构、术语、编号、总则',
    experience: '核查写法、正例/反例/边界用例',
  },
  contributions: [
    {
      section: '质疑规则、清理流程、外部数据核对',
      contributorRoles: ['clinical.dm'],
      arbitrationRole: 'clinical.dm-lead',
      experience: '清理惯例、质疑措辞',
      degradable: true,
    },
    {
      section: '访视与表单结构、字段与单位',
      contributorRoles: ['clinical.dbd'],
      experience: 'CRF 与 ALS 结构、字段元数据',
      degradable: true,
    },
    {
      section: 'EDC 实现写法',
      contributorRoles: ['clinical.dbd'],
      experience: '各 EDC 的表达式写法与构建限制',
      degradable: true,
    },
    {
      section: '派生变量与分析相关核查',
      contributorRoles: ['clinical.stats'],
      experience: 'SAP、派生规则、分析人群',
      degradable: true,
    },
    {
      section: '医学编码、医学审阅、安全范围',
      contributorRoles: ['clinical.medical'],
      experience: '编码字典、入排标准、安全范围',
      degradable: true,
    },
  ],
  independentReview: {
    roleId: 'clinical.qc',
    experience: 'QC 清单、历史缺陷模式',
  },
};

/** 首批场景。requiredRoles 取不可降级的主笔与独立复核（dvp.produce）或插件已声明的
 *  clinicalRoleRequirements（其余四个）；allowedRoles 是封闭上限。 */
export const SCENARIOS_V1: readonly Scenario[] = [
  {
    id: 'dvp.produce',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet', 'check_rule_sheet'],
    deliverables: ['DVP 候选工作簿', '规则诊断', '用例候选'],
    coauthorStructure: dvpCoauthor,
    defaultFormation: 'coauthor',
    requiredRoles: ['clinical.dm-programmer', 'clinical.qc'],
    allowedRoles: [
      'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
      'clinical.stats', 'clinical.medical', 'clinical.qc',
    ],
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    independenceConstraints: {
      reviewerMustDifferFromWritingRoles: true,
      reviewerMustBePeerRun: true,
    },
    knowledgePolicy: {
      allowedTopics: [],
      candidatesExcluded: true,
      citationsRequired: true,
    },
    notes: '合著结构照架构 §4.6 定稿逐行声明；岗位口径沿用角色基线，业务与 QA 核验后可调整。EDC 构建师（二期接 EDC 实现写法行）尚无岗位 ID，未列入允许角色。',
    verification: { status: 'pending' },
  },
  {
    id: 'dvp.revise',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet', 'check_rule_sheet'],
    deliverables: ['DVP 候选工作簿', '规则诊断', '用例候选'],
    defaultFormation: 'production-qc',
    requiredRoles: ['clinical.dm', 'clinical.dbd', 'clinical.stats'],
    allowedRoles: ['clinical.dm', 'clinical.dbd', 'clinical.stats', 'clinical.qc'],
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    notes: '最小声明：修订是否走评审会队形待核验，暂按生产—QC（生产者出候选、独立复核、负责人裁决）。',
    verification: { status: 'pending' },
  },
  {
    id: 'listing.produce',
    apps: ['ec.listing'],
    inputArtifacts: ['als_form_visit_matrix', 'protocol_schedule_table', 'listing_output'],
    deliverables: ['程序', 'Listing 结果', '检查证据'],
    defaultFormation: 'production-qc',
    requiredRoles: ['clinical.dm', 'clinical.dbd', 'clinical.medical', 'clinical.stats'],
    allowedRoles: ['clinical.dm', 'clinical.dbd', 'clinical.medical', 'clinical.stats', 'clinical.qc'],
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    notes: '最小声明：requiredRoles 取 dm-listing 已声明的 clinicalRoleRequirements。',
    verification: { status: 'pending' },
  },
  {
    id: 'listing.rerun-batch',
    apps: ['ec.listing'],
    inputArtifacts: ['listing_output'],
    deliverables: ['Listing 结果', '检查证据'],
    defaultFormation: 'single-direct',
    requiredRoles: ['clinical.dm', 'clinical.dbd', 'clinical.medical', 'clinical.stats'],
    allowedRoles: ['clinical.dm', 'clinical.dbd', 'clinical.medical', 'clinical.stats'],
    riskLevel: 'standard',
    defaultAutonomy: 'A2',
    notes: '最小声明：换批复跑沿用同一项工作，判定确定时按单人直达；必备角色与 listing.produce 相同，复核口径待核验。',
    verification: { status: 'pending' },
  },
  {
    id: 'participants.produce',
    apps: ['ec.participants'],
    inputArtifacts: ['visit_activation_config', 'participant_listing'],
    deliverables: ['图表配置（数据集/规格/布局）', '参与者档案图表页', '验收证据'],
    defaultFormation: 'production-qc',
    requiredRoles: ['clinical.pm', 'clinical.dm', 'clinical.stats'],
    allowedRoles: ['clinical.pm', 'clinical.dm', 'clinical.stats', 'clinical.qc'],
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    notes: '最小声明：requiredRoles 取 ec-clinical-dm-participants 已声明的 clinicalRoleRequirements。',
    verification: { status: 'pending' },
  },
];

/** 队形落地场景（SCN-06 / SCN-09）：评审会、会诊、对练三种队形各补一条场景声明。
 *  默认队形直接取 formations.ts 的封闭队形 ID；业务与 QA 核验未发生，verification 一律 pending。
 *  这三个场景随首批五场景一并进内置注册表，仍按 evaluation 用途登记（核验未发生）。 */
export const SCENARIOS_FORMATION_V1: readonly Scenario[] = [
  {
    id: 'dvp.review-board',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet'],
    deliverables: ['评审结论', '裁决记录'],
    defaultFormation: 'review-board',
    requiredRoles: ['clinical.dm-lead', 'clinical.qc'],
    allowedRoles: ['clinical.dm-lead', 'clinical.dm-programmer', 'clinical.qc'],
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    notes: '评审会队形（SCN-06）：多角色评议同一候选，结论与裁决分开记录；与会岗位与议程待业务核验。',
    verification: { status: 'pending' },
  },
  {
    id: 'dvp.consult',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet'],
    deliverables: ['会诊意见（结构化结论 + 证据引用）'],
    defaultFormation: 'consult',
    requiredRoles: ['clinical.medical', 'clinical.qc'],
    allowedRoles: ['clinical.medical', 'clinical.qc', 'clinical.dm-programmer'],
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    notes: '会诊队形（SCN-09）：请求方提问、顾问给出结构化结论与证据引用；提问与答复口径待业务核验。',
    verification: { status: 'pending' },
  },
  {
    id: 'dvp.sparring',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet'],
    deliverables: ['专家出件', '点评记录'],
    defaultFormation: 'sparring',
    requiredRoles: ['clinical.dm-programmer', 'clinical.qc'],
    allowedRoles: ['clinical.dm-programmer', 'clinical.qc', 'clinical.dm-lead'],
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    notes: '对练队形（SCN-06 / TRN-02）：专家出件与被训者点评分开两类记录；轮次上限待业务核验。',
    verification: { status: 'pending' },
  },
];

/** 队形 → 代表性场景 ID 映射（SCN-06 / SCN-09）：三种新增队形各指向 SCENARIOS_FORMATION_V1 的声明。 */
export const FORMATION_SCENARIO_MAP: Readonly<Record<string, string>> = {
  'review-board': 'dvp.review-board',
  consult: 'dvp.consult',
  sparring: 'dvp.sparring',
};

/** 按队形取代表性场景 ID；没有映射返回 undefined（不猜）。 */
export const scenarioIdForFormation = (formation: string): string | undefined => FORMATION_SCENARIO_MAP[formation];

/** 按场景 ID 取内置声明里的默认自治档位（AUT-07）：未登记或未声明返回 undefined，
 *  由决策内核回退全局保守默认 A1 并带标注。 */
export const builtinScenarioDefaultAutonomy = (scenarioId: string): AutonomyLevel | undefined =>
  [...SCENARIOS_V1, ...SCENARIOS_FORMATION_V1].find((scenario) => scenario.id === scenarioId)?.defaultAutonomy;
