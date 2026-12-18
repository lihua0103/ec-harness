/** D21 (lane I): synthetic mid-run revocation fault injection — ENG-RUN-01 / GOV-03 / ID-02 slice.
 *
 *  This is an ENGINEERING_VERIFIED synthetic slice only: no real IdP, no real directory service,
 *  no target environment, no service started. It proves the control plane's observable behavior
 *  when a deployment's project-authorization directory flips mid-run:
 *   - new input, answers and artifact downloads are denied (fail-closed);
 *   - a queued dispatch is refused by the D14 pre-launch authorization recheck;
 *   - the in-flight worker is NOT reported cancelled by the platform on its own — cancellation is
 *     an explicit intent that must be delivered to the executor (never a fabricated outcome);
 *   - a directory that cannot answer (throws) is a denial, never a silent allow and never a local
 *     fallback listing.
 *
 *  Each case asserts an ordered timeline; the printed timeline is the comparison template for the
 *  S5 target-environment rehearsal. Thresholds (TH-11 revocation deadline) are NOT frozen here, so
 *  no timing claim is made.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunLaunch,
  type UserQuestionRequest,
  type UserQuestionResult,
} from '../src/service.js';
import { DirectoryAccessPolicy, type ProjectAccessDirectory } from '../src/identity-access.js';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { PlatformStore } from '../src/store.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'user:emp.alpha.01', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d21-supervisor', kind: 'service' };
const PROJECT = 'prj.d21.synthetic';

const errorCode = (error: unknown): string => {
  if (error instanceof AuthorizationError || error instanceof PlatformError) return error.code;
  return error instanceof Error ? `ERROR:${error.message}` : 'UNKNOWN';
};

const settle = async (work: () => unknown): Promise<string> => {
  try {
    await work();
    return 'FULFILLED';
  } catch (error) {
    return errorCode(error);
  }
};

const expectTimeline = (name: string, actual: string[], expected: string[]): void => {
  assert.deepEqual(
    actual,
    expected,
    `D21 ${name} timeline mismatch\n  expected: ${JSON.stringify(expected, null, 2)}\n  actual:   ${JSON.stringify(actual, null, 2)}`,
  );
  console.log(`[D21 ${name}] ${actual.length} events in order: ${actual.join(' | ')}`);
};

/** In-flight worker double: binds a launch, records cancel intents, and exposes the platform's
 *  question callback so the test can create a pending interaction without a real SDK session. */
class HangingExecutor implements RunExecutor {
  readonly kind = 'd21-hanging-double';
  readonly launches: string[] = [];
  readonly cancels: string[] = [];
  question?: (request: UserQuestionRequest, context: { signal: AbortSignal }) => Promise<UserQuestionResult>;

  async dispatch(input: {
    launchId?: string;
    fencingToken?: number;
    onUserQuestion?: (request: UserQuestionRequest, context: { signal: AbortSignal }) => Promise<UserQuestionResult>;
  }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    this.question = input.onUserQuestion;
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }

  async cancel(launchId: string): Promise<boolean> {
    this.cancels.push(launchId);
    return true;
  }
}

interface Ctx {
  root: string;
  path: string;
  service: PlatformControlService;
  probe: PlatformStore;
  executor: HangingExecutor;
  state: { allow: boolean; offline: boolean };
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'd21-revocation-'));
  const path = join(root, 'control.sqlite');
  const state = { allow: true, offline: false };
  const directory: ProjectAccessDirectory = {
    allows: () => {
      if (state.offline) throw new Error('synthetic directory service unavailable');
      return state.allow;
    },
    visibleProjects: () => {
      if (state.offline) throw new Error('synthetic directory enumeration unavailable');
      return [PROJECT];
    },
  };
  const executor = new HangingExecutor();
  const service = new PlatformControlService(path, executor, new DirectoryAccessPolicy(directory, { testAdapter: true }), {
    requireArtifacts: false,
  });
  const probe = new PlatformStore(path);
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  // D14 seam as a deployment would wire it: the run owner's current project membership is
  // resolved from the directory; false OR a directory failure refuses the launch.
  service.setDispatchAuthorizationRecheck((_principal, context) => {
    if (context.projectId === undefined) return;
    let allowed: boolean | void;
    try {
      if (state.offline) throw new Error('synthetic directory service unavailable');
      allowed = state.allow;
    } catch (error) {
      if (error instanceof AuthorizationError) throw error;
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', context.projectId);
    }
    if (allowed === false) throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', context.projectId);
  });
  return { root, path, service, probe, executor, state };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.probe.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
};

const inputAuditCount = (ctx: Ctx, runId: string): number =>
  ctx.service.audit(0, 100, operator).items.filter((entry) => entry.action === 'RUN_INPUT_APPENDED' && entry.target === runId).length;

