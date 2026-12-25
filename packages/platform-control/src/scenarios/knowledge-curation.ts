/** 系统 AI 知识库经验自动沉淀（knowledge.curate）的场景资产与派发腿封闭合同。
 *
 *  与 knowledge-review 同构的单 Run 平台自发派发：受管适配器（learning/knowledge-curation-dispatch）
 *  经 service.createRun 建受管 Run（派发归平台调度拍），执行端按本模块的运行标记识别
 *  curation Run，把 per-run reviewTools patch 随单投递给 worker 宿主（与 knowledge-binding 的
 *  per-run patch 同通道），worker 侧注册知识库工程师技能（knowledge-engineer）并凭
 *  clinicalRoleSelection 拿到 platform.knowledge-engineer 角色指引。
 *
 *  本文件收敛三件事实，供执行端、装配端与白名单同源引用：
 *  - 场景声明（scenario-schema 最小形状，复用既有队形值，不扩 FormationId）；
 *  - per-run reviewTools patch 契约串（与 learning/knowledge-curation-job.curationCaseArtifact 的产出逐字一致，
 *    learning/knowledge-curation-dispatch 的白名单按本常量同步）；
 *  - curation Run 的运行标记判定（执行端凭 Run 记录体的封闭输入形状识别，绝不凭单一键放行 patch）。
 */
import { KNOWLEDGE_BUNDLE_ID } from '../knowledge-binding.js';
import { CURATION_LAUNCH_MARK } from '../learning/knowledge-curation-job.js';
import type { Scenario } from './scenario-schema.js';

export const KNOWLEDGE_CURATION_SCENARIO_ID = 'knowledge.curate';
export const KNOWLEDGE_CURATION_PLAN_ID = 'plan-knowledge-curation';
/** curation patch 文件名：与 knowledge-binding.patch.yml / knowledge-review.patch.yml 同款命名口径。 */
export const KNOWLEDGE_CURATION_PATCH_FILE = 'knowledge-curation.patch.yml';

/** per-run reviewTools patch 契约串（bundle 配置键封闭，与 knowledge-review 逐字同形）：
 *  target 固定为 worker profile 中真实存在的知识 bundle，与知识绑定 patch 同一目标。 */
export const KNOWLEDGE_CURATION_PATCH_YAML = `- id: ${KNOWLEDGE_BUNDLE_ID}\n  config:\n    reviewTools: true\n`;

/** curation Run 的派发输入 kind（受管适配器冻结进 Run 记录体的封闭形状，见 curation-dispatch）。 */
export const KNOWLEDGE_CURATION_INPUT_KIND = 'knowledge-curation';

/** 平台知识库工程师角色（与 packages/platform-knowledge/knowledge/manifest.json 同源）。 */
export const KNOWLEDGE_ENGINEER_ROLE_ID = 'platform.knowledge-engineer';
export const KNOWLEDGE_ENGINEER_ROLE_VERSION = '2.0.0';

/** 派发输入冻结的角色选择条件：精确指定 platform.knowledge-engineer@2.0.0（不扩展）。 */
export const KNOWLEDGE_CURATION_ROLE_SELECTION = {
  roles: [{ id: KNOWLEDGE_ENGINEER_ROLE_ID, version: KNOWLEDGE_ENGINEER_ROLE_VERSION }],
} as const;

/** plan.clinicalRoles 缺失/未含该角色时的最小内置角色指引（fallback，正常由已发布角色快照注入）。
 *  与知识库工程师技能正文同一口径：召回优先但绝不放宽脱敏/去项目化卫生闸，只提交候选。 */
export const KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE =
  '作为平台知识库工程师（platform.knowledge-engineer）自主处理 PENDING 学习个案：逐条阅读个案与证据，'
  + '查重并判断冲突后，用 platform_knowledge_capture_safe（必带 sourceCaseId）提交结构化候选，'
  + '或按规则记录处置结局（NO_REUSABLE/CONFLICT/PENDING）。召回优先：不同 EDC 系统、项目类型与分期的'
  + '已脱敏经验同样提交，不因适用面窄丢弃；在 edc/scenarios/preconditions/notApplicable/topics/claims '
  + '如实记录适用条件与限制。严禁写入真实项目名称/代号、方案号/研究编号、中心、受试者/患者信息、'
  + '真实业务数值/记录/日期或凭据；无法安全抽象时不写入并说明原因。只提交候选，不得声称或伪造 ACTIVE，'
  + '不调用验证工具；结论只列个案与候选标识，不含项目正文。';

/** curation 运行标记：Run 记录体的封闭输入形状——kind 为 'knowledge-curation' 且 launchId 严格
 *  呈 `kcurate:<caseId>:<attempt>` 形状（C-08：仅凭前缀 startsWith 可被普通 run.create 角色用
 *  `launchId: 'kcurate:x'` 伪造、借此投递 reviewTools patch；改用与启动重建同源的严格标记校验）。
 *  两键同时成立才算 curation Run（操作员手工建的同 kind 输入不带受管 launchId，绝不投递
 *  reviewTools patch）；其余一律 false，不猜测。 */
export const isKnowledgeCurationRun = (run: unknown): boolean => {
  if (run === null || typeof run !== 'object') return false;
  const input = (run as { input?: unknown }).input;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as { kind?: unknown; launchId?: unknown };
  return record.kind === KNOWLEDGE_CURATION_INPUT_KIND
    && typeof record.launchId === 'string'
    && CURATION_LAUNCH_MARK.test(record.launchId);
};

/** curation 场景声明：单人直达队形（复用既有队形值，不扩 FormationId）——一个 Run 携带
 *  平台知识库工程师角色自主处理学习个案，产出候选知识提案或如实记无需复用/冲突/仍待分析。
 *  runner 应用由部署配置（config.knowledgeCuration.runner），apps 记平台自有标识；业务与 QA 核验未发生。 */
export const KNOWLEDGE_CURATION_SCENARIO: Scenario = {
  id: KNOWLEDGE_CURATION_SCENARIO_ID,
  apps: ['ec.platform.knowledge-curation'],
  inputArtifacts: [],
  deliverables: ['knowledge.curation.conclusion'],
  defaultFormation: 'single-direct',
  requiredRoles: [KNOWLEDGE_ENGINEER_ROLE_ID],
  allowedRoles: [KNOWLEDGE_ENGINEER_ROLE_ID],
  riskLevel: 'standard',
  defaultAutonomy: 'A1',
  notes: '系统 AI 知识库经验自动沉淀（knowledge.curate）的平台内置场景：输入是封闭的个案上下文工件（无业务正文），per-run patch 只带 reviewTools=true，worker 侧注册 knowledge-engineer 技能；平台知识库工程师自主读 PENDING 个案→抽象→capture_safe 提交候选→平台自动验收激活（模型面不得激活）。交付物以标识形状声明以过 runtime 计划封闭合同——业务产出由知识端结构化承载，不经控制面工件类型。部署侧 runner 应用登记与本场景队形口径对齐。',
  verification: { status: 'pending' },
};
