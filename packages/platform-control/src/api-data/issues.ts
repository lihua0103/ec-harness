/** 控制面 → 工作台的问题清单条目纯映射（只做字段映射，不读库、不写库、无副作用）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/issues.ts 的 `WorkbenchIssue`。
 *  控制面不 import 工作台包，这里只做结构相同的镜像。
 *  分类、归属与档位判定全部委托 issue-classification，本模块只做取值与拼装。
 */
import type { RunFinding } from '../service.js';
import {
  classifyFindingKind,
  issueOwnerOf,
  issueTierOf,
  isTodoEligible,
  requiresHumanDecision,
} from './issue-classification.js';

/** 问题分类（工作台 WB-02 固定四类）。 */
export type IssueCategory = 'clarification' | 'native-authorization' | 'environment-failure' | 'business-review';

/** 业务复核档位：只有 A1 进入人的待办。 */
export type IssueTier = 'A1' | 'A2' | 'A3';

/** 一条已接受的回答：sequence 是该回答产生的修订号，回答只追加不覆盖。 */
export interface IssueAnswerRecord {
  /** 回答所针对的问题修订号（等于落库时的 sequence）。 */
  readonly sequence: number;
  /** 回答内容。 */
  readonly answer: string;
  /** 作答人。 */
  readonly answeredBy: string;
  /** 作答时刻（ISO 时间）。 */
  readonly answeredAt: string;
}

/** 工作台问题条目：绑定对象、归属、修订号与回答历史。
 *  revision 是该发现项的回答数（没有回答为 0），回答竞争保护以此为基准。 */
export interface WorkbenchIssue {
  /** 问题 id。 */
  readonly id: string;
  /** 四类之一。 */
  readonly category: IssueCategory;
  /** 该类别是否由声明映射或类别名给出；false 表示走了兜底澄清。 */
  readonly declared: boolean;
  /** 业务复核档位（由 severity 映射，不是自治档位）。 */
  readonly tier?: IssueTier;
  /** 显式指定的负责人；缺省时用该类问题的默认责任人。 */
  readonly assignee?: string;
  /** 归属方：哪一方负责处理这一类问题。 */
  readonly owningSide?: string;
  /** 绑定对象：工作 id。 */
  readonly workId?: string;
  /** 绑定对象：运行 id。 */
  readonly runId?: string;
  /** 当前修订号，回答竞争保护以此为基准。 */
  readonly revision: number;
  /** 摘要。 */
  readonly summary?: string;
  /** 已接受的回答历史。 */
  readonly answers?: readonly IssueAnswerRecord[];
  /** 是否进入人的待办：只有业务复核且档位 A1。 */
  readonly eligibleForTodo?: boolean;
  /** 是否需要人的 A1 决定：只有业务复核类。 */
  readonly eligibleForHumanDecision?: boolean;
}

/** 把一个 Run 的发现项逐条映射为工作台问题条目：id = `<runId>:<finding.key>`，
 *  category 与 declared 由 kind 与声明映射判定，tier 由 severity 映射，revision 是该发现项的
 *  回答数（最大 sequence，无回答为 0），answers 是回答历史，assignee/owningSide 由分类与工作归属
 *  给出；summary 缺席则不设。每条都带 runId、workId。输入顺序即输出顺序，空输入返回空数组；
 *  纯函数，不抛错、无副作用。入参 revision 保留给既有调用方，不再作为问题修订号使用。 */
export function issuesOfRun(input: {
  runId: string;
  workId: string;
  revision: number;
  findings: readonly RunFinding[];
  answers?: Readonly<Record<string, readonly IssueAnswerRecord[]>>;
  declaredCategories?: Readonly<Record<string, string>>;
  owner?: { workCreatedBy?: string | null; formationRoleId?: string | null };
}): WorkbenchIssue[] {
  const { runId, workId, findings, answers, declaredCategories, owner } = input;
  return findings.map((finding) => {
    const { category, declared } = classifyFindingKind(finding.kind, declaredCategories);
    const tier = issueTierOf(finding.severity);
    const ownership = issueOwnerOf(category, owner ?? {});
    const history = answers?.[finding.key] ?? [];
    return {
      id: `${runId}:${finding.key}`,
      category,
      declared,
      tier,
      ...(ownership.owner !== null ? { assignee: ownership.owner } : {}),
      owningSide: ownership.owningSide,
      runId,
      workId,
      revision: history.reduce((max, answer) => Math.max(max, answer.sequence), 0),
      ...(finding.summary !== undefined ? { summary: finding.summary } : {}),
      ...(history.length > 0 ? { answers: history.map((answer) => ({ ...answer })) } : {}),
      eligibleForTodo: isTodoEligible(category, tier),
      eligibleForHumanDecision: requiresHumanDecision(category),
    };
  });
}
