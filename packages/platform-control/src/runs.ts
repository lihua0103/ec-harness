/** Persistent runs: every transition is CAS-checked, evented and audited. */
import { createHash, randomUUID } from 'node:crypto';
import { RunLedger, type RunEvent } from '@ec-clinical/platform-runtime';
import { PlatformError } from './registry.js';
import { validateRunInput } from './input-schema.js';
import { PlatformStorePort, type AppRecord, type InputCommit, type RunRecord } from './store.js';
import type { ModelConfigSnapshot } from './models.js';
import { logger, metrics } from './observability.js';
import { redactForAudit } from './security/data-security.js';
import { failureFindingKindOf, type RunKnowledgeBindingResult } from './service.js';

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }
    return item;
  });
const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
/** Exported for the W3 freeze operation: a work-level input revision's digest must be the exact
 *  same canonical SHA-256 the Run records as its `inputDigest`, or the ledger and the execution
 *  would disagree about what was frozen. */
export const runInputDigest = digest;
const MAX_INPUT_BYTES = 1024 * 1024;

/** 队形步骤身份：随 context 的扩展键进入记录体（service 侧以 spread 写入），读回按此形状取出。 */
export interface FormationStepIdentity {
  formationId: string;
  planId: string;
  stepId: string;
  roleId: string;
  attempt: number;
}

/** 从记录体的可信上下文里取队形步骤身份；普通 Run 不带，返回 undefined。 */
const formationStepOf = (record: RunRecord): FormationStepIdentity | undefined =>
  (record.context as RunRecord['context'] & { formation?: FormationStepIdentity })?.formation;

/** create 的选项体：常规 Run 上下文字段 + deferDispatch（知识绑定经命令异步完成后再派发）。 */
export type CreateRunOptions = Pick<
  RunRecord,
  'workspace' | 'context' | 'knowledge' | 'inputManifest' | 'clinicalRoleSelection'
> & { deferDispatch?: boolean };

export class RunRepository {
  /** Optional terminal sink (A/B: knowledge usage aggregate). Called once per apply that lands a
   *  terminal state, INSIDE the same store transaction; failures must not break the transition. */
  onTerminalRun?: (record: RunRecord, actor: string) => void;
  /** 入队记账端口（ENT-05）：Run 的派发意图写入 outbox 后回调，默认 no-op。
   *  启动层注入 PG 台账，把「已入队」记成 QUEUED；它不构成外部写入成功。 */
  onRunQueued?: (record: RunRecord) => void;
  constructor(private readonly store: PlatformStorePort) {}

  /** 两入口共用的记录体构造：输入规范化与大小校验、封闭参数合同校验、台账初始快照与全部冻结事实。 */
  private recordOf(
    app: AppRecord,
    input: unknown,
    model: ModelConfigSnapshot | null,
    workId: string | null,
    context: Pick<RunRecord, 'workspace' | 'context' | 'knowledge' | 'inputManifest' | 'clinicalRoleSelection'> = {},
    specifiedRunId?: string,
  ): RunRecord {
    const inputBody = canonical(input);
    if (Buffer.byteLength(inputBody, 'utf8') > MAX_INPUT_BYTES) throw new PlatformError('RUN_INPUT_TOO_LARGE');
    // R1/R3：声明的封闭参数合同在冻结前校验（创建与换批共用此入口）；非法输入零写入。
    validateRunInput(app.draft.descriptor, input);
    // 队形步骤入口指定稳定 runId（fs-…，见 step-run-identity）；快照与记录体必须同值。
    const runId = specifiedRunId ?? randomUUID();
    const ledger = new RunLedger(runId);
    const now = new Date().toISOString();
    return {
      ...context,
      runId,
      workId,
      appId: app.appId,
      appVersion: app.appVersion,
      releaseDigest: app.releaseDigest,
      planDigest: app.plan.planDigest,
      inputDigest: digest(input),
      input: JSON.parse(inputBody),
      model,
      dispatchedThrough: null,
      result: null,
      snapshot: ledger.snapshot(),
      createdAt: now,
      updatedAt: now,
    };
  }

