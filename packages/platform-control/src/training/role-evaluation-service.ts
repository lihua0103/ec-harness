/** 角色 × 场景评测集的应用服务（TRN-01）：把 training/evaluation-set 的纯内核接上持久化。
 *  每个角色 × 场景一套集合，建/改都在 DRAFT 下进行，冻结后只能评测不能改条目；每次评测无论
 *  通过与否都落一条运行记录，升档门只看最近一次结论。持久化全部委托给注入的端口。 */
import { randomUUID } from 'node:crypto';
import {
  evaluatePromotion,
  validateEvaluationSet,
  type EvaluationCase,
  type EvaluationRun,
  type EvaluationSet,
  type PromotionVerdict,
} from './evaluation-set.js';
import type {
  RoleEvaluationEntries,
  RoleEvaluationRunRecord,
  RoleEvaluationSetRecord,
} from './role-evaluation-store.js';
import { PlatformError } from '../registry.js';
import { promotionEvidence, publicVerdict, recheckPromotion, type ScoreWitnessSource } from './promotion-evidence.js';
import { canonicalJson, evalPreregV1Enabled } from './preregistration.js';
import {
  gatePublicVerdict,
  gateVerdictFromJson,
  recheckStoredGateVerdict,
  roleEvaluationGateRuntime,
  storedVerdictOf,
  type RoleEvaluationGateInput,
  type RoleEvaluationGatePort,
} from './role-evaluation-gate.js';
import {
  parseStrictInstant,
  requireSealedPreregistration,
  type RoleEvaluationPreregistrationRecord,
} from './role-evaluation-preregistration.js';
import { recheckPersistedRunVerdict } from './role-evaluation-recheck.js';

/** 服务依赖：集合与运行记录的读写端口、训练/开发看过的用例清单、时钟。 */
export interface RoleEvaluationServiceDeps {
  get(setId: string): RoleEvaluationSetRecord | undefined;
  getByRoleScenario(roleId: string, scenarioId: string): RoleEvaluationSetRecord | undefined;
  list(filter: { roleId?: string; scenarioId?: string }): RoleEvaluationSetRecord[];
  insert(record: RoleEvaluationSetRecord): void;
  /** 带乐观并发的整体更新，返回新修订号；修订号不符由端口抛 ROLE_EVALUATION_REVISION_STALE。 */
  update(record: RoleEvaluationSetRecord, expectedRevision: number): number;
  /** 只把 state 标成 LOCKED（不动 revision 与条目）；修订号不符由端口抛 ROLE_EVALUATION_REVISION_STALE。 */
  markLocked(record: RoleEvaluationSetRecord, expectedRevision: number): void;
  runInsert(record: RoleEvaluationRunRecord): void;
  runListFor(setId: string): RoleEvaluationRunRecord[];
  /** 训练/开发看过的用例 ID 清单，用于拦截留出集泄漏；生产缺失即拒绝，非生产沿用空清单。 */
  scoreWitness?: ScoreWitnessSource;
  seenCaseIds?(roleId: string, scenarioId: string): readonly string[];
  /** EL-16 评测闸端口；EVAL_PREREG_V1 开启时必接（本依赖或组合根注册的运行时），缺失即拒绝。 */
  gate?: RoleEvaluationGatePort;
  /** EL-16 预登记留档读口；同上，评测判定只认服务端留档，不采信客户端补交对象。 */
  preregistrationGet?(preregistrationId: string): RoleEvaluationPreregistrationRecord | undefined;
  /** CR02：审计写入失败时的可观测回调（首错与审计异常一并给出；缺省打错误日志）。 */
  onAuditFailure?(original: unknown, auditError: unknown): void;
  now(): string;
}

