import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunOutcome } from '../src/service.js';
import { draft } from './helpers.js';
const operator = { actorId: 'session:cleanup', kind: 'operator' as const };
const supervisor = { actorId: 'service:cleanup', kind: 'service' as const };
for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
  for (const cleanedUp of [false, undefined]) test(`B02 ${status}: parent exit without tree cleanup (${cleanedUp}) remains UNKNOWN`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'audit-cleanup-'));
    const outcome: RunOutcome = { status, exitProven: true, ...(cleanedUp === undefined ? {} : { cleanedUp }), finishReason: 'completed', descendantsDone: true, consumedThrough: 1 };
    const executor: RunExecutor = { kind: 'cleanup', async dispatch(i) { return { launchId: i.launchId!, fencingToken: i.fencingToken!, outcome: Promise.resolve(outcome) }; }, async cancel() { return false; } };
    const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, { requireArtifacts: false });
    try {
      service.registerApp(draft(), operator);
      const run = service.createRun('listing', '1.0.0', {}, operator);
      await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
      for (let attempt = 0; attempt < 200; attempt++) {
        if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(service.getRun(run.runId, operator).snapshot.state)) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(service.getRun(run.runId, operator).snapshot.state, 'UNKNOWN');
      assert.throws(() => service.retryRun(run.runId, operator));
    } finally { service.close(); await rm(root, { recursive: true, force: true }); }
  });
}
