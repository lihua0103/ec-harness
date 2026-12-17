/** 抽检误判处置：给样本记裁决，判为误判时按内核四步计划执行——生成 A1 决定包、挂起下游、
 *  回滚该决定、该角色×场景降一档——并留操作审计与自治审计；另可列出受影响的 Run 与交付包。
 *  只依赖注入的最小端口（开包、审计、学习个案、受影响范围读口与时钟）与抽检库本身；
 *  不接调度拍、http、service、决策门与派发门，那些接线由后续任务完成。 */
import { randomUUID } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import { planMisjudgment, type AutonomyLevel, type MisjudgmentPlan } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { Principal, ResourceScope } from '../policy.js';
import { canonicalJson, recordAutonomyAudit, sha256, type AutonomyAuditPorts } from './audit-recorder.js';
import { invalidateDecisionBasis } from './signature-invalidation.js';
import {
  autonomyOverrideOf,
  autonomyOverridePut,
  spotCheckGet,
  spotCheckVerdict,
  withTransaction,
  type AutonomyOverrideRecord,
  type SpotCheckHoldObjectKind,
  type SpotCheckRecord,
} from './spot-check-store.js';

/** 本模块使用的授权动作；接线时并入 PlatformAction，本文件不改 policy.ts。 */
export type SpotCheckMisjudgmentAction = 'spot-check.read' | 'spot-check.verdict';

/** 四步处置的步骤名：A1 包、挂起下游、回滚、降档与学习个案。 */
export type MisjudgmentStep = 'A1_PACKAGE' | 'SUSPEND_DOWNSTREAM' | 'ROLLBACK' | 'DOWNGRADE' | 'LEARNING_CASE';

/** 单步结果：DONE 已执行、SKIPPED 因条件不成立而跳过（detail 写明原因）。 */
export type MisjudgmentStepStatus = 'DONE' | 'SKIPPED';

/** 单步执行结果。 */
export interface MisjudgmentStepResult {
  step: MisjudgmentStep;
  status: MisjudgmentStepStatus;
  detail: string;
}

/** 一次处置的汇总：落进 applied_summary_json，重复 apply 时原样返回。 */
export interface MisjudgmentApplied {
  sampleId: string;
  appliedAt: string;
  packageId: string | null;
  holds: Array<{ objectKind: SpotCheckHoldObjectKind; objectId: string }>;
  steps: MisjudgmentStepResult[];
  /** 本次调用是否复用了已处置结果（未产生任何写入）。 */
  reused: boolean;
}

/** 裁决入参：结论、备注、根因、下游对象与证据引用；后四项只有误判才有意义。 */
export interface SpotCheckVerdictRequest {
  verdict: 'CORRECT' | 'MISJUDGED';
  note?: string;
  rootCause?: string;
  downstreamObjectIds?: readonly string[];
  evidenceRefs?: readonly string[];
}

/** 裁决结果：落库后的样本行；判为误判时附带本次处置汇总。 */
export interface SpotCheckVerdictResult {
  sample: SpotCheckRecord;
  applied: MisjudgmentApplied | null;
}

/** 开 A1 决定包的请求：主题与证据必填，归属与场景可选。 */
export interface OpenA1PackageRequest {
  subject: string;
  evidenceRefs: string[];
  runId?: string;
  workId?: string;
  scenarioId?: string;
}

/** 学习个案端口入参：主题、根因与证据引用。 */
export interface RecordLearningCaseInput {
  subject: string;
  rootCause: string;
  evidenceRefs: string[];
}

/** 受影响 Run 的事实：归属工作与当前状态。 */
export interface AffectedRunFact {
  runId: string;
  workId: string | null;
  state: string;
}

/** 受影响交付包的事实：所属工作与当前状态。 */
export interface AffectedPackageFact {
  packageId: string;
  workId: string | null;
  state: string;
}

/** 受影响范围：Run 取挂起记录与样本归属，交付包取这些 Run 所属工作的包。 */
export interface AffectedScope {
  runs: AffectedRunFact[];
  packages: AffectedPackageFact[];
}

