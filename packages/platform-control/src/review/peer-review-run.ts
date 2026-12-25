/** 独立复核的平级 Run 规格（QCP-01）：为同一 Work 下的一条源 Run 生成一条复核 Run 的规格对象，
 *  分配独立身份、独立会话、角色绑定、只读可见输入、工具面白名单与路由；本模块只产出规格，
 *  不落库、不派发、不读时钟（createdAt 由调用方写入时给）。
 *  独立性两条落地：复核岗位不得落在本修订的编写岗位上（禁止生产者自提自批，架构 §5 独立主体条款）；
 *  工具面白名单显式不含知识激活类工具（架构 §3.6「激活由独立执行域自主完成，不开放给会话工具面」）。 */
import { randomUUID } from 'node:crypto';
import type { PlatformAction } from '../policy.js';
import { PlatformError } from '../registry.js';

/** 复核 Run 的工具面白名单：只给读 Run、读工件、读复核记录、读 Work 与检索已绑定快照的只读工具，
 *  工具名取控制面与知识包 cordis 里登记的既有名称。 */
export const PEER_REVIEW_TOOL_FACE: readonly string[] = [
  'platform_run_get',
  'platform_run_artifacts',
  'platform_run_reviews',
  'platform_work_get',
  'platform_work_runs',
  'platform_knowledge_search_run',
  'platform_knowledge_cite',
];

/** 知识激活类工具：会话工具面一律不得持有（架构 §3.6）。名称取自知识包 cordis.ts 的既有登记：
 *  capture/capture_safe/validate/candidates/learning_case_dispose 与 knowledge-review。 */
export const KNOWLEDGE_ACTIVATION_TOOLS: readonly string[] = [
  'platform_knowledge_capture',
  'platform_knowledge_capture_safe',
  'platform_knowledge_validate',
  'platform_knowledge_candidates',
  'platform_knowledge_learning_case_dispose',
  'knowledge-review',
  'edc_build_knowledge_capture',
];

/** 一条复核 Run 的创建入参：源 Run 与 Work 定位、复核岗位、本修订的编写岗位集合、只读可见输入。 */
export interface PeerReviewRunInput {
  workId: string;
  sourceRunId: string;
  reviewerRoleId: string;
  /** 本修订的编写岗位（主笔与各供稿岗位）；复核岗位落在其中即拒绝。 */
  writingRoleIds: readonly string[];
  /** 复核可见输入：已登记对象的引用，按只读快照冻结进规格。 */
  visibleInputs: readonly string[];
}

/** 复核 Run 的身份：新造的服务主体，与源 Run 的主体无关；actorId 带复核岗位与本次 Run，
 *  同一次规格生成里 principal 与 runId 一一对应。 */
export interface PeerReviewPrincipal {
  actorId: string;
  kind: 'service';
}

/** 角色绑定：把复核岗位绑到这条新 Run 上（不是源 Run），只给读与复核两个动作。 */
export interface PeerReviewRoleBinding {
  roleId: string;
  workId: string;
  runId: string;
  actions: readonly PlatformAction[];
}

/** 路由：复核 Run 落在独立复核执行域，同 Work、由源 Run 指向；模型族由 QCP-04 在派发时决定。 */
export interface PeerReviewRoute {
  executionDomain: 'independent-review';
  workId: string;
  sourceRunId: string;
  runId: string;
}

/** 平级复核 Run 的规格对象；kind 固定 peer-review，与源 Run 平级、不继承其状态。 */
export interface PeerReviewRunSpec {
  runId: string;
  workId: string;
  kind: 'peer-review';
  principal: PeerReviewPrincipal;
  sessionId: string;
  roleBinding: PeerReviewRoleBinding;
  toolFace: readonly string[];
  visibleInputs: readonly string[];
  route: PeerReviewRoute;
}

/** 入参校验失败：缺字段或类型不符。 */
const inputInvalid = (field: string): PlatformError =>
  new PlatformError('PEER_REVIEW_INPUT_INVALID', field);

/** 复核岗位与编写岗位重合：禁止生产者自提自批。 */
const selfAssigned = (reviewerRoleId: string): PlatformError =>
  new PlatformError('PEER_REVIEW_SELF_ASSIGNED', reviewerRoleId);

/** 深冻结：数组与嵌套对象一并冻结，规格生成后不可改写。 */
function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return value;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/** 字符串数组校验：必须是数组且每项为非空字符串；失败抛 PEER_REVIEW_INPUT_INVALID。
 *  allowEmpty 为 false 时还要求至少一项（编写岗位为空就无法核对独立性）。 */
const requireStringList = (value: unknown, field: string, allowEmpty: boolean): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw inputInvalid(field);
  }
  if (!allowEmpty && value.length === 0) throw inputInvalid(field);
  return value as string[];
};

/** 生成同 Work 的平级复核 Run 规格：新 runId、新 sessionId、独立 service 主体、角色绑定到新 Run、
 *  只读工具面白名单、冻结的可见输入与独立复核路由。
 *  复核岗位落在 writingRoleIds 内抛 PEER_REVIEW_SELF_ASSIGNED；缺字段抛 PEER_REVIEW_INPUT_INVALID。
 *  纯函数（除生成两个随机 id），不改入参、无副作用。 */
export function createPeerReviewRunSpec(input: PeerReviewRunInput): PeerReviewRunSpec {
  if (typeof input?.workId !== 'string' || !input.workId.trim()) throw inputInvalid('workId');
  if (typeof input.sourceRunId !== 'string' || !input.sourceRunId.trim()) throw inputInvalid('sourceRunId');
  if (typeof input.reviewerRoleId !== 'string' || !input.reviewerRoleId.trim()) throw inputInvalid('reviewerRoleId');
  const writingRoleIds = requireStringList(input.writingRoleIds, 'writingRoleIds', false);
  const visibleInputs = requireStringList(input.visibleInputs, 'visibleInputs', true);

  // 禁止生产者自提自批：复核岗位不得同时是本修订的编写岗位。
  if (writingRoleIds.includes(input.reviewerRoleId)) throw selfAssigned(input.reviewerRoleId);

  // 工具面白名单与知识激活类工具的交集必须为空；交集非空说明白名单被改坏，直接拒绝。
  const toolFace = [...PEER_REVIEW_TOOL_FACE];
  if (toolFace.some((tool) => KNOWLEDGE_ACTIVATION_TOOLS.includes(tool))) {
    throw new PlatformError('PEER_REVIEW_TOOL_FACE_INVALID', 'toolFace 含知识激活类工具');
  }

  const runId = randomUUID();
  const sessionId = randomUUID();
  const spec: PeerReviewRunSpec = {
    runId,
    workId: input.workId,
    kind: 'peer-review',
    principal: { actorId: `reviewer:${input.reviewerRoleId}@${runId}`, kind: 'service' },
    sessionId,
    roleBinding: {
      roleId: input.reviewerRoleId,
      workId: input.workId,
      runId,
      actions: ['run.read', 'run.review'],
    },
    toolFace,
    visibleInputs: [...visibleInputs],
    route: { executionDomain: 'independent-review', workId: input.workId, sourceRunId: input.sourceRunId, runId },
  };
  return deepFreeze(spec);
}
