/** Persistent runs: every transition is CAS-checked, evented and audited. */
import { createHash, randomUUID } from 'node:crypto';
import { RunLedger, type RunEvent } from '@ec-clinical/platform-runtime';
import { PlatformError } from './registry.js';
import { validateRunInput } from './input-schema.js';
import { PlatformStore, type AppRecord, type InputCommit, type RunRecord } from './store.js';
import type { ModelConfigSnapshot } from './models.js';
import { metrics } from './observability.js';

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

export class RunRepository {
  /** Optional terminal sink (A/B: knowledge usage aggregate). Called once per apply that lands a
   *  terminal state, INSIDE the same store transaction; failures must not break the transition. */
  onTerminalRun?: (record: RunRecord, actor: string) => void;
  constructor(private readonly store: PlatformStore) {}

  create(
    app: AppRecord,
    input: unknown,
    actor: string,
    model: ModelConfigSnapshot | null = null,
    workId: string | null = null,
    context: Pick<RunRecord, 'workspace' | 'context' | 'knowledge' | 'inputManifest' | 'clinicalRoleSelection'> = {},
  ): RunRecord {
    const inputBody = canonical(input);
    if (Buffer.byteLength(inputBody, 'utf8') > MAX_INPUT_BYTES) throw new PlatformError('RUN_INPUT_TOO_LARGE');
    // R1/R3：声明的封闭参数合同在冻结前校验（创建与换批共用此入口）；非法输入零写入。
    validateRunInput(app.draft.descriptor, input);
    const runId = randomUUID();
    const ledger = new RunLedger(runId);
    const now = new Date().toISOString();
    const record: RunRecord = {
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
    return this.store.transaction(() => {
      // Same-Work admission is checked INSIDE the freeze transaction: a duplicate submission that
      // races an in-flight admit must see the first Run and refuse, so it can never cause a
      // second dispatch. The service-level check before this call stays only as a fast fail.
      const active = record.workId ? this.store.activeRunForWork(record.workId) : undefined;
      if (active) throw new PlatformError('WORK_ACTIVE_RUN_EXISTS', `${active.runId}:${active.snapshot.state}`);
      if (record.workspace && this.store.activeRunForDirectory(record.workspace.directory)) {
        throw new PlatformError('WORKSPACE_ACTIVE_RUN_EXISTS', '此目录仍有未结清的运行，请先完成或停止该运行。');
      }
      this.store.runInsert(record);
      this.store.inputInsert({
        commitId: randomUUID(),
        runId,
        sequence: 1,
        contentDigest: record.inputDigest,
        body: record.input,
        state: 'PENDING',
        createdAt: now,
      });
      // Dispatch intent is durable and committed with the run: a crash before the worker starts
      // resumes from the queue instead of stranding a QUEUED run.
      this.store.outboxEnqueue(runId, now);
      this.store.audit(actor, 'RUN_CREATED', runId, {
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
      });
      metrics.counter('platform_run_created', { appId: app.appId });
      return record;
    });
  }

  get(runId: string): RunRecord {
    const record = this.store.runGet(runId);
    if (!record) throw new PlatformError('RUN_NOT_FOUND', runId);
    return record;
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
      // Launch intent is persisted by the supervisor before spawn; here we only advance its state.
      if (snapshot.launchId && event.type !== 'dispatch') {
        if (event.type === 'started') this.store.attemptUpdate(snapshot.launchId, 'RUNNING');
        else if (event.type === 'finish') this.store.attemptUpdate(snapshot.launchId, 'SUCCEEDED');
        else if (event.type === 'fail')
          this.store.attemptUpdate(snapshot.launchId, 'FAILED', (event as { reason?: string }).reason);
        else if (event.type === 'unknown') this.store.attemptUpdate(snapshot.launchId, 'UNKNOWN', event.reason);
        else if (event.type === 'cancel-settled') this.store.attemptUpdate(snapshot.launchId, 'CANCELLED');
      }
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
