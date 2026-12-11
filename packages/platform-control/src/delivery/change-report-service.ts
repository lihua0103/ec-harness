/** 差异报告服务（DLV-06）：两条 Run 记录 → 六类事实 → 内核分类 → 报告视图。
 *  只依赖注入的最小端口（Run 读取、鉴权、时钟），不持 PlatformStore；存在性与可见性由 runOf 负责。
 *  应用不同或版本不同不整体判不可比较——版本不同本身就是 code 类变化，报告照常给出；
 *  只有某一类在任一侧取不到事实时，该类才按内核规则标为不可比较。 */
import {
  classifyChange,
  type ChangeClass,
  type ChangeFacts,
  type ChangeReport,
} from '@ec-clinical/platform-runtime';
import type { PlatformAction, Principal } from '../policy.js';
import {
  INCOMPARABLE_REASON,
  changeFactsOf,
  type ChangeFactsRun,
  type IncomparableReason,
} from './change-facts.js';

/** 一条不可比较项：类名 + 原因键，供界面逐类标注，不给总体结论。 */
export interface ChangeReportIncomparable {
  class: ChangeClass;
  reason: IncomparableReason;
}

/** 报告视图：两侧事实原样给出，报告由内核产出，incomparable 是它的逐类标注投影。 */
export interface ChangeReportView {
  fromRunId: string;
  toRunId: string;
  facts: { before: ChangeFacts; after: ChangeFacts };
  report: ChangeReport;
  incomparable: ChangeReportIncomparable[];
}

/** 报告服务的依赖：Run 读取口（含存在性与可见性，每条 Run 自带 structure/environment 事实）、鉴权与时钟。 */
export interface ChangeReportServiceDeps {
  runOf(runId: string, principal: Principal): ChangeFactsRun;
  authorize(principal: Principal, action: PlatformAction): void;
  /** 报告时刻端口：当前视图不带时刻字段，保留给后续留痕。 */
  now?(): string;
}

export interface ChangeReportService {
  /** 先读两侧 Run 再过内核分类；runId 与 againstRunId 相同由路由层拒绝，本方法不猜。 */
  report(runId: string, againstRunId: string, principal: Principal): ChangeReportView;
}

/** 不可比较原因：哪一侧取不到事实；两侧都取不到时如实说两侧。 */
const reasonOf = (before: ChangeFacts, after: ChangeFacts, name: ChangeClass): IncomparableReason => {
  if (before[name] === null && after[name] === null) return INCOMPARABLE_REASON.bothUnknown;
  return before[name] === null ? INCOMPARABLE_REASON.beforeUnknown : INCOMPARABLE_REASON.afterUnknown;
};

export const createChangeReportService = (deps: ChangeReportServiceDeps): ChangeReportService => ({
  report(runId, againstRunId, principal) {
    deps.authorize(principal, 'run.read');
    // 两侧都先过 runOf：不存在或不可见由它抛，报告不替它判断。
    const before = deps.runOf(runId, principal);
    const after = deps.runOf(againstRunId, principal);
    const beforeFacts = changeFactsOf(before);
    const afterFacts = changeFactsOf(after);
    const report = classifyChange(beforeFacts, afterFacts);
    const incomparable = report.incomparable.map((entry) => ({
      class: entry.class,
      reason: reasonOf(beforeFacts, afterFacts, entry.class),
    }));
    return {
      fromRunId: runId,
      toRunId: againstRunId,
      facts: { before: beforeFacts, after: afterFacts },
      report,
      incomparable,
    };
  },
});