/** 对外可见的评测集视图：不含评分母本明文，只给摘要与是否存在。 */
export interface PublicRoleEvaluationSet {
  setId: string;
  roleId: string;
  scenarioId: string;
  revision: number;
  state: 'DRAFT' | 'LOCKED';
  minPassRate: number;
  minSamples: number;
  masterDigest: string;
  cases: readonly {
    caseId: string;
    roleId: string;
    scenarioId: string;
    blindPairWith?: string;
    /** 该用例是否登记了评分母本引用；引用正文不外发。 */
    hasScoringMaster: boolean;
  }[];
  holdoutCaseIds: readonly string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRoleEvaluationSetInput {
  readonly roleId: string;
  readonly scenarioId: string;
  readonly cases: readonly EvaluationCase[];
  readonly holdoutCaseIds: readonly string[];
  readonly minPassRate: number;
  readonly minSamples: number;
  /** 创建方声明的评分母本内容摘要（64 位十六进制 sha256），原样落库；母本正文不进库。 */
  readonly masterDigest: string;
}

export interface EditRoleEvaluationSetInput {
  readonly cases: readonly EvaluationCase[];
  readonly holdoutCaseIds: readonly string[];
  readonly minPassRate?: number;
  readonly minSamples?: number;
  /** 换母本时给出的新内容摘要；省略即沿用当前摘要。 */
  readonly masterDigest?: string;
  readonly expectedRevision: number;
}

/** 升档门结论：allowed 为 true 才允许升档；verdict 是最近一次评测结论，无记录时缺省。 */
export type ServiceVerdict = PromotionVerdict | ReturnType<typeof recheckStoredGateVerdict>;

export interface PromotionGate {
  readonly allowed: boolean;
  readonly verdict?: ServiceVerdict;
}

/** 受信评测上下文（CR01）：租户取鉴权主体 orgId，项目取服务端留档且经主体项目授权；
 *  由路由以受信参数传入，不采信请求体自报。 */
export interface RoleEvaluationScope {
  readonly tenantId: string;
  readonly projectId: string;
}

export interface RoleEvaluationService {
  createSet(input: CreateRoleEvaluationSetInput, actor: string): PublicRoleEvaluationSet;
  editSet(setId: string, input: EditRoleEvaluationSetInput, actor: string): PublicRoleEvaluationSet;
  lockSet(setId: string, expectedRevision: number, actor: string): PublicRoleEvaluationSet;
  evaluate(
    setId: string,
    runs: readonly EvaluationRun[],
    actor: string,
    gateInput?: RoleEvaluationGateInput,
    scope?: RoleEvaluationScope,
  ): ServiceVerdict;
  latestVerdict(roleId: string, scenarioId: string): ServiceVerdict | undefined;
  promotionGate(roleId: string, scenarioId: string): PromotionGate;
  /** S8：按受信 set 与 run 做统一权威复验（set.runs 公开判词唯一入口；缺依赖/损坏/旧坏记录最小拒绝）。 */
  recheckRunVerdict(setId: string, run: RoleEvaluationRunRecord): ServiceVerdict;
  publicSetOf(record: RoleEvaluationSetRecord): PublicRoleEvaluationSet;
}

/** 入参形状不合法时抛的带前缀错误码。 */
function invalid(detail: string): PlatformError {
  return new PlatformError('ROLE_EVALUATION_INPUT_INVALID', detail);
}

/** 取一个非空字符串入参；缺失或空白抛 ROLE_EVALUATION_INPUT_INVALID。 */
function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${field} 必须是非空字符串`);
  return value;
}

/** 取一个评分母本内容摘要入参：必须是 64 位十六进制 sha256，否则抛 ROLE_EVALUATION_INPUT_INVALID。
 *  摘要由创建方按母本正文自行算出，服务层只校验形状并原样落库。 */
function requireDigest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) {
    throw invalid(`${field} 必须是 64 位十六进制 sha256`);
  }
  return value;
}

/** 取一个 [0,1] 区间的有限数入参；越界抛 ROLE_EVALUATION_INPUT_INVALID。 */
function requireRate(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw invalid(`${field} 必须是 0 到 1 之间的数`);
  }
  return value;
}

/** 取一个正整数入参；越界抛 ROLE_EVALUATION_INPUT_INVALID。 */
function requireCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${field} 必须是正整数`);
  }
  return value;
}

