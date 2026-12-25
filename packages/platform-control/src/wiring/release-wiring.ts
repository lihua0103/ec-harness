/** 放行准入的接线层：把库连接、准入入口与签署失效两端装成工厂。admit 先用 release-admission
 *  的 releaseTierInputOf 拼输入、admitRelease 判定并生成回执，判定成功后才用 release-receipt-store
 *  落一条回执；basisState / invalidate 分别原样转给 signature-invalidation 的读口与写口。
 *  本模块只做装配与转调，不判定档位、不改独立性校验、不读系统时钟（decidedAt 与 at 由调用方给）、
 *  不自带事务，也不旁路任何鉴权。调用方随请求给出兼容窗时，admit 在放行判定前先用它判窗；
 *  请求带发布清单时先复算两段摘要（REL-03，不符即拒）；目标显式 ACTIVE 且放行成功后自动置
 *  默认指针（REL-02），置指针失败只回报原因、不阻断放行。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { ReleaseTierConfig } from '../config-autonomy.js';
import type { Scenario } from '../scenarios/scenario-schema.js';
import { PlatformError } from '../registry.js';
import { compatWindowAllows, type CompatWindowRecord } from '../enterprise/release-compat-window.js';
import {
  admitRelease,
  releaseTierInputOf,
  type ModelReview,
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
import {
  applyDefaultPointer,
  promoteDefaultPointer,
  readDefaultPointer,
  type GateResult,
  type UpgradeGateEvidence,
} from '../release/default-pointer.js';
import type { SignoffTicket } from '../release/signoff-classification.js';
import { checkManifestDigests, MANIFEST_DIGEST_MISMATCH } from '../release/manifest-digest-check.js';

/** 工厂依赖：只取库连接；准入规则、回执写入与失效事实流都复用既有模块。 */
export interface ReleaseWiringDeps {
  db: PgConnection;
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
  /** 可选兼容窗：undefined 不判窗（既有调用不变）；null 表示已查无登记窗，按不允许放行拒绝。 */
  compatWindow?: CompatWindowRecord | null;
  /** 可选发布清单（REL-03）：给出时先复算两段摘要，不符即拒；undefined 不验清单。 */
  manifest?: unknown;
  /** 目标发布状态（REL-02）：只有显式 ACTIVE 才在放行成功后自动置默认指针；undefined 保持人工。 */
  releaseState?: 'ACTIVE' | 'REVOKED';
  /** QCP-05：可选模型审阅记录；给出时只随回执留存，缺省按既有门禁判定，不新增硬门。 */
  modelReview?: ModelReview;
  /** ENG-07：可选逐票签核声明（C-04：置指针前先分类校验，有问题即拒绝置指针）。 */
  signoffTickets?: readonly SignoffTicket[];
  /** ENG-08：可选升级门禁证据（C-04：置指针前先判定升级回归，未过即不改指针）。 */
  upgradeGate?: UpgradeGateEvidence;
}

/** 放行成功后自动置指针的结果（REL-02）：promoted=false 时 refusal 给未提升原因；writeError
 *  表示判定可置指针但落库失败——两种情况都不阻断放行，供告警记录。 */
export interface ReleasePointerPromotion {
  promoted: boolean;
  mode: 'A2' | 'A1';
  refusal?: string;
  writeError?: string;
}

