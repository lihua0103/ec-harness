/** WP-C：学习个案自动复盘（knowledge-review）的场景资产与派发腿封闭合同。
 *
 *  复盘运行是平台自发起的单 Run 派发：受管适配器（learning/review-dispatch）经 service.createRun
 *  建受管 Run（派发归平台调度拍），执行端按本模块的运行标记识别复盘 Run，把 reviewTools patch
 *  随单投递给 worker 宿主（与 knowledge-binding 的 per-run patch 同通道）。
 *
 *  本文件收敛三件事实，供执行端、装配端与白名单同源引用：
 *  - 场景声明（scenario-schema 最小形状，复用既有队形值，不扩 FormationId）；
 *  - per-run reviewTools patch 契约串（与 learning/review-job.reviewCaseArtifact 的产出逐字一致，
 *    learning/review-dispatch 的白名单按本常量同步）；
 *  - 复盘 Run 的运行标记判定（执行端凭 Run 记录体的封闭输入形状识别，绝不凭单一键放行 patch）。
 */
import { KNOWLEDGE_BUNDLE_ID } from '../knowledge-binding.js';
import { REVIEW_LAUNCH_PREFIX } from '../learning/review-job.js';
import type { Scenario } from './scenario-schema.js';

export const KNOWLEDGE_REVIEW_SCENARIO_ID = 'knowledge-review';
export const KNOWLEDGE_REVIEW_PLAN_ID = 'plan-knowledge-review';
/** 复盘 patch 文件名：与 knowledge-binding.patch.yml 同款命名口径。 */
export const KNOWLEDGE_REVIEW_PATCH_FILE = 'knowledge-review.patch.yml';

/** per-run reviewTools patch 契约串（bundle 配置键封闭，见 review-job 文件头）：
 *  target 固定为 worker profile 中真实存在的知识 bundle，与知识绑定 patch 同一目标。 */
export const KNOWLEDGE_REVIEW_PATCH_YAML = `- id: ${KNOWLEDGE_BUNDLE_ID}\n  config:\n    reviewTools: true\n`;

/** 复盘 Run 的派发输入 kind（受管适配器冻结进 Run 记录体的封闭形状，见 review-dispatch）。 */
export const KNOWLEDGE_REVIEW_INPUT_KIND = 'knowledge-review';

/** 复盘运行标记：Run 记录体的封闭输入形状——kind 为 'knowledge-review' 且 launchId 呈
 *  `kreview:<caseId>:<attempt>` 前缀约定。两键同时成立才算复盘 Run（操作员手工建的同 kind
 *  输入不带受管 launchId，绝不投递 reviewTools patch）；其余一律 false，不猜测。 */
export const isKnowledgeReviewRun = (run: unknown): boolean => {
  if (run === null || typeof run !== 'object') return false;
  const input = (run as { input?: unknown }).input;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as { kind?: unknown; launchId?: unknown };
  return record.kind === KNOWLEDGE_REVIEW_INPUT_KIND
    && typeof record.launchId === 'string'
    && record.launchId.startsWith(`${REVIEW_LAUNCH_PREFIX}:`);
};

/** 复盘场景声明：单人直达队形（复用既有队形值，不扩 FormationId）——一个 Run 携带复盘技能
 *  复盘一个个案，产出候选知识提案或如实记无需复用。runner 应用由部署配置
 *  （config.knowledgeReview.runner），apps 记平台自有标识；业务与 QA 核验未发生。 */
export const KNOWLEDGE_REVIEW_SCENARIO: Scenario = {
  id: KNOWLEDGE_REVIEW_SCENARIO_ID,
  apps: ['ec.platform.knowledge-review'],
  inputArtifacts: [],
  deliverables: ['knowledge-review.conclusion'],
  defaultFormation: 'single-direct',
  requiredRoles: ['knowledge-reviewer'],
  riskLevel: 'standard',
  defaultAutonomy: 'A1',
  notes: '学习个案自动复盘（WP-C）的平台内置场景：输入是封闭的个案上下文工件（无业务正文），per-run patch 只带 reviewTools=true。交付物以标识形状声明以过 runtime 计划封闭合同——业务产出（候选知识提案或无需复用记录）由知识端结构化承载，不经控制面工件类型。部署侧 runner 应用登记与本场景队形口径对齐。',
  verification: { status: 'pending' },
};
