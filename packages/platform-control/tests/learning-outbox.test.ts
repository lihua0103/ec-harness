/** L3/T04 retired projection protocol: legacy run/QC facts must not enter experience storage.
 *  The old sink/outbox surface is explicitly disabled; business Run state remains independent. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunOutcome } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:outbox', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:outbox', kind: 'service' };
const failed: RunOutcome = { status: 'failed', error: 'WORKER_FAILED', exitProven: true, cleanedUp: true };

class OutcomeExecutor implements RunExecutor {
  readonly kind = 'outcome';
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return {
      launchId: input.launchId ?? 'launch-outbox',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(failed),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitFor = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-learning-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor(), undefined, {
    requireArtifacts: false,
  });
  service.registerApp(draft(), operator);
  return { root, service };
};

const terminalRun = async (service: PlatformControlService) => {
  const run = service.createRun('listing', '1.0.0', { goal: 'learning-outbox' }, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  assert.equal(await waitFor(service, run.runId), 'FAILED');
  return run;
};

test('legacy capture sink, drain and replay are explicitly disabled', async () => {
  const { root, service } = await setup();
  try {
    assert.throws(
      () => service.setKnowledgeCaptureSink(() => ({ outcome: 'CONFLICT' })),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'KNOWLEDGE_LEGACY_CAPTURE_DISABLED',
    );
    await assert.rejects(service.drainKnowledgeCaptureOutbox(), /KNOWLEDGE_LEGACY_CAPTURE_DISABLED/);
    assert.throws(
      () => service.replayKnowledgeCaptureDeadLetters(operator),
      /KNOWLEDGE_LEGACY_CAPTURE_DISABLED/,
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a terminal Run never enqueues legacy run facts and stays FAILED', async () => {
  const { root, service } = await setup();
  try {
    const run = await terminalRun(service);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'FAILED');
    const counts = service.knowledgeCaptureOutboxStatus();
    assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), 0);
    assert.equal(
      service.audit(0, 100, operator).items.some(item => item.action.startsWith('KNOWLEDGE_CAPTURE_')),
      false,
      'the retired projection protocol leaves no capture audit trail',
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('reopening the service does not resurrect or synthesize a legacy capture queue', async () => {
  const { root, service } = await setup();
  const path = join(root, 'control.sqlite');
  try {
    await terminalRun(service);
    service.close();
    const reopened = new PlatformControlService(path, new OutcomeExecutor(), undefined, { requireArtifacts: false });
    try {
      const counts = reopened.knowledgeCaptureOutboxStatus();
      assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), 0);
      assert.throws(() => reopened.setKnowledgeCaptureSink(() => ({ outcome: 'CONFLICT' })), /KNOWLEDGE_LEGACY_CAPTURE_DISABLED/);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
