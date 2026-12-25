/** 目标 §1/§3/§6 端到端（合成数据）：
 *  - 选角条件生产者（clinicalRoleTopics / clinicalRoleTopicHints × inputArtifacts）；
 *  - 结构化角色判断（clinical-role-judgment/1）收口入库与畸形拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunOutcome } from '../src/service.js';
import { DshProfileExecutor, type WorkerHarnessFactory } from '../src/worker.js';
import { PlatformError } from '../src/registry.js';
import { buildAppReleaseDraft } from '../src/release-manifest.js';
import { draft } from './helpers.js';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'session:role-output', kind: 'operator' };
const operatorPrincipal = operator;

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const cleanup: Array<Promise<void>> = [];
const makeRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-role-output-'));
  return root;
};
const dispose = async (root: string): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await rm(root, { recursive: true, force: true });
};
const newService = async (draftBody = draft()): Promise<{ service: PlatformControlService; root: string }> => {
  const root = await makeRoot();
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    { kind: 'idle', dispatch: () => { throw new Error('unexpected dispatch'); }, cancel: async () => true } as unknown as RunExecutor,
    undefined,
    { requireArtifacts: false },
  );
  service.registerApp(draftBody, operatorPrincipal);
  service.setDefaultRelease(draftBody.descriptor.appId, draftBody.descriptor.version, { expectedRevision: null }, operatorPrincipal);
  return { service, root };
};

const hintsDraft = () => {
  const base = draft();
  const application = {
    appId: base.descriptor.appId,
    version: base.descriptor.version,
    capabilityId: 'ec.listing.develop',
    capabilityVersion: '1.0.0',
    displayName: 'fake listing',
    description: 'fake',
    knowledgePluginId: 'dm-listing',
    accountability: {
      businessOwner: 'clinical.dm',
      capabilityLimits: ['控制面测试合成应用：不访问真实项目数据'],
      acceptanceSamples: ['tests/clinical-role-output.test.ts'],
    },
    clinicalRoleTopicHints: {
      dvp_check_sheet: ['review', 'data-management'],
      summary_report: ['project-management'],
    },
  } as typeof base.descriptor;
  return buildAppReleaseDraft({
    application,
    manifest: { name: '@ec-clinical/dm-listing', version: '1.0.0' },
    pluginId: 'dm-listing',
    artifactDigest: 'a'.repeat(64),
    runtimeBundleDigest: 'b'.repeat(64),
  }).draft;
};

test('run creation freezes declared task topics into clinicalRoleSelection, audited at the boundary', async () => {
  const { service, root } = await newService();
  const newWork = () => service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 't' }, operatorPrincipal);
  const run = service.createWorkRun(newWork().workId, {}, operatorPrincipal, { clinicalRoleTopics: ['review', 'review', 'data-management'] });
  const record = service.getRun(run.runId, operatorPrincipal);
  assert.deepEqual(record.clinicalRoleSelection?.topics, ['review', 'data-management'], 'declared topics are deduped and frozen');
  const absent = service.createWorkRun(newWork().workId, {}, operatorPrincipal, {});
  assert.equal(service.getRun(absent.runId, operatorPrincipal).clinicalRoleSelection, undefined);
  assert.throws(
    () => service.createWorkRun(newWork().workId, {}, operatorPrincipal, { clinicalRoleTopics: 'review' as unknown as string[] }),
    isPlatformError('RUN_CLINICAL_ROLE_TOPICS_INVALID'),
  );
  assert.throws(
    () => service.createWorkRun(newWork().workId, {}, operatorPrincipal, { clinicalRoleTopics: ['has space'] }),
    (error: unknown) => error instanceof PlatformError,
  );
  service.close();
  await dispose(root);
});

test('document types map to role topics through the app-declared clinicalRoleTopicHints', async () => {
  const { service, root } = await newService(hintsDraft());
  const newWork = () => service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 't' }, operatorPrincipal);
  const run = service.createWorkRun(newWork().workId, {}, operatorPrincipal, {
    inputArtifacts: ['dvp_check_sheet'],
  });
  assert.deepEqual(service.getRun(run.runId, operatorPrincipal).clinicalRoleSelection?.topics, ['review', 'data-management']);
  const callerWins = service.createWorkRun(newWork().workId, {}, operatorPrincipal, {
    inputArtifacts: ['dvp_check_sheet'],
    clinicalRoleTopics: ['statistics'],
  });
  const merged = service.getRun(callerWins.runId, operatorPrincipal).clinicalRoleSelection?.topics;
  assert.ok(merged?.includes('statistics') && merged.includes('review') && merged.includes('data-management'));
  // 未映射的文档类型不产生主题；调用方与映射都缺省时如实缺省。
  const unmapped = service.createWorkRun(newWork().workId, {}, operatorPrincipal, { inputArtifacts: ['unknown_artifact'] });
  assert.equal(service.getRun(unmapped.runId, operatorPrincipal).clinicalRoleSelection, undefined);
  service.close();
  await dispose(root);
});

const syntheticJudgments = {
  protocol: 'clinical-role-judgment/1',
  roles: [{
    id: 'clinical.dm',
    version: '1.0.0',
    verdict: 'concern',
    claims: [{
      claim: 'Synthetic check scope misses the declared secondary key.',
      evidence: ['input:artifact:dvp-check'],
      conflicts: ['Spec wording vs sample case.'],
      openQuestions: ['Confirm secondary key.'],
      suggestedActions: ['Narrow the claim.'],
    }],
  }],
};

test('a succeeded run stores validated role judgments retrievable through the service read API', async () => {
  const root = await makeRoot();
  let service: PlatformControlService | undefined;
  try {
    service = new PlatformControlService(
      join(root, 'control.sqlite'),
      {
        kind: 'outcome',
        dispatch: (input: { launchId?: string }) => ({
          launchId: input.launchId ?? 'launch-judgments',
          fencingToken: 1,
          outcome: Promise.resolve({
            status: 'succeeded', exitProven: true, cleanedUp: true, finishReason: 'completed',
            descendantsDone: true, consumedThrough: 1, artifacts: [],
            clinicalRoleJudgments: syntheticJudgments,
          } as RunOutcome),
        }),
        cancel: async () => true,
      } as unknown as RunExecutor,
      undefined,
      { requireArtifacts: false },
    );
    service.registerApp(draft(), operatorPrincipal);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operatorPrincipal);
    const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 't' }, operatorPrincipal);
    const run = service.createWorkRun(work.workId, {}, operatorPrincipal, { clinicalRoleTopics: ['review'] });
    await service.dispatchRun(run.runId, run.snapshot.revision, { actorId: 'service:role-output', kind: 'service' });
    for (let attempt = 0; attempt < 200; attempt++) {
      if (['SUCCEEDED', 'FAILED'].includes(service.getRun(run.runId, operatorPrincipal).snapshot.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(service.getRun(run.runId, operatorPrincipal).snapshot.state, 'SUCCEEDED');
    const stored = service.clinicalRoleJudgments(run.runId, operatorPrincipal) as typeof syntheticJudgments;
    assert.equal(stored.protocol, 'clinical-role-judgment/1');
    assert.equal(stored.roles[0].verdict, 'concern');
  } finally {
    service?.close();
    await dispose(root);
  }
});

test('malformed role judgments fail the run with a diagnosable reason, never silently trimmed', async () => {
  const root = await makeRoot();
  let service: PlatformControlService | undefined;
  try {
    service = new PlatformControlService(
      join(root, 'control.sqlite'),
      {
        kind: 'outcome',
        dispatch: (input: { launchId?: string }) => ({
          launchId: input.launchId ?? 'launch-judgments-bad',
          fencingToken: 1,
          outcome: Promise.resolve({
            status: 'succeeded', exitProven: true, cleanedUp: true, finishReason: 'completed',
            descendantsDone: true, consumedThrough: 1, artifacts: [],
            clinicalRoleJudgments: { protocol: 'clinical-role-judgment/1', roles: [{ id: 'r', version: '1', verdict: 'unsure', claims: [] }] },
          } as unknown as RunOutcome),
        }),
        cancel: async () => true,
      } as unknown as RunExecutor,
      undefined,
      { requireArtifacts: false },
    );
    service.registerApp(draft(), operatorPrincipal);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operatorPrincipal);
    const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 't' }, operatorPrincipal);
    const run = service.createWorkRun(work.workId, {}, operatorPrincipal, {});
    await service.dispatchRun(run.runId, run.snapshot.revision, { actorId: 'service:role-output', kind: 'service' });
    for (let attempt = 0; attempt < 200; attempt++) {
      if (['SUCCEEDED', 'FAILED'].includes(service.getRun(run.runId, operatorPrincipal).snapshot.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(service.getRun(run.runId, operatorPrincipal).snapshot.state, 'FAILED');
    // 失败原因必须以可诊断形式留在 Run 事件流（RUN_FAIL / attempt reason），不允许只留在内存。
    const eventDump = JSON.stringify(service.runEvents(run.runId, 0, 50, operatorPrincipal));
    assert.match(eventDump, /WORKER_JUDGMENTS_INVALID/);
    assert.match(eventDump, /WORKER_JUDGMENTS_INVALID:CLINICAL_ROLE_JUDGMENT_INVALID:verdict/);
  } finally {
    service?.close();
    await dispose(root);
  }
});

const roleFence = `\`\`\`json\n${JSON.stringify(syntheticJudgments)}\n\`\`\``;

const consumedPromptEvents = (prompt: string) => [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [
    { id: 'input-1', content: [{ type: 'text', text: prompt }] },
  ] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
];

/** 真跑 DshProfileExecutor：manifest 为 undefined 时不写 platform-result.json（无清单分支）。 */
const runWorkerCase = async (manifest: unknown, finalResponse: string) => {
  const root = await makeRoot();
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const factory: WorkerHarnessFactory = {
    async create(config, runId, _model, hooks) {
      const runWorkspace = hooks?.workspace ?? join(config.workspace, runId);
      return {
        run: async (prompt: string) => {
          if (manifest !== undefined) {
            await writeFile(join(runWorkspace, 'platform-result.json'), JSON.stringify(manifest));
          }
          return { sessionId: 'session-role', finalResponse, finishReason: 'completed', events: consumedPromptEvents(prompt) };
        },
        close: async () => {},
      };
    },
  };
  const executor = new DshProfileExecutor(
    { profile: 'worker', dshHome, workspace, timeoutMs: 1000, runtimeBundleDigest: 'b'.repeat(64) },
    factory,
  );
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, { requireArtifacts: false });
  service.registerApp(draft(), operatorPrincipal);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operatorPrincipal);
  try {
    const run = service.createRun('listing', '1.0.0', {}, operatorPrincipal);
    await service.dispatchRun(run.runId, run.snapshot.revision, { actorId: 'service:role-output', kind: 'service' });
    for (let attempt = 0; attempt < 200; attempt++) {
      if (['SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(service.getRun(run.runId, operatorPrincipal).snapshot.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return {
      state: service.getRun(run.runId, operatorPrincipal).snapshot.state,
      reason: service.getRun(run.runId, operatorPrincipal).snapshot.reason,
      judgments: service.clinicalRoleJudgments(run.runId, operatorPrincipal),
    };
  } finally {
    service.close();
    await dispose(root);
  }
};

test('manifest summary without JSON falls back to the fenced block in finalResponse', async () => {
  const result = await runWorkerCase(
    { status: 'succeeded', summary: 'Completed the check sheet review.', artifacts: [] },
    `Review finished.\n\n${roleFence}`,
  );
  assert.equal(result.state, 'SUCCEEDED');
  assert.deepEqual(result.judgments, syntheticJudgments);
});

test('finalResponse longer than 40k chars still yields the trailing fenced block', async () => {
  const longResponse = `${'unstructured analysis line\n'.repeat(2000)}\nFinal judgment:\n${roleFence}`;
  assert.ok(longResponse.length > 40_000);
  const result = await runWorkerCase(
    { status: 'succeeded', summary: 'Long analysis completed.', artifacts: [] },
    longResponse,
  );
  assert.equal(result.state, 'SUCCEEDED');
  assert.deepEqual(result.judgments, syntheticJudgments);
});

test('a manifestless worker extracts role judgments from its finalResponse', async () => {
  const result = await runWorkerCase(undefined, `Done.\n${roleFence}`);
  assert.equal(result.state, 'SUCCEEDED');
  assert.deepEqual(result.judgments, syntheticJudgments);
});

test('extracted fallback tolerates id@version and extra keys, and reports the offending field on failure', async () => {
  const tolerant = {
    protocol: 'clinical-role-judgment/1',
    roles: [{
      id: 'clinical.dm@1.0.0',
      version: '1.0.0',
      verdict: 'concern',
      note: 'drop me',
      claims: [{ ...syntheticJudgments.roles[0].claims[0], conflictsNote: [] }],
    }],
  };
  const ok = await runWorkerCase(
    { status: 'succeeded', summary: 'Completed.', artifacts: [] },
    `Review finished.\n\n\`\`\`json\n${JSON.stringify(tolerant)}\n\`\`\``,
  );
  assert.equal(ok.state, 'SUCCEEDED');
  const stored = ok.judgments as typeof tolerant;
  assert.equal(stored.roles[0].id, 'clinical.dm');
  assert.equal('note' in stored.roles[0], false);
  assert.equal('conflictsNote' in stored.roles[0].claims[0], false);
  const invalid = {
    protocol: 'clinical-role-judgment/1',
    roles: [{ id: 'clinical.dm@2.0.0', version: '1.0.0', verdict: 'concern', claims: [] }],
  };
  const bad = await runWorkerCase(
    { status: 'succeeded', summary: 'Completed.', artifacts: [] },
    `Review finished.\n\n\`\`\`json\n${JSON.stringify(invalid)}\n\`\`\``,
  );
  assert.equal(bad.state, 'FAILED');
  assert.match(String(bad.reason ?? ''), /WORKER_JUDGMENTS_INVALID:CLINICAL_ROLE_JUDGMENT_INVALID:id/);
});

process.on('exit', () => {});