/** 处置依赖：库、鉴权、开包、两类审计、可选学习个案端口、受影响范围读口与时钟。 */
export interface SpotCheckMisjudgmentDeps {
  db: PgConnection;
  authorize(principal: Principal, action: SpotCheckMisjudgmentAction, resource?: ResourceScope): void;
  /** 开一个 A1 决定包；同一 Run 已有未决包时由接线方复用，返回包号。 */
  openA1Package(request: OpenA1PackageRequest, principal: Principal): Promise<{ packageId: string }>;
  /** 自治审计端口（由 createAutonomyAuditPorts 产生），AUTO_DOWNGRADE 事件经它校验后落库。 */
  autonomyAudit: AutonomyAuditPorts;
  /** 操作审计。 */
  audit(actor: string, action: string, target: string, details: unknown): void;
  /** 学习个案端口；未注入时该步记 SKIPPED。 */
  recordLearningCase?(input: RecordLearningCaseInput): Promise<unknown>;
  /** 按 Run 读归属与状态；用于列出受影响范围。 */
  runsOf(runIds: readonly string[]): AffectedRunFact[];
  /** 按工作读交付包；用于列出受影响范围。 */
  packagesOf(workIds: readonly string[]): AffectedPackageFact[];
  now(): string;
}

/** 处置审计的动作名。 */
export const SPOT_CHECK_MISJUDGMENT_APPLIED = 'SPOT_CHECK_MISJUDGMENT_APPLIED';

/** 挂起与处置的审计主体缺省名。 */
const SYSTEM_ACTOR = 'spot-check-service';

const LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

/** 档位文本收敛到联合类型；越界抛 SPOT_CHECK_MISJUDGMENT_INPUT_INVALID。 */
const levelOf = (value: string): AutonomyLevel => {
  const hit = LEVELS.find((level) => level === value);
  if (hit === undefined) throw new PlatformError('SPOT_CHECK_MISJUDGMENT_INPUT_INVALID', `level=${value}`);
  return hit;
};

/** 计划 JSON 的解析：非法或缺字段返回 undefined，由调用方按缺计划报错。 */
const planOf = (planJson: string | null): MisjudgmentPlan | undefined => {
  if (planJson === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(planJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const plan = parsed as Partial<MisjudgmentPlan>;
  if (typeof plan.createA1Package !== 'object' || plan.createA1Package === null) return undefined;
  if (!Array.isArray(plan.suspendDownstream)) return undefined;
  if (typeof plan.rollback !== 'object' || plan.rollback === null) return undefined;
  if (typeof plan.downgrade !== 'object' || plan.downgrade === null) return undefined;
  if (typeof plan.learningCase !== 'object' || plan.learningCase === null) return undefined;
  return plan as MisjudgmentPlan;
};

/** 汇总 JSON 的解析：非法返回 undefined，重复 apply 时退化为按当前事实重算。 */
const summaryOf = (text: string | null): MisjudgmentApplied | undefined => {
  if (text === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as MisjudgmentApplied;
  } catch {
    return undefined;
  }
};

/** 样本的挂起记录（含已解除的），按创建顺序；处置与受影响范围共用。只读。 */
const holdsOfSample = (db: PgConnection, sampleId: string): Array<{
  objectKind: SpotCheckHoldObjectKind;
  objectId: string;
  status: string;
}> => {
  const rows = db.prepare(
    'SELECT object_kind, object_id, status FROM spot_check_holds WHERE sample_id=? ORDER BY created_at, hold_id',
  ).all(sampleId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    objectKind: String(row.object_kind) === 'WORK' ? 'WORK' : 'RUN',
    objectId: String(row.object_id),
    status: String(row.status),
  }));
};

/** 样本仍生效的挂起；已解除的不计入受影响范围。只读。 */
const activeHoldsOfSample = (db: PgConnection, sampleId: string): Array<{
  objectKind: SpotCheckHoldObjectKind;
  objectId: string;
  status: string;
}> => holdsOfSample(db, sampleId).filter((hold) => hold.status === 'ACTIVE');

/** 已生效的同对象挂起是否存在；用于插入前去重。只读。 */
const holdExists = (db: PgConnection, sampleId: string, objectKind: SpotCheckHoldObjectKind, objectId: string): boolean =>
  db.prepare(
    "SELECT 1 AS hit FROM spot_check_holds WHERE sample_id=? AND object_kind=? AND object_id=? AND status='ACTIVE'",
  ).get(sampleId, objectKind, objectId) !== undefined;

