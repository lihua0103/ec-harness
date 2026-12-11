/** WB-01 中心对话计划活动的视图模型（纯数据，不依赖 React）。
 *
 *  展示各角色当前目标、计划版序列（改策前后两版及触发证据可定位）、对外可见的决策
 *  理由摘要、工具与证据（分清「模型建议」与「已执行的工具结果」两类来源）、知识缺口、
 *  已观察结果、改策或停止原因、工件与复核结论（含定向自修的新版工件指向）。详情按
 *  查看者的角色与项目权限裁剪；原始思维过程、受限基准件、其他主体凭据一律不进输出，
 *  被裁掉的字段列入 removedKeys。
 */

/** 工具与证据的两类来源：模型建议不等于已执行的工具结果。 */
export type PlanEvidenceOrigin = 'model-suggestion' | 'executed-tool-result';

/** 来源的文案键（与 view-model-strings 的键一致）。 */
export type PlanActivityOriginKey =
  | 'plan.activity.origin.modelSuggestion'
  | 'plan.activity.origin.executedToolResult';

const ORIGIN_KEYS: Record<PlanEvidenceOrigin, PlanActivityOriginKey> = {
  'model-suggestion': 'plan.activity.origin.modelSuggestion',
  'executed-tool-result': 'plan.activity.origin.executedToolResult',
};

/** 一个角色当前的目标。 */
export interface PlanRoleGoal {
  /** 角色 id。 */
  roleId: string;
  /** 该角色当前目标。 */
  goal: string;
  /** 目标所属项目；缺省表示不限项目。 */
  projectId?: string;
}

/** 计划的一个版本：改策前后两版靠 revision 与 triggerEvidence 定位。 */
export interface PlanVersionRecord {
  /** 计划修订号，递增。 */
  revision: number;
  /** 触发这一版的证据定位（改策前后两版各带一份，可对照）。 */
  triggerEvidence?: string;
}

/** 一条选用工具或证据引用。 */
export interface PlanEvidenceItem {
  /** 工具或证据名称。 */
  name: string;
  /** 来源类别。 */
  origin: PlanEvidenceOrigin;
}

/** 展示用的工具或证据条目：带来源文案键。 */
export interface PlanEvidenceView {
  name: string;
  origin: PlanEvidenceOrigin;
  key: PlanActivityOriginKey;
}

/** 一个工件及复核结论；定向自修产生的新版工件用 supersededBy 指向。 */
export interface PlanArtifactRecord {
  /** 工件 id。 */
  artifactId: string;
  /** 工件修订号。 */
  revision: number;
  /** 工件所属项目；缺省表示不限项目。 */
  projectId?: string;
  /** 复核结论。 */
  reviewConclusion?: string;
  /** 定向自修新版工件的 id 指向；缺省表示还没有新版。 */
  supersededBy?: string;
}

/** 计划活动输入；三个红线字段只用于被裁剪，绝不进输出。 */
export interface PlanActivityInput {
  /** 工作 id。 */
  workId: string;
  /** 各角色当前目标。 */
  roleGoals?: readonly PlanRoleGoal[];
  /** 计划版序列（改策前后两版及触发证据）。 */
  planVersions?: readonly PlanVersionRecord[];
  /** 对外可见的决策理由摘要。 */
  decisionSummary?: string;
  /** 选用工具与证据。 */
  evidence?: readonly PlanEvidenceItem[];
  /** 知识缺口。 */
  knowledgeGaps?: readonly string[];
  /** 已观察结果。 */
  observedResults?: readonly string[];
  /** 改策或停止原因。 */
  changeOrStopReason?: string;
  /** 工件与复核结论。 */
  artifacts?: readonly PlanArtifactRecord[];
  /** 原始思维过程（红线字段，绝不进输出）。 */
  rawThinking?: readonly string[];
  /** 受限基准件（红线字段，绝不进输出）。 */
  restrictedBaselines?: readonly string[];
  /** 其他主体凭据（红线字段，绝不进输出）。 */
  otherSubjectCredentials?: readonly string[];
}

