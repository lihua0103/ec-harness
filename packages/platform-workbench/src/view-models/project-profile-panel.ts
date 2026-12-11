/** WB-03 / PRJ-01 / PRJ-07 项目档案面板、阶段视图与项目切换的视图模型（纯数据，不依赖 React）。
 *
 *  档案字段带置信度与证据定位（PRJ-01）；低置信项显示「待确认」（PRJ-03：只进草稿，
 *  不驱动判定）；阶段带来源与定位（PRJ-07：阶段来源可查）；切换项目不改变在途 Run
 *  的归属（PRJ-07）。
 */

/** 档案字段种类（PRJ-01）。 */
export const PROFILE_FIELD_KINDS = [
  'edc-family-version',
  'study-type',
  'phase',
  'design',
  'visit-structure-summary',
  'therapeutic-area',
  'delivery-language',
  'protocol-version',
  'als-version',
] as const;

/** 档案字段种类。 */
export type ProfileFieldKind = (typeof PROFILE_FIELD_KINDS)[number];

/** 字段文案键（与 view-model-strings 的键一致）。 */
export type ProfileFieldCopyKey =
  | 'profile.field.edcFamilyVersion'
  | 'profile.field.studyType'
  | 'profile.field.phase'
  | 'profile.field.design'
  | 'profile.field.visitStructureSummary'
  | 'profile.field.therapeuticArea'
  | 'profile.field.deliveryLanguage'
  | 'profile.field.protocolVersion'
  | 'profile.field.alsVersion';

const FIELD_KIND_KEYS: Record<ProfileFieldKind, ProfileFieldCopyKey> = {
  'edc-family-version': 'profile.field.edcFamilyVersion',
  'study-type': 'profile.field.studyType',
  'phase': 'profile.field.phase',
  'design': 'profile.field.design',
  'visit-structure-summary': 'profile.field.visitStructureSummary',
  'therapeutic-area': 'profile.field.therapeuticArea',
  'delivery-language': 'profile.field.deliveryLanguage',
  'protocol-version': 'profile.field.protocolVersion',
  'als-version': 'profile.field.alsVersion',
};

/** 低置信阈值：置信度低于该值（或缺记录）的字段显示「待确认」。 */
export const PROFILE_PENDING_CONFIDENCE_BELOW = 0.8;

/** 一条档案字段输入。 */
export interface ProfileFieldInput {
  /** 字段种类。 */
  kind: ProfileFieldKind;
  /** 字段值。 */
  value?: string;
  /** 置信度（0..1）；缺省表示未记录置信度。 */
  confidence?: number;
  /** 证据定位：方案页码或 ALS 单元格。 */
  evidenceLocation?: string;
}

/** 字段状态：unknown 值缺失；pending-confirmation 低置信或缺置信记录；confirmed 其余。 */
export type ProfileFieldStatus = 'confirmed' | 'pending-confirmation' | 'unknown';

/** 状态文案键；unknown 复用 common.unknown。 */
export type ProfileStatusCopyKey =
  | 'profile.status.confirmed'
  | 'profile.status.pendingConfirmation'
  | 'common.unknown';

const STATUS_KEYS: Record<ProfileFieldStatus, ProfileStatusCopyKey> = {
  'confirmed': 'profile.status.confirmed',
  'pending-confirmation': 'profile.status.pendingConfirmation',
  'unknown': 'common.unknown',
};

/** 展示用的一条档案字段。 */
export interface ProfileFieldView {
  /** 字段文案键。 */
  key: ProfileFieldCopyKey;
  /** 字段种类。 */
  kind: ProfileFieldKind;
  /** 字段值；缺失为 null。 */
  value: string | null;
  /** 置信度；未记录或非法为 null。 */
  confidence: number | null;
  /** 证据定位；缺失为 null。 */
  evidenceLocation: string | null;
  /** 字段状态。 */
  status: ProfileFieldStatus;
  /** 状态文案键。 */
  statusCopyKey: ProfileStatusCopyKey;
}

/** 项目档案输入。 */
export interface ProjectProfileInput {
  /** 项目 id。 */
  projectId?: string;
  /** 档案字段。 */
  fields?: readonly ProfileFieldInput[];
}

/** 项目档案面板视图。 */
export interface ProjectProfilePanelView {
  /** 项目 id；未记录为 null。 */
  projectId: string | null;
  /** 档案字段。 */
  fields: readonly ProfileFieldView[];
}