/** 同一进程内按样本串行化的锁尾：处置中间有 await，不能让第二次调用插进来重开包。 */
const sampleLocks = new Map<string, Promise<void>>();

/** 契约：按样本号串行执行 action，前一次结束（无论成败）后才开始下一次。 */
const withSampleLock = async <T>(sampleId: string, action: () => Promise<T>): Promise<T> => {
  const previous = sampleLocks.get(sampleId) ?? Promise.resolve();
  const run = previous.then(action, action);
  const tail = run.then(() => undefined, () => undefined);
  sampleLocks.set(sampleId, tail);
  try {
    return await run;
  } finally {
    if (sampleLocks.get(sampleId) === tail) sampleLocks.delete(sampleId);
  }
};

/** 误判处置服务：四个方法都先鉴权再动作（releaseHolds 按接线约定收 actor 文本）。 */
export class SpotCheckMisjudgmentService {
  constructor(private readonly deps: SpotCheckMisjudgmentDeps) {}

  /** 记裁决：authorize spot-check.verdict → 只允许从 PENDING 迁移 → 判为误判时生成计划、写计划并立即处置。
   *  已裁决过的样本再裁决由存储层抛 SPOT_CHECK_ALREADY_VERDICTED。同一进程内按样本串行，
   *  读样本、生成计划与写裁决在同一个事务里完成。 */
  async recordVerdict(
    sampleId: string,
    request: SpotCheckVerdictRequest,
    principal: Principal,
  ): Promise<SpotCheckVerdictResult> {
    this.deps.authorize(principal, 'spot-check.verdict');
    return withSampleLock(sampleId, async () => {
      const decided = withTransaction(this.deps.db, () => {
        const sample = this.requireSample(sampleId);
        if (request.verdict === 'CORRECT') {
          const judged = spotCheckVerdict(this.deps.db, sampleId, {
            status: 'CORRECT',
            verdictBy: principal.actorId,
            verdictAt: this.deps.now(),
            ...(request.note !== undefined ? { verdictNote: request.note } : {}),
          });
          return { judged, plan: undefined };
        }
        const plan = this.planFor(sample, request);
        const judged = spotCheckVerdict(this.deps.db, sampleId, {
          status: 'MISJUDGED',
          verdictBy: principal.actorId,
          verdictAt: this.deps.now(),
          ...(request.note !== undefined ? { verdictNote: request.note } : {}),
          planJson: JSON.stringify(plan),
        });
        return { judged, plan };
      });
      if (decided.plan === undefined) return { sample: decided.judged, applied: null };
      const applied = await this.applyPlanned(decided.judged, decided.plan, principal);
      return { sample: this.requireSample(sampleId), applied };
    });
  }

  /** 执行已写入计划的处置：authorize spot-check.verdict → 已处置过直接返回上次汇总；
   *  否则依次 A1 包、挂起下游、回滚、降档、学习个案，逐步落结果并置 applied_at。 */
  async apply(sampleId: string, principal: Principal): Promise<MisjudgmentApplied> {
    this.deps.authorize(principal, 'spot-check.verdict');
    return withSampleLock(sampleId, async () => {
      const sample = this.requireSample(sampleId);
      return this.applyPlanned(sample, this.requirePlan(sample), principal);
    });
  }

  /** 列出受影响范围：authorize spot-check.read → 仍生效的挂起记录 → 这些对象的 Run 与 Work →
   *  这些 Run 所属工作的交付包。已解除的挂起不计入，解除后范围随之收缩。 */
  affected(sampleId: string, principal: Principal): AffectedScope {
    this.deps.authorize(principal, 'spot-check.read');
    this.requireSample(sampleId);
    const holds = activeHoldsOfSample(this.deps.db, sampleId);
    const runIds = new Set<string>();
    const workIds = new Set<string>();
    for (const hold of holds) {
      if (hold.objectKind === 'RUN') runIds.add(hold.objectId);
      else workIds.add(hold.objectId);
    }
    const runs = this.deps.runsOf([...runIds]);
    for (const run of runs) if (run.workId !== null) workIds.add(run.workId);
    return { runs, packages: this.deps.packagesOf([...workIds]) };
  }

