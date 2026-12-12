/** WB-01 中心对话「运行总览」聚合视图模型（纯数据，不依赖 React）。
 *
 *  六段固定顺序：目标、计划、决策理由、工具证据、缺口、停止原因。每段只有在确有内容时
 *  才标 recorded；缺数据一律留空数组，由界面如实显示「未记录」，不臆造摘要或补全计划。
 *  输入只接受既有端点已给的事实（工作目标、计划活动端点），本模块不发起请求。
 */

/** 总览六段的固定标识。 */
export type RunOverviewSectionKey = 'goal' | 'plan' | 'decision' | 'evidence' | 'gaps' | 'stop';

/** 六段的展示顺序：先目标与计划，再理由与证据，最后缺口与停止原因。 */
export const RUN_OVERVIEW_SECTION_KEYS: readonly RunOverviewSectionKey[] = [
  'goal',
  'plan',
  'decision',
  'evidence',
  'gaps',
  'stop',
];

/** 一条总览条目：text 是主文本，detail 是可选的定位信息（触发证据或来源）。 */
export interface RunOverviewItem {
  text: string;
  detail?: string;
}

/** 一段总览：已记录的条目为空即表示该项未记录。 */
export interface RunOverviewSection {
  key: RunOverviewSectionKey;
  items: readonly RunOverviewItem[];
  recorded: boolean;
}

/** 计划版本事实（与 plan-activity 的 PlanVersionRecord 同形，只取展示所需字段）。 */
export interface RunOverviewPlanVersion {
  revision: number;
  triggerEvidence?: string;
}

/** 工具或证据事实；来源类别原样保留，不在视图模型里翻译。 */
export interface RunOverviewEvidence {
  name: string;
  origin?: string;
}

/** 总览输入：全部字段可缺省，缺省即该段未记录。 */
export interface RunOverviewInput {
  /** 工作记录的原始目标句。 */
  goal?: string;
  /** 计划版序列（修订号与触发证据）。 */
  planVersions?: readonly RunOverviewPlanVersion[];
  /** 对外可见的决策理由摘要。 */
  decisionSummary?: string;
  /** 选用工具与证据。 */
  evidence?: readonly RunOverviewEvidence[];
  /** 知识缺口。 */
  knowledgeGaps?: readonly string[];
  /** 改策或停止原因。 */
  changeOrStopReason?: string;
}

/** 聚合后的总览视图。 */
export interface RunOverviewView {
  sections: readonly RunOverviewSection[];
  /** 已记录的段数（0～6）；界面可据此提示总览不完整。 */
  recordedSections: number;
  /** 未记录的段数（0～6）。 */
  missingSections: number;
}

/** 单条文本：缺省与空白一律 null，不编造内容。 */
function textOrNull(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 文本列表：过滤空白项。 */
function textItems(values: readonly string[] | undefined): RunOverviewItem[] {
  return (values ?? []).filter((value) => value.trim() !== '').map((value) => ({ text: value }));
}

/** 单段文本：有内容记一条，否则为空。 */
function singleText(value: string | undefined): RunOverviewItem[] {
  const text = textOrNull(value);
  return text === null ? [] : [{ text }];
}

/** 计划条目：修订号为主文本，触发证据为定位信息；缺证据时不补。 */
function planItems(versions: readonly RunOverviewPlanVersion[] | undefined): RunOverviewItem[] {
  const items: RunOverviewItem[] = [];
  for (const version of versions ?? []) {
    if (!Number.isFinite(version.revision)) continue;
    const evidence = textOrNull(version.triggerEvidence);
    items.push({ text: String(version.revision), ...(evidence === null ? {} : { detail: evidence }) });
  }
  return items;
}

/** 证据条目：名称必填，来源缺省不补。 */
function evidenceItems(evidence: readonly RunOverviewEvidence[] | undefined): RunOverviewItem[] {
  const items: RunOverviewItem[] = [];
  for (const item of evidence ?? []) {
    const name = textOrNull(item.name);
    if (name === null) continue;
    const origin = textOrNull(item.origin);
    items.push({ text: name, ...(origin === null ? {} : { detail: origin }) });
  }
  return items;
}

/** 构建六段总览：各段只保留真实记录，未记录的段以空条目显式呈现。 */
export function buildRunOverviewView(input: RunOverviewInput): RunOverviewView {
  const byKey: Record<RunOverviewSectionKey, RunOverviewItem[]> = {
    goal: singleText(input.goal),
    plan: planItems(input.planVersions),
    decision: singleText(input.decisionSummary),
    evidence: evidenceItems(input.evidence),
    gaps: textItems(input.knowledgeGaps),
    stop: singleText(input.changeOrStopReason),
  };
  const sections = RUN_OVERVIEW_SECTION_KEYS.map((key) => {
    const items = byKey[key];
    return { key, items, recorded: items.length > 0 };
  });
  const recordedSections = sections.filter((section) => section.recorded).length;
  return {
    sections,
    recordedSections,
    missingSections: sections.length - recordedSections,
  };
}
