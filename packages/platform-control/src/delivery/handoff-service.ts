/** 外部系统交接台账服务（DLV-08）：在交接内核之上做五阶段顺序留痕与落库。
 *  生成、发送、接收、对方处理、回流核验五阶段顺序推进；RETURN_VERIFIED 只能经回流核验得到，
 *  未写入的不被显示为已写入。存储经 deps 注入，便于换实现与测试。 */
import {
  ExternalHandoffError,
  HANDOFF_STAGES,
  createHandoff,
  recordHandoffStage,
  redactThresholdRewrites,
  verifyReturn,
  type HandoffRecord,
  type HandoffStage,
  type ReturnVerdict,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import { scanAndQuarantine } from '../autonomy/injection-scan-wiring.js';
import { invalidateStaleReview, isSourceRevisionAhead, isSourceRevisionStale, validateHandoffSchema } from './handoff-validation.js';
import type { HandoffRow } from './handoff-store.js';

/** 外部交接台账接收侧的信封版本（FAL-06）：只有声明了 schemaVersion 的接收证据才进入校验，
 *  未声明时保持既有行为不变（历史台账没有该字段）。 */
export const EXTERNAL_HANDOFF_ENVELOPE_VERSION = 1;

/** 服务依赖：台账行读写与时间源，由调用方注入（生产用 handoff-store + 系统时钟）。
 *  upsert 的 expectedRevision 与读取到的 row.revision 对齐：null 表示新建，数字表示更新，
 *  版本不符由存储层拒绝（HANDOFF_REVISION_STALE）。 */
export interface HandoffServiceDeps {
  upsert(row: HandoffRow, expectedRevision?: number | null): void;
  get(handoffId: string): HandoffRow | undefined;
  forWork(workId: string): HandoffRow[];
  now(): string;
}

/** 创建交接所需的必填项：交接 id、Work、对方系统、工件摘要与生成阶段证据。 */
export interface HandoffInit {
  handoffId: string;
  workId: string;
  counterpart: string;
  artifactDigest: string;
  at: string;
  evidenceRef: string;
}

/** 单阶段证据：发生时间、证据引用与可选备注。 */
export interface HandoffStageEvidence {
  at: string;
  evidenceRef: string;
  note?: string;
  /** FAL-06：接收证据声明的交接件 schema 版本；声明即校验，未声明保持既有行为。 */
  schemaVersion?: unknown;
  /** FAL-06：交接件签发所针对的来源修订；与 currentRevision 同时给出时校验是否过期。 */
  sourceRevision?: unknown;
  /** FAL-06：当前来源修订；与 sourceRevision 同时给出时过期即拒收。 */
  currentRevision?: unknown;
  /** FAL-06：复核结论所绑定的修订；与 sourceRevision 同时给出时漂移即作废重跑。 */
  reviewRevision?: unknown;
  /** R03：调用方声明的整合岗授权；缺省按未授权处理，阈值改写摘要不可见。 */
  authorized?: boolean;
}

/** 回流核验结论：verdict 为内核判定，record 为当前（通过时已推进的）记录。 */
export interface HandoffVerification {
  verdict: ReturnVerdict;
  record: HandoffRecord;
}

/** 回流核验入参：回流摘要与调用方给出的证据引用（记入 RETURN_VERIFIED 阶段，不合成）。 */
export interface HandoffVerifyInput {
  artifactDigest: string;
  evidenceRef: string;
  /** FAL-06：回流证据声明的信封字段；透传给阶段留痕做接收侧校验。 */
  schemaVersion?: unknown;
  sourceRevision?: unknown;
  currentRevision?: unknown;
  reviewRevision?: unknown;
}

/** 创建结果：record 是落库或被复用的记录，reused 为 true 表示命中同 Work 同对方同摘要的未完成交接，
 *  本次没有新建。 */
export interface HandoffCreateResult {
  record: HandoffRecord;
  reused: boolean;
}

/** 交接台账服务：创建、推进阶段、回流核验与按 Work 列表。 */
export interface HandoffService {
  create(init: HandoffInit): HandoffCreateResult;
  /** onThresholdBlocked：阶段备注的阈值改写被屏蔽时回调一次，入参为屏蔽区间数，供调用方记审计。 */
  recordStage(
    handoffId: string,
    stage: HandoffStage,
    evidence: HandoffStageEvidence,
    onThresholdBlocked?: (hitCount: number) => void,
  ): HandoffRecord;
  verifyReturn(handoffId: string, input: HandoffVerifyInput): HandoffVerification;
  listForWork(workId: string): HandoffRecord[];
}

/** 内核错误转控制面错误：阶段与入参错误改控制面错误码，其余码原样透传。 */
function asPlatformError(error: unknown): never {
  if (error instanceof ExternalHandoffError) {
    if (error.code === 'EXTERNAL_HANDOFF_INPUT_INVALID') throw new PlatformError('HANDOFF_INPUT_INVALID', error.message);
    if (error.code === 'EXTERNAL_HANDOFF_STAGE_OUT_OF_ORDER') {
      throw new PlatformError('HANDOFF_STAGE_OUT_OF_ORDER', error.message);
    }
    if (error.code === 'EXTERNAL_HANDOFF_STAGE_EVIDENCE_MISMATCH') {
      throw new PlatformError('HANDOFF_STAGE_EVIDENCE_MISMATCH', error.message);
    }
    throw new PlatformError(error.code, error.message);
  }
  throw error;
}

/** 调内核并把内核错误统一转成控制面错误。 */
const invoke = <T>(call: () => T): T => {
  try {
    return call();
  } catch (error) {
    return asPlatformError(error);
  }
};

/** 当前最高阶段：stages 里最靠后的已留痕阶段，GENERATED 必有。 */
const currentStage = (record: HandoffRecord): HandoffStage => {
  let highest: HandoffStage = 'GENERATED';
  for (const stage of HANDOFF_STAGES) {
    if (record.stages[stage] !== undefined) highest = stage;
  }
  return highest;
};

/** 由内核记录拼一行台账：record 存整条记录的 JSON，stage 冗余当前最高阶段，revision 由调用方
 *  按读到的版本给（新建为 0）。 */
const toRow = (record: HandoffRecord, revision: number, createdAt: string, updatedAt: string): HandoffRow => ({
  handoffId: record.handoffId,
  workId: record.workId,
  counterpart: record.counterpart,
  artifactDigest: record.artifactDigest,
  stage: currentStage(record),
  record: JSON.stringify(record),
  revision,
  createdAt,
  updatedAt,
});

/** 台账行还原为内核记录；record 列存的是整条记录 JSON。 */
const fromRow = (row: HandoffRow): HandoffRecord => JSON.parse(row.record) as HandoffRecord;

/** 两次创建是否同一份交接：对方系统、工件摘要与 GENERATED 阶段的时刻、证据引用逐项相等。
 *  Work 归属不参与比对——同一 handoffId 被挂到另一个 Work 属于不同的交接事实。 */
const sameHandoffInit = (record: HandoffRecord, init: HandoffInit): boolean => {
  const generated = record.stages.GENERATED;
  return generated !== undefined
    && record.counterpart === init.counterpart
    && record.artifactDigest === init.artifactDigest
    && generated.at === init.at
    && generated.evidenceRef === init.evidenceRef;
};

/** 同一份未完成交接：同 Work、同对方系统、同工件摘要，且还没到 RETURN_VERIFIED。 */
const isSamePendingHandoff = (record: HandoffRecord, init: HandoffInit): boolean =>
  record.workId === init.workId
  && record.counterpart === init.counterpart
  && record.artifactDigest === init.artifactDigest
  && record.stages.RETURN_VERIFIED === undefined;

/** FAL-06：接收侧信封校验——只校验调用方显式声明的字段；未声明保持既有行为。
 *  schema 版本不符或来源修订过期即拒收；复核结论对应修订漂移即作废并抛 REVIEW_CONCLUSION_STALE，
 *  由接收方重跑复核（不把旧结论套到新修订上）。 */
const assertInboundEnvelope = (evidence: HandoffStageEvidence): void => {
  if (evidence.schemaVersion !== undefined) {
    validateHandoffSchema(
      { schemaVersion: evidence.schemaVersion, sourceRevision: evidence.sourceRevision },
      EXTERNAL_HANDOFF_ENVELOPE_VERSION,
    );
  }
  if (evidence.sourceRevision !== undefined && evidence.currentRevision !== undefined) {
    const envelopeView = { schemaVersion: EXTERNAL_HANDOFF_ENVELOPE_VERSION, sourceRevision: evidence.sourceRevision };
    const currentRevision = Number(evidence.currentRevision);
    // DEV-01/FAL-06：修订错配两个方向都拒收——落后 STALE、超前 AHEAD（与 platform-runtime
    // accept.ts 的拒收码同口径），不再只拦落后方向放行「未来修订」。
    if (isSourceRevisionStale(envelopeView, currentRevision)) {
      throw new PlatformError(
        'HANDOFF_SOURCE_REVISION_STALE',
        `sourceRevision ${String(evidence.sourceRevision)} < currentRevision ${String(evidence.currentRevision)}`,
      );
    }
    if (isSourceRevisionAhead(envelopeView, currentRevision)) {
      throw new PlatformError(
        'HANDOFF_SOURCE_REVISION_AHEAD',
        `sourceRevision ${String(evidence.sourceRevision)} > currentRevision ${String(evidence.currentRevision)}`,
      );
    }
  }
  if (evidence.reviewRevision !== undefined && evidence.sourceRevision !== undefined) {
    const validity = invalidateStaleReview(
      { sourceRevision: evidence.reviewRevision },
      Number(evidence.sourceRevision),
    );
    if (!validity.valid) {
      throw new PlatformError(validity.reason, '复核结论对应修订已过期，必须重跑复核');
    }
  }
};

/** 创建交接台账服务：所有写操作经 deps 落库，读操作从 deps 取当前记录。
 *  写操作带上读到的版本号，版本已被他人推进时由存储层抛 HANDOFF_REVISION_STALE。 */
export function createHandoffService(deps: HandoffServiceDeps): HandoffService {
  const loadRow = (handoffId: string): HandoffRow => {
    const row = deps.get(handoffId);
    if (row === undefined) throw new PlatformError('HANDOFF_NOT_FOUND', handoffId);
    return row;
  };

  return {
    create(init) {
      // FAL-04：交接件的证据指针只作数据不作指令；命中注入形态即拒收，错误只带规则名不带原文。
      // 非字符串或纯空白交由既有入参校验拒绝，此处不碰（扫描只接受字符串）。
      if (typeof init.evidenceRef === 'string' && init.evidenceRef.trim()) {
        const guard = scanAndQuarantine('handoff', init.evidenceRef);
        if (!guard.clean) throw new PlatformError('HANDOFF_INPUT_INVALID', guard.hitRules.join(','));
      }
      // 先校验入参再看台账，缺字段时给入参错误而不是「已存在」。
      const record = invoke(() => createHandoff(init));
      // 重复创建按内容判定：完全相同则幂等返回原记录，不同则拒绝，绝不用新建的行覆盖历史阶段。
      const existing = deps.get(init.handoffId);
      if (existing !== undefined) {
        const stored = fromRow(existing);
        if (sameHandoffInit(stored, init)) return { record: stored, reused: true };
        throw new PlatformError('HANDOFF_ALREADY_EXISTS', init.handoffId);
      }
      // 换 id 重试同一个创建请求：同 Work 同对方同摘要已有未完成交接就复用它，不再新建第二条。
      const pending = deps.forWork(init.workId).map(fromRow).find((item) => isSamePendingHandoff(item, init));
      if (pending !== undefined) return { record: pending, reused: true };
      // 台账的创建时刻取 GENERATED 阶段的业务时刻，补录历史交接时按 created_at 排序才有意义。
      const generatedAt = record.stages.GENERATED?.at ?? deps.now();
      const at = deps.now();
      deps.upsert(toRow(record, 0, generatedAt, at), null);
      return { record, reused: false };
    },

    recordStage(handoffId, stage, evidence, onThresholdBlocked) {
      if (stage === 'RETURN_VERIFIED') {
        throw new PlatformError('HANDOFF_STAGE_OUT_OF_ORDER', 'RETURN_VERIFIED 只能经回流核验得到');
      }
      const row = loadRow(handoffId);
      const record = fromRow(row);
      // FAL-06：接收/复核读取先过信封校验；声明字段不符即拒收，未声明保持既有行为。
      assertInboundEnvelope(evidence);
      // FAL-04：阶段证据的 evidenceRef 命中即拒收；note 是自由文本，隔离后放行（不丢信息但已失效为数据）。
      // 非字符串或纯空白交由既有入参校验拒绝，此处不碰（扫描只接受字符串）。
      if (typeof evidence.evidenceRef === 'string' && evidence.evidenceRef.trim()) {
        const refGuard = scanAndQuarantine('handoff', evidence.evidenceRef);
        if (!refGuard.clean) throw new PlatformError('HANDOFF_INPUT_INVALID', refGuard.hitRules.join(','));
      }
      const safeEvidence = evidence.note === undefined
        ? evidence
        : {
            ...evidence,
            // R03：阶段备注是交接摘要的自由文本，隔离注入后仍要按整合岗授权屏蔽阈值改写。
            note: redactThresholdRewrites(
              scanAndQuarantine('handoff', evidence.note).quarantinedText,
              {
                authorized: evidence.authorized === true,
                ...(onThresholdBlocked === undefined ? {} : { onBlocked: onThresholdBlocked }),
              },
            ),
          };
      const next = invoke(() => recordHandoffStage(record, stage, safeEvidence));
      if (next !== record) deps.upsert(toRow(next, row.revision + 1, row.createdAt, deps.now()), row.revision);
      return next;
    },

    verifyReturn(handoffId, input) {
      const row = loadRow(handoffId);
      const record = fromRow(row);
      const verdict = verifyReturn(record, { artifactDigest: input.artifactDigest });
      if (!verdict.ok && verdict.code === 'EXTERNAL_HANDOFF_RETURN_DIGEST_MISMATCH') {
        return { verdict, record };
      }
      if (verdict.ok) return { verdict, record };
      // 摘要一致但尚未落 RETURN_VERIFIED：以调用方给的证据引用推进，再以推进后的记录复核。
      // 阶段顺序（须先有 COUNTERPARTY_PROCESSED）由内核的 recordHandoffStage 判定，这里不重复判断。
      // FAL-04：回流证据引用同样只作数据；命中注入形态即拒收，错误只带规则名不带原文。
      // 非字符串或纯空白交由既有入参校验拒绝，此处不碰（扫描只接受字符串）。
      if (typeof input.evidenceRef === 'string' && input.evidenceRef.trim()) {
        const refGuard = scanAndQuarantine('handoff', input.evidenceRef);
        if (!refGuard.clean) throw new PlatformError('HANDOFF_INPUT_INVALID', refGuard.hitRules.join(','));
      }
      // FAL-06：回流证据声明了信封字段时先校验（schema/来源修订/复核修订），不符即拒收。
      const at = deps.now();
      assertInboundEnvelope({
        at,
        evidenceRef: input.evidenceRef,
        ...(input.schemaVersion !== undefined ? { schemaVersion: input.schemaVersion } : {}),
        ...(input.sourceRevision !== undefined ? { sourceRevision: input.sourceRevision } : {}),
        ...(input.currentRevision !== undefined ? { currentRevision: input.currentRevision } : {}),
        ...(input.reviewRevision !== undefined ? { reviewRevision: input.reviewRevision } : {}),
      });
      const advanced = invoke(() => recordHandoffStage(record, 'RETURN_VERIFIED', {
        at,
        evidenceRef: input.evidenceRef,
      }));
      deps.upsert(toRow(advanced, row.revision + 1, row.createdAt, deps.now()), row.revision);
      return { verdict: verifyReturn(advanced, { artifactDigest: input.artifactDigest }), record: advanced };
    },

    listForWork(workId) {
      return deps.forWork(workId).map(fromRow);
    },
  };
}
