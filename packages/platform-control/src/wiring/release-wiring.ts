/** 放行准入的接线层：把库连接、准入入口与签署失效两端装成工厂。admit 先用 release-admission
 *  的 releaseTierInputOf 拼输入、admitRelease 判定并生成回执，判定成功后才用 release-receipt-store
 *  落一条回执；basisState / invalidate 分别原样转给 signature-invalidation 的读口与写口。
 *  本模块只做装配与转调，不判定档位、不改独立性校验、不读系统时钟（decidedAt 与 at 由调用方给）、
 *  不自带事务，也不旁路任何鉴权。 */
import type { DatabaseSync } from 'node:sqlite';
import type { ReleaseTierConfig } from '../config-autonomy.js';
import type { Scenario } from '../scenarios/scenario-schema.js';
import {
  admitRelease,
  releaseTierInputOf,
  type ReleaseAdmission,
} from '../delivery/release-admission.js';
import {
  releaseReceiptGet,
  releaseReceiptInsert,
  releaseReceiptLatest,
  type ReleaseTierReceiptRecord,
} from '../release-receipt-store.js';
import {
  decisionBasisState,
  invalidateDecisionBasis,
  type DecisionBasisState,
  type DecisionInvalidationInput,
} from '../autonomy/signature-invalidation.js';

/** 工厂依赖：只取库连接；准入规则、回执写入与失效事实流都复用既有模块。 */
export interface ReleaseWiringDeps {
  db: DatabaseSync;
}

/** 回执落库需要的发布身份：receiptId 由调用方给定（重复由主键当场拒绝）。 */
export interface ReleaseReceiptTarget {
  receiptId: string;
  appId: string;
  appVersion: string;
  releaseDigest: string;
}

/** 一次准入请求：配置与场景声明拼输入，trackRecordMet 缺省 false；meta 给判定人时间。 */
export interface ReleaseAdmitRequest {
  config: ReleaseTierConfig;
  scenario: Pick<Scenario, 'coauthorStructure'>;
  trackRecordMet?: boolean;
  meta: { decidedAt: string; actor: string };
  target: ReleaseReceiptTarget;
}

/** 接线结果：admit 返回判定与回执（附落库的 receiptId），另带两个失效端口。 */
export interface ReleaseWiring {
  admit(request: ReleaseAdmitRequest): ReleaseAdmission & { receiptId: string };
  basisState(runId: string, action: string): DecisionBasisState;
  invalidate(input: DecisionInvalidationInput): number | null;
  receipt(receiptId: string): ReleaseTierReceiptRecord | undefined;
  latestReceipt(appId: string, appVersion: string, releaseDigest: string): ReleaseTierReceiptRecord | undefined;
}

/** 判定结果映射成回执行：档位与快照列取回执本体，document 存回执 JSON，模块不解释其内容。 */
const receiptRecordOf = (
  admission: ReleaseAdmission,
  target: ReleaseReceiptTarget,
): ReleaseTierReceiptRecord => ({
  receiptId: target.receiptId,
  appId: target.appId,
  appVersion: target.appVersion,
  releaseDigest: target.releaseDigest,
  tier: admission.receipt.tier,
  autoReleasable: admission.receipt.autoReleasable,
  environment: admission.receipt.environment,
  dataClass: admission.receipt.dataClass,
  independence: admission.receipt.independence,
  decidedAt: admission.receipt.decidedAt,
  actor: admission.receipt.actor,
  document: JSON.stringify(admission.receipt),
});

/** 创建接线：库连接只取一次，四个方法共用同一个连接。 */
export function createReleaseWiring(deps: ReleaseWiringDeps): ReleaseWiring {
  const db = deps.db;
  return {
    /** 拼输入 → 判定 → 成功才落回执；判定抛错时一行不写。 */
    admit(request) {
      const input = releaseTierInputOf({
        config: request.config,
        scenario: request.scenario,
        ...(request.trackRecordMet !== undefined ? { trackRecordMet: request.trackRecordMet } : {}),
      });
      const admission = admitRelease(input, request.meta);
      releaseReceiptInsert(db, receiptRecordOf(admission, request.target));
      return { ...admission, receiptId: request.target.receiptId };
    },
    basisState(runId, action) {
      return decisionBasisState(db, runId, action);
    },
    invalidate(input) {
      return invalidateDecisionBasis(db, input);
    },
    receipt(receiptId) {
      return releaseReceiptGet(db, receiptId);
    },
    latestReceipt(appId, appVersion, releaseDigest) {
      return releaseReceiptLatest(db, appId, appVersion, releaseDigest);
    },
  };
}