/** 把用例清单与留出集整理成内核可校验的集合；状态与版本由调用点给。 */
function toEvaluationSet(
  record: Pick<RoleEvaluationSetRecord, 'setId' | 'roleId' | 'scenarioId' | 'revision' | 'state'>,
  entries: RoleEvaluationEntries,
): EvaluationSet {
  return {
    setId: record.setId,
    roleId: record.roleId,
    scenarioId: record.scenarioId,
    version: record.revision,
    cases: entries.cases,
    holdoutCaseIds: entries.holdoutCaseIds,
    status: record.state,
  };
}

/** 过内核校验；不合法时把内核失败码原样抛成 PlatformError，不另行包装。 */
function assertEntriesValid(
  set: EvaluationSet,
  seenCaseIds: readonly string[],
): void {
  const verdict = validateEvaluationSet(set, { seenCaseIds });
  if (verdict.ok) return;
  throw new PlatformError(verdict.code, `评测集 ${set.setId} 条目不合法：${verdict.code}`);
}

/** 评分母本引用是否存在：入参可能来自 JSON 而缺该字段，故先判类型再判空白。 */
function hasScoringMasterRef(evaluationCase: EvaluationCase): boolean {
  const ref: unknown = evaluationCase.scoringKeyRef;
  return typeof ref === 'string' && ref.trim() !== '';
}

const SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

/** CR02：审计写入失败时保留首错——首错原样上抛，审计异常挂到首错属性并通过回调/日志可观测，
 *  绝不因审计落库失败把原始拒绝原因覆盖掉。 */
function reportAuditFailure(
  original: unknown,
  auditError: unknown,
  hook?: (original: unknown, auditError: unknown) => void,
): void {
  try {
    if (original !== null && (typeof original === 'object' || typeof original === 'function')
        && !Object.prototype.hasOwnProperty.call(original, 'auditError')) {
      Object.defineProperty(original, 'auditError', {
        value: auditError,
        enumerable: false,
        configurable: true,
      });
    }
  } catch {
    // 不可扩展/冻结的首错无法附加属性时忽略，仍有下方回调或日志可观测。
  }
  try {
    if (hook !== undefined) {
      hook(original, auditError);
      return;
    }
    console.error(
      '[control] role-evaluation audit write failed:',
      auditError instanceof Error ? auditError.message.split('\n')[0] : String(auditError),
    );
  } catch {
    console.error('[control] role-evaluation audit failure hook threw');
  }
}

/** 构造评测集服务；写路径都带 expectedRevision，冲突由端口抛 ROLE_EVALUATION_REVISION_STALE。
 *  三个写方法一律返回对外公开视图（不含评分母本引用），内部记录不外发。 */