  /** 解除该样本全部 ACTIVE 挂起记录（A1 包裁决后调用）；返回本次解除条数与解除时刻。 */
  releaseHolds(sampleId: string, actor: string): { released: number; releasedAt: string } {
    const releasedAt = this.deps.now();
    const result = this.deps.db.prepare(
      "UPDATE spot_check_holds SET status='RELEASED', released_at=? WHERE sample_id=? AND status='ACTIVE'",
    ).run(releasedAt, sampleId);
    const released = Number(result.changes);
    this.deps.audit(actor === '' ? SYSTEM_ACTOR : actor, 'SPOT_CHECK_HOLDS_RELEASED', sampleId, {
      released,
      releasedAt,
    });
    return { released, releasedAt };
  }

  /** 读取样本；不存在抛 SPOT_CHECK_NOT_FOUND。 */
  private requireSample(sampleId: string): SpotCheckRecord {
    const sample = spotCheckGet(this.deps.db, sampleId);
    if (sample === undefined) throw new PlatformError('SPOT_CHECK_NOT_FOUND', sampleId);
    return sample;
  }

  /** 处置前取计划：未写计划（或计划损坏）抛 SPOT_CHECK_PLAN_MISSING。 */
  private requirePlan(sample: SpotCheckRecord): MisjudgmentPlan {
    if (sample.status !== 'MISJUDGED') throw new PlatformError('SPOT_CHECK_NOT_MISJUDGED', sample.sampleId);
    const plan = planOf(sample.planJson);
    if (plan === undefined) throw new PlatformError('SPOT_CHECK_PLAN_MISSING', sample.sampleId);
    return plan;
  }

  /** 按样本与裁决入参生成四步计划；角色、场景或档位缺失时抛入参非法。 */
  private planFor(sample: SpotCheckRecord, request: SpotCheckVerdictRequest): MisjudgmentPlan {
    if (sample.roleId === null || sample.scenarioId === null) {
      throw new PlatformError('SPOT_CHECK_MISJUDGMENT_INPUT_INVALID', `sample=${sample.sampleId} missing=role|scenario`);
    }
    const rootCause = request.rootCause ?? request.note ?? '';
    return planMisjudgment({
      decisionId: `${sample.sourceKind}:${sample.sourceRef}`,
      level: levelOf(sample.level),
      roleId: sample.roleId,
      scenarioId: sample.scenarioId,
      subject: sample.subject,
      downstreamObjectIds: request.downstreamObjectIds ?? [],
      evidenceRefs: request.evidenceRefs ?? [],
      rootCause: rootCause === '' ? 'unspecified' : rootCause,
    });
  }

