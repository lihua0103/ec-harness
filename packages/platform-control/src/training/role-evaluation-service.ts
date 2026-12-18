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
export interface PromotionGate {
  readonly allowed: boolean;
  readonly verdict?: PromotionVerdict;
}

export interface RoleEvaluationService {
  createSet(input: CreateRoleEvaluationSetInput, actor: string): PublicRoleEvaluationSet;
  editSet(setId: string, input: EditRoleEvaluationSetInput, actor: string): PublicRoleEvaluationSet;
  lockSet(setId: string, expectedRevision: number, actor: string): PublicRoleEvaluationSet;
  evaluate(setId: string, runs: readonly EvaluationRun[], actor: string): PromotionVerdict;
  latestVerdict(roleId: string, scenarioId: string): PromotionVerdict | undefined;
  promotionGate(roleId: string, scenarioId: string): PromotionGate;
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

/** 构造评测集服务；写路径都带 expectedRevision，冲突由端口抛 ROLE_EVALUATION_REVISION_STALE。
 *  三个写方法一律返回对外公开视图（不含评分母本引用），内部记录不外发。 */
export function createRoleEvaluationService(deps: RoleEvaluationServiceDeps): RoleEvaluationService {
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
  const latestVerdictOf = (roleId: string, scenarioId: string): PromotionVerdict | undefined => {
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
    return process.env.NODE_ENV === 'production'
      ? recheckPromotion(record, current, latest, seenCaseIds, deps.scoreWitness)
      : publicVerdict(latest.verdict);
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

    evaluate(setId, runs, actor) {
      const by = requireText(actor, 'actor');
      const record = mustGet(setId);
      if (record.state !== 'LOCKED') {
        throw new PlatformError(
          'EVALUATION_SET_NOT_LOCKED',
          `评测集 ${setId} 未冻结，不能用于升档判定`,
        );
      }
      if (!Array.isArray(runs)) throw invalid('runs 必须是数组');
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
