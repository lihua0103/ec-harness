/** 问题台账的接线层：把库连接、本批发现项来源与业务键策略装成 issue-ledger-service，
 *  对外只暴露业务键解析与台账读写两类入口。读写仍走 issue-ledger-store 的两端（load/save），
 *  乐观并发与错误码由服务与存储原样给出；本模块只做装配与转调，不解释台账内容、不补数据、
 *  不读时钟（observedAt 与 at 由调用方给），也不旁路鉴权。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { IssueObservation, IssueRecord } from '@ec-clinical/platform-runtime';
import type { RunFinding } from '../service.js';
import { issueLedgerGet, issueLedgerSave } from '../review/issue-ledger-store.js';
import {
  createIssueLedgerService,
  parseIssueBusinessKeys,
  type CloseIssueInput,
  type CloseNotObservedInput,
  type IssueLedgerService,
  type RecordRunBatchInput,
  type RecordRunBatchResult,
  type ReevaluateInput,
} from '../review/issue-ledger-service.js';

/** 工厂依赖：库连接、本批发现项来源与应用业务键策略声明；端口与服务的依赖同口径。 */
export interface LedgerWiringDeps {
  db: PgConnection;
  findingsOf(runId: string): RunFinding[];
  businessKeyPolicyOf(appId: string): Record<string, readonly string[]>;
}

/** 接线结果：业务键解析入口与台账读写入口。 */
export interface LedgerWiring {
  parseBusinessKeys(value: unknown): string[];
  recordRunBatch(input: RecordRunBatchInput): RecordRunBatchResult;
  closeNotObserved(input: CloseNotObservedInput): void;
  reevaluate(input: ReevaluateInput): void;
  closeIssue(input: CloseIssueInput): void;
  issue(appId: string, issueId: string): IssueRecord | undefined;
  observations(appId: string, issueId: string): readonly IssueObservation[];
}

/** 创建接线：load/save 直接落在传入的库连接上，服务只构造一次。 */
export function createLedgerWiring(deps: LedgerWiringDeps): LedgerWiring {
  const db = deps.db;
  const service: IssueLedgerService = createIssueLedgerService({
    load: (appId) => issueLedgerGet(db, appId),
    save: (appId, ledger, expectedRevision, now) => issueLedgerSave(db, appId, ledger, expectedRevision, now),
    findingsOf: deps.findingsOf,
    businessKeyPolicyOf: deps.businessKeyPolicyOf,
  });
  return {
    parseBusinessKeys: (value) => parseIssueBusinessKeys(value),
    recordRunBatch: (input) => service.recordRunBatch(input),
    // 三个写口返回整份台账，接线面只报完成；台账内容仍从 issue/observations 读。
    closeNotObserved: (input) => {
      service.closeNotObserved(input);
    },
    reevaluate: (input) => {
      service.reevaluate(input);
    },
    closeIssue: (input) => {
      service.closeIssue(input);
    },
    issue: (appId, issueId) => service.issue(appId, issueId),
    observations: (appId, issueId) => service.observations(appId, issueId),
  };
}