/** 查看者：角色标识加上显式的角色与项目权限；权限集合缺省表示全部可见。 */
export interface PlanActivityViewer {
  /** 查看者角色 id。 */
  role: string;
  /** 可见角色集合；缺省全部可见（中心对话默认全角色可见）。 */
  visibleRoles?: readonly string[];
  /** 可见项目集合；缺省全部可见。 */
  visibleProjectIds?: readonly string[];
}

/** 裁剪后的计划活动视图。 */
export interface PlanActivityView {
  /** 工作 id。 */
  workId: string;
  /** 各角色当前目标（已按权限裁剪）。 */
  roleGoals: readonly PlanRoleGoal[];
  /** 计划版序列。 */
  planVersions: readonly PlanVersionRecord[];
  /** 决策理由摘要；未记录为 null。 */
  decisionSummary: string | null;
  /** 工具与证据（两类来源带文案键）。 */
  evidence: readonly PlanEvidenceView[];
  /** 知识缺口。 */
  knowledgeGaps: readonly string[];
  /** 已观察结果。 */
  observedResults: readonly string[];
  /** 改策或停止原因；未记录为 null。 */
  changeOrStopReason: string | null;
  /** 工件与复核结论（已按项目权限裁剪）。 */
  artifacts: readonly PlanArtifactRecord[];
  /** 被裁掉的字段：红线键原名；权限裁剪为 `roleGoals.<roleId>` / `artifacts.<artifactId>`。 */
  removedKeys: readonly string[];
}

/** 显示文本：缺省与空白一律 null，不编造内容。 */
function textOrNull(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 文本列表：过滤空白项。 */
function stringList(values: readonly string[] | undefined): string[] {
  return (values ?? []).filter((value) => value.trim() !== '');
}

/** 构建计划活动视图：按查看者权限裁剪详情，红线字段一律不进输出。 */
export function buildPlanActivityView(input: PlanActivityInput, viewer: PlanActivityViewer): PlanActivityView {
  const removedKeys: string[] = [];
  if (input.rawThinking !== undefined) removedKeys.push('rawThinking');
  if (input.restrictedBaselines !== undefined) removedKeys.push('restrictedBaselines');
  if (input.otherSubjectCredentials !== undefined) removedKeys.push('otherSubjectCredentials');

  const roleVisible = (roleId: string): boolean =>
    viewer.visibleRoles === undefined || viewer.visibleRoles.includes(roleId);
  const projectVisible = (projectId: string | undefined): boolean =>
    projectId === undefined || viewer.visibleProjectIds === undefined || viewer.visibleProjectIds.includes(projectId);

  const roleGoals: PlanRoleGoal[] = [];
  for (const goal of input.roleGoals ?? []) {
    if (!roleVisible(goal.roleId) || !projectVisible(goal.projectId)) {
      removedKeys.push(`roleGoals.${goal.roleId}`);
      continue;
    }
    roleGoals.push(goal);
  }

  const artifacts: PlanArtifactRecord[] = [];
  for (const artifact of input.artifacts ?? []) {
    if (!projectVisible(artifact.projectId)) {
      removedKeys.push(`artifacts.${artifact.artifactId}`);
      continue;
    }
    artifacts.push(artifact);
  }

  const evidence: PlanEvidenceView[] = [];
  for (const item of input.evidence ?? []) {
    if (item.name.trim() === '') continue;
    evidence.push({ name: item.name, origin: item.origin, key: ORIGIN_KEYS[item.origin] });
  }

  return {
    workId: input.workId,
    roleGoals,
    planVersions: input.planVersions ?? [],
    decisionSummary: textOrNull(input.decisionSummary),
    evidence,
    knowledgeGaps: stringList(input.knowledgeGaps),
    observedResults: stringList(input.observedResults),
    changeOrStopReason: textOrNull(input.changeOrStopReason),
    artifacts,
    removedKeys,
  };
}