  /** 创建审计的基础详情；队形入口只换动作名并追加步骤身份，基础事实保持一致。 */
  private createdAuditDetails(
    app: AppRecord,
    model: ModelConfigSnapshot | null,
    record: RunRecord,
    workId: string | null,
  ): Record<string, unknown> {
    return {
      appId: app.appId,
      appVersion: app.appVersion,
      releaseDigest: app.releaseDigest,
      planDigest: app.plan.planDigest,
      inputDigest: record.inputDigest,
      workId,
      ...(model
        ? {
            modelSelectionId: model.selectionId,
            modelRoute: `${model.provider}/${model.model}`,
            modelAdapter: model.adapter,
            catalogDigest: model.catalogDigest,
            modelSelectionSource: model.selectionSource,
          }
        : { modelSelectionId: null }),
    };
  }

  /** 两个创建入口共用的落库序列：Run 行、首个输入、派发 outbox、创建审计与计数；调用方自带事务。 */
  private writeRun(
    record: RunRecord,
    app: AppRecord,
    actor: string,
    auditAction: string,
    auditDetails: Record<string, unknown>,
    deferDispatch = false,
  ): RunRecord {
    this.store.runInsert(record);
    this.store.inputInsert({
      commitId: randomUUID(),
      runId: record.runId,
      sequence: 1,
      contentDigest: record.inputDigest,
      body: record.input,
      state: 'PENDING',
      createdAt: record.createdAt,
    });
    // Dispatch intent is durable and committed with the run: a crash before the worker starts
    // resumes from the queue instead of stranding a QUEUED run. With knowledge binding deferred
    // to a command, the intent is only enqueued once the binding lands (runApplyKnowledge).
    if (!deferDispatch) {
      this.store.outboxEnqueue(record.runId, record.createdAt);
      this.onRunQueued?.(record);
    }
    this.store.audit(actor, auditAction, record.runId, auditDetails);
    metrics.counter('platform_run_created', { appId: app.appId });
    return record;
  }

  create(
    app: AppRecord,
    input: unknown,
    actor: string,
    model: ModelConfigSnapshot | null = null,
    workId: string | null = null,
    context: CreateRunOptions = {},
    runId?: string,
  ): RunRecord {
    const { deferDispatch = false, ...recordContext } = context;
    // PLT-01：调用方可在冻结前预生成 runId（Work 基线要把它记成来源 Run）；缺省仍由记录体自生成。
    const record = this.recordOf(app, input, model, workId, recordContext, runId);
    return this.store.transaction(() => {
      // Same-Work admission is checked INSIDE the freeze transaction: a duplicate submission that
      // races an in-flight admit must see the first Run and refuse, so it can never cause a
      // second dispatch. The service-level check before this call stays only as a fast fail.
      const active = record.workId ? this.store.activeRunForWork(record.workId) : undefined;
      if (active) throw new PlatformError('WORK_ACTIVE_RUN_EXISTS', `${active.runId}:${active.snapshot.state}`);
      if (record.workspace && this.store.activeRunForDirectory(record.workspace.directory)) {
        throw new PlatformError('WORKSPACE_ACTIVE_RUN_EXISTS', '此目录仍有未结清的运行，请先完成或停止该运行。');
      }
      return this.writeRun(record, app, actor, 'RUN_CREATED', this.createdAuditDetails(app, model, record, workId), deferDispatch);
    });
  }

  /** 队形步骤 Run 创建入口：与 create 的差别只有两点——不查「一个 Work / 一个目录一个活动 Run」
   *  两道约束（每步至多一个活动 attempt 由 formation_step_claims 的认领主键保证），审计动作名用
   *  FORMATION_STEP_RUN_CREATED 且详情带步骤身份；其余校验与写入顺序照旧。 */
  createStep(
    app: AppRecord,
    input: unknown,
    actor: string,
    model: ModelConfigSnapshot | null = null,
    workId: string | null = null,
    context: CreateRunOptions = {},
    runId?: string,
  ): RunRecord {
    const { deferDispatch = false, ...recordContext } = context;
    const record = this.recordOf(app, input, model, workId, recordContext, runId);
    const step = formationStepOf(record);
    const details: Record<string, unknown> = {
      ...this.createdAuditDetails(app, model, record, workId),
      formationId: step?.formationId ?? null,
      stepId: step?.stepId ?? null,
      roleId: step?.roleId ?? null,
      attempt: step?.attempt ?? null,
    };
    return this.store.transaction(() => this.writeRun(record, app, actor, 'FORMATION_STEP_RUN_CREATED', details, deferDispatch));
  }