  /** 五步处置本体：不做鉴权（调用方已做），重复调用幂等。
   *  「读 applied_at → 占位写入」在同一个事务里完成，只有占到位的调用才继续开包与挂起；
   *  后续步骤失败时把占位退回，样本仍可重试。 */
  private async applyPlanned(
    initial: SpotCheckRecord,
    plan: MisjudgmentPlan,
    principal: Principal,
  ): Promise<MisjudgmentApplied> {
    const appliedAt = this.deps.now();
    const claim = withTransaction(this.deps.db, () => {
      const current = this.requireSample(initial.sampleId);
      if (current.status !== 'MISJUDGED') throw new PlatformError('SPOT_CHECK_NOT_MISJUDGED', current.sampleId);
      if (current.appliedAt !== null) return { held: false as const, sample: current };
      const result = this.deps.db.prepare(
        "UPDATE spot_checks SET applied_at=? WHERE sample_id=? AND status='MISJUDGED' AND applied_at IS NULL",
      ).run(appliedAt, current.sampleId);
      if (Number(result.changes) !== 1) {
        return { held: false as const, sample: this.requireSample(current.sampleId) };
      }
      return { held: true as const, sample: current };
    });
    if (!claim.held) {
      const previous = summaryOf(this.appliedSummaryOf(claim.sample.sampleId));
      if (previous !== undefined) return { ...previous, reused: true };
      return {
        sampleId: claim.sample.sampleId,
        appliedAt: claim.sample.appliedAt ?? appliedAt,
        packageId: null,
        holds: [],
        steps: [],
        reused: true,
      };
    }
    const sample = claim.sample;
    const steps: MisjudgmentStepResult[] = [];
    const holds: Array<{ objectKind: SpotCheckHoldObjectKind; objectId: string }> = [];
    let packageId: string | null = null;
    try {
      // ① 生成 A1 决定包：主题与证据取计划；归属与场景取样本，供接线方绑定 Run/Work。
      const opened = await this.deps.openA1Package({
        subject: plan.createA1Package.subject,
        evidenceRefs: [...plan.createA1Package.evidenceRefs],
        ...(sample.runId !== null ? { runId: sample.runId } : {}),
        ...(sample.workId !== null ? { workId: sample.workId } : {}),
        ...(sample.scenarioId !== null ? { scenarioId: sample.scenarioId } : {}),
      }, principal);
      packageId = opened.packageId;
      steps.push({ step: 'A1_PACKAGE', status: 'DONE', detail: `package=${opened.packageId}` });

      // ② 挂起下游：计划里的下游对象与样本自身的 Run，样本带 Work 时再挂该 Work。
      const runTargets = [...new Set([...plan.suspendDownstream, ...(sample.runId !== null ? [sample.runId] : [])])];
      for (const runId of runTargets) {
        if (holdExists(this.deps.db, sample.sampleId, 'RUN', runId)) continue;
        this.insertHold(sample.sampleId, 'RUN', runId, appliedAt);
        holds.push({ objectKind: 'RUN', objectId: runId });
      }
      if (sample.workId !== null && !holdExists(this.deps.db, sample.sampleId, 'WORK', sample.workId)) {
        this.insertHold(sample.sampleId, 'WORK', sample.workId, appliedAt);
        holds.push({ objectKind: 'WORK', objectId: sample.workId });
      }
      steps.push({
        step: 'SUSPEND_DOWNSTREAM',
        status: 'DONE',
        detail: holds.map((hold) => `${hold.objectKind}:${hold.objectId}`).join(',') || 'none',
      });

      // ③ 回滚：只有决策审计与决定包来源能定位到 (runId, action)；其余记 SKIPPED。
      steps.push(this.rollback(sample, principal, appliedAt));

      // ④ 降一档：写上限覆盖（已有更严格上限时保留更严格的一档）并记 AUTO_DOWNGRADE。
      steps.push(this.downgrade(sample, plan, principal, appliedAt));

      // ⑤ 学习个案：有端口就调，没有记 SKIPPED。
      steps.push(await this.learningCase(sample, plan));
    } catch (error) {
      withTransaction(this.deps.db, () => {
        this.deps.db.prepare('UPDATE spot_checks SET applied_at=NULL WHERE sample_id=? AND applied_at=?')
          .run(sample.sampleId, appliedAt);
      });
      throw error;
    }

    const summary: MisjudgmentApplied = {
      sampleId: sample.sampleId,
      appliedAt,
      packageId,
      holds,
      steps,
      reused: false,
    };
    withTransaction(this.deps.db, () => {
      this.deps.db.prepare('UPDATE spot_checks SET applied_summary_json=? WHERE sample_id=?')
        .run(JSON.stringify(summary), sample.sampleId);
    });
    this.deps.audit(principal.actorId, SPOT_CHECK_MISJUDGMENT_APPLIED, sample.sampleId, {
      packageId: summary.packageId,
      holds: summary.holds,
      steps: summary.steps,
      appliedAt,
    });
    return summary;
  }

  /** 读已处置汇总原文；列缺失或行不存在时返回 null。 */
  private appliedSummaryOf(sampleId: string): string | null {
    const row = this.deps.db.prepare('SELECT applied_summary_json FROM spot_checks WHERE sample_id=?')
      .get(sampleId) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    const text = row.applied_summary_json;
    return text === null || text === undefined ? null : String(text);
  }

  /** 插一条生效中的挂起记录；hold_id 由样本与对象确定，重复插入由主键当场拒绝。 */
  private insertHold(
    sampleId: string,
    objectKind: SpotCheckHoldObjectKind,
    objectId: string,
    createdAt: string,
  ): void {
    this.deps.db.prepare(
      'INSERT INTO spot_check_holds(hold_id,sample_id,object_kind,object_id,status,created_at,released_at)'
      + " VALUES(?,?,?,?,'ACTIVE',?,NULL)",
    ).run(`${sampleId}:${objectKind}:${objectId}`, sampleId, objectKind, objectId, createdAt);
  }