/** 显示文本：缺省与空白一律 null。 */
function textOrNull(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 置信度：不在 0..1 内或非有限一律视为未记录（null），不编造。 */
function confidenceOrNull(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function fieldStatus(value: string | null, confidence: number | null): ProfileFieldStatus {
  if (value === null) return 'unknown';
  if (confidence === null || confidence < PROFILE_PENDING_CONFIDENCE_BELOW) return 'pending-confirmation';
  return 'confirmed';
}

/** 构建项目档案面板：每字段带置信度、证据定位与状态；低置信显示「待确认」。 */
export function buildProjectProfilePanel(profile: ProjectProfileInput): ProjectProfilePanelView {
  const fields = (profile.fields ?? []).map((field) => {
    const value = textOrNull(field.value);
    const confidence = confidenceOrNull(field.confidence);
    const status = fieldStatus(value, confidence);
    return {
      key: FIELD_KIND_KEYS[field.kind],
      kind: field.kind,
      value,
      confidence,
      evidenceLocation: textOrNull(field.evidenceLocation),
      status,
      statusCopyKey: STATUS_KEYS[status],
    };
  });
  return { projectId: textOrNull(profile.projectId), fields };
}

/** 项目阶段事实（PRJ-07：阶段来源可查）。 */
export interface ProjectPhaseFact {
  /** 阶段。 */
  phase?: string;
  /** 来源（如方案）。 */
  source?: string;
  /** 来源定位（页码/章节）。 */
  sourceLocation?: string;
}

/** 阶段文案键。 */
export type ProjectPhaseCopyKey = 'profile.phase';

/** 展示用的项目阶段：带来源与定位。 */
export interface ProjectPhaseView {
  /** 文案键。 */
  key: ProjectPhaseCopyKey;
  /** 阶段；缺失为 null。 */
  phase: string | null;
  /** 来源；缺失为 null。 */
  source: string | null;
  /** 来源定位；缺失为 null。 */
  sourceLocation: string | null;
  /** 阶段与来源都可查才算已知（PRJ-07）。 */
  known: boolean;
}

/** 构建阶段视图：阶段与来源缺失如实为 null，known 如实标记。 */
export function buildPhaseView(phaseFact: ProjectPhaseFact): ProjectPhaseView {
  const phase = textOrNull(phaseFact.phase);
  const source = textOrNull(phaseFact.source);
  return {
    key: 'profile.phase',
    phase,
    source,
    sourceLocation: textOrNull(phaseFact.sourceLocation),
    known: phase !== null && source !== null,
  };
}

/** 在途 Run 记录：归属项目以原记录为准。 */
export interface InFlightRunRecord {
  /** Run id。 */
  runId: string;
  /** 归属项目 id。 */
  projectId: string;
}

/** 项目切换输入。 */
export interface SwitchProjectInput {
  /** 当前项目 id。 */
  currentProjectId: string;
  /** 目标项目 id。 */
  targetProjectId: string;
  /** 在途 Run 清单。 */
  inFlightRuns?: readonly InFlightRunRecord[];
}

/** 未切换的原因码。 */
export type SwitchProjectReason = 'same-project' | 'target-missing';

/** 原因文案键（与 view-model-strings 的键一致）。 */
export type SwitchReasonCopyKey = 'profile.switch.reason.sameProject' | 'profile.switch.reason.targetMissing';

const REASON_KEYS: Record<SwitchProjectReason, SwitchReasonCopyKey> = {
  'same-project': 'profile.switch.reason.sameProject',
  'target-missing': 'profile.switch.reason.targetMissing',
};

/** 项目切换结果。 */
export interface SwitchProjectResult {
  /** 是否切换。 */
  switched: boolean;
  /** 未切换时的原因码；切换成功为 null。 */
  reason: SwitchProjectReason | null;
  /** 原因文案键；切换成功为 null。 */
  reasonCopyKey: SwitchReasonCopyKey | null;
  /** 在途 Run 一律保持原项目归属：切换只改当前查看上下文（PRJ-07）。 */
  runsKept: readonly InFlightRunRecord[];
}

/** 构建项目切换视图：切换不改变任何在途 Run 的归属；空目标或同项目不切换并给原因。 */
export function switchProjectView(input: SwitchProjectInput): SwitchProjectResult {
  const runsKept = (input.inFlightRuns ?? []).map((run) => ({ runId: run.runId, projectId: run.projectId }));
  const target = input.targetProjectId.trim();
  if (target === '') {
    return { switched: false, reason: 'target-missing', reasonCopyKey: REASON_KEYS['target-missing'], runsKept };
  }
  if (target === input.currentProjectId.trim()) {
    return { switched: false, reason: 'same-project', reasonCopyKey: REASON_KEYS['same-project'], runsKept };
  }
  return { switched: true, reason: null, reasonCopyKey: null, runsKept };
}