  get(runId: string): RunRecord {
    const record = this.store.runGet(runId);
    if (!record) throw new PlatformError('RUN_NOT_FOUND', runId);
    return record;
  }

  /** 异步绑定写回（绑定命令处理器调用）：只委托 store，绑定写回与派发消息在同一事务落库。 */
  applyKnowledgeBinding(
    runId: string,
    binding: RunKnowledgeBindingResult,
    now: string,
  ): 'APPLIED' | 'SAME' | 'CONFLICT' | 'RUN_NOT_FOUND' | 'RUN_NOT_QUEUED' {
    return this.store.runApplyKnowledgeBinding(runId, binding, now, () => this.store.outboxEnqueue(runId, now));
  }

  /** 派发意图是否已在 outbox；延迟派发的 Run 在绑定写回前为 false。 */
  outboxDispatchExists(runId: string): boolean {
    return this.store.outboxDispatchExists(runId);
  }

  list(appId: string | undefined, offset: number, limit: number, projectIds?: string[]): { items: RunRecord[]; total: number } {
    if (offset < 0 || limit < 1 || limit > 100) throw new PlatformError('RUN_PAGE_INVALID');
    return this.store.runList(appId, offset, limit, projectIds);
  }

  apply(runId: string, event: RunEvent, expectedRevision: number, actor: string): RunRecord {
    return this.store.transaction(() => {
      const current = this.get(runId);
      const previousState = current.snapshot.state;
      const ledger = RunLedger.fromSnapshot(current.snapshot);
      const snapshot = ledger.apply(event, expectedRevision);
      const next = this.store.runUpdate(snapshot, expectedRevision, event, actor);
      // FAL-12：退避重派前先给旧 launch 落失败回执（retry 会清掉 launchId，不能事后补）。
      if (event.type === 'retry' && current.snapshot.launchId !== undefined) {
        this.store.attemptUpdate(current.snapshot.launchId, 'FAILED', event.reason);
      }
      // Launch intent is persisted by the supervisor before spawn; here we only advance its state.
      if (snapshot.launchId && event.type !== 'dispatch') {
        if (event.type === 'started') this.store.attemptUpdate(snapshot.launchId, 'RUNNING');
        else if (event.type === 'finish') this.store.attemptUpdate(snapshot.launchId, 'SUCCEEDED');
        else if (event.type === 'fail')
          this.store.attemptUpdate(snapshot.launchId, 'FAILED', (event as { reason?: string }).reason);
        else if (event.type === 'unknown') {
          // W6 可观测性：UNKNOWN 的归因只在控制面日志里留痕（reason 是诊断码，不含业务数据）。
          logger.warn('run_attempt_unknown', { runId, launchId: snapshot.launchId, reason: event.reason });
          this.store.attemptUpdate(snapshot.launchId, 'UNKNOWN', event.reason);
        }
        else if (event.type === 'cancel-settled') this.store.attemptUpdate(snapshot.launchId, 'CANCELLED');
      }
      // W6/W5 可观测性兜底：台账里 fail 事件恒落 FAILED，是 run→FAILED 的唯一汇聚点。
      // 不论 launchId 是否已建立、service 层哪条路径触发，都在同一事务补一条失败原因发现
      // （key 幂等，已有同键发现时跳过；落证失败不改变 FAILED 终态）。
      if (event.type === 'fail') this.recordFailureFinding(snapshot.runId, event.reason, actor);
      this.store.audit(actor, `RUN_${event.type.replaceAll('-', '_').toUpperCase()}`, runId, {
        from: current.snapshot.state,
        to: snapshot.state,
        revision: snapshot.revision,
      });
      // A run that can no longer be dispatched leaves the durable queue; the message keeps the
      // reason so an operator can see why it never started.
      if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(snapshot.state)) {
        this.store.outboxCancelRun(runId, `RUN_${snapshot.state}`);
        if (previousState !== snapshot.state) this.onTerminalRun?.(next, actor);
      }
      metrics.counter('platform_run_transition', { to: snapshot.state });
      return next;
    });
  }

  /** W6/W5 可观测性兜底：把 fail 事件的失败原因落成一条 run_findings（service 层的同名落证
   *  只覆盖 outcome.failed 收口，不经它的失败路径在此补齐）。key 幂等；kind 见
   *  failureFindingKindOf；摘要是审计脱敏后的原因（≤1800 字符，与 service 侧同口径）；
   *  落证失败不改变 FAILED 终态。 */
  private recordFailureFinding(runId: string, reason: string, actor: string): void {
    // 声明发现未过校验（WORKER_FINDINGS_INVALID）时 service 层已保证 run_findings 一行不落，
    // 这里不再补兜底失败发现。
    if (reason.startsWith('WORKER_FINDINGS_INVALID')) return;
    try {
      const key = `run-failed.${runId}`;
      const existing = this.store.findings(runId);
      if (existing.some((item) => item.key === key)) return;
      const kind = failureFindingKindOf(reason);
      this.store.findingsReplace(runId, [
        ...existing,
        {
          key,
          kind,
          severity: 'error',
          summary: String(redactForAudit(reason) ?? '').slice(0, 1800),
          fields: { code: reason.slice(0, 80) },
        },
      ]);
      this.store.audit(actor, 'RUN_FAILURE_FINDING_RECORDED', runId, { kind, code: reason.slice(0, 80) });
    } catch {
      // 失败原因落发现失败不改变 FAILED 终态。
    }
  }

  events(runId: string, offset: number, limit: number) {
    this.get(runId);
    if (offset < 0 || limit < 1 || limit > 100) throw new PlatformError('RUN_PAGE_INVALID');
    return this.store.runEvents(runId, offset, limit);
  }
  appendInput(runId: string, input: unknown, actor: string): InputCommit {
    const inputBody = canonical(input);
    if (Buffer.byteLength(inputBody, 'utf8') > MAX_INPUT_BYTES) throw new PlatformError('RUN_INPUT_TOO_LARGE');
    return this.store.transaction(() => {
      const run = this.get(runId);
      if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(run.snapshot.state)) {
        throw new PlatformError('RUN_TERMINAL', run.snapshot.state);
      }
      if (run.snapshot.cancelRequested) throw new PlatformError('RUN_CANCEL_REQUESTED');
      const sequence = this.store.inputNextSequence(runId);
      const commit: InputCommit = {
        commitId: randomUUID(),
        runId,
        sequence,
        contentDigest: digest(input),
        body: JSON.parse(inputBody),
        state: 'PENDING',
        createdAt: new Date().toISOString(),
      };
      this.store.inputInsert(commit);
      this.store.audit(actor, 'RUN_INPUT_APPENDED', runId, {
        commitId: commit.commitId,
        sequence: commit.sequence,
        contentDigest: commit.contentDigest,
      });
      return commit;
    });
  }
  inputs(runId: string, offset: number, limit: number) {
    this.get(runId);
    if (offset < 0 || limit < 1 || limit > 100) throw new PlatformError('RUN_PAGE_INVALID');
    return this.store.inputs(runId, offset, limit);
  }
  /** Complete input list for dispatch; never silently truncate at one page. */
  allInputs(runId: string): InputCommit[] {
    const all: InputCommit[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = this.store.inputs(runId, offset, 100);
      all.push(...page.items);
      if (page.items.length === 0 || all.length >= page.total) break;
    }
    return all;
  }
  forWork(workId: string, offset: number, limit: number): { items: RunRecord[]; total: number } {
    if (offset < 0 || limit < 1 || limit > 100) throw new PlatformError('RUN_PAGE_INVALID');
    return this.store.runsForWork(workId, offset, limit);
  }
  /** Called by the supervisor before dispatch: the highest sequence actually included in the prompt. */
  markDispatchedThrough(runId: string, through: number): void {
    this.get(runId);
    this.store.runSetDispatchedThrough(runId, through);
  }
  /** Mark the dispatched input range CONSUMED after a completed SDK turn. Inputs appended after
   *  dispatch keep PENDING and therefore block a SUCCEEDED barrier. */
  consumeThrough(runId: string, through: number, actor: string): number {
    return this.store.transaction(() => {
      const all = this.allInputs(runId);
      let consumed = 0;
      for (const commit of all) {
        if (commit.sequence > through || commit.state !== 'PENDING') continue;
        this.store.inputMark(runId, commit.commitId, 'CONSUMED');
        consumed++;
      }
      if (consumed > 0) {
        this.store.audit(actor, 'RUN_INPUTS_CONSUMED', runId, { through, consumed });
      }
      return consumed;
    });
  }
  inputsSettled(runId: string): boolean {
    const all = this.allInputs(runId);
    return all.length > 0 && all.every((commit) => commit.state === 'CONSUMED');
  }
}