  /** 回滚一步：能定位 (runId, action) 时追加 FORCED 失效行，basis 带样本号；定位不到记 SKIPPED。 */
  private rollback(sample: SpotCheckRecord, principal: Principal, at: string): MisjudgmentStepResult {
    if (sample.runId === null || sample.action === null
      || (sample.sourceKind !== 'DECISION_AUDIT' && sample.sourceKind !== 'DECISION_PACKAGE')) {
      return {
        step: 'ROLLBACK',
        status: 'SKIPPED',
        detail: `unlocatable source=${sample.sourceKind} run=${sample.runId ?? '-'} action=${sample.action ?? '-'}`,
      };
    }
    try {
      const sequence = invalidateDecisionBasis(this.deps.db, {
        runId: sample.runId,
        action: sample.action,
        event: 'FORCED',
        actor: principal.actorId,
        at,
        correlationId: sample.sampleId,
      });
      return {
        step: 'ROLLBACK',
        status: 'DONE',
        detail: sequence === null
          ? `already invalidated run=${sample.runId} action=${sample.action}`
          : `sequence=${sequence} run=${sample.runId} action=${sample.action}`,
      };
    } catch (error) {
      if (error instanceof PlatformError && error.code === 'DECISION_BASIS_NOT_FOUND') {
        return {
          step: 'ROLLBACK',
          status: 'SKIPPED',
          detail: `basis-not-found run=${sample.runId} action=${sample.action}`,
        };
      }
      throw error;
    }
  }

  /** 降档一步：写 autonomy_overrides 上限覆盖并记一条 AUTO_DOWNGRADE 自治审计。 */
  private downgrade(
    sample: SpotCheckRecord,
    plan: MisjudgmentPlan,
    principal: Principal,
    at: string,
  ): MisjudgmentStepResult {
    const { roleId, scenarioId, from, to } = plan.downgrade;
    const existing = autonomyOverrideOf(this.deps.db, roleId, scenarioId);
    const maxLevel = existing !== undefined && existing.maxLevel < to ? existing.maxLevel : to;
    autonomyOverridePut(this.deps.db, {
      roleId,
      scenarioId,
      maxLevel,
      sampleId: sample.sampleId,
      reason: plan.learningCase.rootCause,
      createdAt: at,
    });
    const object = { kind: 'role-scenario', id: `${roleId}:${scenarioId}`, version: String(maxLevel) };
    recordAutonomyAudit(this.deps.autonomyAudit, {
      type: 'AUTO_DOWNGRADE',
      tenantId: 'default',
      actor: principal.actorId,
      assertionDigest: sha256(canonicalJson(object)),
      role: roleId,
      basis: [`SPOT_CHECK:${sample.sampleId}`, `ROOT_CAUSE:${plan.learningCase.rootCause}`, `FROM:${from}`, `TO:${to}`],
      level: maxLevel,
      action: 'spot-check.downgrade',
      object,
      epoch: 0,
      outcome: 'APPLIED',
      evidenceRefs: [...plan.createA1Package.evidenceRefs],
      traceId: `spot-check-misjudgment:${sample.sampleId}`,
      at,
    });
    return {
      step: 'DOWNGRADE',
      status: 'DONE',
      detail: `${roleId}:${scenarioId} ${from}->${maxLevel}`,
    };
  }

  /** 学习个案一步：端口缺失时记 SKIPPED。 */
  private async learningCase(
    sample: SpotCheckRecord,
    plan: MisjudgmentPlan,
  ): Promise<MisjudgmentStepResult> {
    if (this.deps.recordLearningCase === undefined) {
      return { step: 'LEARNING_CASE', status: 'SKIPPED', detail: 'no learning case port' };
    }
    await this.deps.recordLearningCase({
      subject: plan.learningCase.subject,
      rootCause: plan.learningCase.rootCause,
      evidenceRefs: [...plan.learningCase.evidenceRefs],
    });
    return { step: 'LEARNING_CASE', status: 'DONE', detail: `sample=${sample.sampleId}` };
  }
}

/** 误判处置服务工厂：与其它数据服务同形，返回持有依赖的实例。 */
export function createSpotCheckMisjudgmentService(
  deps: SpotCheckMisjudgmentDeps,
): SpotCheckMisjudgmentService {
  return new SpotCheckMisjudgmentService(deps);
}
