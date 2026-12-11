/** 问题分类与归属的纯逻辑（WB-02）：把执行器上报的发现 kind 归到澄清、原生授权、环境故障、
 *  业务复核四类，给出归属方与默认负责人，并判定是否需要人的 A1 决定。
 *
 *  这里只做判定，不读库、不写库、无副作用；分类与归属的取值与工作台视图模型
 *  `packages/platform-workbench/src/view-models/issues.ts` 的常量表逐项一致。
 *  只有业务复核类以 A1 决定包进入人的待办，A2、A3 事项不进入。
 */
import type { IssueCategory, IssueTier } from './issues.js';

/** 问题四类（WB-02 固定分类），顺序与工作台常量表一致。 */
export const ISSUE_CATEGORIES = ['clarification', 'native-authorization', 'environment-failure', 'business-review'] as const;

/** 四类问题的归属方与默认责任人；与工作台视图模型的 OWNERSHIP 表逐项一致。 */
export const ISSUE_OWNERSHIP: Readonly<Record<IssueCategory, { owningSide: string; defaultOwner: string }>> = {
  'clarification': { owningSide: 'asking-operator', defaultOwner: 'operator' },
  'native-authorization': { owningSide: 'platform-administrator', defaultOwner: 'platform-administrator' },
  'environment-failure': { owningSide: 'environment-operator', defaultOwner: 'environment-operator' },
  'business-review': { owningSide: 'business-reviewer', defaultOwner: 'business-reviewer' },
};

/** 归类结果：类别，以及该类别是否由声明映射给出（声明命中为 true，按类别名或兜底为 false）。 */
export interface FindingClassification {
  /** 四类之一。 */
  readonly category: IssueCategory;
  /** true 表示 kind 是类别名或声明映射命中；false 表示走了兜底澄清。 */
  readonly declared: boolean;
}

/** 归属结果：归属方、具体负责人（拿不到为 null）与队形岗位（仅队形 Run 有）。 */
export interface IssueOwnershipFacts {
  /** 归属方。 */
  readonly owningSide: string;
  /** 具体负责人；拿不到具体人时为 null，不编造。 */
  readonly owner: string | null;
  /** 队形 Run 的岗位 id，供展示用；非队形 Run 不设该键。 */
  readonly formationRoleId?: string;
}

const CATEGORY_SET: ReadonlySet<string> = new Set(ISSUE_CATEGORIES);

/** 把发现项的 kind 归到四类之一。
 *
 *  优先级：声明映射命中且映射值合法 → 该类别（declared=true）；kind 去首尾空白后等于某个类别名
 *  → 该类别（declared=true）；其余一律归 'clarification'（declared=false），可见但不自动开 A1 包。
 *  映射值不在四类内视为未声明，继续走后面的规则，不抛错。kind 大小写按原样比较。
 */
export function classifyFindingKind(
  kind: string,
  declared?: Readonly<Record<string, string>>,
): FindingClassification {
  const normalized = kind.trim();
  const mapped = declared?.[normalized];
  if (typeof mapped === 'string' && CATEGORY_SET.has(mapped)) {
    return { category: mapped as IssueCategory, declared: true };
  }
  if (CATEGORY_SET.has(normalized)) {
    return { category: normalized as IssueCategory, declared: true };
  }
  return { category: 'clarification', declared: false };
}

/** 取一类问题的归属方与负责人。
 *
 *  业务复核与澄清的负责人取工作的 createdBy（具体提出或拥有该工作的人）；原生授权与环境故障
 *  取该类默认责任人。createdBy 缺失或为空白时 owner 为 null。队形 Run 传入 formationRoleId 时
 *  一并返回，供界面展示岗位，不参与负责人选择。
 */
export function issueOwnerOf(
  category: IssueCategory,
  context: { workCreatedBy?: string | null; formationRoleId?: string | null },
): IssueOwnershipFacts {
  const base = ISSUE_OWNERSHIP[category];
  const createdBy = context.workCreatedBy?.trim();
  const owner = category === 'business-review' || category === 'clarification'
    ? (createdBy ? createdBy : null)
    : base.defaultOwner;
  const formationRoleId = context.formationRoleId?.trim();
  return {
    owningSide: base.owningSide,
    owner,
    ...(formationRoleId ? { formationRoleId } : {}),
  };
}

/** 是否需要人的 A1 决定：只有业务复核类需要；其余三类由对应一方自行处理。 */
export function requiresHumanDecision(category: IssueCategory): boolean {
  return category === 'business-review';
}

/** 发现严重度到展示档位的明确映射，只用于界面分层展示，不是自治档位：
 *  error → A1、warning → A2、info 或缺省 → A3。缺省 severity 取最低档，避免无据升级到 A1。 */
export function issueTierOf(severity: 'info' | 'warning' | 'error' | undefined): IssueTier {
  if (severity === 'error') return 'A1';
  if (severity === 'warning') return 'A2';
  return 'A3';
}

/** 是否进入人的待办：只有业务复核且档位为 A1；A2、A3 与其他类别一律不进。 */
export function isTodoEligible(category: IssueCategory, tier: IssueTier): boolean {
  return category === 'business-review' && tier === 'A1';
}
