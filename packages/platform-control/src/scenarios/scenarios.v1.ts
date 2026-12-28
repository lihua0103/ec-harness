/** 内置场景声明（架构 §4.6 修订）：场景只保留底线政策与安全边界——适用应用、输入工件与
 *  交付物类型、风险等级、默认自治档位、预算上限、独立性约束与知识策略；不再写死供稿角色清单、
 *  合著步骤或允许角色上限。选角与分工由系统 Harness 规划器（platform.orchestrator）从全量
 *  ROLE_CARDS_V2 岗位目录自主决定，控制面校验、冻结并审计（planningMode='autonomous'）。
 *  业务与 QA 核验尚未发生，verification 一律 pending，不编造核验事实。 */
import type { AutonomyLevel } from '@ec-clinical/platform-runtime';
import type { Scenario } from './scenario-schema.js';

const INDEPENDENT_REVIEW: NonNullable<Scenario['independenceConstraints']> = {
  reviewerMustDifferFromWritingRoles: true,
  reviewerMustBePeerRun: true,
};

const POLICY: NonNullable<Scenario['knowledgePolicy']> = { candidatesExcluded: true as const, citationsRequired: true as const };

export const SCENARIOS_V1: readonly Scenario[] = [
  {
    id: 'dvp.produce',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet', 'check_rule_sheet'],
    deliverables: ['DVP 候选工作簿', '规则诊断', '用例候选'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    // 底线预算：单步 token、场景总 token、墙钟总时长上限（安全边界，不随规划放宽）。
    budget: { maxTokensPerStep: 600000, maxTotalTokens: 4000000, maxWallMs: 14400000 },
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：DVP 候选生成。角色分工、供稿与独立复核步骤由 Harness 规划器从 ROLE_CARDS_V2 自主决定，控制面校验独立性、预算与依赖图后冻结；业务与 QA 核验未发生。',
    verification: { status: 'pending' },
  },
  {
    id: 'dvp.revise',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet', 'check_rule_sheet'],
    deliverables: ['DVP 候选工作簿', '规则诊断', '用例候选'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：DVP 修订。分工由 Harness 规划器决定。',
    verification: { status: 'pending' },
  },
  {
    id: 'listing.produce',
    apps: ['ec.listing'],
    inputArtifacts: ['als_form_visit_matrix', 'protocol_schedule_table', 'listing_output'],
    deliverables: ['程序', 'Listing 结果', '检查证据'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：Listing 生成。分工由 Harness 规划器决定。',
    verification: { status: 'pending' },
  },
  {
    id: 'listing.rerun-batch',
    apps: ['ec.listing'],
    inputArtifacts: ['listing_output'],
    deliverables: ['Listing 结果', '检查证据'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A2',
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：Listing 换批复跑。分工由 Harness 规划器决定。',
    verification: { status: 'pending' },
  },
  {
    id: 'participants.produce',
    apps: ['ec.participants'],
    inputArtifacts: ['visit_activation_config', 'participant_listing'],
    deliverables: ['图表配置（数据集/规格/布局）', '参与者档案图表页', '验收证据'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：参与者档案图表生成。分工由 Harness 规划器决定。',
    verification: { status: 'pending' },
  },
  {
    id: 'edc.build',
    apps: ['ec.build'],
    inputArtifacts: ['protocol_document', 'crf_pdf', 'crf_matrix', 'als_workbook'],
    deliverables: ['EDC 构建草稿（ALS）', '库设计对照差异', '命名与规范诊断'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    budget: { maxTokensPerStep: 300000, maxTotalTokens: 1200000, maxWallMs: 7200000 },
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    // 冻结供材声明（EL-14）：供材角色与执行角色分列，不进执行步骤、不进规划选角。
    supplyRoles: ['edc-builder'],
    notes: '策略型场景：EDC 构建草稿（evaluation 用途）。分工由 Harness 规划器决定；业务与 QA 核验未发生。',
    verification: { status: 'pending' },
  },
  {
    id: 'dvp.distill',
    apps: ['ec.dvp'],
    inputArtifacts: ['generated_dvp_workbook', 'delivered_dvp_baseline'],
    deliverables: ['差异集与归因', '角色经验候选', '候选清单与独立评审结论'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    budget: { maxTokensPerStep: 300000, maxTotalTokens: 1200000, maxWallMs: 7200000 },
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：DVP 对照学习（差异归因 → 角色经验提炼 → 整合 → 独立评审）。分工由 Harness 规划器决定；evaluation 用途。',
    verification: { status: 'pending' },
  },
  {
    id: 'edc.distill',
    apps: ['ec.build'],
    inputArtifacts: ['generated_als_draft', 'delivered_als_workbook'],
    deliverables: ['差异集与归因', '库设计经验候选', '候选清单与独立评审结论'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    budget: { maxTokensPerStep: 300000, maxTotalTokens: 1200000, maxWallMs: 7200000 },
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：EDC 构建对照学习。分工由 Harness 规划器决定；evaluation 用途。',
    verification: { status: 'pending' },
  },
  {
    id: 'viz.produce',
    apps: ['ec.viz'],
    inputArtifacts: ['viz_trend_data'],
    deliverables: ['图表配置（数据集/规格/布局）', '图表页', '验收证据'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：可视化图表生成（dm-viz）。分工由 Harness 规划器决定；业务与 QA 核验未发生。',
    verification: { status: 'pending' },
  },
];

/** 评审会/会诊/对练三种场景：同为策略型场景（分工由 Harness 规划器决定），队形标签由计划图推导。 */
export const SCENARIOS_FORMATION_V1: readonly Scenario[] = [
  {
    id: 'dvp.review-board',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet'],
    deliverables: ['评审结论', '裁决记录'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：多岗位评议同一候选，结论与裁决分开记录；分工由 Harness 规划器决定。',
    verification: { status: 'pending' },
  },
  {
    id: 'dvp.consult',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet'],
    deliverables: ['会诊意见（结构化结论 + 证据引用）'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    knowledgePolicy: POLICY,
    notes: '策略型场景：请求方提问、顾问给出结构化结论与证据引用；分工由 Harness 规划器决定。',
    verification: { status: 'pending' },
  },
  {
    id: 'dvp.sparring',
    apps: ['ec.dvp'],
    inputArtifacts: ['dvp_check_sheet'],
    deliverables: ['专家出件', '点评记录'],
    planningMode: 'autonomous',
    riskLevel: 'standard',
    defaultAutonomy: 'A1',
    independenceConstraints: INDEPENDENT_REVIEW,
    knowledgePolicy: POLICY,
    notes: '策略型场景：专家出件与被训者点评分开两类记录；分工由 Harness 规划器决定。',
    verification: { status: 'pending' },
  },
];

/** 队形 → 代表性场景 ID 映射（目录与展示用；不是选角或建计划的唯一来源）。 */
export const FORMATION_SCENARIO_MAP: Readonly<Record<string, string>> = {
  'review-board': 'dvp.review-board',
  consult: 'dvp.consult',
  sparring: 'dvp.sparring',
};

/** 按队形取代表性场景 ID；没有映射返回 undefined（不猜）。 */
export const scenarioIdForFormation = (formation: string): string | undefined => FORMATION_SCENARIO_MAP[formation];

/** 按场景 ID 取内置声明里的默认自治档位（AUT-07）。 */
export const builtinScenarioDefaultAutonomy = (scenarioId: string): AutonomyLevel | undefined =>
  [...SCENARIOS_V1, ...SCENARIOS_FORMATION_V1].find((scenario) => scenario.id === scenarioId)?.defaultAutonomy;