export function createRoleEvaluationService(deps: RoleEvaluationServiceDeps): RoleEvaluationService {
  // EL-16 运行时：依赖未显式给闸/预登记读口时，取组合根（bootstrap/api-cli）注册的运行时；
  // 两处都没有则开关一开即 ROLE_EVALUATION_GATE_UNAVAILABLE，不静默退回旧口径。
  const runtime = roleEvaluationGateRuntime();
  const gatePort = deps.gate ?? runtime?.gate;
  const preregGet = deps.preregistrationGet ?? runtime?.preregistrationGet;
  /** 取一套已存在的集合；缺失抛 ROLE_EVALUATION_SET_NOT_FOUND。 */
  const mustGet = (setId: string): RoleEvaluationSetRecord => {
    const record = deps.get(setId);
    if (record === undefined) {
      throw new PlatformError('ROLE_EVALUATION_SET_NOT_FOUND', `评测集 ${setId} 不存在`);
    }
    return record;
  };

  /** 清单来自可信宿主，每次重新读取。只有未接入才沿用旧逻辑；查询失败不得当作零暴露。 */
  const seenOf = (record: RoleEvaluationSetRecord): readonly string[] => {
    if (deps.seenCaseIds === undefined) {
      if (process.env.NODE_ENV === 'production') throw new PlatformError('ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE');
      return [];
    }
    try {
      const source: unknown = deps.seenCaseIds(record.roleId, record.scenarioId);
      // JS 宿主误接异步源时，拒绝本次判定，并消费可能的异步拒绝以免进程退出。
      if (source instanceof Promise) void source.catch(() => undefined);
      if (Array.isArray(source)) {
        const ids = Array.from(source);
        if (ids.every(id => typeof id === 'string' && id.length > 0 && id.trim() === id && !id.includes('\0'))) {
          return ids;
        }
      }
    } catch {
      // 外部来源的错误细节不写入评测记录或 HTTP 响应。
    }
    throw new PlatformError('ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE');
  };

  /** 最近一次评测结论：只认当前修订且当前 state 为 LOCKED；当前修订是 DRAFT、无集合或无记录
   *  时返回 undefined。旧修订的运行记录靠 set_revision 留在库里，不参与当前判定。 */
  const latestVerdictOf = (roleId: string, scenarioId: string): ServiceVerdict | undefined => {
    const record = deps.getByRoleScenario(
      requireText(roleId, 'roleId'),
      requireText(scenarioId, 'scenarioId'),
    );
    if (record === undefined || record.state !== 'LOCKED') return undefined;
    // 冻结后发现留出污染或旧集合结构无效，历史通过记录不得继续放行。
    const current = toEvaluationSet(record, record.entries);
    const seenCaseIds = seenOf(record);
    const validation = validateEvaluationSet(current, { seenCaseIds });
    if (!validation.ok) return validation;
    const runs = deps.runListFor(record.setId).filter((run) => run.setRevision === record.revision);
    const latest = runs[runs.length - 1];
    if (!latest) return undefined;
    // S8：持久读取统一权威复验——损坏闸回执或开关开旧口径一律最小拒绝；关态仅合法旧记录可回退；
    // 合法闸回执须回查 sealed 预登记/受信 attempt/现行安全闸并按运行期逻辑复算，结构校验仅必要非充分。
    return recheckPersistedRunVerdict({
      set: record,
      run: latest,
      gate: gatePort,
      preregistrationGet: preregGet,
      legacy: () => (process.env.NODE_ENV === 'production'
        ? recheckPromotion(record, current, latest, seenCaseIds, deps.scoreWitness)
        : publicVerdict(latest.verdict)),
    });
  };

  /** 写一条运行记录。生产通过记录带逐臂复算证据，失败结论的通过率和样本数留空。 */
  const recordRun = (
    record: RoleEvaluationSetRecord,
    verdict: PromotionVerdict,
    runs: readonly EvaluationRun[],
    actor: string,
    now: string,
  ): PromotionVerdict => {
    const identity = { runId: randomUUID(), actor, createdAt: now };
    const requireProof = process.env.NODE_ENV === 'production' && verdict.ok;
    const evidence = requireProof ? promotionEvidence(record, identity, runs, deps.scoreWitness) : undefined;
    const checked: PromotionVerdict = requireProof && !evidence
      ? { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' } : verdict;
    deps.runInsert({
      ...identity,
      setId: record.setId,
      setRevision: record.revision,
      roleId: record.roleId,
      scenarioId: record.scenarioId,
      samples: checked.ok ? checked.samples : null,
      passRate: checked.ok ? checked.passRate : null,
      verdict: JSON.stringify(evidence ? { ...checked, evidence } : checked),
    });
    return checked;
  };

  /** EL-16：写一条评测闸运行记录。完整评测闸结论经 storedVerdictOf 落进 verdict JSON；
   *  生产放行同样要求逐臂复算证据，缺失按 EVALUATION_EVIDENCE_REQUIRED 拒绝（fail-closed）。 */
  const recordGateRun = (
    record: RoleEvaluationSetRecord,
    verdict: ReturnType<RoleEvaluationGatePort['run']>,
    runs: readonly EvaluationRun[],
    actor: string,
    now: string,
  ): ServiceVerdict => {
    const identity = { runId: randomUUID(), actor, createdAt: now };
    const requireProof = process.env.NODE_ENV === 'production' && verdict.ok;
    const evidence = requireProof ? promotionEvidence(record, identity, runs, deps.scoreWitness) : undefined;
    const checked = requireProof && !evidence
      ? { ...verdict, ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' as const }
      : verdict;
    deps.runInsert({
      ...identity,
      setId: record.setId,
      setRevision: record.revision,
      roleId: record.roleId,
      scenarioId: record.scenarioId,
      samples: checked.ok ? checked.samples : null,
      passRate: checked.ok ? checked.passRate : null,
      verdict: JSON.stringify(storedVerdictOf(checked, evidence)),
    });
    // S7b：成功回执走公开复验口径（工程口径 + 经复验 clinicalStatus）；失败仍最小口径，不代签。
    if (!checked.ok) return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
    return gatePublicVerdict(storedVerdictOf(checked as ReturnType<RoleEvaluationGatePort['run']>, evidence));
  };

  /** 对外视图的唯一产出点：剥掉 scoringKeyRef，只留摘要与存在性。写方法也走这里。 */
  const publicOf = (record: RoleEvaluationSetRecord): PublicRoleEvaluationSet => ({
    setId: record.setId,
    roleId: record.roleId,
    scenarioId: record.scenarioId,
    revision: record.revision,
    state: record.state,
    minPassRate: record.minPassRate,
    minSamples: record.minSamples,
    masterDigest: record.masterDigest,
    cases: record.entries.cases.map((evaluationCase) => ({
      caseId: evaluationCase.caseId,
      roleId: evaluationCase.roleId,
      scenarioId: evaluationCase.scenarioId,
      ...(evaluationCase.blindPairWith === undefined
        ? {}
        : { blindPairWith: evaluationCase.blindPairWith }),
      hasScoringMaster: hasScoringMasterRef(evaluationCase),
    })),
    holdoutCaseIds: [...record.entries.holdoutCaseIds],
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  return {
    recheckRunVerdict(setId, run) {
      const record = deps.get(setId);
      if (record === undefined) return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
      return recheckPersistedRunVerdict({
        set: record,
        run,
        gate: gatePort,
        preregistrationGet: preregGet,
        legacy: () => {
          if (process.env.NODE_ENV !== 'production') return publicVerdict(run.verdict);
          const current = toEvaluationSet(record, record.entries);
          const seenCaseIds = seenOf(record);
          const validation = validateEvaluationSet(current, { seenCaseIds });
          return validation.ok
            ? recheckPromotion(record, current, run, seenCaseIds, deps.scoreWitness)
            : validation;
        },
      });
    },

    createSet(input, actor) {
      const roleId = requireText(input.roleId, 'roleId');
      const scenarioId = requireText(input.scenarioId, 'scenarioId');
      const by = requireText(actor, 'actor');
      const minPassRate = requireRate(input.minPassRate, 'minPassRate');
      const minSamples = requireCount(input.minSamples, 'minSamples');
      const masterDigest = requireDigest(input.masterDigest, 'masterDigest');
      if (!Array.isArray(input.cases)) throw invalid('cases 必须是数组');
      if (!Array.isArray(input.holdoutCaseIds)) throw invalid('holdoutCaseIds 必须是数组');
      const existing = deps.getByRoleScenario(roleId, scenarioId);
      if (existing !== undefined) {
        throw new PlatformError(
          'ROLE_EVALUATION_SET_EXISTS',
          `角色 ${roleId} 场景 ${scenarioId} 已有评测集 ${existing.setId}`,
        );
      }
      const now = deps.now();
      const entries: RoleEvaluationEntries = {
        cases: [...input.cases],
        holdoutCaseIds: [...input.holdoutCaseIds],
      };
      const draft: RoleEvaluationSetRecord = {
        setId: randomUUID(),
        roleId,
        scenarioId,
        revision: 1,
        state: 'DRAFT',
        lockedAt: null,
        entries,
        masterDigest,
        minPassRate,
        minSamples,
        createdBy: by,
        createdAt: now,
        updatedAt: now,
      };
      assertEntriesValid(toEvaluationSet(draft, entries), seenOf(draft));
      try {
        deps.insert(draft);
      } catch (error) {
        // 预检查与插入之间可能有别的进程抢先插入：唯一约束当场拒绝时按「已存在」报，不把
        // 无码的 SQLite 错误漏给调用方。
        const message = error instanceof Error ? error.message : '';
        if (!message.includes('UNIQUE')) throw error;
        throw new PlatformError(
          'ROLE_EVALUATION_SET_EXISTS',
          `角色 ${roleId} 场景 ${scenarioId} 已有评测集（唯一约束拒绝插入）`,
        );
      }
      return publicOf(draft);
    },

    editSet(setId, input, actor) {
      requireText(actor, 'actor');
      const record = mustGet(setId);
      if (!Array.isArray(input.cases)) throw invalid('cases 必须是数组');
      if (!Array.isArray(input.holdoutCaseIds)) throw invalid('holdoutCaseIds 必须是数组');
      const expectedRevision = requireCount(input.expectedRevision, 'expectedRevision');
      if (record.revision !== expectedRevision) {
        throw new PlatformError(
          'ROLE_EVALUATION_REVISION_STALE',
          `评测集 ${setId} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(record.revision)}`,
        );
      }
      const entries: RoleEvaluationEntries = {
        cases: [...input.cases],
        holdoutCaseIds: [...input.holdoutCaseIds],
      };
      const minPassRate = input.minPassRate === undefined
        ? record.minPassRate
        : requireRate(input.minPassRate, 'minPassRate');
      const minSamples = input.minSamples === undefined
        ? record.minSamples
        : requireCount(input.minSamples, 'minSamples');
      const masterDigest = input.masterDigest === undefined
        ? record.masterDigest
        : requireDigest(input.masterDigest, 'masterDigest');
      // 已冻结的集合不删档重建：在同一行上开新修订，修订号加一、回到 DRAFT、清空冻结时刻；
      // 旧修订的评测记录靠 role_evaluation_runs.set_revision 留在库里，不删不改。
      const next: RoleEvaluationSetRecord = {
        ...record,
        state: 'DRAFT',
        lockedAt: null,
        entries,
        masterDigest,
        minPassRate,
        minSamples,
        updatedAt: deps.now(),
      };
      assertEntriesValid(toEvaluationSet(next, entries), seenOf(record));
      next.revision = deps.update(next, expectedRevision);
      return publicOf(next);
    },

    lockSet(setId, expectedRevision, actor) {
      requireText(actor, 'actor');
      const record = mustGet(setId);
      // 已冻结的集合再冻结是幂等的：原样返回，不抬修订号、不改时间戳，也不校验 expectedRevision。
      if (record.state === 'LOCKED') {
        if (process.env.NODE_ENV === 'production' || deps.seenCaseIds !== undefined) {
          assertEntriesValid(toEvaluationSet(record, record.entries), seenOf(record));
        }
        return publicOf(record);
      }
      const expected = requireCount(expectedRevision, 'expectedRevision');
      if (record.revision !== expected) {
        throw new PlatformError(
          'ROLE_EVALUATION_REVISION_STALE',
          `评测集 ${setId} 修订号不符：期望 ${String(expected)}，实际 ${String(record.revision)}`,
        );
      }
      assertEntriesValid(toEvaluationSet(record, record.entries), seenOf(record));
      const now = deps.now();
      const locked: RoleEvaluationSetRecord = {
        ...record,
        state: 'LOCKED',
        lockedAt: now,
        updatedAt: now,
      };
      deps.markLocked(locked, expected);
      return publicOf(locked);
    },

    evaluate(setId, runs, actor, gateInput, scope) {
      const by = requireText(actor, 'actor');
      const record = mustGet(setId);
      if (record.state !== 'LOCKED') {
        throw new PlatformError(
          'EVALUATION_SET_NOT_LOCKED',
          `评测集 ${setId} 未冻结，不能用于升档判定`,
        );
      }
      if (!Array.isArray(runs)) throw invalid('runs 必须是数组');
      // EL-16：开关开启时评测闸是唯一口径——预登记留档对账、臂快照、污染整簇阻断、主/副表与
      // 工程/临床分层都在闸内完成；缺闸输入、缺闸接线或缺预登记留档一律显式报错，不退回旧口径。
      if (evalPreregV1Enabled()) {
        const now = deps.now();
        if (gatePort === undefined || preregGet === undefined) {
          throw new PlatformError(
            'ROLE_EVALUATION_GATE_UNAVAILABLE',
            'EVAL_PREREG_V1 开启但评测闸/预登记留档未接线，拒绝评测',
          );
        }
        if (gateInput === undefined || gateInput === null || typeof gateInput !== 'object'
            || Array.isArray(gateInput)) {
          throw new PlatformError(
            'ROLE_EVALUATION_GATE_INPUT_REQUIRED',
            `评测集 ${setId} 缺少 EL-16 评测闸输入（预登记 id、对账材料与 attempt）`,
          );
        }
        const preregistrationId = gateInput.preregistrationId;
        if (typeof preregistrationId !== 'string'
            || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(preregistrationId)) {
          throw new PlatformError(
            'ROLE_EVALUATION_GATE_INPUT_REQUIRED',
            `评测集 ${setId} 评测闸输入缺少 preregistrationId`,
          );
        }
        // CR03：预登记必须是服务端留档且在评测前登记；绑定到同一评测集/角色/场景，跨集引用拒绝，
        // 客户端补交的预登记对象与留档摘要不符拒绝。CR01：留档须带租户/项目绑定且与受信评测上下
        // 文一致，历史缺绑定不可放行。CR04：留档对账、绑定/时序校验与评测闸运行同入一个 try 块
        // ——任何被拒尝试（含预登记缺失、绑定不符、时序不符、摘要不符）都先落一条脱敏审计
        //（只记失败码，不写明细），再原样上抛，不静默不吞错。
        let prereg: Record<string, unknown>;
        let gateVerdict;
        try {
          const preregRecord = preregGet(preregistrationId);
          prereg = requireSealedPreregistration(preregRecord, preregistrationId);
          if (preregRecord === undefined
            || preregRecord.setId !== record.setId
            || preregRecord.roleId !== record.roleId
            || preregRecord.scenarioId !== record.scenarioId
            || (gateInput.preregistration !== undefined
              && canonicalJson(gateInput.preregistration) !== canonicalJson(prereg))) {
            throw new PlatformError(
              'PREREGISTRATION_MISMATCH',
              `预登记 ${preregistrationId} 与评测集 ${setId} 不匹配（绑定、时序或内容不符）`,
            );
          }
          // CR01：旧库历史缺租户/项目绑定的留档一律不可放行（不回填、不猜测）。
          if (typeof preregRecord.tenantId !== 'string' || preregRecord.tenantId === ''
              || typeof preregRecord.projectId !== 'string' || preregRecord.projectId === '') {
            throw new PlatformError(
              'PREREGISTRATION_MISMATCH',
              `预登记 ${preregistrationId} 缺租户/项目绑定，历史未绑定预登记不可放行`,
            );
          }
          // CR01：评测上下文由鉴权路由以受信参数传入；缺失、非 token 或与留档绑定不一致即拒。
          const scopeTenant = scope?.tenantId;
          const scopeProject = scope?.projectId;
          if (typeof scopeTenant !== 'string' || !SCOPE_TOKEN.test(scopeTenant)
              || typeof scopeProject !== 'string' || !SCOPE_TOKEN.test(scopeProject)) {
            throw new PlatformError(
              'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
              `评测集 ${setId} 缺少受信租户/项目上下文，拒绝评测`,
            );
          }
          if (preregRecord.tenantId !== scopeTenant || preregRecord.projectId !== scopeProject) {
            throw new PlatformError(
              'PREREGISTRATION_MISMATCH',
              `预登记 ${preregistrationId} 与评测租户/项目不一致`,
            );
          }
          // CR04：封存/登记/评测尝试时刻严格解析为真实 epoch ms 比较，不按字符串字典序，
          // 异时区按真实时刻比较，无效时间拒绝。
          const registeredMs = parseStrictInstant(preregRecord.registeredAt);
          const attemptMs = parseStrictInstant(now);
          if (registeredMs === undefined || attemptMs === undefined) {
            throw new PlatformError(
              'PREREGISTRATION_MISMATCH',
              `评测集 ${setId} 时序无效，无法核对预登记登记时刻`,
            );
          }
          if (attemptMs < registeredMs) {
            throw new PlatformError(
              'PREREGISTRATION_MISMATCH',
              `评测尝试时刻早于预登记登记时刻（预登记 ${preregistrationId}）`,
            );
          }
          // 服务层显式注入受信的预登记 id、评测集 id 与租户/项目绑定；请求申报的 attempt 仅作为
          // 待核对声明，由评测闸按服务端真实执行记录逐项对账，不直接采信。
          gateVerdict = gatePort.run({
            ...gateInput,
            preregistrationId,
            evaluationSetId: record.setId,
            preregistration: prereg,
            preregistrationBinding: { tenantId: scopeTenant, projectId: scopeProject },
            // S5/r2：客户端自报安全闸一律不采信，由评测闸经受信来源读口核对（无来源临床不放行）。
            safetyGate: null,
          });
        } catch (error) {
          // CR04：被拒尝试也落一条脱敏审计（只记失败码，不写明细），随后原样上抛，不静默不吞错。
          // CR02：审计写入失败不得覆盖首错——首错原样抛出，审计异常挂首错属性并回调/打日志可观测。
          try {
            deps.runInsert({
              runId: randomUUID(),
              actor: by,
              createdAt: now,
              setId: record.setId,
              setRevision: record.revision,
              roleId: record.roleId,
              scenarioId: record.scenarioId,
              samples: null,
              passRate: null,
              verdict: JSON.stringify({
                ok: false,
                code: error instanceof PlatformError ? error.code : 'ROLE_EVALUATION_GATE_REJECTED',
              }),
            });
          } catch (auditError) {
            reportAuditFailure(error, auditError, deps.onAuditFailure);
          }
          throw error;
        }
        return recordGateRun(record, gateVerdict, runs, by, now);
      }
      const verdict = evaluatePromotion({
        set: toEvaluationSet(record, record.entries),
        runs,
        seenCaseIds: seenOf(record),
        minPassRate: record.minPassRate,
        minSamples: record.minSamples,
      });
      return recordRun(record, verdict, runs, by, deps.now());
    },

    latestVerdict(roleId, scenarioId) {
      return latestVerdictOf(roleId, scenarioId);
    },

    promotionGate(roleId, scenarioId) {
      const verdict = latestVerdictOf(roleId, scenarioId);
      return verdict === undefined ? { allowed: false } : { allowed: verdict.ok, verdict };
    },

    publicSetOf(record) {
      return publicOf(record);
    },
  };
}