/** 接线结果：admit 返回判定与回执（附落库的 receiptId），另带两个失效端口。 */
export interface ReleaseWiring {
  admit(request: ReleaseAdmitRequest): ReleaseAdmission & { receiptId: string; pointerPromotion?: ReleasePointerPromotion };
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

/** 兼容窗不允许时的可读拒绝：查无登记复用 GATES_MISSING，窗存在但未生效复用 GATES_FAILED，
 *  两者都是发布门禁既有拒绝码，不新造错误码；消息带 releaseId、状态、区间与判定时刻。 */
const compatWindowRefusalOf = (window: CompatWindowRecord | null, now: string): PlatformError =>
  window === null
    ? new PlatformError('RELEASE_POINTER_GATES_MISSING', `兼容窗未登记，禁止放行（now=${now}）`)
    : new PlatformError(
        'RELEASE_POINTER_GATES_FAILED',
        `兼容窗不允许放行：${window.releaseId} status=${window.status} 区间=[${window.opensAt},${window.closesAt}) now=${now}`,
      );

/** REL-02：ACTIVE 放行成功后按本次通过的门禁置默认指针。C-04：与批准发布侧同口径——只有
 *  档位判定为可自动放行（A2）才置指针，A1 档保持人工；调用方给出的逐票签核与升级门禁证据
 *  一并传入判定，有问题即拒绝置指针。门禁集取准入判定与（已给出且通过的）兼容窗；读指针或
 *  写库失败只回报 writeError，不抛出、不阻断放行。releaseId 用「应用@版本」。 */
const promoteAfterAdmission = (
  db: PgConnection,
  request: ReleaseAdmitRequest,
  admission: ReleaseAdmission,
): ReleasePointerPromotion => {
  if (admission.verdict.autoReleasable !== true) {
    return { promoted: false, mode: 'A1', refusal: 'RELEASE_ADMISSION_NOT_AUTO_RELEASABLE' };
  }
  const gateResults: GateResult[] = [{ gateId: 'release-admission', ok: true }];
  if (request.compatWindow !== undefined) gateResults.push({ gateId: 'release-compat-window', ok: true });
  try {
    const outcome = promoteDefaultPointer({
      gateResults,
      releaseId: `${request.target.appId}@${request.target.appVersion}`,
      currentPointer: readDefaultPointer(db, 'default')?.releaseId ?? null,
      promotedAt: request.meta.decidedAt,
      ...(request.signoffTickets !== undefined ? { signoffTickets: request.signoffTickets } : {}),
      ...(request.upgradeGate !== undefined ? { upgradeGate: request.upgradeGate } : {}),
    });
    if (!outcome.promoted) {
      return { promoted: false, mode: outcome.mode, ...(outcome.refusal !== undefined ? { refusal: outcome.refusal } : {}) };
    }
    applyDefaultPointer(db, outcome);
    return { promoted: true, mode: outcome.mode };
  } catch (error) {
    return { promoted: false, mode: 'A2', writeError: error instanceof Error ? error.message : String(error) };
  }
};

/** 创建接线：库连接只取一次，四个方法共用同一个连接。 */
export function createReleaseWiring(deps: ReleaseWiringDeps): ReleaseWiring {
  const db = deps.db;
  return {
    /** 清单摘要复算 → 兼容窗判定 → 拼输入 → 判定 → 成功才落回执 → ACTIVE 才置指针；任一步拒绝时
     *  回执与指针一行不写。 */
    admit(request) {
      if (request.manifest !== undefined) {
        const checked = checkManifestDigests({ manifest: request.manifest });
        if (!checked.ok) {
          throw new PlatformError(
            MANIFEST_DIGEST_MISMATCH,
            `发布清单 ${checked.segment ?? ''} 摘要复算不符，拒绝放行（${request.target.releaseDigest}）`,
          );
        }
      }
      if (request.compatWindow !== undefined && !compatWindowAllows(request.compatWindow, request.meta.decidedAt)) {
        throw compatWindowRefusalOf(request.compatWindow, request.meta.decidedAt);
      }
      const input = releaseTierInputOf({
        config: request.config,
        scenario: request.scenario,
        ...(request.trackRecordMet !== undefined ? { trackRecordMet: request.trackRecordMet } : {}),
        ...(request.modelReview !== undefined ? { modelReview: request.modelReview } : {}),
      });
      const admission = admitRelease(input, request.meta, request.modelReview);
      releaseReceiptInsert(db, receiptRecordOf(admission, request.target));
      if (request.releaseState !== 'ACTIVE') {
        return { ...admission, receiptId: request.target.receiptId };
      }
      return {
        ...admission,
        receiptId: request.target.receiptId,
        pointerPromotion: promoteAfterAdmission(db, request, admission),
      };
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