test('D21-REV-01: mid-run revocation denies new input/answer/download/cancel, blocks dispatch, and never fabricates a cancel', async () => {
  const ctx = await setup();
  const { service, probe, executor, state } = ctx;
  const timeline: string[] = [];
  try {
    const workA = service.createWork({ projectId: PROJECT, appId: 'listing', appVersion: '1.0.0', title: 'revocation A' }, operator);
    const workB = service.createWork({ projectId: PROJECT, appId: 'listing', appVersion: '1.0.0', title: 'revocation B' }, operator);
    const runA = service.createWorkRun(workA.workId, { goal: 'slice A' }, operator);
    const runB = service.createWorkRun(workB.workId, { goal: 'slice B' }, operator);

    const launched = await service.dispatchRun(runA.runId, runA.snapshot.revision, supervisor);
    timeline.push('in-flight dispatch → STARTING');

    // A real SDK question is pending while the member is still authorized.
    const questionPromise = executor.question!(
      { requestId: 'q-1', sessionId: 's-1', questions: [{ id: 'which', question: 'which dataset?' }] },
      { signal: new AbortController().signal },
    );
    const [interaction] = service.interactions(runA.runId, operator);
    assert.equal(interaction.state, 'PENDING');
    timeline.push('question pending');
    const inputAuditsBefore = inputAuditCount(ctx, runA.runId);

    // Revocation source flips: the member is no longer in the project directory.
    state.allow = false;
    timeline.push('directory revoked');

    const inputCode = await settle(async () => service.appendInput(runA.runId, { text: 'after revocation' }, operator));
    timeline.push(`run.input → ${inputCode}`);
    const answerCode = await settle(async () =>
      service.answerInteraction(interaction.interactionId, { answers: [{ id: 'which', selected: ['eGFR'] }] }, operator),
    );
    timeline.push(`run.answer → ${answerCode}`);
    // The artifact does not exist; authorization must decide first, so the refusal is a denial and
    // not a "not found" that would leak nothing but also prove nothing about revocation.
    const downloadCode = await settle(() => service.readArtifact(runA.runId, 'DVP.xlsx', operator));
    timeline.push(`artifact.download → ${downloadCode}`);
    const dispatchCode = await settle(() => service.dispatchRun(runB.runId, runB.snapshot.revision, supervisor));
    timeline.push(`dispatch B → ${dispatchCode}`);

    // Revocation alone never fabricates a terminal outcome or a silent cancel of the in-flight run.
    const duringRevocation = probe.runGet(runA.runId)!;
    timeline.push(`run A after revocation → ${duringRevocation.snapshot.state} (no fabricated cancel)`);
    assert.equal(duringRevocation.snapshot.cancelRequested, false);
    assert.equal(executor.cancels.length, 0);

    // B01/撤权负例：the revoked operator can no longer cancel. The refusal happens BEFORE any
    // effect — no run transition, no attempt, no queue message, no executor cancel.
    const attemptsBefore = probe.attempts(runA.runId).length;
    const outboxBefore = probe.outboxForRun(runA.runId);
    const cancelCode = await settle(() =>
      service.cancelRun(runA.runId, duringRevocation.snapshot.revision, operator),
    );
    timeline.push(`cancel intent → ${cancelCode} (no effects)`);
    const afterRefusedCancel = probe.runGet(runA.runId)!;
    timeline.push(`run A → ${afterRefusedCancel.snapshot.state}; attempt unchanged; interaction PENDING`);

    assert.equal(inputCode, 'PLATFORM_PROJECT_ACCESS_DENIED');
    assert.equal(answerCode, 'PLATFORM_PROJECT_ACCESS_DENIED');
    assert.equal(downloadCode, 'PLATFORM_PROJECT_ACCESS_DENIED');
    assert.equal(dispatchCode, 'PLATFORM_PROJECT_ACCESS_DENIED');
    assert.equal(cancelCode, 'PLATFORM_PROJECT_ACCESS_DENIED');
    // Denied input is not partially written: the append count is unchanged by the refusal.
    assert.equal(inputAuditCount(ctx, runA.runId), inputAuditsBefore);
    // The recheck refused before any dispatch claim, attempt or executor launch for run B.
    assert.equal(probe.runGet(runB.runId)!.snapshot.state, 'QUEUED');
    assert.equal(probe.attempts(runB.runId).length, 0);
    assert.equal(executor.launches.length, 1);
    // The dispatch denial is audited with the run identity (an operator can reconcile what was refused).
    const deniedAudit = service
      .audit(0, 100, operator)
      .items.find((entry) => entry.action === 'RUN_DISPATCH_AUTHORIZATION_DENIED' && entry.target === runB.runId);
    assert.ok(deniedAudit, 'the dispatch recheck refusal is recorded in the audit ledger');
    // The refused cancel is audited too, and changed nothing (no fabricated cancel, no new attempt,
    // no queue message mutation, the pending question is still pending).
    const cancelDeniedAudit = service
      .audit(0, 100, operator)
      .items.find((entry) => entry.action === 'RUN_CANCEL_AUTHORIZATION_DENIED' && entry.target === runA.runId);
    assert.ok(cancelDeniedAudit, 'the cancel refusal is recorded in the audit ledger');
    assert.equal(afterRefusedCancel.snapshot.state, 'STARTING');
    assert.equal(afterRefusedCancel.snapshot.cancelRequested, false);
    assert.equal(afterRefusedCancel.snapshot.launchId, launched.snapshot.launchId);
    assert.deepEqual(executor.cancels, []);
    assert.equal(probe.attempts(runA.runId).length, attemptsBefore);
    assert.equal(probe.attempts(runA.runId)[0].state, 'STARTING');
    assert.deepEqual(probe.outboxForRun(runA.runId), outboxBefore);
    assert.equal(probe.interactionGet(interaction.interactionId)!.state, 'PENDING');
    // The SDK question is still parked on the platform; it is answered/cancelled only by an
    // authorized flow or by shutdown, never by a revocation side effect.
    let questionSettled = false;
    void questionPromise.then(() => { questionSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(questionSettled, false);

    expectTimeline('revocation-mid-run', timeline, [
      'in-flight dispatch → STARTING',
      'question pending',
      'directory revoked',
      'run.input → PLATFORM_PROJECT_ACCESS_DENIED',
      'run.answer → PLATFORM_PROJECT_ACCESS_DENIED',
      'artifact.download → PLATFORM_PROJECT_ACCESS_DENIED',
      'dispatch B → PLATFORM_PROJECT_ACCESS_DENIED',
      'run A after revocation → STARTING (no fabricated cancel)',
      'cancel intent → PLATFORM_PROJECT_ACCESS_DENIED (no effects)',
      'run A → STARTING; attempt unchanged; interaction PENDING',
    ]);
  } finally {
    await teardown(ctx);
  }
});

test('D21-REV-02: a revocation source that cannot answer is a denial (no silent allow, no local fallback)', async () => {
  const ctx = await setup();
  const { service, probe, state } = ctx;
  const timeline: string[] = [];
  try {
    const work = service.createWork({ projectId: PROJECT, appId: 'listing', appVersion: '1.0.0', title: 'unavailable' }, operator);
    const run = service.createWorkRun(work.workId, { goal: 'slice' }, operator);

    state.offline = true;
    timeline.push('revocation source unavailable');

    const inputCode = await settle(async () => service.appendInput(run.runId, { text: 'while directory is down' }, operator));
    timeline.push(`run.input → ${inputCode}`);
    const listCode = await settle(async () => service.listWorks(undefined, 0, 10, operator));
    timeline.push(`work.list → ${listCode}`);
    const dispatchCode = await settle(() => service.dispatchRun(run.runId, run.snapshot.revision, supervisor));
    timeline.push(`dispatch → ${dispatchCode}`);
    const runAfter = probe.runGet(run.runId)!;
    timeline.push(`run stays ${runAfter.snapshot.state}`);

    assert.equal(inputCode, 'PLATFORM_PROJECT_ACCESS_DENIED');
    assert.equal(listCode, 'IDENTITY_DIRECTORY_UNAVAILABLE');
    assert.equal(dispatchCode, 'PLATFORM_PROJECT_ACCESS_DENIED');
    assert.equal(runAfter.snapshot.state, 'QUEUED');
    assert.equal(probe.attempts(run.runId).length, 0);
    // The audit listing also resolves project visibility through the directory: while it cannot
    // answer, the read is a refusal (D09), never a local fallback; once restored, the recorded
    // denial stays visible through the run→work→project association.
    const auditCode = await settle(() => service.audit(0, 100, operator));
    timeline.push(`audit → ${auditCode}`);
    assert.equal(auditCode, 'IDENTITY_DIRECTORY_UNAVAILABLE');
    state.offline = false;
    const deniedAudit = service
      .audit(0, 100, operator)
      .items.find((entry) => entry.action === 'RUN_DISPATCH_AUTHORIZATION_DENIED' && entry.target === run.runId);
    assert.ok(deniedAudit);

    expectTimeline('revocation-source-unavailable', timeline, [
      'revocation source unavailable',
      'run.input → PLATFORM_PROJECT_ACCESS_DENIED',
      'work.list → IDENTITY_DIRECTORY_UNAVAILABLE',
      'dispatch → PLATFORM_PROJECT_ACCESS_DENIED',
      'run stays QUEUED',
      'audit → IDENTITY_DIRECTORY_UNAVAILABLE',
    ]);
  } finally {
    await teardown(ctx);
  }
});