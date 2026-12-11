/** WB-02 工作台问题与待办的视图模型（纯数据，不依赖 React）。
 *
 *  问题按澄清、原生授权、环境故障、业务复核四类，各绑定对象并各有归属与负责人；
 *  只有业务复核类且档位为 A1 的事项进入人的待办，A2、A3 一律不进；回答带修订
 *  竞争保护：提交者看到的修订号过期即抛 ISSUE_REVISION_CONFLICT，绝不覆盖他人回答。
 */

/** 问题四类（WB-02 固定分类）。 */
export const ISSUE_CATEGORIES = ['clarification', 'native-authorization', 'environment-failure', 'business-review'] as const;

/** 问题分类。 */
export type IssueCategory = (typeof ISSUE_CATEGORIES)[number];

/** 业务复核档位：只有 A1 进入人的待办。 */
export type IssueTier = 'A1' | 'A2' | 'A3';

/** 一条已接受的回答：控制面按 sequence 递增落库，revision 是同义的旧字段名。 */
export interface IssueAnswerRecord {
  /** 回答所针对的问题修订号（旧字段名；控制面用 sequence）。 */
  revision?: number;
  /** 控制面的回答修订号（等于落库时的 sequence）。 */
  sequence?: number;
  /** 回答内容。 */
  answer: string;
  /** 作答人（控制面给出）。 */
  answeredBy?: string;
  /** 作答时刻（控制面给出，ISO 时间）。 */
  answeredAt?: string;
}

/** 工作台问题：绑定对象、负责人、修订号与回答历史。 */
export interface WorkbenchIssue {
  /** 问题 id。 */
  id: string;
  /** 四类之一。 */
  category: IssueCategory;
  /** 该类别是否由声明映射或类别名给出；false 表示走了兜底澄清。 */
  declared?: boolean;
  /** 业务复核档位（业务复核类用，其他类可缺省）。 */
  tier?: IssueTier;
  /** 显式指定的负责人；缺省时用该类问题的默认责任人。 */
  assignee?: string;
  /** 归属方：哪一方负责处理这一类问题。 */
  owningSide?: IssueOwningSide;
  /** 绑定对象：工作 id。 */
  workId?: string;
  /** 绑定对象：运行 id。 */
  runId?: string;
  /** 当前修订号，回答竞争保护以此为基准。 */
  revision: number;
  /** 摘要。 */
  summary?: string;
  /** 已接受的回答历史。 */
  answers?: IssueAnswerRecord[];
  /** 是否进入人的待办：只有业务复核且档位 A1（控制面判定）。 */
  eligibleForTodo?: boolean;
  /** 是否需要人的 A1 决定：只有业务复核类（控制面判定）。 */
  eligibleForHumanDecision?: boolean;
}

/** 问题归属方：哪一方负责处理这一类问题。 */
export type IssueOwningSide = 'asking-operator' | 'platform-administrator' | 'environment-operator' | 'business-reviewer';

/** 归类结果：归属方与负责人。 */
export interface IssueClassification {
  /** 问题分类。 */
  category: IssueCategory;
  /** 归属方。 */
  owningSide: IssueOwningSide;
  /** 负责人（显式 assignee 优先，缺省为该类默认责任人）。 */
  owner: string;
}

const OWNERSHIP: Record<IssueCategory, { owningSide: IssueOwningSide; defaultOwner: string }> = {
  'clarification': { owningSide: 'asking-operator', defaultOwner: 'operator' },
  'native-authorization': { owningSide: 'platform-administrator', defaultOwner: 'platform-administrator' },
  'environment-failure': { owningSide: 'environment-operator', defaultOwner: 'environment-operator' },
  'business-review': { owningSide: 'business-reviewer', defaultOwner: 'business-reviewer' },
};

/** 回答提交携带的修订信息。 */
export interface IssueAnswerInput {
  /** 提交者读到问题时看到的修订号。 */
  expectedRevision: number;
  /** 提交方确认的问题当前修订号。 */
  revision: number;
  /** 回答内容。 */
  answer: string;
}

/** 修订竞争冲突错误码：提交者的修订号已过期。 */
export const ISSUE_REVISION_CONFLICT = 'ISSUE_REVISION_CONFLICT';

/** 修订竞争冲突：回答被拒绝而不是覆盖他人回答。 */
export class IssueRevisionConflictError extends Error {
  /** 与 ISSUE_REVISION_CONFLICT 一致的稳定错误码。 */
  readonly code = ISSUE_REVISION_CONFLICT;

  constructor(message: string) {
    super(message);
    this.name = 'IssueRevisionConflictError';
  }
}

/** 一条回答的修订号：控制面给 sequence，本地视图模型给 revision，缺省按 0 显示。 */
export function answerRevisionOf(answer: IssueAnswerRecord): number {
  return answer.sequence ?? answer.revision ?? 0;
}

/** 四类问题各能归到唯一归属方与负责人：显式 assignee 优先，缺省用该类默认责任人。 */
export function classifyIssue(issue: WorkbenchIssue): IssueClassification {
  const base = OWNERSHIP[issue.category];
  const owner = issue.assignee !== undefined && issue.assignee.trim() !== '' ? issue.assignee : base.defaultOwner;
  return { category: issue.category, owningSide: base.owningSide, owner };
}

/** 进入人的待办的条目：只有业务复核且档位为 A1；A2、A3 与其他类别一律不进。 */
export function humanTodoEntries(issues: readonly WorkbenchIssue[]): WorkbenchIssue[] {
  return issues.filter((issue) => issue.category === 'business-review' && issue.tier === 'A1');
}

/** 接受一条回答：expectedRevision 与 revision 都必须等于问题当前修订号，否则抛
 *  ISSUE_REVISION_CONFLICT；成功则修订号 +1 并把回答追加进历史。 */
export function answerIssue(issue: WorkbenchIssue, answer: IssueAnswerInput): WorkbenchIssue {
  if (answer.expectedRevision !== issue.revision || answer.revision !== issue.revision) {
    throw new IssueRevisionConflictError(
      `issue ${issue.id} 修订已变化：当前 ${issue.revision}，提交 ${answer.expectedRevision}/${answer.revision}`,
    );
  }
  return {
    ...issue,
    revision: issue.revision + 1,
    answers: [...(issue.answers ?? []), { revision: issue.revision, answer: answer.answer }],
  };
}
