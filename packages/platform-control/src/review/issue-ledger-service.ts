/** 问题台账的应用服务（issue-ledger-service）：把 runtime 的纯内核（QCP-06）接上持久化。
 *  每个应用一份台账，读写委托给注入的 load/save（修订号做乐观并发）；本批发现项取自
 *  findingsOf(runId)，业务键策略取自应用登记声明经 parseIssueBusinessKeys 解析。 */
import {
  closeBatchNotObserved,
  closeIssue as closeIssueInLedger,
  emptyIssueLedger,
  observationsOfIssue,
  recordBatch,
  reevaluate as reevaluateInLedger,
  type IssueLedger,
  type IssueObservation,
  type IssueRecord,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { RunFinding } from '../service.js';

/** 应用登记里业务键声明的解析结果：作为业务键的发现项字段名列表。 */
export function parseIssueBusinessKeys(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID', 'issueBusinessKeys 必须是字符串数组');
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new PlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID', 'issueBusinessKeys 只能含非空字符串');
    }
    return entry;
  });
}

/** 台账读取结果；revision 用于下一次 save 的乐观并发校验，null 表示尚未落库。 */
export interface IssueLedgerLoaded {
  ledger: IssueLedger;
  revision: number | null;
}

/** 服务依赖：持久化两端、发现项来源与应用业务键策略。 */
export interface IssueLedgerServiceDeps {
  load(appId: string): IssueLedgerLoaded | undefined;
  save(appId: string, ledger: IssueLedger, expectedRevision: number | null, now: string): number;
  findingsOf(runId: string): RunFinding[];
  businessKeyPolicyOf(appId: string): Record<string, readonly string[]>;
}

export interface RecordRunBatchInput {
  readonly appId: string;
  readonly runId: string;
  readonly observedAt: string;
}

export interface RecordRunBatchResult {
  readonly ledger: IssueLedger;
  readonly revision: number;
  readonly created: readonly string[];
  readonly linkedCertain: readonly string[];
  readonly linkedUncertain: readonly string[];
  readonly duplicate: boolean;
}

export interface CloseNotObservedInput {
  readonly appId: string;
  readonly batchId: string;
  readonly observedIssueIds: readonly string[];
}

export interface ReevaluateInput {
  readonly appId: string;
  readonly observationId: string;
  readonly decision: 'CONFIRM_LINK' | 'SEPARATE';
  readonly by: string;
  readonly at: string;
}

export interface CloseIssueInput {
  readonly appId: string;
  readonly issueId: string;
  readonly by: string;
  readonly at: string;
  readonly reason: string;
}

/** 问题台账服务：读改写一次一条台账，台账不存在时从空账本起。 */
export interface IssueLedgerService {
  recordRunBatch(input: RecordRunBatchInput): RecordRunBatchResult;
  closeNotObserved(input: CloseNotObservedInput): IssueLedger;
  reevaluate(input: ReevaluateInput): IssueLedger;
  closeIssue(input: CloseIssueInput): IssueLedger;
  issue(appId: string, issueId: string): IssueRecord | undefined;
  observations(appId: string, issueId: string): readonly IssueObservation[];
}

/** 校验应用声明的业务键策略：每个种类的字段名列表都必须是合法字符串数组。 */
function policyOf(deps: IssueLedgerServiceDeps, appId: string): Record<string, readonly string[]> {
  const declared = deps.businessKeyPolicyOf(appId);
  const policy: Record<string, readonly string[]> = {};
  for (const [kind, fields] of Object.entries(declared)) {
    policy[kind] = parseIssueBusinessKeys(fields);
  }
  return policy;
}

/** 构造问题台账服务；所有写入都带上读到的修订号，冲突由 save 抛
 *  ISSUE_LEDGER_REVISION_STALE。 */
export function createIssueLedgerService(deps: IssueLedgerServiceDeps): IssueLedgerService {
  /** 台账不存在时从空账本起，修订号给 null（save 据此按新建写入）。 */
  const current = (appId: string): IssueLedgerLoaded =>
    deps.load(appId) ?? { ledger: emptyIssueLedger(), revision: null };

  const commit = (appId: string, loaded: IssueLedgerLoaded, ledger: IssueLedger, now: string): number =>
    deps.save(appId, ledger, loaded.revision, now);

  return {
    recordRunBatch(input) {
      const loaded = current(input.appId);
      const result = recordBatch(loaded.ledger, {
        appId: input.appId,
        batchId: input.runId,
        runId: input.runId,
        observedAt: input.observedAt,
        businessKeyPolicy: policyOf(deps, input.appId),
        findings: deps.findingsOf(input.runId),
      });
      // 重复投递时内核原样返回已存台账，本次没有任何状态变化：不落库，修订号沿用读到的值，
      // 免得一次空写入把并发的合法写入挤成 ISSUE_LEDGER_REVISION_STALE。
      let revision: number;
      if (result.duplicate && loaded.revision !== null) {
        revision = loaded.revision;
      } else {
        revision = commit(input.appId, loaded, result.ledger, input.observedAt);
      }
      return {
        ledger: result.ledger,
        revision,
        created: result.created,
        linkedCertain: result.linkedCertain,
        linkedUncertain: result.linkedUncertain,
        duplicate: result.duplicate,
      };
    },

    closeNotObserved(input) {
      const loaded = current(input.appId);
      const ledger = closeBatchNotObserved(loaded.ledger, {
        appId: input.appId,
        batchId: input.batchId,
        observedIssueIds: input.observedIssueIds,
      });
      commit(input.appId, loaded, ledger, new Date().toISOString());
      return ledger;
    },

    reevaluate(input) {
      const loaded = current(input.appId);
      const ledger = reevaluateInLedger(loaded.ledger, {
        observationId: input.observationId,
        decision: input.decision,
        by: input.by,
        at: input.at,
      });
      commit(input.appId, loaded, ledger, input.at);
      return ledger;
    },

    closeIssue(input) {
      const loaded = current(input.appId);
      const ledger = closeIssueInLedger(loaded.ledger, {
        issueId: input.issueId,
        by: input.by,
        at: input.at,
        reason: input.reason,
      });
      commit(input.appId, loaded, ledger, input.at);
      return ledger;
    },

    issue(appId, issueId) {
      return deps.load(appId)?.ledger.issues.find((issue) => issue.issueId === issueId);
    },

    observations(appId, issueId) {
      const loaded = deps.load(appId);
      if (loaded === undefined) return [];
      return observationsOfIssue(loaded.ledger, issueId);
    },
  };
}
